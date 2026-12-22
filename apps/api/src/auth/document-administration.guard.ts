import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { isUUID } from 'class-validator';
import { isDeepStrictEqual } from 'node:util';
import { candidateWorkspaceAllowed } from '../runtime/development-candidate';
import { boundedJwksFetch } from './jwks-token-verifier';
import { normalizeSubjectClaim, normalizeWorkspaceClaim } from './token-claims';
import { authVerificationUnavailable } from './token-verifier';
import type { RequestContext } from './request-context';

// A separate verification key set. Tenant roles cannot be mapped to either of these scopes.
@Injectable()
export class DocumentAdministrationGuard implements CanActivate {
  private keys?: ReturnType<typeof createRemoteJWKSet>;

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string }; method: string; body?: unknown;
      query: Record<string, unknown>; requestContext?: RequestContext & { documentDeadline: number };
    }>();
    const uri = process.env.ADMIN_DOCUMENT_JWKS_URI;
    let address: URL;
    try {
      address = new URL(uri ?? '');
      const tenant = process.env.AUTH_JWKS_URI;
      if (address.username || address.password || address.search || address.hash ||
          (tenant && new URL(tenant).origin + new URL(tenant).pathname === address.origin + address.pathname) ||
          (address.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' &&
            address.protocol === 'http:' && address.hostname === '127.0.0.1'))) {
        throw authVerificationUnavailable();
      }
    } catch {
      throw authVerificationUnavailable();
    }
    const bearer = req.headers.authorization;
    if (!bearer?.startsWith('Bearer ') || bearer.length > 8192) throw new UnauthorizedException();
    this.keys ??= createRemoteJWKSet(address, { [customFetch]: boundedJwksFetch });
    try {
      const { payload } = await jwtVerify(bearer.slice(7), this.keys, {
        algorithms: ['RS256'], typ: 'gain-admin-documents+jwt', issuer: 'gain-admin',
        audience: 'gain-engine-documents', requiredClaims: ['exp', 'iat', 'sub', 'jti'], maxTokenAge: 30,
      });
      const workspaceId = normalizeWorkspaceClaim(payload.workspace);
      const write = req.method === 'POST';
      const scope = write ? 'document-limits:apply' : 'document-limits:read';
      if ((!write && req.method !== 'GET') || !candidateWorkspaceAllowed(workspaceId) ||
          typeof payload.jti !== 'string' || !isUUID(payload.jti) || payload.scope !== scope ||
          !payload.exp || !payload.iat || payload.exp - payload.iat > 30 ||
          !isDeepStrictEqual(payload.input, write ? req.body : { ...req.query })) {
        throw new UnauthorizedException();
      }
      req.requestContext = { workspaceId, userId: normalizeSubjectClaim(payload.sub), tokenId: payload.jti,
        roles: ['document-administration'], scopes: [scope], documentDeadline: payload.exp * 1000 };
      return true;
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new UnauthorizedException({ error: { code: 'TOKEN_INVALID', message: 'invalid management identity' } });
    }
  }
}
