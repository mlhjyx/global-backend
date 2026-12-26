import { isDeepStrictEqual } from 'node:util';
import {
  employeeLeadDigest, employeeLeadHex, employeeLeadInstant, employeeLeadKeys, employeeLeadRecord,
  employeeLeadUuid, employeeLeadVersion,
} from '../auth/employee-lead-read';
import {
  EMPLOYEE_RESOURCE_ROLE, EMPLOYEE_RESOURCE_SCOPE, assertResourceDeadline, resourceError,
  type EmployeeResourceRead, type DocumentPurpose,
} from '../auth/employee-resource-read';
import type { RequestContext } from '../auth/request-context';
import type { EmployeeDocumentVersion } from '../employee-resources/document-evidence';
import type { EmployeeRunDelivery, EmployeeRunTarget } from '../employee-resources/run-results';
import { EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS } from '../runtime/employee-lead-read.config';
import { readEmployeeResourceConfig } from '../runtime/employee-resource-read.config';
import { postEmployeeAuthority, validDelivery } from './employee-lead-authority';

type DocumentTarget = EmployeeDocumentVersion & { projectId: string; companyId: string };
export type ResourceAuthority = { read: EmployeeResourceRead; deadline: number } & (
  | { kind: 'run'; target: EmployeeRunTarget; rows: EmployeeRunDelivery[] }
  | { kind: 'document'; target: DocumentTarget; purpose: DocumentPurpose }
);

const runKeys = ['engineRunId','taskId','taskRunId','planId','attemptId','confirmationId',
  'requestedBy','icpId','sellerCompanyId','requestHash'];
const documentKeys = ['projectId','companyId','documentId','contentHash','parseRevision'];
const rowKeys = ['deliveryId','qualifiedLeadId','qualificationEventId','leadId','buyerCompanyId','icpId',
  'snapshotVersion','icpVersion','contactRevision','evidenceDigest','validUntil','deliveredAt'];
const replyKeys = ['allowed','complete','workspaceId','userId','claim','validUntil','target','rows'];

function mismatch(): never { return resourceError('EMPLOYEE_RESOURCE_MISMATCH'); }

// Keep the signed decision independent of JSON object key order. The portal
// enumerates the authorized deliveries in a stable order before issuing a ticket.
function scopeVersion(target: Record<string, unknown>, rows: Record<string, unknown>[], keys: string[]) {
  return employeeLeadDigest([1, keys.map(key => target[key]), rows.map(row => rowKeys.map(key => row[key]))]);
}

export function parseEmployeeResourceAuthority(
  raw: unknown, ctx: Pick<RequestContext, 'workspaceId' | 'userId'>, read: EmployeeResourceRead,
): ResourceAuthority {
  const { claim } = read;
  if (employeeLeadRecord(raw) && raw.allowed === false && employeeLeadKeys(raw, ['allowed', 'code'])) {
    if (raw.code === 'EMPLOYEE_RESOURCE_DENIED' || raw.code === 'RESOURCE_CHANGED') resourceError(raw.code);
    if (raw.code === 'AUTH_REQUIRED') resourceError('TOKEN_INVALID');
    if (raw.code === 'EMPLOYEE_RESOURCE_UNAVAILABLE') resourceError(raw.code);
    mismatch();
  }
  if (!employeeLeadRecord(raw) || !employeeLeadKeys(raw, replyKeys) || raw.allowed !== true || raw.complete !== true ||
      raw.workspaceId !== ctx.workspaceId || raw.userId !== ctx.userId || !isDeepStrictEqual(raw.claim, claim) ||
      !employeeLeadInstant(raw.validUntil) || !employeeLeadRecord(raw.target) || !Array.isArray(raw.rows)) mismatch();
  const { target, rows } = raw;
  const deadline = Date.parse(raw.validUntil);
  if (deadline > read.exp * 1000) mismatch();
  assertResourceDeadline(read, deadline);
  if (claim.action === 'run.result') {
    if (!employeeLeadKeys(target, runKeys) || !employeeLeadHex(target.requestHash) ||
        !runKeys.slice(0, -1).every(key => employeeLeadUuid(target[key])) || rows.length > 4096) mismatch();
    const seen = new Set<string>();
    for (const row of rows) {
      if (!employeeLeadRecord(row) || !employeeLeadKeys(row, rowKeys) || !validDelivery(row, deadline) ||
          !employeeLeadUuid(row.leadId) || !employeeLeadUuid(row.buyerCompanyId) || row.icpId !== target.icpId ||
          seen.has(row.qualifiedLeadId) || seen.has(row.deliveryId) || seen.has(row.qualificationEventId)) mismatch();
      seen.add(row.deliveryId);
      seen.add(row.qualifiedLeadId);
      seen.add(row.qualificationEventId);
    }
    if (scopeVersion(target, rows, runKeys) !== claim.scopeVersion) mismatch();
    return { kind: 'run', read, deadline, target: target as unknown as EmployeeRunTarget, rows };
  }
  if (rows.length || claim.purpose === 'run' || !employeeLeadKeys(target, documentKeys) ||
      !employeeLeadUuid(target.projectId) || !employeeLeadUuid(target.companyId) || !employeeLeadUuid(target.documentId) ||
      !employeeLeadHex(target.contentHash) || !employeeLeadVersion(target.parseRevision) || target.parseRevision > 2147483647 ||
      scopeVersion(target, rows, documentKeys) !== claim.scopeVersion) mismatch();
  return { kind: 'document', read, deadline, purpose: claim.purpose, target: target as unknown as DocumentTarget };
}

export async function requestEmployeeResourceAuthority(ctx: RequestContext): Promise<ResourceAuthority> {
  const read = ctx.employeeResourceRead;
  if (!read || ctx.roles.length !== 1 || ctx.roles[0] !== EMPLOYEE_RESOURCE_ROLE ||
      ctx.scopes?.length !== 1 || ctx.scopes[0] !== EMPLOYEE_RESOURCE_SCOPE) resourceError('TOKEN_SCOPE_INVALID');
  assertResourceDeadline(read);
  const config = readEmployeeResourceConfig();
  if (!config) resourceError('EMPLOYEE_RESOURCE_UNAVAILABLE');
  const timeout = Math.min(EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS, read.exp * 1000 - Date.now());
  if (timeout <= 0) resourceError('TOKEN_INVALID');
  const result = await postEmployeeAuthority(config, JSON.stringify({
    workspaceId: ctx.workspaceId, userId: ctx.userId, exp: read.exp, claim: read.claim,
  }), AbortSignal.timeout(timeout)).catch(() => resourceError('EMPLOYEE_RESOURCE_UNAVAILABLE'));
  return parseEmployeeResourceAuthority(result, ctx, read);
}
