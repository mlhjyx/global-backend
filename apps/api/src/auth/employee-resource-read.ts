import { HttpException, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import {
  employeeLeadDigest, employeeLeadHex, employeeLeadKeys, employeeLeadRecord,
  employeeLeadUuid, employeeLeadVersion,
} from './employee-lead-read';
import type { EmployeeDocumentEvidenceQuery } from '../employee-resources/document-evidence';

export const EMPLOYEE_RESOURCE_ROLE = 'saas-resource-reader';
export const EMPLOYEE_RESOURCE_SCOPE = 'resource:scoped:read';
export const EMPLOYEE_RESOURCE_TYPE = 'employee-resource-read+jwt';
export const EMPLOYEE_RESOURCE_ROUTE = Symbol('employee-resource-read');
export const resourceActions = Object.freeze({
  'run-summary': 'run.result',
  document: 'document.read',
  content: 'document.download',
  page: 'document.download',
  evidence: 'document.ai',
} as const);
export type ResourceRoute = keyof typeof resourceActions;
export type ResourceAction = (typeof resourceActions)[ResourceRoute];
export type DocumentPurpose = 'email' | 'whatsapp' | 'social' | 'site';
export interface ResourceClaim {
  v: 1;
  actorKind: 'employee';
  enterpriseId: string;
  membershipId: string;
  sessionRef: string;
  grantId: string;
  authorityRef: string;
  scopeVersion: string;
  action: ResourceAction;
  purpose: 'run' | DocumentPurpose;
  requestId: string;
  requestDigest: string;
  issuedAt: number;
}
export interface EmployeeResourceRead {
  claim: ResourceClaim;
  exp: number;
  query?: EmployeeDocumentEvidenceQuery;
  page?: number;
}
export const EmployeeResourceRoute = (route: ResourceRoute) => SetMetadata(EMPLOYEE_RESOURCE_ROUTE, route);

const codes = {
  TOKEN_INVALID: 401, TOKEN_SCOPE_INVALID: 403, VALIDATION_ERROR: 400,
  EMPLOYEE_RESOURCE_DENIED: 403, EMPLOYEE_RESOURCE_NOT_FOUND: 404, RESOURCE_CHANGED: 409,
  EMPLOYEE_RESOURCE_MISMATCH: 502, EMPLOYEE_RESOURCE_UNAVAILABLE: 503,
} as const;
export function resourceError(code: keyof typeof codes): never {
  throw new HttpException({ error: { code, message: code } }, codes[code]);
}
export function assertResourceDeadline(read: EmployeeResourceRead, until?: number) {
  if (!Number.isSafeInteger(read.exp) || !(read.exp * 1000 > Date.now())) resourceError('TOKEN_INVALID');
  if (until !== undefined && !(until > Date.now())) resourceError('EMPLOYEE_RESOURCE_DENIED');
}
const fields = [
  'v', 'actorKind', 'enterpriseId', 'membershipId', 'sessionRef', 'grantId', 'authorityRef',
  'action', 'purpose', 'requestId', 'requestDigest', 'issuedAt', 'scopeVersion',
];
function claimValid(c: unknown, issued: number): c is ResourceClaim {
  if (!employeeLeadRecord(c) || !employeeLeadKeys(c, fields) || c.v !== 1 || c.actorKind !== 'employee' ||
      !employeeLeadUuid(c.enterpriseId) || !employeeLeadUuid(c.membershipId) ||
      !employeeLeadUuid(c.sessionRef) || !employeeLeadUuid(c.grantId) || !employeeLeadUuid(c.requestId) ||
      !employeeLeadHex(c.authorityRef) || !employeeLeadHex(c.scopeVersion) ||
      !employeeLeadHex(c.requestDigest) || c.issuedAt !== issued) return false;
  return c.action === 'run.result' ? c.purpose === 'run'
    : (c.action === 'document.read' || c.action === 'document.download' || c.action === 'document.ai') &&
        (c.purpose === 'email' || c.purpose === 'whatsapp' || c.purpose === 'social' || c.purpose === 'site');
}

// jose has verified the signer and issuer. The employee grant has a stricter
// deadline than a generic platform token and cannot support any second role.
export function parseEmployeeResourceToken(
  payload: Record<string, unknown>, header: Record<string, unknown>,
  audience: string, workspaceClaim: string, rolesClaim: string,
): EmployeeResourceRead {
  const { iat, exp, employeeResourceRead: claim } = payload;
  const roles = payload[rolesClaim];
  const now = Math.floor(Date.now() / 1000);
  if (!employeeLeadKeys(header, ['alg','kid','typ']) || header.alg !== 'RS256' ||
      header.typ !== EMPLOYEE_RESOURCE_TYPE || typeof header.kid !== 'string' ||
      !header.kid || header.kid.trim() !== header.kid || header.kid.length > 256 ||
      !employeeLeadKeys(payload, ['iss','aud','sub',workspaceClaim,rolesClaim,'jti','iat','exp','employeeResourceRead']) ||
      payload.aud !== audience || !employeeLeadUuid(payload.sub) || !employeeLeadUuid(payload[workspaceClaim]) ||
      !employeeLeadUuid(payload.jti) || !Array.isArray(roles) || roles.length !== 1 ||
      roles[0] !== EMPLOYEE_RESOURCE_ROLE || !employeeLeadVersion(iat) || !employeeLeadVersion(exp) ||
      iat > now || exp <= now || exp <= iat || exp - iat > 15 ||
      !claimValid(claim, iat) || claim.sessionRef === payload.jti) {
    throw new Error('invalid employee resource identity');
  }
  return Object.freeze({ claim: Object.freeze(claim), exp });
}

function evidenceQuery(body: unknown): EmployeeDocumentEvidenceQuery {
  if (employeeLeadRecord(body)) {
    if (employeeLeadKeys(body, ['search','limit']) && typeof body.search === 'string' &&
        body.search === body.search.trim() && body.search.length >= 2 && body.search.length <= 500 &&
        !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(body.search) && employeeLeadVersion(body.limit) && body.limit <= 50) {
      return { search: body.search, limit: body.limit };
    }
    if (employeeLeadKeys(body, ['claimId','claimVersion','evidenceId']) && employeeLeadUuid(body.claimId) &&
        employeeLeadUuid(body.evidenceId) && employeeLeadVersion(body.claimVersion) && body.claimVersion <= 2147483647) {
      return { claimId: body.claimId, claimVersion: body.claimVersion, evidenceId: body.evidenceId };
    }
  }
  return resourceError('VALIDATION_ERROR');
}

export function employeeResourceDigest(route: ResourceRoute, grantId: string, query?: EmployeeDocumentEvidenceQuery, page?: number) {
  const input = !query ? [] : 'search' in query ? [query.search, query.limit]
    : [query.claimId, query.claimVersion, query.evidenceId];
  return employeeLeadDigest([1, resourceActions[route], route === 'evidence' ? 'POST' : 'GET',
    '/api/v1/employee-resources/' + grantId + '/' + route + (page === undefined ? '' : '/' + page), ...input]);
}

export function bindEmployeeResourceRequest(
  read: EmployeeResourceRead, route: ResourceRoute,
  req: Pick<Request, 'method' | 'url' | 'originalUrl' | 'headers' | 'body'>,
): EmployeeResourceRead {
  assertResourceDeadline(read);
  const { claim } = read;
  const raw = req.originalUrl || req.url;
  const page = route === 'page' ? Number(raw?.split('/').at(-1)) : undefined;
  if (route === 'page' && (!employeeLeadVersion(page) || page > 10000)) resourceError('VALIDATION_ERROR');
  if (!Object.hasOwn(resourceActions, route) || resourceActions[route] !== claim.action ||
      raw !== '/api/v1/employee-resources/' + claim.grantId + '/' + route + (page === undefined ? '' : '/' + page) ||
      req.method !== (route === 'evidence' ? 'POST' : 'GET')) resourceError('TOKEN_SCOPE_INVALID');
  if (req.headers.range !== undefined || req.headers['transfer-encoding'] !== undefined ||
      (route !== 'evidence' && (req.body !== undefined ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')))) {
    resourceError('VALIDATION_ERROR');
  }
  const query = route === 'evidence' ? evidenceQuery(req.body) : undefined;
  if (claim.requestDigest !== employeeResourceDigest(route, claim.grantId, query, page)) resourceError('TOKEN_SCOPE_INVALID');
  return Object.freeze({ claim, exp: read.exp, page, ...(query && { query: Object.freeze(query) }) });
}
