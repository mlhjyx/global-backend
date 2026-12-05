import { continueAsNew, patched, proxyActivities, sleep, workflowInfo } from '@temporalio/workflow';
import type { DeletionActivities } from './deletion.activities';
import type { DeletionWorkflowInput, ErasureCounts, LocatedDeletionTargets } from '../compliance/deletion.types';
import type { SellerDocumentEraseProgress, SellerDocumentErasureCounts } from '../seller-knowledge/seller-document-cleanup.types';

const acts = proxyActivities<DeletionActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 5 },
});

// Frozen under patch `seller-document-blob-retry-v1` — do not alter in place; bump patch id if ever tuned.
const BLOB_RETRY_DELAYS = ['5 seconds', '10 seconds', '15 seconds'] as const;

/**
 * 删除编排（收口⑥ PR-B，GDPR Art.17）：冻结 → 擦除 → 回执 三段活动（各幂等，CAS 守状态）。
 * 任一步异常 → failDeletion 标 FAILED 后重抛（失败可观测；Temporal 记录 + 可人工重启）。
 * 🔴 located 只含 uuid + 计数，进 workflow 历史无 PII。sandbox：本文件只 import @temporalio/workflow + 类型。
 */
export async function deletionWorkflow(
  input: DeletionWorkflowInput,
): Promise<ErasureCounts | SellerDocumentErasureCounts> {
  try {
    const located: LocatedDeletionTargets = await acts.freezeSubject(input);
    // The seller-document cleanup is resumable: each call erases one bounded
    // batch and reports whether every batch finished.
    let erased: ErasureCounts | SellerDocumentEraseProgress = await acts.eraseSubject({ input, located });
    while ('done' in erased && !erased.done) {
      erased = await acts.eraseSubject({ input, located });
    }
    // DB 批次已完但对象存储删除失败时，工作流层在 patch 门后显式退避重调 eraseSubject 重试 storage.delete()，
    // 而不是直接跳进 completeDeletion 空重试 5 次；耗尽仍未删通才交 completeDeletion fail-closed 报错。
    if (
      'blobDeleted' in erased &&
      !erased.blobDeleted &&
      patched('seller-document-blob-retry-v1')
    ) {
      for (const delay of BLOB_RETRY_DELAYS) {
        if (!('blobDeleted' in erased) || erased.blobDeleted) break;
        await sleep(delay);
        erased = await acts.eraseSubject({ input, located });
      }
    }
    let result = await acts.completeDeletion({ input, located });
    if (patched('dsr-binding-adjudication-v1')) {
      while ('awaitingReview' in result && result.awaitingReview) {
        if (workflowInfo().continueAsNewSuggested) return continueAsNew<typeof deletionWorkflow>(input);
        await sleep('1 hour');
        result = await acts.completeDeletion({input,located});
      }
    }
    return result;
  } catch (err) {
    await acts.failDeletion({
      workspaceId: input.workspaceId,
      deletionRequestId: input.deletionRequestId,
      error: String(err),
    });
    throw err;
  }
}
