import type { AuthorizationScope } from './scopes';
import type { DiscoveryV3TaskClaim } from './discovery-v3-admission-contract';

/** Resolved from the external platform's token on every authenticated request. */
export interface RequestContext {
  userId: string;
  tokenId?: string;
  workspaceId: string;
  roles: string[];
  scopes?: readonly AuthorizationScope[];
  outreachOutcomeService?: true;
  imageContactReview?: import('./image-contact-review').AssignedImageReview;
  discoveryV3Task?: DiscoveryV3TaskClaim;
  discoveryProtection?: import('./discovery-protection').DiscoveryProtection;
  employeeLeadRead?: import('./employee-lead-read').EmployeeLeadRead;
  employeeResourceRead?: import('./employee-resource-read').EmployeeResourceRead;
}
