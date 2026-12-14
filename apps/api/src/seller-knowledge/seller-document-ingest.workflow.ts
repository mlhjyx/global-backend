import { ParentClosePolicy, patched, proxyActivities, sleep, startChild } from '@temporalio/workflow';
import type {
  createSellerDocumentActivities,
  SellerDocumentIngestInput,
  SellerDocumentRecoveryInput,
} from './seller-document.activities';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import {
  MAX_PDF_PAGES_PER_RUN,
  MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS,
  MAX_SELLER_DOCUMENT_RETRY_SECONDS,
} from './seller-document-ingest-policy';

type SellerDocumentActivities = ReturnType<typeof createSellerDocumentActivities>;

const legacyActivities = proxyActivities<SellerDocumentActivities>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '20 seconds',
  retry: { maximumAttempts: 3 },
});

// A dense segment can exceed ten minutes during model throttling. Heartbeats
// still detect worker loss promptly, independently of the wall-clock limit.
const segmentActivities = proxyActivities<SellerDocumentActivities>({
  startToCloseTimeout: '45 minutes',
  heartbeatTimeout: '20 seconds',
  retry: { maximumAttempts: 3 },
});

const QUEUED_RETRY_PATCH_ID = 'seller-document-queued-retry-v1';
const DURABLE_RETRY_PATCH_ID = 'seller-document-durable-retry-v2';
const FINALIZE_EXHAUSTED_PATCH_ID = 'seller-document-finalize-exhausted-v1';
const TAIL_PAGES_PATCH_ID = 'seller-document-tail-pages-v1';
const TRANSIENT_RECOVERY_CHILD_PATCH_ID = 'seller-document-transient-recovery-child-v1';
const DEFAULT_TRANSIENT_RECOVERY_SLEEP_SECONDS = 600;
const MAX_QUEUED_RETRIES = 3; // 冻结旧历史的重试次数
const MIN_RETRY_SLEEP_SECONDS = 5;
const MAX_RETRY_SLEEP_SECONDS = 300; // 冻结旧历史的退避上限
const RETRY_CLOCK_BUFFER_SECONDS = 2;

export type { SellerDocumentIngestInput, SellerDocumentRecoveryInput };

/**
 * 独立的增量补页恢复工作流（独立 workflowId，不阻塞主摄入工作流和用户手动重读）：
 * - 延时自动恢复：等待 delaySeconds 后仅增量补读瞬时失败页；若等待期间已被手动重读或整份重解析，直接让位退出；
 * - 手动「重读失败页」：delaySeconds=0 立即执行增量补读，不改动已有分块、不升 parse_revision、不碰已批准事实；
 * - 出错时兜底清理 autoRecoveryPending / recoveryInProgress，不让工作流失败或把状态卡住。
 */
export async function sellerDocumentTransientRecoveryWorkflow(
  input: SellerDocumentRecoveryInput,
): Promise<Awaited<ReturnType<SellerDocumentActivities['recoverTransientFailedPages']>>> {
  const delaySeconds = Math.min(Math.max(input.delaySeconds ?? 0, 0), 3600);
  if (delaySeconds > 0) {
    await sleep(delaySeconds * 1000);
  }
  try {
    return await segmentActivities.recoverTransientFailedPages(input);
  } catch {
    await legacyActivities.clearDocumentRecoveryState(input).catch(() => undefined);
    return {
      documentId: input.documentId,
      attemptedPages: [],
      recoveredPages: [],
      remainingFailedPages: [],
      skipped: true,
    };
  }
}

/**
 * 资料摄入：单文档 activity，持久 lease/retry 真值在 seller_document 状态机；
 * Temporal 负责 activity 级重试，typed 瞬态失败回 queued+retry_at 后在工作流内按退避窗口自动重跑，
 * 避免临时抖动把文档永久滞留在 queued。大页数 PDF 首阶段先解析前 15 页立即置 ready，
 * 随后在工作流内自动后台补全剩余页。存在瞬时失败页时，派生独立延时子工作流（ABANDON）后主工作流立即结束。
 */
