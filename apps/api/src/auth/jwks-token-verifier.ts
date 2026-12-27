import { COMMUNICATION_ROLE } from './communication-identity';
import { parseAssignedImageReview } from './image-contact-review';
import { EMPLOYEE_LEAD_ROLE, EMPLOYEE_LEAD_TYPE, parseEmployeeLeadToken } from './employee-lead-read';
import { EMPLOYEE_RESOURCE_ROLE, EMPLOYEE_RESOURCE_TYPE, parseEmployeeResourceToken } from './employee-resource-read';
import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, customFetch, jwtVerify, JWTPayload } from 'jose';
import { authVerificationUnavailable, TokenVerifier } from './token-verifier';
import { DISCOVERY_V3_JWT_CLAIM, parseDiscoveryV3TaskClaim } from './discovery-v3-admission-contract';
import { RequestContext } from './request-context';
import { isOutreachOutcomeServiceToken, OUTREACH_OUTCOME_ROLE } from './outreach-outcome-identity';
import { DISCOVERY_RECONCILER_ROLE, isDiscoveryReconcilerToken } from './discovery-reconciler-identity';
import { DISCOVERY_PROTECTION_ROLE, DISCOVERY_PROTECTION_TYPE, parseDiscoveryProtectionToken } from './discovery-protection';
import { DNC_READER_ROLE, normalizeTokenRoles } from './scopes';
import {
  normalizeSubjectClaim,
  normalizeWorkspaceClaim,
  resolveClockToleranceSeconds,
  resolveTokenClaimName,
} from './token-claims';

export interface JwksTokenVerifierConfiguration {
  jwks: URL;
  issuer: string;
  audience: string;
  clockSkewS: number;
  workspaceClaim: string;
  rolesClaim: string;
}

/**
 * Validates every configuration value consumed by the verifier without
 * dispatching a JWKS request. Runtime admission reuses this exact boundary so
 * readiness cannot claim auth is healthy while AuthModule installs deny-all.
 */
export function validateJwksTokenVerifierConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): JwksTokenVerifierConfiguration {
  const jwksUri = env.AUTH_JWKS_URI;
  const issuer = env.AUTH_ISSUER;
  const audience = env.AUTH_AUDIENCE;
  if (
    !jwksUri ||
    !issuer ||
    !audience ||
    jwksUri !== jwksUri.trim() ||
    issuer !== issuer.trim() ||
    audience !== audience.trim() ||
    audience.length > 256
  ) {
    throw new Error(
      'JwksTokenVerifier requires canonical AUTH_JWKS_URI, AUTH_ISSUER, and AUTH_AUDIENCE',
    );
  }
  const workspaceClaim = resolveTokenClaimName(
    env.AUTH_WORKSPACE_CLAIM,
    'workspace_id',
  );
  const rolesClaim = resolveTokenClaimName(env.AUTH_ROLES_CLAIM, 'roles');
  if (workspaceClaim === rolesClaim) {
    throw new Error('token claim names must be distinct');
  }
  return Object.freeze({
    jwks: new URL(jwksUri),
    issuer,
    audience,
    clockSkewS: resolveClockToleranceSeconds(env.AUTH_CLOCK_SKEW_S),
    workspaceClaim,
    rolesClaim,
  });
}

/**
 * Managed runtime 鉴权：校验外部 SaaS 平台签发的 JWT（PRD 12.2）。
 * 用 JWKS 公钥端点验签（支持 kid 轮换），强制校验 iss/aud/exp/nbf。
 * 身份仍归 SaaS 平台——我方只校验、不签发、不刷新。
 *
 * 配置（.env）：
 *   AUTH_JWKS_URI      SaaS 平台的 JWKS 端点（必填，启用本验证器的开关）
 *   AUTH_ISSUER        期望 iss（必填）
 *   AUTH_AUDIENCE      期望 aud（必填）
 *   AUTH_CLOCK_SKEW_S  允许时钟偏移秒（默认 60）
 *   AUTH_WORKSPACE_CLAIM  workspace 所在 claim 名（默认 'workspace_id'）
 *   AUTH_ROLES_CLAIM      roles 所在 claim 名（默认 'roles'）
 *
 * ⚠️ 上线前必须与 SaaS 平台**书面确认** claim 名与命名空间、一人多 workspace 的传法。
 */
