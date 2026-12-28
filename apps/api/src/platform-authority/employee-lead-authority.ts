import { X509Certificate } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import {
  EMPLOYEE_LEAD_ROLE, EMPLOYEE_LEAD_SCOPE,
  assertEmployeeLeadDeadline, employeeLeadDigest, employeeLeadError, employeeLeadHex, employeeLeadInstant,
  employeeLeadKeys, employeeLeadRecord, employeeLeadUuid, employeeLeadVersion,
  type DeliveryRef, type EmployeeLeadAuthority, type EmployeeLeadClaim, type EmployeeLeadRead, type EmployeeLeadRow,
} from '../auth/employee-lead-read';
import type { RequestContext } from '../auth/request-context';
import {
  EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS, EMPLOYEE_LEAD_MAX_RESPONSE_BYTES, readEmployeeLeadReadConfig,
  type EmployeeLeadReadConfig,
} from '../runtime/employee-lead-read.config';
import { readMachineSecretFile } from './machine-token-runtime';

const REPLY_KEYS = ['allowed', 'complete', 'requestId', 'requestDigest', 'workspaceId', 'membershipId',
  'sessionRef', 'authorityRef', 'action', 'purpose', 'fieldProfile', 'scopeVersion', 'validUntil', 'rows'];
const REF_KEYS = ['deliveryId', 'qualifiedLeadId', 'qualificationEventId', 'snapshotVersion', 'icpVersion',
  'contactRevision', 'evidenceDigest', 'validUntil', 'deliveredAt'];
const SUMMARY_KEYS = ['leadId', 'buyerCompanyId', 'icpId', 'sellerBinding', 'expectedSellerId'];
const LEAD_KEYS = [...SUMMARY_KEYS, 'engagementId', 'engagementVersion'];
const DELIVERY_KEYS = [...LEAD_KEYS, ...REF_KEYS];
const CANDIDATE_KEYS = [...DELIVERY_KEYS, 'contactIds'];
const POINT_KEYS = [...DELIVERY_KEYS, 'contactId', 'contactPointId'];

export function validDelivery(
  row: Record<string, unknown>, deadline: number,
): row is Record<string, unknown> & DeliveryRef {
  return employeeLeadUuid(row.deliveryId) && employeeLeadUuid(row.qualifiedLeadId) &&
    employeeLeadUuid(row.qualificationEventId) && (row.snapshotVersion === 1 || row.snapshotVersion === 2) &&
    (row.icpVersion === null || employeeLeadVersion(row.icpVersion)) &&
    (row.contactRevision === null || employeeLeadVersion(row.contactRevision)) &&
    (employeeLeadHex(row.evidenceDigest) || (row.snapshotVersion === 1 && row.evidenceDigest === null)) &&
    (row.validUntil === null || (employeeLeadInstant(row.validUntil) && Date.parse(row.validUntil) >= deadline)) &&
    employeeLeadInstant(row.deliveredAt);
}

function validReferences(refs: unknown, deadline: number): refs is DeliveryRef[] {
  if (!Array.isArray(refs)) return false;
  const ids = new Set<string>(), qualifications = new Set<string>(), events = new Set<string>();
  for (const ref of refs) {
    if (!employeeLeadRecord(ref) || !employeeLeadKeys(ref, REF_KEYS) || !validDelivery(ref, deadline)) return false;
    ids.add(ref.deliveryId);
    qualifications.add(ref.qualifiedLeadId);
    events.add(ref.qualificationEventId);
  }
  return ids.size === refs.length && qualifications.size === refs.length && events.size === refs.length;
}

/** A row is an indivisible authorization, never a set of independently interchangeable IDs. */
function validRow(row: unknown, claim: EmployeeLeadClaim, deadline: number): row is EmployeeLeadRow {
  if (!employeeLeadRecord(row) || !employeeLeadUuid(row.leadId) || !employeeLeadUuid(row.buyerCompanyId) ||
      !employeeLeadUuid(row.icpId) ||
      !(row.sellerBinding === 'exact' && employeeLeadUuid(row.expectedSellerId) ||
        row.sellerBinding === 'resolveFromIcp' && row.expectedSellerId === null)) return false;
  const { action, target } = claim;
  if (action === 'query') return employeeLeadKeys(row, SUMMARY_KEYS);
  if (!target || row.leadId !== target.leadId || row.buyerCompanyId !== target.buyerCompanyId ||
      row.icpId !== target.icpId || row.engagementId !== target.engagementId ||
      row.engagementVersion !== target.engagementVersion) return false;
  if (action === 'legacy-handoff') return employeeLeadKeys(row, LEAD_KEYS);
  if (action === 'detail') {
    return employeeLeadKeys(row, LEAD_KEYS) ||
      (employeeLeadKeys(row, [...LEAD_KEYS, 'deliveries']) && validReferences(row.deliveries, deadline));
  }
  if (!validDelivery(row, deadline) || row.deliveryId !== target.deliveryId ||
      row.qualifiedLeadId !== target.qualifiedLeadId || row.qualificationEventId !== target.qualificationEventId ||
      row.contactRevision !== target.contactRevision) return false;
  if (action === 'candidates' || action === 'avatars') {
    const ids = row.contactIds;
    return employeeLeadKeys(row, CANDIDATE_KEYS) && Array.isArray(ids) && ids.every(employeeLeadUuid) &&
      new Set(ids).size === ids.length && employeeLeadDigest([...ids].sort()) === target.contactSetDigest;
  }
  if (action === 'verify' || action === 'avatar') {
    return employeeLeadKeys(row, POINT_KEYS) && row.contactId === target.contactId &&
      row.contactPointId === target.contactPointId;
  }
  return employeeLeadKeys(row, DELIVERY_KEYS);
}

