import { HttpException, SetMetadata } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';

export const EMPLOYEE_LEAD_ROLE = 'saas-customer-reader';
export const EMPLOYEE_LEAD_SCOPE = 'customer:scoped:read';
export const EMPLOYEE_LEAD_TYPE = 'employee-lead-read+jwt';
export const EMPLOYEE_LEAD_ROUTE = Symbol('employee-lead-read');
export const EMPLOYEE_LEAD_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;
export const EMPLOYEE_LEAD_QUEUES = ['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold'] as const;

const operations = {
  list: ['query', 'detail', 'legacy-handoff'],
  delivery: ['delivery', 'company-check'],
  contacts: ['candidates', 'verify'],
  avatars: ['avatars', 'avatar'],
} as const;
type Route = keyof typeof operations;
export type EmployeeLeadAction = (typeof operations)[Route][number];
export const EmployeeLeadRoute = (route: Route) => SetMetadata(EMPLOYEE_LEAD_ROUTE, route);

export interface EmployeeLeadQuery {
  q?: string;
  icpId?: string;
  status?: (typeof EMPLOYEE_LEAD_STATUSES)[number];
  queue?: (typeof EMPLOYEE_LEAD_QUEUES)[number];
  limit: number;
  afterLeadId?: string;
  orderVersion?: string;
}

export interface EmployeeLeadTarget {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
  engagementId: string;
  engagementVersion: number;
  deliveryId?: string;
  qualifiedLeadId?: string;
  qualificationEventId?: string;
  contactRevision?: number | null;
  contactSetDigest?: string;
  contactId?: string;
  contactPointId?: string;
  avatarVersion?: string;
}

export interface EmployeeLeadClaim {
  v: 1;
  actorKind: 'employee';
  enterpriseId: string | null;
  membershipId: string;
  sessionRef: string;
  authorityRef: string;
  action: EmployeeLeadAction;
  purpose: 'employee.customer' | 'legacy.assigned-draft' | 'legacy.assigned-avatar';
  fieldProfile: EmployeeLeadAction;
  requestId: string;
  issuedAt: number;
  requestDigest: string;
  target?: EmployeeLeadTarget;
}

export interface EmployeeLeadRead {
  claim: EmployeeLeadClaim;
  exp: number;
  query?: EmployeeLeadQuery;
}

export interface DeliveryRef {
  deliveryId: string;
  qualifiedLeadId: string;
  qualificationEventId: string;
  snapshotVersion: 1 | 2;
  icpVersion: number | null;
  contactRevision: number | null;
  evidenceDigest: string | null;
  validUntil: string | null;
  deliveredAt: string;
}

export interface EmployeeLeadRow extends Partial<DeliveryRef> {
  leadId: string;
  buyerCompanyId: string;
  icpId: string;
  sellerBinding: 'exact' | 'resolveFromIcp';
  expectedSellerId: string | null;
  engagementId?: string;
  engagementVersion?: number;
  deliveries?: DeliveryRef[];
  contactIds?: string[];
  contactId?: string;
  contactPointId?: string;
}

export interface EmployeeLeadAuthority {
  allowed: true;
  complete: true;
  requestId: string;
  requestDigest: string;
  workspaceId: string;
  membershipId: string;
  sessionRef: string;
  authorityRef: string;
  action: EmployeeLeadAction;
  purpose: EmployeeLeadClaim['purpose'];
  fieldProfile: EmployeeLeadAction;
  scopeVersion: string;
  validUntil: string;
  rows: EmployeeLeadRow[];
}

const errors = {
  VALIDATION_ERROR: 400,
  TOKEN_INVALID: 401,
  AUTH_REQUIRED: 401,
  CUSTOMER_ACTION_DENIED: 403,
  TOKEN_SCOPE_INVALID: 403,
  NOT_FOUND: 404,
  CUSTOMER_VIEW_CHANGED: 409,
  CUSTOMER_CONTRACT_MISMATCH: 502,
  CUSTOMER_READ_UNAVAILABLE: 503,
} as const;
export function employeeLeadError(code: keyof typeof errors): never {
  throw new HttpException({ error: { code, message: code } }, errors[code]);
}

export function employeeLeadDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

type Fields = Record<string, unknown>;
export function employeeLeadRecord(v: unknown): v is Fields {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}
export function employeeLeadKeys(v: Fields, keys: readonly string[]): boolean {
  return Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
}
export function employeeLeadUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
}
export function employeeLeadHex(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
}
export function employeeLeadVersion(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
export function employeeLeadInstant(v: unknown): v is string {
  return typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString() === v;
}

// The general JWKS verifier allows clock skew. These short-lived reads must not inherit that grace.
export function assertEmployeeLeadDeadline(exp: number, validUntil?: string): void {
  const now = Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) employeeLeadError('CUSTOMER_READ_UNAVAILABLE');
  if (!Number.isSafeInteger(exp) || now >= exp * 1000) employeeLeadError('TOKEN_INVALID');
  if (validUntil !== undefined && (!employeeLeadInstant(validUntil) || now >= Date.parse(validUntil))) {
    employeeLeadError('CUSTOMER_READ_UNAVAILABLE');
  }
}