const JWKS_FETCH_TIMEOUT_MS = 2_000;
const JWKS_MAX_BYTES = 64 * 1024;

/**
 * 有界 JWKS 拉取：2 秒超时 + 64 KiB 上限。
 * createRemoteJWKSet 的默认 fetch 没有超时与大小限制；未知 kid 触发拉取时，
 * 外部端点变慢/返回超大文档会把每个认证请求挂住。
 */
export async function boundedJwksFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  try {
    const response = await fetch(input, {
      ...init,
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (response.status !== 200 || declared > JWKS_MAX_BYTES) {
      await response.body?.cancel();
      throw authVerificationUnavailable();
    }
    if (!response.body) return response;

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > JWKS_MAX_BYTES) {
          await reader.cancel();
          throw authVerificationUnavailable();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return new Response(Buffer.concat(chunks, size), { headers: response.headers });
  } catch {
    throw authVerificationUnavailable();
  }
}

@Injectable()
export class JwksTokenVerifier extends TokenVerifier {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly clockSkewS: number;
  private readonly wsClaim: string;
  private readonly rolesClaim: string;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    super();
    const configuration = validateJwksTokenVerifierConfiguration(env);
    this.issuer = configuration.issuer;
    this.audience = configuration.audience;
    this.jwks = createRemoteJWKSet(configuration.jwks, {
      [customFetch]: boundedJwksFetch,
    }); // 内部按 kid 缓存/轮换；拉取走有界 fetch
    this.clockSkewS = configuration.clockSkewS;
    this.wsClaim = configuration.workspaceClaim;
    this.rolesClaim = configuration.rolesClaim;
  }

  async verify(token: string): Promise<RequestContext> {
    let payload: JWTPayload;
    let signingAlgorithm: string | undefined;
    let protectedHeader: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        clockTolerance: this.clockSkewS, // exp/nbf 容忍
      });
      payload = verified.payload;
      protectedHeader = verified.protectedHeader;
      signingAlgorithm = verified.protectedHeader.alg;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new UnauthorizedException({
        error: { code: 'TOKEN_INVALID', message: 'token verification failed' },
      });
    }

    try {
      const userId = normalizeSubjectClaim(payload.sub);
      const workspaceId = normalizeWorkspaceClaim(payload[this.wsClaim]);
      const roles = normalizeTokenRoles(payload[this.rolesClaim]);
      const tokenId = typeof payload.jti === 'string' && /^[0-9a-f-]{36}$/iu.test(payload.jti) ? payload.jti : undefined;
      // A partial or mixed employee credential must not fall through to generic roles.
      if (userId === DISCOVERY_PROTECTION_ROLE || roles.includes(DISCOVERY_PROTECTION_ROLE) ||
          payload.discoveryProtection !== undefined || protectedHeader.typ === DISCOVERY_PROTECTION_TYPE) {
        const discoveryProtection = parseDiscoveryProtectionToken(
          payload, protectedHeader, this.audience, this.wsClaim, this.rolesClaim,
        );
        return { userId, workspaceId, roles, tokenId, discoveryProtection };
      }
      if (roles.includes(EMPLOYEE_RESOURCE_ROLE) || payload.employeeResourceRead !== undefined ||
          protectedHeader.typ === EMPLOYEE_RESOURCE_TYPE) {
        const employeeResourceRead = parseEmployeeResourceToken(
          payload, protectedHeader, this.audience, this.wsClaim, this.rolesClaim,
        );
        return { userId, workspaceId, roles, tokenId, employeeResourceRead };
      }
      if (roles.includes(EMPLOYEE_LEAD_ROLE) || payload.employeeLeadRead !== undefined ||
          protectedHeader.typ === EMPLOYEE_LEAD_TYPE) {
        const employeeLeadRead = parseEmployeeLeadToken(
          payload, protectedHeader, this.audience, this.wsClaim, this.rolesClaim,
        );
        return { userId, workspaceId, roles, tokenId, employeeLeadRead };
      }
      const claim = payload[DISCOVERY_V3_JWT_CLAIM];
      if (roles.includes(COMMUNICATION_ROLE) || payload.service_kind === 'communication') {
        const { iat, exp } = payload;
        const now = Math.floor(Date.now() / 1000);
        if (signingAlgorithm !== 'RS256' || roles.length !== 1 || roles[0] !== COMMUNICATION_ROLE ||
            payload.service_kind !== 'communication' || payload.imageContactReview !== undefined ||
            claim !== undefined || !tokenId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(userId) ||
            typeof iat !== 'number' || typeof exp !== 'number' ||
            !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
            iat > now + this.clockSkewS || exp <= now || exp <= iat || exp - iat > 60) {
          throw new Error('invalid communication identity');
        }
        return { userId, workspaceId, roles, tokenId };
      }
      if (payload.imageContactReview !== undefined) {
        const { iat, exp } = payload;
        const now = Math.floor(Date.now() / 1000);
        if (signingAlgorithm !== 'RS256' || roles.length !== 1 || roles[0] !== 'saas-member' ||
            claim !== undefined || payload.service_kind !== undefined ||
            typeof iat !== 'number' || typeof exp !== 'number' ||
            !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
            iat > now + this.clockSkewS || exp <= now || exp <= iat || exp - iat > 60) {
          throw new Error('invalid image review identity');
        }
        return { userId, workspaceId, roles, tokenId, imageContactReview: parseAssignedImageReview(payload.imageContactReview, userId) };
      }
      if (roles.includes(DNC_READER_ROLE) || payload.service_kind === 'outreach_send') {
        const { iat, exp } = payload;
        if (roles.length !== 1 || roles[0] !== DNC_READER_ROLE || payload.service_kind !== 'outreach_send' ||
            signingAlgorithm !== 'RS256' || claim !== undefined ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId) ||
            typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) ||
            !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 60 ||
            iat > Math.floor(Date.now() / 1000) + this.clockSkewS) {
          throw new Error('invalid outreach reader identity');
        }
        return { userId, workspaceId, roles };
      }
      if (userId === DISCOVERY_RECONCILER_ROLE || roles.includes(DISCOVERY_RECONCILER_ROLE)) {
        if (roles.length !== 1 || roles[0] !== DISCOVERY_RECONCILER_ROLE || claim !== undefined ||
            !isDiscoveryReconcilerToken(payload, signingAlgorithm, this.clockSkewS)) {
          throw new Error('invalid discovery reconciler service identity');
        }
        return { userId, workspaceId, roles };
      }
      if (roles.includes(OUTREACH_OUTCOME_ROLE)) {
        if (roles.length !== 1 || claim !== undefined ||
            !isOutreachOutcomeServiceToken(payload, this.clockSkewS)) {
          throw new Error('invalid outreach outcome service identity');
        }
        return { userId, workspaceId, roles, outreachOutcomeService: true };
      }
      if (claim === undefined) return { userId, workspaceId, roles, tokenId };
      const binding = parseDiscoveryV3TaskClaim(claim);
      const now = Math.floor(Date.now() / 1000);
      if (signingAlgorithm !== 'RS256' || roles.length !== 1 ||
          !binding.admissionMode ||
          (roles[0] !== 'saas-admin' && roles[0] !== 'saas-member') ||
          typeof payload.iat !== 'number' || typeof payload.exp !== 'number' ||
          !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
          payload.iat > now + this.clockSkewS || payload.exp <= now ||
          payload.exp <= payload.iat || payload.exp - payload.iat > 60 ||
          (binding.confirmationId && binding.dispatchNotAfter &&
            payload.exp * 1000 > Date.parse(binding.dispatchNotAfter)) ||
          binding.workspaceId !== workspaceId) {
        throw new Error('invalid discovery task claim');
      }
      return { userId, workspaceId, roles, discoveryV3Task: binding };
    } catch {
      throw new UnauthorizedException({
        error: {
          code: 'TOKEN_INVALID',
          message: 'token identity or roles claims are invalid',
        },
      });
    }
  }
}
