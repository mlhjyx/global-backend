import { COMMUNICATION_ROLE, COMMUNICATION_ROUTE, communicationIsolated } from './communication-identity';
import { IMAGE_CONTACT_REVIEW_ROUTE } from './image-contact-review';
import { EMPLOYEE_LEAD_ROLE, EMPLOYEE_LEAD_ROUTE, bindEmployeeLeadRequest } from './employee-lead-read';
import { EMPLOYEE_RESOURCE_ROLE, EMPLOYEE_RESOURCE_ROUTE, bindEmployeeResourceRequest } from './employee-resource-read';
import { candidateWorkspaceAllowed } from '../runtime/development-candidate';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { TokenVerifier } from './token-verifier';
import { OUTREACH_OUTCOME_SCOPE } from './outreach-outcome-identity';
import { DISCOVERY_ADMISSION_READ_SCOPE, DISCOVERY_RECONCILER_ROLE } from './discovery-reconciler-identity';
import { DISCOVERY_PROTECTION_ROLE, DISCOVERY_PROTECTION_ROUTE, bindDiscoveryProtectionRequest } from './discovery-protection';
import { REQUIRED_SCOPES_METADATA } from './require-scopes.decorator';
import { DISCOVERY_TASK_CLAIM_ROUTE } from './discovery-task-claim.decorator';
import {
  DNC_READER_ROLE, DNC_READ_SCOPE, ROLES_TO_SCOPES_POLICY,
  type RolesToScopesPolicy,
} from './scopes';

const MAX_BEARER_TOKEN_BYTES = 16_384;

/** Validates the bearer token and attaches the resolved RequestContext. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly verifier: TokenVerifier,
    @Inject(ROLES_TO_SCOPES_POLICY)
    private readonly rolesToScopes: RolesToScopesPolicy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const employeeRoute = Reflect.getMetadata(EMPLOYEE_LEAD_ROUTE, context.getHandler());
    const resourceRoute = Reflect.getMetadata(EMPLOYEE_RESOURCE_ROUTE, context.getHandler());
    const protectionRoute = Reflect.getMetadata(DISCOVERY_PROTECTION_ROUTE, context.getHandler());
    if (employeeRoute !== undefined || resourceRoute !== undefined || protectionRoute !== undefined) {
      context.switchToHttp().getResponse()?.setHeader?.('Cache-Control', 'private, no-store');
    }
    const header: string | undefined = req.headers['authorization'];
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException({
        error: { code: 'TOKEN_MISSING', message: 'missing bearer token' },
      });
    }
    const token = header.slice('Bearer '.length);
    if (
      token.length === 0 ||
      Buffer.byteLength(token, 'utf8') > MAX_BEARER_TOKEN_BYTES
    ) {
      throw new UnauthorizedException({
        error: { code: 'TOKEN_INVALID', message: 'invalid bearer token' },
      });
    }
    const verified = await this.verifier.verify(token);
    const protector = verified.roles.includes(DISCOVERY_PROTECTION_ROLE);
    let discoveryProtection;
    if (protectionRoute !== undefined || protector || verified.discoveryProtection || verified.userId === DISCOVERY_PROTECTION_ROLE) {
      if (!protector || verified.roles.length !== 1 || verified.userId !== DISCOVERY_PROTECTION_ROLE ||
          !verified.discoveryProtection || protectionRoute === undefined) {
        throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token cannot access this route' } });
      }
      discoveryProtection = bindDiscoveryProtectionRequest(verified.discoveryProtection, protectionRoute, req);
    }
    const resourceRole = verified.roles.includes(EMPLOYEE_RESOURCE_ROLE);
    let employeeResourceRead;
    if (resourceRoute !== undefined || resourceRole || verified.employeeResourceRead) {
      if (!resourceRole || verified.roles.length !== 1 || !verified.employeeResourceRead ||
          resourceRoute === undefined || verified.employeeLeadRead || employeeRoute !== undefined) {
        throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token cannot access this route' } });
      }
      employeeResourceRead = bindEmployeeResourceRequest(verified.employeeResourceRead, resourceRoute, req);
    }
    const employeeRole = verified.roles.includes(EMPLOYEE_LEAD_ROLE);
    let employeeLeadRead;
    if (employeeRoute !== undefined || employeeRole || verified.employeeLeadRead) {
      if (!employeeRole || verified.roles.length !== 1 || !verified.employeeLeadRead ||
          employeeRoute === undefined || req.method !== 'GET') {
        throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token cannot access this route' } });
      }
      employeeLeadRead = bindEmployeeLeadRequest(verified.employeeLeadRead, employeeRoute, req);
    }
    const communication = verified.roles.includes(COMMUNICATION_ROLE);
    const protectedRoute = Reflect.getMetadata(COMMUNICATION_ROUTE, context.getHandler()) === true;
    if (communication !== protectedRoute ||
        (communication && (req.method !== 'POST' || verified.roles.length !== 1 || !communicationIsolated()))) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token cannot access this route' } });
    }
    if (verified.roles.includes(DNC_READER_ROLE) && (req.method !== 'POST' ||
        !Reflect.getMetadata(REQUIRED_SCOPES_METADATA, context.getHandler())?.includes(DNC_READ_SCOPE))) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token is scoped to DNC checks' } });
    }
    if (verified.imageContactReview &&
        (req.method !== 'POST' || Reflect.getMetadata(IMAGE_CONTACT_REVIEW_ROUTE, context.getHandler()) !== true)) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token is scoped to image contact review' } });
    }
    if (verified.discoveryV3Task &&
        (req.method !== 'POST' || Reflect.getMetadata(DISCOVERY_TASK_CLAIM_ROUTE, context.getHandler()) !== true)) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token is scoped to discovery execution' } });
    }
    if (verified.outreachOutcomeService &&
        (req.method !== 'POST' ||
          !Reflect.getMetadata(REQUIRED_SCOPES_METADATA, context.getHandler())?.includes(OUTREACH_OUTCOME_SCOPE))) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token is scoped to outreach outcome intake' } });
    }
    if (verified.roles.includes(DISCOVERY_RECONCILER_ROLE) &&
        (req.method !== 'GET' ||
          !Reflect.getMetadata(REQUIRED_SCOPES_METADATA, context.getHandler())?.includes(DISCOVERY_ADMISSION_READ_SCOPE))) {
      throw new ForbiddenException({ error: { code: 'TOKEN_SCOPE_INVALID', message: 'token is scoped to discovery admission lookup' } });
    }
    if (!candidateWorkspaceAllowed(verified.workspaceId)) {
      throw new ForbiddenException({ error: { code: 'WORKSPACE_NOT_ADMITTED', message: 'workspace is not admitted by this runtime' } });
    }
    const roles = Object.freeze([...verified.roles]);
    req.requestContext = Object.freeze({
      userId: verified.userId,
      tokenId: verified.tokenId,
      workspaceId: verified.workspaceId,
      roles,
      scopes: this.rolesToScopes.resolve(roles),
      ...(verified.outreachOutcomeService ? { outreachOutcomeService: true } : {}),
      ...(verified.imageContactReview ? { imageContactReview: verified.imageContactReview } : {}),
      ...(verified.discoveryV3Task ? { discoveryV3Task: verified.discoveryV3Task } : {}),
      ...(discoveryProtection ? { discoveryProtection } : {}),
      ...(employeeLeadRead ? { employeeLeadRead } : {}),
      ...(employeeResourceRead ? { employeeResourceRead } : {}),
    });
    return true;
  }
}
