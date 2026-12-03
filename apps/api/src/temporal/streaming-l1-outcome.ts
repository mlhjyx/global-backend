import { isReboundCode } from '../discovery/streaming/registry-binding';
import type { StreamingL1EvidenceInsufficient } from '../discovery/streaming/streaming-progress';
import type { Prisma } from '@prisma/client';

export async function reconcileStreamingL1Jobs(
  tx: Prisma.TransactionClient,
  jobs: { workspaceId: string; runId: string },
  reportedStatus: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED',
  reportedFailed: number,
  nowDate: Date,
) {
  const interrupted = reportedStatus === 'CANCELLED';
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: null, stage: { in: ['queued', 'profiling', 'fitting', 'signals', 'contacts'] },
      lastErrorCode: 'L1_TIMEOUT' },
    data: { stage: 'skipped', finishedAt: nowDate },
  });
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: null, stage: { in: ['queued', 'profiling', 'fitting', 'signals', 'contacts'] } },
    data: { stage: interrupted ? 'skipped' : 'failed', lastErrorCode: interrupted ? 'STREAMING_STOPPED' : 'L1_INCOMPLETE', finishedAt: nowDate },
  });
  await tx.discoveryCompanyJob.updateMany({
    where: { ...jobs, verdictDeep: { in: ['match', 'weak', 'mismatch'] },
      OR: [{ lastErrorCode: 'L1_TIMEOUT' }, { stage: 'profiling' }] },
    data: { stage: 'done', lastErrorCode: null, finishedAt: nowDate },
  });
  const rows = await tx.discoveryCompanyJob.groupBy({
    by: ['verdictDeep', 'lastErrorCode'], where: jobs, _count: { _all: true },
  });
  let match = 0, weak = 0, mismatch = 0, timedOut = 0, otherUnjudged = 0, excluded = 0;
  const reasons: StreamingL1EvidenceInsufficient['reasons'] = {
    L1_DOMAIN_UNRESOLVED: 0,
    L1_WEBSITE_UNAVAILABLE: 0,
    L1_REGISTRY_UNVERIFIED: 0,
    L1_REGISTRY_INACTIVE: 0,
    L1_IDENTITY_CONFLICT: 0,
    L1_DUPLICATE_BUYER: 0,
    L1_REGISTRY_REBOUND: 0,
  };
  for (const row of rows) {
    const count = row._count._all;
    if (row.verdictDeep === 'match') match += count;
    else if (row.verdictDeep === 'weak') weak += count;
    else if (row.verdictDeep === 'mismatch') mismatch += count;
    else if (row.lastErrorCode === 'L1_TIMEOUT') timedOut += count;
    else {
      const code = isReboundCode(row.lastErrorCode) ? 'L1_REGISTRY_REBOUND' : row.lastErrorCode;
      switch (code) {
        case 'L1_REGISTRY_REBOUND':
        case 'L1_DUPLICATE_BUYER':
        case 'L1_IDENTITY_CONFLICT':
          excluded += count;
          reasons[code] += count;
          break;
        case 'L1_DOMAIN_UNRESOLVED':
        case 'L1_WEBSITE_UNAVAILABLE':
        case 'L1_REGISTRY_UNVERIFIED':
        case 'L1_REGISTRY_INACTIVE':
          reasons[code] += count;
          break;
        case 'EXTERNAL_PROCESSING_DENIED':
          excluded += count;
          break;
        default:
          otherUnjudged += count;
      }
    }
  }
  const evaluated = match + weak + mismatch;
  const evidenceInsufficient = { total: Object.values(reasons).reduce((sum, count) => sum + count, 0), reasons };
  // Preserve the timeout denominator: omit duplicate, rebound, conflicted and policy-excluded rows.
  const unjudged = timedOut + otherUnjudged + reasons.L1_DOMAIN_UNRESOLVED +
    reasons.L1_WEBSITE_UNAVAILABLE + reasons.L1_REGISTRY_UNVERIFIED + reasons.L1_REGISTRY_INACTIVE;
  const eligible = evaluated + unjudged;
  const failed = Math.max(timedOut + otherUnjudged, reportedFailed);
  const excessiveLoss = timedOut * 20 > eligible || otherUnjudged > 0 || reportedFailed > 0;
  const status = reportedStatus === 'DONE' && excessiveLoss ? (evaluated ? 'PARTIAL' : 'FAILED') : reportedStatus;
  return { match, weak, mismatch, evaluated, timedOut, otherUnjudged, excluded, evidenceInsufficient, unjudged, failed, status };
}
