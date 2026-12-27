import { ForbiddenException, SetMetadata, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import {
  employeeLeadHex, employeeLeadKeys, employeeLeadRecord, employeeLeadUuid, employeeLeadVersion,
} from './employee-lead-read';

export const DISCOVERY_PROTECTION_ROLE = 'saas-discovery-protector';
export const DISCOVERY_PROTECTION_SCOPE = 'acquisition:employee-protection';
export const DISCOVERY_PROTECTION_TYPE = 'employee-discovery-protection+jwt';
export const DISCOVERY_PROTECTION_ROUTE = Symbol('discovery-protection');

const ids = [
  'pauseRequestId', 'membershipId', 'requestedBy', 'confirmationAttemptId', 'employeeEvidenceRef',
  'confirmationId', 'planId', 'icpId', 'taskId', 'taskRunId', 'attemptId', 'runId',
] as const;
type Action = 'register' | 'status';
export const DiscoveryProtectionRoute = (action: Action) => SetMetadata(DISCOVERY_PROTECTION_ROUTE, action);

export type DiscoveryProtectionClaim = Readonly<Record<typeof ids[number], string> & {
  v: 1;
  action: Action;
  pauseOrdinal: number;
  requestSha256: string;
}>;
export type DiscoveryProtection = Readonly<{ claim: DiscoveryProtectionClaim; exp: number }>;

function validClaim(value: unknown): value is DiscoveryProtectionClaim {
  return employeeLeadRecord(value) &&
    employeeLeadKeys(value, ['v', 'action', 'pauseOrdinal', 'requestSha256', ...ids]) &&
    value.v === 1 && (value.action === 'register' || value.action === 'status') &&
    employeeLeadVersion(value.pauseOrdinal) && value.pauseOrdinal <= 1000 &&
    employeeLeadHex(value.requestSha256) && ids.every(key => employeeLeadUuid(value[key]));
}

// Called only after jose verifies the signature, issuer and audience. Do not
// inherit the generic verifier's clock tolerance or accept extra principals.
export function parseDiscoveryProtectionToken(
  payload: Record<string, unknown>, header: Record<string, unknown>,
  audience: string, workspaceClaim: string, rolesClaim: string,
): DiscoveryProtection {
  const { iat, exp, discoveryProtection: claim } = payload;
  const roles = payload[rolesClaim];
  const now = Math.floor(Date.now() / 1000);
  if (!employeeLeadKeys(header, ['alg', 'typ', 'kid']) || header.alg !== 'RS256' ||
      header.typ !== DISCOVERY_PROTECTION_TYPE || typeof header.kid !== 'string' ||
      !header.kid || header.kid !== header.kid.trim() || header.kid.length > 256 ||
      !employeeLeadKeys(payload, ['iss', 'aud', 'sub', workspaceClaim, rolesClaim, 'jti', 'iat', 'exp', 'discoveryProtection']) ||
      payload.aud !== audience || payload.sub !== DISCOVERY_PROTECTION_ROLE ||
      !employeeLeadUuid(payload[workspaceClaim]) || !employeeLeadUuid(payload.jti) ||
      !Array.isArray(roles) || roles.length !== 1 || roles[0] !== DISCOVERY_PROTECTION_ROLE ||
      !employeeLeadVersion(iat) || !employeeLeadVersion(exp) || iat > now || exp <= now ||
      exp <= iat || exp - iat > 15 || !validClaim(claim)) {
    throw new Error('invalid discovery protection identity');
  }
  return Object.freeze({ claim: Object.freeze(claim), exp });
}

export function assertDiscoveryProtectionDeadline(exp: number): void {
  if (!employeeLeadVersion(exp) || Date.now() >= exp * 1000) {
    throw new UnauthorizedException({ error: { code: 'TOKEN_INVALID', message: 'token is not current' } });
  }
}

// The signed claim is the only input. An empty JSON POST can be parsed as {}
// by Express, so check both the payload framing and the parsed body.
export function bindDiscoveryProtectionRequest(
  protection: DiscoveryProtection, action: Action,
  req: Pick<Request, 'originalUrl' | 'url' | 'headers' | 'body' | 'method'>,
) {
  assertDiscoveryProtectionDeadline(protection.exp);
  const { claim } = protection;
  const emptyBody = req.body === undefined || (employeeLeadRecord(req.body) && !Object.keys(req.body).length);
  if (claim.action !== action || req.method !== (action === 'register' ? 'POST' : 'GET') ||
      (req.originalUrl || req.url) !== '/api/v1/discovery-runs/' + claim.runId + '/employee-protection' ||
      req.headers['transfer-encoding'] !== undefined || req.headers.range !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || !emptyBody) {
    throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token cannot access this request' } });
  }
  return protection;
}
