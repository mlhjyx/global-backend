import { patched, proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { QualifyActivities, QualifyRunInput } from './qualify.activities';

const acts = proxyActivities<QualifyActivities>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 3 },
});

const contactLookupActs = proxyActivities<Pick<QualifyActivities, 'lookupMissingContactsForQualifiedLeads'>>({
  startToCloseTimeout: '15 minutes',
  retry: { maximumAttempts: 2 },
});

/**
 * Qualify 编排（PRD 5.6 / E-135）：对 ACTIVE ICP 的全部候选做确定性评分与队列分配；
 * 高分无渠道公司单列 needs_contact 后，在 `patched('qualify-auto-contact-lookup-v1')` 下自动查找
 * 公司级联系路径并就地重评（旧历史重放安全）。
 * runRef = 本次工作流执行的 run id（确定性、replay 安全）：CandidateBatchCompleted 与
 * lead.score_detail.candidateBatchRef 的批次前缀（QGO 步 10）。
 */
export async function qualifyWorkflow(input: QualifyRunInput): Promise<void> {
  const runRef = input.runRef ?? workflowInfo().runId;
  const result = await acts.scoreCandidates({ ...input, runRef });
  if (patched('qualify-auto-contact-lookup-v1')) {
    const companyIds = result.needsContactCompanyIds ?? [];
    if (companyIds.length > 0) {
      await contactLookupActs.lookupMissingContactsForQualifiedLeads({
        ...input,
        runRef,
        companyIds,
      });
    }
  }
}