const CLAIM_KEYS = ['v', 'actorKind', 'enterpriseId', 'membershipId', 'sessionRef', 'authorityRef',
  'action', 'purpose', 'fieldProfile', 'requestId', 'issuedAt', 'requestDigest'];
const TARGET_KEYS = ['leadId', 'buyerCompanyId', 'icpId', 'engagementId', 'engagementVersion'];
const DELIVERY_KEYS = [...TARGET_KEYS, 'deliveryId', 'qualifiedLeadId', 'qualificationEventId',
  'contactRevision', 'contactSetDigest'];
const VERIFY_KEYS = [...DELIVERY_KEYS, 'contactId', 'contactPointId'];

function validTarget(action: string, t: unknown): boolean {
  if (!employeeLeadRecord(t) || !employeeLeadUuid(t.leadId) || !employeeLeadUuid(t.buyerCompanyId) ||
      !employeeLeadUuid(t.icpId) || !employeeLeadUuid(t.engagementId) || !employeeLeadVersion(t.engagementVersion)) {
    return false;
  }
  if (action === 'detail' || action === 'legacy-handoff') return employeeLeadKeys(t, TARGET_KEYS);
  const keys = action === 'avatar' ? [...VERIFY_KEYS, 'avatarVersion'] : action === 'verify' ? VERIFY_KEYS : DELIVERY_KEYS;
  if (!employeeLeadKeys(t, keys) ||
      !employeeLeadUuid(t.deliveryId) || !employeeLeadUuid(t.qualifiedLeadId) ||
      !employeeLeadUuid(t.qualificationEventId) || !employeeLeadHex(t.contactSetDigest) ||
      (t.contactRevision !== null && !employeeLeadVersion(t.contactRevision))) return false;
  if (action === 'avatar' && !employeeLeadUuid(t.avatarVersion)) return false;
  if (action === 'verify' || action === 'avatar') {
    return employeeLeadUuid(t.contactId) && employeeLeadUuid(t.contactPointId) &&
      t.contactSetDigest === employeeLeadDigest([t.contactId]);
  }
  return action === 'candidates' || action === 'avatars' || t.contactSetDigest === employeeLeadDigest([]);
}

function validClaim(c: unknown, iat: number): c is EmployeeLeadClaim {
  if (!employeeLeadRecord(c) || c.v !== 1 || c.actorKind !== 'employee' ||
      !employeeLeadKeys(c, c.action === 'query' ? CLAIM_KEYS : [...CLAIM_KEYS, 'target']) ||
      !employeeLeadUuid(c.membershipId) || !employeeLeadUuid(c.sessionRef) || !employeeLeadHex(c.authorityRef) ||
      !employeeLeadUuid(c.requestId) || c.issuedAt !== iat || !employeeLeadHex(c.requestDigest) ||
      typeof c.action !== 'string' || c.fieldProfile !== c.action) return false;
  if (c.purpose === 'employee.customer') {
    if (!employeeLeadUuid(c.enterpriseId) || !['query', 'detail', 'delivery', 'candidates', 'avatars', 'avatar'].includes(c.action)) return false;
  } else if (c.purpose === 'legacy.assigned-avatar') {
    if ((c.enterpriseId !== null && !employeeLeadUuid(c.enterpriseId)) ||
        !['avatars', 'avatar'].includes(c.action)) return false;
  } else if (c.purpose !== 'legacy.assigned-draft' ||
      (c.enterpriseId !== null && !employeeLeadUuid(c.enterpriseId)) ||
      !['legacy-handoff', 'company-check', 'candidates', 'verify'].includes(c.action)) return false;
  return c.action === 'query' || validTarget(c.action, c.target);
}

