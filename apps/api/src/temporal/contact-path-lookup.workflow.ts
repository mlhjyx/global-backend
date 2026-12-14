import { proxyActivities } from '@temporalio/workflow';
import type { ContactPathLookupInput, QualifyActivities } from './qualify.activities';

/** 每批最多处理的公司数，与长任务心跳配合防止超时。 */
export const CONTACT_PATH_LOOKUP_BATCH_SIZE = 10;
/** 单次独立工作流运行最多处理的公司数上限，防积压一次性占满配额。 */
export const CONTACT_PATH_LOOKUP_MAX_PER_RUN = 50;

const contactLookupActs = proxyActivities<Pick<QualifyActivities, 'lookupMissingContactsForQualifiedLeads'>>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '90 seconds',
  retry: { maximumAttempts: 2 },
});

export interface ContactPathLookupWorkflowResult {
  readonly attempted: number;
  readonly found: number;
  readonly rescored: number;
  readonly failedBatches: number;
}

/**
 * E-135 独立联系路径自动补查工作流（与 qualifyWorkflow 彻底解耦）：
 *  - 使用独立工作流 ID（`ws:<ws>:contact-lookup:<icpId>`），绝不占用 `ws:<ws>:qualify:<icpId>`；
 *  - 评分工作流评完即结束，补查运行期间同一画像的新评分请求可立即并发执行；
 *  - 分批执行（每批上限 10 家、单次运行上限 50 家），活动内每家发送心跳；
 *  - 单批或单家失败不影响评分结果，也不抛垮后续批次。
 */
export async function contactPathLookupWorkflow(
  input: ContactPathLookupInput,
): Promise<ContactPathLookupWorkflowResult> {
  const uniqueIds = [...new Set(input.companyIds)]
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
    .slice(0, CONTACT_PATH_LOOKUP_MAX_PER_RUN);

  let attempted = 0;
  let found = 0;
  let rescored = 0;
  let failedBatches = 0;

  for (let offset = 0; offset < uniqueIds.length; offset += CONTACT_PATH_LOOKUP_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + CONTACT_PATH_LOOKUP_BATCH_SIZE);
    try {
      const result = await contactLookupActs.lookupMissingContactsForQualifiedLeads({
        ...input,
        companyIds: batch,
      });
      attempted += result.attempted;
      found += result.found;
      rescored += result.rescored;
      if (result.stoppedByControlLimit) break;
    } catch {
      failedBatches += 1;
    }
  }

  return { attempted, found, rescored, failedBatches };
}