function mismatched(): never {
  employeeLeadError('CUSTOMER_CONTRACT_MISMATCH');
}

export function parseEmployeeLeadAuthority(
  raw: unknown, workspaceId: string, read: EmployeeLeadRead,
): EmployeeLeadAuthority {
  const { claim, exp } = read;
  assertEmployeeLeadDeadline(exp);
  if (!employeeLeadRecord(raw)) mismatched();
  if (raw.allowed === false && employeeLeadKeys(raw, ['allowed', 'code'])) {
    switch (raw.code) {
      case 'AUTH_REQUIRED':
      case 'CUSTOMER_ACTION_DENIED':
      case 'NOT_FOUND':
      case 'CUSTOMER_VIEW_CHANGED':
      case 'CUSTOMER_READ_UNAVAILABLE':
        return employeeLeadError(raw.code);
      default: mismatched();
    }
  }
  if (raw.allowed !== true || !employeeLeadKeys(raw, REPLY_KEYS) || raw.workspaceId !== workspaceId ||
      raw.requestId !== claim.requestId || raw.requestDigest !== claim.requestDigest ||
      raw.membershipId !== claim.membershipId || raw.sessionRef !== claim.sessionRef ||
      raw.authorityRef !== claim.authorityRef || raw.action !== claim.action || raw.purpose !== claim.purpose ||
      raw.fieldProfile !== claim.fieldProfile || !employeeLeadHex(raw.scopeVersion) ||
      !employeeLeadInstant(raw.validUntil) || Date.parse(raw.validUntil) > exp * 1000) mismatched();
  if (raw.complete !== true) employeeLeadError('CUSTOMER_READ_UNAVAILABLE');
  const deadline = Date.parse(raw.validUntil);
  const rows = raw.rows;
  if (!Array.isArray(rows) || (claim.action !== 'query' && rows.length !== 1)) mismatched();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!validRow(row, claim, deadline) || seen.has(row.leadId)) mismatched();
    seen.add(row.leadId);
  }
  assertEmployeeLeadDeadline(exp, raw.validUntil);
  return raw as unknown as EmployeeLeadAuthority;
}

/** Check the wire byte count before decoding, including responses without a declared length. */
export async function readEmployeeLeadAuthorityResponse(response: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const length = response.headers['content-length'];
  if (response.statusCode !== 200 ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '') ||
      (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > EMPLOYEE_LEAD_MAX_RESPONSE_BYTES)) ||
      response.headers['content-encoding'] !== undefined) {
    response.destroy();
    throw new Error('invalid employee authority response');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > EMPLOYEE_LEAD_MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new Error('employee authority response too large');
    }
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  if (!response.complete || (length !== undefined && Number(length) !== size)) {
    throw new Error('incomplete employee authority response');
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
}

export async function postEmployeeAuthority(config: EmployeeLeadReadConfig, body: string, signal: AbortSignal) {
  const [ca, cert] = await Promise.all([readMachineSecretFile(config.caFile), readMachineSecretFile(config.certFile)]);
  const client = new X509Certificate(cert);
  if (client.toLegacyObject().subject.CN !== config.clientCn) throw new Error('invalid employee API identity');
  const key = await readMachineSecretFile(config.keyFile);
  try {
    signal.throwIfAborted();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(config.endpoint, {
        method: 'POST', agent: false, ca, cert, key, servername: config.serverName,
        rejectUnauthorized: true, minVersion: 'TLSv1.2', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      }, resolve);
      req.once('error', reject);
      req.end(body);
    });
    return await readEmployeeLeadAuthorityResponse(response, signal);
  } finally {
    key.fill(0);
  }
}

/** T2 is a single live read before the resource transaction, never a reusable grant. */
export async function requestEmployeeLeadAuthority(ctx: RequestContext): Promise<EmployeeLeadAuthority> {
  const read = ctx.employeeLeadRead;
  if (!read || ctx.roles.length !== 1 || ctx.roles[0] !== EMPLOYEE_LEAD_ROLE ||
      ctx.scopes?.length !== 1 || ctx.scopes[0] !== EMPLOYEE_LEAD_SCOPE) employeeLeadError('TOKEN_SCOPE_INVALID');
  assertEmployeeLeadDeadline(read.exp);
  const config = readEmployeeLeadReadConfig();
  if (!config) employeeLeadError('CUSTOMER_READ_UNAVAILABLE');
  const timeout = Math.min(EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS, read.exp * 1000 - Date.now());
  if (timeout <= 0) employeeLeadError('TOKEN_INVALID');
  const signal = AbortSignal.timeout(timeout);
  const result = await postEmployeeAuthority(config, JSON.stringify({
    workspaceId: ctx.workspaceId, userId: ctx.userId, exp: read.exp, claim: read.claim,
  }), signal).catch(() => employeeLeadError('CUSTOMER_READ_UNAVAILABLE'));
  return parseEmployeeLeadAuthority(result, ctx.workspaceId, read);
}
