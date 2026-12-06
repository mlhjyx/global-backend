import { deprecatePatch, patched, proxyActivities, sleep } from '@temporalio/workflow';
import type { DeletionActivities } from './deletion.activities';
import type { DeletionWorkflowInput, LocatedDeletionTargets } from '../compliance/deletion.types';
import type { SellerDocumentEraseProgress, SellerDocumentErasureCounts } from '../seller-knowledge/seller-document-cleanup.types';

const acts = proxyActivities<DeletionActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 5 },
});

// Frozen under patch `seller-document-blob-retry-v1` — do not alter in place; bump patch id if ever tuned.
const BLOB_RETRY_DELAYS = ['5 seconds', '10 seconds', '15 seconds'] as const;

/**
 * 卖家文档清理编排（复用了 deletionWorkflow 名称与三段式状态机）：冻结 → 分批擦除与对象删除 → 回执。
 * 联系人与公司擦除流程已退役，仅受理 `subjectType = 'seller_document'`；任一步异常 → failDeletion 标 FAILED 后重抛。
 * sandbox：本文件只 import @temporalio/workflow + 类型。
 */
export async function deletionWorkflow(
  input: DeletionWorkflowInput,
): Promise<SellerDocumentErasureCounts> {
  try {
    const located: LocatedDeletionTargets = await acts.freezeSubject(input);
    // The seller-document cleanup is resumable: each call erases one bounded
    // batch and reports whether every batch finished.
    let erased: SellerDocumentEraseProgress = await acts.eraseSubject({ input, located });
    while (!erased.done) {
      erased = await acts.eraseSubject({ input, located });
    }
    // DB 批次已完但对象存储删除失败时，工作流层在 patch 门后显式退避重调 eraseSubject 重试 storage.delete()，
    // 而不是直接跳进 completeDeletion 空重试 5 次；耗尽仍未删通才交 completeDeletion fail-closed 报错。
    if (!erased.blobDeleted && patched('seller-document-blob-retry-v1')) {
      for (const delay of BLOB_RETRY_DELAYS) {
        if (erased.blobDeleted) break;
        await sleep(delay);
        erased = await acts.eraseSubject({ input, located });
      }
    }
    const result = await acts.completeDeletion({ input, located });
    deprecatePatch('dsr-binding-adjudication-v1');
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
