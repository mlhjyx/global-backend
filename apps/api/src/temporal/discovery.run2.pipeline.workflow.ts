import type { ManufacturerNetworkExecutionSnapshot } from '../discovery/manufacturer-network-execution';
import { ApplicationFailure, CancellationScope, isCancellation, log, patched, proxyActivities } from '@temporalio/workflow';
import type { Run2PipelineActivities } from './discovery.run2.pipeline.activities';
import type { QualifyActivities } from './qualify.activities';
import { isCustomerCommand, type CustomerCommand } from './customer-command';
import type { FailureCode, FailureStage } from '../discovery/judgment/failure-codes';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import { classifyPipelineFailure } from './pipeline-failure-taxonomy';

/** P1-10b：contacts 阶段后的付费富集步骤（版本化闸：旧历史 replay 不新增命令）。 */
export const COMPANY_CONTACT_ENRICHMENT_PATCH = 'company-contact-enrichment-v1';
const COMPANY_CONTACT_REFRESH_PATCH = 'nonstream-company-contact-refresh-v1';
/** Batch 1.6：画像软失败/阻断后提前收工、weak 线索跳过重度联系人抓取（版本化闸保证旧历史回放安全）。 */
export const COMPANY_PIPELINE_QUALITY_GATE_PATCH = 'company-pipeline-quality-gate-v1';
/** Phase 1：weak 线索在 signals 之前短路（仅 match 进入 signals + contacts + enrich；新 patch 保护旧历史回放）。 */
export const COMPANY_PIPELINE_WEAK_SKIP_SIGNALS_PATCH = 'company-pipeline-weak-skip-signals-v1';

/**
 * M0④ 公司级深挖流水线（每家一个子工作流）：
 * profiling → fitting →（mismatch 提前收工）→ signals → contacts → done。
 *
 * 失败隔离：单家失败只把自己标 failed / skipped，父工作流照常收尾（PARTIAL），绝不拖垮整轮。
 * 取消传播：父工作流被 RequestCancel 时取消子工作流；这里在不可取消作用域里把未完成状态
 * 标成 skipped(DEEP_STOPPED)——下一次 run 会把这家公司重新排队（可续）。
 *
 * P3 J02 W1：失败不再塌缩成 `COMPANY_PIPELINE_FAILED`——catch 里用
 * `classifyPipelineFailure` 把异常（含 Temporal 的 ActivityFailure 链）归一到
 * `failure-codes.ts` 的版本化 cause，`last_error_code` 写具体码，`run_event`
 * payload 同时带 `failureStage`（E4-2 失败可归因率 100%）。
 */
const modelActs = proxyActivities<Run2PipelineActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2 },
});
const signalActs = proxyActivities<Run2PipelineActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2 },
});
const bookkeeping = proxyActivities<Run2PipelineActivities & Pick<QualifyActivities, 'refreshCompanyPipelineLead'>>({
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});

export interface CompanyPipelineWorkflowInput extends CustomerCommand {
  manufacturerNetworkExecution?: ManufacturerNetworkExecutionSnapshot;
  workspaceId: string;
  runId: string;
  icpId: string;
  companyId: string;
  /**
   * P1-10b：本公司在 run 深挖批次里的序号（父工作流按 cursor 传入）。
   * 前 MAX_RUN_ENRICH_COMPANIES 家按原规则找邮，之后只对当前 ICP 已人工采纳的公司找邮。
   */
  enrichmentSlot?: number;
}

export async function companyPipelineWorkflow(
  input: CompanyPipelineWorkflowInput,
): Promise<{ stage: 'done' | 'failed' | 'stopped'; contactRefreshFailed?: true }> {
  if (!isCustomerCommand(input)) {
    throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
  }
  const mark = (
    stage: 'profiling' | 'fitting' | 'signals' | 'contacts' | 'done' | 'failed' | 'skipped',
    extra: {
      verdictDeep?: 'match' | 'weak' | 'mismatch';
      errorCode?: FailureCode | 'DEEP_STOPPED';
      failureStage?: FailureStage;
    } = {},
  ) =>
    bookkeeping.updateCompanyJobStage({
      workspaceId: input.workspaceId,
      runId: input.runId,
      companyId: input.companyId,
      stage,
      ...extra,
    });

  try {
    await mark('profiling');
    const profileRes = await signalActs.profileCompanyOnce(input);
    const qualityGate = patched(COMPANY_PIPELINE_QUALITY_GATE_PATCH);
    if (
      qualityGate &&
      profileRes &&
      (profileRes.reason === 'profile_failed' ||
        profileRes.reason === 'persist_failed' ||
        profileRes.reason === 'suppressed')
    ) {
      await mark('done');
      return { stage: 'done' };
    }
    await mark('fitting');
    const fit = await modelActs.fitCompanyOnce(input);
    if (fit.verdict === 'mismatch' || (qualityGate && fit.verdict === null)) {
      await mark('done', fit.verdict ? { verdictDeep: fit.verdict } : {});
      return { stage: 'done' };
    }
    if (patched(COMPANY_PIPELINE_WEAK_SKIP_SIGNALS_PATCH) && fit.verdict !== 'match') {
      await mark('done', fit.verdict ? { verdictDeep: fit.verdict } : {});
      return { stage: 'done' };
    }
    await mark('signals');
    await signalActs.signalsCompanyOnce(input);
    if (qualityGate && fit.verdict !== 'match') {
      await mark('done', fit.verdict ? { verdictDeep: fit.verdict } : {});
      return { stage: 'done' };
    }
    await mark('contacts');
    await signalActs.contactsCompanyOnce(input);
    const enrichContacts = patched(COMPANY_CONTACT_ENRICHMENT_PATCH);
    const refreshLead = patched(COMPANY_CONTACT_REFRESH_PATCH);
    if (enrichContacts && fit.verdict === 'match') {
      if ((input.enrichmentSlot ?? 0) < MAX_RUN_ENRICH_COMPANIES) {
        await signalActs.enrichContactsForCompany(input).catch(() => undefined);
      } else if (refreshLead) {
        await signalActs.enrichAcceptedCompanyContacts(input).catch((error) => {
          if (isCancellation(error)) throw error;
          log.warn('Accepted company email enrichment failed', { runId: input.runId, companyId: input.companyId });
        });
      }
    }
    let contactRefreshFailed = false;
    if (refreshLead) {
      try {
        await bookkeeping.refreshCompanyPipelineLead(input);
      } catch (error) {
        if (isCancellation(error)) throw error;
        contactRefreshFailed = true;
        log.warn('Company lead contact refresh failed', { runId: input.runId, companyId: input.companyId });
      }
    }
    await mark('done', fit.verdict ? { verdictDeep: fit.verdict } : {});
    return { stage: 'done', ...(contactRefreshFailed ? { contactRefreshFailed: true } : {}) };
  } catch (error) {
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(async () => {
        await mark('skipped', { errorCode: 'DEEP_STOPPED' }).catch(() => undefined);
      });
      throw error;
    }
    const failure = classifyPipelineFailure(error);
    await CancellationScope.nonCancellable(async () => {
      await mark('failed', {
        errorCode: failure.code,
        failureStage: failure.failureStage,
      }).catch(() => undefined);
    });
    return { stage: 'failed' };
  }
}