/** Called only after jose has validated the signature, issuer and audience. */
export function parseEmployeeLeadToken(
  payload: Fields, header: Fields, audience: string, workspaceClaim: string, rolesClaim: string,
): EmployeeLeadRead {
  const { iat, exp, employeeLeadRead: claim } = payload;
  const roles = payload[rolesClaim];
  const now = Math.floor(Date.now() / 1000);
  if (!employeeLeadKeys(header, ['alg', 'typ', 'kid']) || header.alg !== 'RS256' || header.typ !== EMPLOYEE_LEAD_TYPE ||
      typeof header.kid !== 'string' || !header.kid.trim() || header.kid !== header.kid.trim() || header.kid.length > 256 ||
      !employeeLeadKeys(payload, ['iss', 'aud', 'sub', workspaceClaim, rolesClaim, 'jti', 'iat', 'exp', 'employeeLeadRead']) ||
      payload.aud !== audience || !employeeLeadUuid(payload.sub) || !employeeLeadUuid(payload[workspaceClaim]) ||
      !employeeLeadUuid(payload.jti) || !Array.isArray(roles) || roles.length !== 1 || roles[0] !== EMPLOYEE_LEAD_ROLE ||
      !employeeLeadVersion(iat) || !employeeLeadVersion(exp) || !Number.isSafeInteger(now) ||
      iat > now || exp <= now || exp <= iat || exp - iat > 15 ||
      !validClaim(claim, iat) || claim.sessionRef === payload.jti) {
    throw new Error('invalid employee lead identity');
  }
  if (claim.target) Object.freeze(claim.target);
  return Object.freeze({ claim: Object.freeze(claim), exp });
}

const queryKeys = new Set(['q', 'icpId', 'status', 'queue', 'limit', 'afterLeadId', 'orderVersion']);
function readQuery(raw: string): EmployeeLeadQuery {
  // Express's parsed map can hide repeated or nested parameters. Validate the original query first.
  try { decodeURIComponent(raw); } catch { employeeLeadError('VALIDATION_ERROR'); }
  const params = new URLSearchParams(raw);
  if (params.size > queryKeys.size || raw.startsWith('?') || raw.split('&').length !== params.size) {
    employeeLeadError('VALIDATION_ERROR');
  }
  for (const key of params.keys()) {
    if (!queryKeys.has(key) || params.getAll(key).length !== 1) employeeLeadError('VALIDATION_ERROR');
  }
  const { q, icpId, status, queue, limit, afterLeadId, orderVersion } = Object.fromEntries(params);
  if (!/^(?:[1-9][0-9]?|100)$/u.test(limit ?? '') ||
      (q !== undefined && (!q || q.trim() !== q || q.length > 100 || /@|:\/\/|[\p{Cc}]/u.test(q) ||
        (/^[+\d().\s-]+$/u.test(q) && q.replace(/\D/g, '').length >= 7))) ||
      (icpId !== undefined && !employeeLeadUuid(icpId)) ||
      (status !== undefined && !EMPLOYEE_LEAD_STATUSES.some(s => s === status)) ||
      (queue !== undefined && !EMPLOYEE_LEAD_QUEUES.some(s => s === queue)) ||
      ((afterLeadId !== undefined || orderVersion !== undefined) &&
        (!employeeLeadUuid(afterLeadId) || !employeeLeadHex(orderVersion)))) {
    employeeLeadError('VALIDATION_ERROR');
  }
  return Object.freeze({ ...Object.fromEntries(params), limit: Number(limit) }) as EmployeeLeadQuery;
}

export function employeeLeadRequestDigest(action: EmployeeLeadAction, path: string, query?: EmployeeLeadQuery): string {
  return employeeLeadDigest([1, action, 'GET', path, query?.q ?? null, query?.icpId ?? null, query?.status ?? null,
    query?.queue ?? null, query?.limit ?? null, query?.afterLeadId ?? null, query?.orderVersion ?? null]);
}

/** Metadata, signed action, exact URL and normalized filters must all describe the same GET. */
export function bindEmployeeLeadRequest(
  read: EmployeeLeadRead, route: Route, req: Pick<Request, 'originalUrl' | 'url' | 'headers' | 'body' | 'method'>,
): EmployeeLeadRead {
  const { claim } = read;
  assertEmployeeLeadDeadline(read.exp);
  if (!Object.hasOwn(operations, route) || !operations[route].some(action => action === claim.action) ||
      req.method !== 'GET') employeeLeadError('TOKEN_SCOPE_INVALID');
  const raw = req.originalUrl || req.url;
  if (!raw || raw.includes('#') || req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
      req.body !== undefined) employeeLeadError('VALIDATION_ERROR');
  const split = raw.indexOf('?');
  const path = split < 0 ? raw : raw.slice(0, split);
  const expected = '/api/v1/employee-leads' + (route === 'list' ? '' : '/' + claim.target?.leadId + '/' + route);
  if (path !== expected) employeeLeadError('TOKEN_SCOPE_INVALID');
  if (claim.action !== 'query' && split !== -1) employeeLeadError('VALIDATION_ERROR');
  const query = claim.action === 'query' ? readQuery(split < 0 ? '' : raw.slice(split + 1)) : undefined;
  if (claim.requestDigest !== employeeLeadRequestDigest(claim.action, path, query)) {
    employeeLeadError('TOKEN_SCOPE_INVALID');
  }
  return Object.freeze({ claim, exp: read.exp, ...(query && { query }) });
}
