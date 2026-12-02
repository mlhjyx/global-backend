import { isReboundCode } from '../discovery/streaming/registry-binding';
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
  for (const row of rows) {
    const count = row._count._all;
    if (row.verdictDeep === 'match') match += count;
    else if (row.verdictDeep === 'weak') weak += count;
    else if (row.verdictDeep === 'mismatch') mismatch += count;
    else if (row.lastErrorCode === 'L1_TIMEOUT') timedOut += count;
    else if (isReboundCode(row.lastErrorCode) || row.lastErrorCode === 'L1_DUPLICATE_BUYER' || row.lastErrorCode === 'EXTERNAL_PROCESSING_DENIED' ||
      row.lastErrorCode === 'L1_IDENTITY_CONFLICT') excluded += count;
    else otherUnjudged += count;
  }
  const evaluated = match + weak + mismatch;
  const eligible = evaluated + timedOut + otherUnjudged;
  const failed = Math.max(timedOut + otherUnjudged, reportedFailed);
  const excessiveLoss = timedOut * 20 > eligible || otherUnjudged > 0;
  const status = reportedStatus === 'DONE' && excessiveLoss ? (evaluated ? 'PARTIAL' : 'FAILED') : reportedStatus;
  return { match, weak, mismatch, evaluated, timedOut, otherUnjudged, excluded, failed, status };
}
