import type { Lead } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { isLeadRowVisibleInDefaultView } from './lead-query-hygiene';

type PackageLead = Pick<Lead, 'workspaceId' | 'icpId' | 'queue' | 'status' | 'fitVerdict' | 'fitReasons'>;
export type PackageRecommendation = {
  readonly outreach_recommendation?: { readonly icp_id: string; readonly recommended: boolean };
};

// Only the existing background package reader needs this answer. It is a
// property of this exact row, never a grant to search, approve or send.
export function packageRecommendation(
  ctx: RequestContext, lead: PackageLead, undeliverable: boolean,
): PackageRecommendation {
  if (ctx.userId !== 'saas-event-consumer' || ctx.roles?.length !== 1 || ctx.roles[0] !== 'saas-event-consumer' ||
      ctx.workspaceId !== lead.workspaceId) return {};
  return {
    outreach_recommendation: {
      icp_id: lead.icpId,
      recommended: !undeliverable && lead.queue === 'recommended' &&
        ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status) && isLeadRowVisibleInDefaultView(lead),
    },
  };
}
