import {
  ApplicationFailure, continueAsNew, isCancellation, ParentClosePolicy, patched, proxyActivities, startChild,
} from '@temporalio/workflow';
import type { SellerDocumentPendingCleanupActivities } from '../seller-knowledge/seller-document-pending-cleanup.activities';
import { formatTenantWorkflowId } from './tenant-workflow-id';

const acts = proxyActivities<SellerDocumentPendingCleanupActivities>({
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 5 },
});

export interface SellerDocumentPendingCleanupWorkflowInput {
  olderThanHours?: number;
  limit?: number;
  maxPages?: number;
  batchLimit?: number;
  maxBatches?: number;
  cursor?: { afterWorkspaceId?: string; workspaceId?: string; afterDocumentId?: string };
  totals?: SellerDocumentPendingCleanupWorkflowResult;
}

export interface SellerDocumentPendingCleanupWorkflowResult {
  workspaces: number;
  deleted: number;
  s3NotFound: number;
  skippedMismatch: number;
  failed: number;
  started?: number;
  alreadyRunning?: number;
}

export async function sellerDocumentPendingCleanupWorkflow(
  input: SellerDocumentPendingCleanupWorkflowInput = {},
): Promise<SellerDocumentPendingCleanupWorkflowResult> {
  const resume = patched('seller-document-durable-dispatch-v1');
  const limit = resume ? Math.max(1, Math.min(500, Math.trunc(input.limit ?? 50))) : input.limit ?? 50;
  const maxPages = input.maxPages ?? 4;
  const totals = { workspaces: 0, deleted: 0, s3NotFound: 0, skippedMismatch: 0, failed: 0, ...input.totals };
  let afterWorkspaceId = input.cursor?.afterWorkspaceId;
  let starts = 0;
  let batches = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const { workspaceIds } = await acts.listStalePendingSellerDocumentWorkspaces({
      ...(input.olderThanHours !== undefined ? { olderThanHours: input.olderThanHours } : {}),
      limit,
      ...(afterWorkspaceId ? { afterWorkspaceId } : {}),
    });
    for (const workspaceId of workspaceIds) {
      let afterDocumentId = input.cursor?.workspaceId === workspaceId ? input.cursor.afterDocumentId : undefined;
      for (;;) {
        if (resume && (starts >= 400 || batches >= 200)) {
          // Keep history bounded without restarting at the head of a persistently failing page.
          return continueAsNew<typeof sellerDocumentPendingCleanupWorkflow>({
            ...input, totals, cursor: { afterWorkspaceId, workspaceId, afterDocumentId },
          });
        }
        if (!afterDocumentId) totals.workspaces++;
        batches++;
        try {
          const res = await acts.cleanupStalePendingSellerDocuments({
            workspaceId,
            ...(input.olderThanHours !== undefined ? { olderThanHours: input.olderThanHours } : {}),
            ...(input.batchLimit !== undefined ? { batchLimit: input.batchLimit } : {}),
            ...(input.maxBatches !== undefined ? { maxBatches: input.maxBatches } : {}),
            ...(afterDocumentId ? { afterDocumentId } : {}),
          });
          totals.deleted += res.deletedCount;
          totals.s3NotFound += res.s3NotFoundCount;
          totals.skippedMismatch += res.skippedMismatchCount;
          if (!resume) break;
          if (res.failedCount) totals.failed++;
          for (const job of res.ingests ?? []) {
            starts++;
            try {
              // Wait for the start acknowledgement. The existing ingest activity claims
              // the durable row and clears its marker. Failed starts remain discoverable.
              await startChild('sellerDocumentIngestWorkflow', {
                workflowId: formatTenantWorkflowId(workspaceId, 'seller-document', job.documentId),
                parentClosePolicy: ParentClosePolicy.ABANDON,
                taskQueue: res.ingestTaskQueue,
                args: [{ workspaceId, ...job }],
              });
              totals.started = (totals.started ?? 0) + 1;
            } catch (error) {
              if (isCancellation(error)) throw error;
              if (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError') {
                totals.alreadyRunning = (totals.alreadyRunning ?? 0) + 1;
              } else {
                totals.failed++;
              }
            }
          }
          if (!res.hasMore || !res.nextDocumentId) break;
          if (afterDocumentId && res.nextDocumentId <= afterDocumentId) throw new Error('CLEANUP_CURSOR_STALLED');
          afterDocumentId = res.nextDocumentId;
        } catch (error) {
          if (resume && isCancellation(error)) throw error;
          totals.failed++;
          console.warn(`[seller-doc-pending-cleanup] cleanup failed for ${workspaceId}`);
          break;
        }
      }
      afterWorkspaceId = workspaceId;
    }
    if (workspaceIds.length < limit) return finish();
  }
  if (resume && afterWorkspaceId && maxPages > 0) {
    return continueAsNew<typeof sellerDocumentPendingCleanupWorkflow>({
      ...input, totals, cursor: { afterWorkspaceId },
    });
  }
  return finish();

  function finish(): SellerDocumentPendingCleanupWorkflowResult {
    if (totals.workspaces > 0 && totals.deleted === 0 && !totals.started && !totals.alreadyRunning && totals.failed > 0) {
      throw ApplicationFailure.nonRetryable(
        `SELLER_DOCUMENT_PENDING_CLEANUP_ALL_FAILED:${totals.failed}`,
        'SELLER_DOCUMENT_PENDING_CLEANUP_ALL_FAILED',
      );
    }
    return totals;
  }
}