export async function sellerDocumentIngestWorkflow(
  input: SellerDocumentIngestInput,
): Promise<Awaited<ReturnType<SellerDocumentActivities['processSellerDocument']>>> {
  const activities = patched('seller-document-segment-timeout-v1') ? segmentActivities : legacyActivities;
  const first = await activities.processSellerDocument(input);
  let current = first;
  if (patched(QUEUED_RETRY_PATCH_ID) && current.outcome === 'queued') {
    const durableRetry = patched(DURABLE_RETRY_PATCH_ID);
    const maxRetries = durableRetry ? MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS - 1 : MAX_QUEUED_RETRIES;
    const maxSleepSeconds = durableRetry ? MAX_SELLER_DOCUMENT_RETRY_SECONDS : MAX_RETRY_SLEEP_SECONDS;
    for (let retry = 0; retry < maxRetries && current.outcome === 'queued'; retry += 1) {
      const rawWait = current.retryAfterSeconds ?? 60;
      const waitSeconds = Math.min(Math.max(rawWait, MIN_RETRY_SLEEP_SECONDS), maxSleepSeconds);
      await sleep((waitSeconds + RETRY_CLOCK_BUFFER_SECONDS) * 1000);
      current = await activities.processSellerDocument(input);
    }
    if (current.outcome === 'queued' && patched(FINALIZE_EXHAUSTED_PATCH_ID)) {
      const res = await activities.finalizeExhaustedSellerDocument(input);
      if (res.finalized) {
        current = { documentId: input.documentId, outcome: 'failed_terminal' };
      }
    }
  }
  let hasTransientFailedPages = current.hasTransientFailedPages === true;
  let transientRecoveryDelaySeconds = current.transientRecoveryDelaySeconds;
  let expectedRunId = current.expectedRunId;
  let expectedParseRevision = current.expectedParseRevision;
  if (
    current.outcome === 'ready' &&
    current.tailPagesPending === true &&
    typeof current.nextStartPage === 'number' &&
    patched(TAIL_PAGES_PATCH_ID)
  ) {
    if (patched('seller-document-page-segments-v2')) {
      const end = (input.resumePage ?? 1) + MAX_PDF_PAGES_PER_RUN - 1;
      let startPage = current.nextStartPage;
      while (startPage <= end) {
        const batch = await activities.processSellerDocumentTailPages({ ...input, startPage });
        hasTransientFailedPages = batch.hasTransientFailedPages === true;
        transientRecoveryDelaySeconds = batch.transientRecoveryDelaySeconds;
        expectedRunId = batch.expectedRunId ?? expectedRunId;
        expectedParseRevision = batch.expectedParseRevision ?? expectedParseRevision;
        if (!batch.totalPages || batch.parsedPages < startPage || batch.parsedPages >= batch.totalPages) break;
        startPage = batch.parsedPages + 1;
      }
    } else
      await activities.processSellerDocumentTailPages({
        ...input,
        startPage: current.nextStartPage,
        ...(typeof current.totalPages === 'number' ? { totalPages: current.totalPages } : {}),
      });
  }
  if (
    current.outcome === 'ready' &&
    hasTransientFailedPages &&
    !input.isAutoRecovery &&
    patched(TRANSIENT_RECOVERY_CHILD_PATCH_ID)
  ) {
    const delaySeconds = Math.min(
      Math.max(transientRecoveryDelaySeconds ?? DEFAULT_TRANSIENT_RECOVERY_SLEEP_SECONDS, 1),
      3600,
    );
    const suffix = expectedRunId ? `-${expectedRunId.slice(0, 8)}` : '';
    const recoveryWorkflowId = formatTenantWorkflowId(
      input.workspaceId,
      'seller-document-recovery',
      `${input.documentId}${suffix}`,
    );
    try {
      await startChild(sellerDocumentTransientRecoveryWorkflow, {
        workflowId: recoveryWorkflowId,
        parentClosePolicy: ParentClosePolicy.ABANDON,
        args: [
          {
            workspaceId: input.workspaceId,
            companyId: input.companyId,
            documentId: input.documentId,
            isAutoRecovery: true,
            delaySeconds,
            ...(expectedRunId ? { expectedRunId } : {}),
            ...(typeof expectedParseRevision === 'number' ? { expectedParseRevision } : {}),
          },
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('already started')) {
        throw error;
      }
    }
  }
  return current;
}
