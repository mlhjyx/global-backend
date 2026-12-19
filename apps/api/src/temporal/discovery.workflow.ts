import type { ExhaustedQuery } from '../discovery/discovery-query-loss';
import { exhaustedQuery, QUERY_ABANDONMENT_PATCH } from './discovery-query-exhaustion';
import { decodeDiscoveryStageStop, type DiscoveryStageStop } from './discovery-result-history';
import { addFitPass, addWebsiteProfilePass, addEnrichPass, type FitTotals, type WebsiteProfileTotals, type EnrichTotals } from './discovery-workflow-totals';
import { prefilterProcurementPool, needsDiscoverySearch } from './discovery-run2-search';
import {
  ApplicationFailure,
  CancellationScope,
  TemporalFailure,
  executeChild,
  isCancellation,
  patched,
  proxyActivities,
} from '@temporalio/workflow';
import { companyPipelineWorkflow } from './discovery.run2.pipeline.workflow';
import type { DiscoveryActivities, DiscoveryRunInput } from './discovery.activities';
import type { Run2Activities } from './discovery.run2.activities';
import type { Run2PipelineActivities } from './discovery.run2.pipeline.activities';
import { resolveRunStatus } from './discovery.run-status';
import {
  describeDiscoveryRunFailure,
  type DiscoveryRunStage,
} from './discovery.run-failure';
import { decodeCustomerCommand } from './customer-command';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import type { DiscoveryQueryReceipt } from '../discovery/discovery-query-receipt';
import { DISCOVERY_QUERY_RECEIPT_MODE as QUERY_RECEIPT_MODE } from '../discovery/discovery-query-receipt-contract';
import {
  isDiscoveryQuerySkipReason,
  type DiscoveryQuerySkipReason,
} from '../discovery/discovery-query-skip';
import {
  EMPTY_RUN_MODEL_EXTRACTIONS,
  addQueryModelExtractions,
  type DiscoveryRunModelExtractions,
} from '../discovery/discovery-model-extractions';
import { resolveDiscoveryWorkflowKnobs } from './discovery.workflow-knobs';
export const DISCOVERY_RAW_GOVERNANCE_PATCH =
  'discovery-raw-governance-dispositions-v1';
/** G3 5.4b: website profiling between canonicalization and fit. */
export const DISCOVERY_WEBSITE_PROFILE_PATCH = 'discovery-website-profile-v1';
/** BI-25: a stage failure records the run FAILED before the workflow fails. */
export const DISCOVERY_FAILURE_FINALIZE_PATCH = 'discovery-failure-finalize-v1';
/**
 * A query activity that failed on an ordinary error after its retries stops the run at the
 * query stage instead of going on to the materialization hold it left behind.
 */
export const DISCOVERY_QUERY_FAILURE_STOP_PATCH = 'discovery-query-failure-stop-v1';
/**
 * Queries run two at a time, so a plan's wall clock tracks its query count at half the slope.
 * Accounting stays deterministic and in plan order; the unreplayable hand-off now describes a
 * batch (every query in it lost a provider) instead of a single query.
 */
export const DISCOVERY_QUERY_BATCH_PATCH = 'discovery-query-batch-v1';
/** Named-contact discovery after the signals stage (fit=match companies, bounded, best-effort). */
export const DISCOVERY_RUN_CONTACTS_PATCH = 'discovery-run-contacts-v1';
/** Contact enrichment resumes from a lead cursor across bounded activities. */
export const DISCOVERY_CONTACT_PAGINATION_PATCH = 'discovery-contact-pagination-v1';
/**
 * M0③（Run 2.0）：快扫编排——池优先（候选不足阈值才跑整轮搜索）+ 规则预筛 +
 * 批量粗判（8 家/次，逐家降级）+ 临时候选物化。默认关闭（启动参数 run2QuickScan），
 * 影子验收后再切默认（M0⑥）。
 */
export const DISCOVERY_RUN2_QUICK_SCAN_PATCH = 'discovery-run2-quick-scan-v1';
export const DISCOVERY_PROCUREMENT_SEARCH_PATCH = 'discovery-procurement-search-v1';
/** M0⑥：影子对比——老路径照跑，同时用新快扫判定做对比（不产出名单），连续两轮召回不降才切默认。 */
export const DISCOVERY_RUN2_SHADOW_PATCH = 'discovery-run2-shadow-v1';
/** 巡检（2026-11-04）：深挖段失败/取消时 stats.failure.stage 记 'deep'，不再沿用 quickScan。 */
export const DISCOVERY_DEEP_STAGE_LABEL_PATCH = 'discovery-deep-stage-label-v1';
/** Run 2 deep targets are read in deterministic activity pages instead of a 500-row cap. */
export const DISCOVERY_DEEP_TARGET_PAGINATION_PATCH = 'discovery-deep-target-pagination-v1';
/** Phase 1（2026-11-25）：Run 2.0 深挖收尾补回网站监控注册（registerWatchesForRun），旧历史重放不调度。 */
export const DISCOVERY_RUN2_WATCHES_PATCH = 'discovery-run2-watches-v1';
export const DISCOVERY_QUERY_RECEIPT_MODE = QUERY_RECEIPT_MODE;

interface DiscoveryRunOutcome {
  status: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
  stats: Record<string, unknown>;
}

function summarizeRun2Outcome(input: {
  quick: { judged: number; failed: number; skipped: number; ruleFallback: number };
  deepSummary: { failed: number; skipped: number };
  deepTargetCount: number;
  elapsedMinutes: number;
  legacyQueryTruncation: boolean;
  queryWorkSkipped: boolean;
  prefilterCandidates: number;
}): { status: DiscoveryRunOutcome['status']; alerts: string[] } {
  const failureRate =
    input.deepTargetCount > 0
      ? (input.deepSummary.failed + input.deepSummary.skipped + input.quick.failed) / input.deepTargetCount
      : 0;
  const alerts: string[] = [];
  if (input.legacyQueryTruncation) alerts.push('legacy_truncation');
  if (failureRate > 0.3) alerts.push('failure_rate_high');
  if (input.elapsedMinutes > 30) alerts.push('duration_exceeded');
  let status: DiscoveryRunOutcome['status'] = 'DONE';
  if (
    input.queryWorkSkipped ||
    input.quick.failed > 0 ||
    input.quick.skipped > 0 ||
    input.quick.ruleFallback > 0 ||
    input.deepSummary.failed > 0 ||
    input.deepSummary.skipped > 0
  ) {
    status = 'PARTIAL';
  }
  if (input.quick.judged === 0) {
    status = input.prefilterCandidates === 0 ? 'PARTIAL' : 'FAILED';
  }
  return { status, alerts };
}

function invalidCustomerCommand(): never {
  throw ApplicationFailure.nonRetryable(
    'CUSTOMER_COMMAND_BINDING_INVALID',
    'CUSTOMER_COMMAND_BINDING_INVALID',
  );
}

type DiscoveryWorkflowActivities = DiscoveryActivities & Run2Activities & Run2PipelineActivities;

const acts = proxyActivities<DiscoveryWorkflowActivities>({
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});

// Query execution and the per-company fit pass make deepseek-v4-pro calls one
// after another (extraction batches, taxonomy terms, one fit call per company),
// which outruns the 2-minute default and turns into replay failures on retry.
// The fit pass hands the companies it did not reach within its time box to the
// next activity, so 15 minutes bounds one activity, not the whole pass.
const modelActs = proxyActivities<DiscoveryWorkflowActivities>({
  startToCloseTimeout: '15 minutes',
  retry: { maximumAttempts: 3 },
});

// P3 J02 W4：快扫活动（quickJudgeBatch）逐批 heartbeat。500 家池 × 8 家/批远超 15 分钟
// startToClose（2026-11-08 审计实测 27.8 分钟且无心跳）；heartbeatTimeout 让心跳续命，
// 批间取消检查才能在 RequestCancel 后真正停下。
const quickScanActs = proxyActivities<DiscoveryWorkflowActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '10 minutes',
  retry: { maximumAttempts: 3 },
});

// 信号富集是**慢活动**（抓官网/sitemap，逐家数十秒）：单独长超时代理，绝不用上面的 2 分钟超时
// （否则会超时重试整段富集）。工作量有界（SIGNAL_ENRICH_LIMIT 家 × 逐家有 AbortSignal 超时），30 分钟足够。
const signalActs = proxyActivities<DiscoveryActivities>({
  startToCloseTimeout: '30 minutes',
  retry: { maximumAttempts: 2 },
});

/**
 * Discover 编排（PRD 5.5 / 7.4.8 Waterfall 的发现段）：
 * READY 计划 → 按 priority 逐源执行（查询的某个源在重试时遇到无法重放的操作 → 零回执、计失败、
 * 计划继续，run 判 PARTIAL；用尽重试的查询由归一化准入核对认领、回执和放弃比例。
 * 数据源已停用的查询跳过，stats.skippedQueries 按原因计数，run 至少
 * PARTIAL，BI-30）→
 * 归一 + 身份解析 + Suppression → 收尾（计划 EXECUTED + DiscoveryRunCompleted 事件）。
 * 任一阶段失败（重试用尽，或控制错误）时先把 run 记为 FAILED，stats.failure 写明阶段与错误类型、
 * 不含消息，计划保持 READY；之后照旧抛出原错误，让工作流失败（BI-25）。
 * 联系人发现/邮箱验证是后续按需步骤（仅对高价值企业，Waterfall 第 5/7 步），不在此。
 */
export async function discoveryWorkflow(input: DiscoveryRunInput): Promise<void> {
  const { workspaceId, runId, planId } = input;
  // B1（L01）：可调常量必须来自**记录在历史里的输入**。旧历史没有这些字段 → 冻结默认值，
  // 重放保持原命令序列；新 run 由 relay 显式注入（改部署参数不再有 NDE 风险）。
  const knobs = resolveDiscoveryWorkflowKnobs(input);
  const usesRawGovernance = patched(DISCOVERY_RAW_GOVERNANCE_PATCH);
  const usesQueryReceipts = true;
  const command = decodeCustomerCommand(input);
  if (!command) invalidCustomerCommand();
  const perSource: Record<
    string,
    {
      rawCount: number;
      provider: string | null;
      providers?: string[];
      quarantinedCount?: number;
      rejectedCount?: number;
      governanceDenied?: number;
      duplicateCount?: number;
      usageQuantity?: number;
      costCents?: number;
      error?: string;
    }
  > = {};
  const perQuery: Record<string, DiscoveryQueryReceipt> = {};
  // Queries that ended with a zero receipt because a provider was lost to an unreplayable
  // operation. A query activity that fails outright stops the run instead, and the stop is
  // described in stats.failure, not counted here; histories recorded before
  // DISCOVERY_QUERY_FAILURE_STOP_PATCH count such a query too and go on.
  let failures = 0;
  let contactRefreshFailures = 0;
  let legacyQueryTruncation = false;
  let acceptedRaw = 0;
  let governanceDenied = 0;
  let quarantinedRaw = 0;
  let rejectedRaw = 0;
  let duplicateRaw = 0;
  let queryCount = 0;
  const exhaustedQueries: ExhaustedQuery[] = [];
  let abandonedQueries = 0;
  // Queries counted as failed because their retries met an operation they cannot replay.
  let unreplayableQueries = 0;
  // Queries and companies the stages left because the admission lease had no room for them, by
  // stage, as each pass reports them. Kept outside the stages so a run a later stage fails (BI-25)
  // still shows them; shown only for the stages that left any. Absent in results recorded before
  // the lease soft deadline existed, so replays keep their status and stats.
  const leaseSkips: Partial<Record<'queries' | 'websiteProfile' | 'fit' | 'enrich' | 'signals' | 'contacts' | 'watches', number>> = {};
  const countLeaseSkips = (stage: keyof typeof leaseSkips, count: number | undefined): void => {
    if (count !== undefined && count > 0) leaseSkips[stage] = (leaseSkips[stage] ?? 0) + count;
  };
  const leaseStats = (): Record<string, unknown> =>
    Object.keys(leaseSkips).length > 0 ? { skippedForLease: { ...leaseSkips } } : {};
  // Term normalization per query: lost its model call and ran on the providers' vocabularies,
  // or called no model because no routed source reads resolved codes (W2). Counts only.
  let taxonomyFallbacks = 0;
  let taxonomyModelSkips = 0;
  let stage: DiscoveryRunStage = 'plan';
  // BI-30: plan queries that ran on no provider because their source was off, by reason.
  const skippedQueries: Partial<Record<DiscoveryQuerySkipReason, number>> = {};
  let skippedQueryCount = 0;
  // Counts only, and only when a query was skipped: runs without skips keep their stats shape.
  const skipStats = (): Record<string, unknown> =>
    skippedQueryCount > 0 ? { skippedQueries: { ...skippedQueries } } : {};
  // Company extractions the providers skipped after a failed model call (#638). Shown only when
  // one was skipped, so runs without a skip keep their stats shape.
  let modelExtractions: DiscoveryRunModelExtractions = EMPTY_RUN_MODEL_EXTRACTIONS;
  const extractionStats = (): Record<string, unknown> =>
    modelExtractions.failed > 0
      ? {
          modelExtractions: {
            ...modelExtractions,
            failedByReason: { ...modelExtractions.failedByReason },
          },
        }
      : {};

  // Query totals in the exact shape finalizeRun checks against the stored receipts.
  const queryStats = (): Record<string, unknown> => ({
    perSource,
    ...(usesQueryReceipts
      ? {
          perQuery,
          rawGovernance: {
            accepted: acceptedRaw,
            quarantined: quarantinedRaw,
            rejected: rejectedRaw,
            governanceDenied,
            duplicate: duplicateRaw,
            usageQuantity: Object.values(perQuery).reduce(
              (sum, receipt) => sum + receipt.usageQuantity,
              0,
            ),
            costCents: Object.values(perQuery).reduce(
              (sum, receipt) => sum + receipt.costCents,
              0,
            ),
          },
        }
      : usesRawGovernance
        ? {
            rawGovernance: {
              accepted: acceptedRaw,
              quarantined: quarantinedRaw,
              rejected: rejectedRaw,
              duplicate: duplicateRaw,
            },
          }
      : {}),
  });
  const finalize = (outcome: DiscoveryRunOutcome) =>
    acts.finalizeRun({
      workspaceId,
      runId,
      planId,
      icpId: input.icpId,
      status: outcome.status,
      stats: outcome.stats,
      ...(contactRefreshFailures ? { contactRefreshFailures } : {}),
      ...command,
    });

  let outcome: DiscoveryRunOutcome;
  try {
    // Run 2.0（M0③，默认关闭）：池优先——先对现有公司池做规则预筛；
    // 候选达到阈值就跳过整轮搜索，只有池子不够时才跑一次有界搜索兜底（R3）。
    const usesRun2QuickScan =
      patched(DISCOVERY_RUN2_QUICK_SCAN_PATCH) && input.run2QuickScan === true;
    let run2Prefilter:
      | { poolSize: number; candidates: number; prefilteredOut: number }
      | undefined;
    let requiresProcurementSearch = false;
    if (usesRun2QuickScan) {
      stage = 'quickScan';
      const prefilter = await prefilterProcurementPool(acts.prefilterPool, {
        workspaceId, runId, icpId: input.icpId, ...command,
      }, planId, patched(DISCOVERY_PROCUREMENT_SEARCH_PATCH));
      run2Prefilter = prefilter.pool;
      requiresProcurementSearch = prefilter.requiresProcurementSearch;
    }
    const needSearch = needsDiscoverySearch(usesRun2QuickScan, requiresProcurementSearch,
      run2Prefilter?.candidates, knobs.run2PoolSearchFallbackThreshold);

    let companies = 0;
    let suppressed = 0;
    // Q33② run 总池帽的观测（只在有跳过时出现，旧历史重放形状不变）。
    let poolCapSummary: { cap: number; skipped: number } | undefined;
    if (needSearch) {
    const { queries } = await acts.loadPlanQueries({ workspaceId, planId, ...command });
    queryCount = queries.length;
    stage = 'query';
    // A query that lost a provider to an operation it cannot replay ends with a zero receipt
    // and counts as failed; the plan goes on. The hand-off flag kept below is read by activity
    // code from before 2026-10-28 only: a lost operation is a remnant of an earlier attempt, so a
    // second query in a row is absorbed exactly like the first and never fails the run.
    let previousQueryUnreplayable = false;

    type QueryPlanEntry = (typeof queries)[number];
    type QueryExecutionResult = Awaited<ReturnType<DiscoveryActivities['executeQuery']>>;
    const runQueryActivity = (
      queryOrdinal: number,
      query: QueryPlanEntry,
      handOff: { previousQueryUnreplayable?: true },
    ): Promise<QueryExecutionResult> =>
      modelActs.executeQuery(
        usesQueryReceipts
          ? {
              workspaceId,
              runId,
              planId,
              queryOrdinal,
              queryReceiptMode: DISCOVERY_QUERY_RECEIPT_MODE,
              query,
              ...command,
              ...handOff,
            }
          : { workspaceId, runId, query, ...command, ...handOff },
      );
    /** Folds one query's result into the run totals; true when a provider was lost to an unreplayable call. */
    const accountQueryResult = (query: QueryPlanEntry, r: QueryExecutionResult): boolean => {
      acceptedRaw += r.rawCount;
      if (usesQueryReceipts) {
        const receipt = r.queryReceipt;
        if (!receipt) {
          throw ApplicationFailure.nonRetryable(
            'DISCOVERY_QUERY_RECEIPT_MISSING',
            'DISCOVERY_QUERY_RECEIPT_MISSING',
          );
        }
        perQuery[receipt.queryKey] = receipt;
        quarantinedRaw += receipt.quarantined;
        rejectedRaw += receipt.rejected;
        duplicateRaw += receipt.duplicate;
        governanceDenied += receipt.governanceDenied;
        const prior = perSource[receipt.sourceClass];
        const providers = [
          ...new Set([
            ...(prior?.providers ?? []),
            ...receipt.providers,
          ]),
        ].sort();
        perSource[receipt.sourceClass] = {
          rawCount: (prior?.rawCount ?? 0) + receipt.accepted,
          quarantinedCount:
            (prior?.quarantinedCount ?? 0) + receipt.quarantined,
          rejectedCount: (prior?.rejectedCount ?? 0) + receipt.rejected,
          governanceDenied:
            (prior?.governanceDenied ?? 0) + receipt.governanceDenied,
          duplicateCount: (prior?.duplicateCount ?? 0) + receipt.duplicate,
          usageQuantity:
            (prior?.usageQuantity ?? 0) + receipt.usageQuantity,
          costCents: (prior?.costCents ?? 0) + receipt.costCents,
          providers,
          provider: providers.join('+') || null,
        };
      } else if (usesRawGovernance) {
        quarantinedRaw += r.quarantinedCount;
        rejectedRaw += r.rejectedCount;
        duplicateRaw += r.duplicateCount;
        governanceDenied += r.quarantinedCount + r.rejectedCount;
        perSource[query.source_class] = {
          rawCount: r.rawCount,
          quarantinedCount: r.quarantinedCount,
          rejectedCount: r.rejectedCount,
          duplicateCount: r.duplicateCount,
          provider: r.provider,
        };
      } else {
        perSource[query.source_class] = { rawCount: r.rawCount, provider: r.provider };
      }
      if (decodeDiscoveryStageStop(r) === 'legacy_truncation') legacyQueryTruncation = true;
      // BI-30：数据源已停用、查询被跳过 → 按原因计数（run 至少 PARTIAL，但不算失败）。
      if (isDiscoveryQuerySkipReason(r.skipReason)) {
        skippedQueries[r.skipReason] = (skippedQueries[r.skipReason] ?? 0) + 1;
        skippedQueryCount += 1;
      }
      // Absent in histories recorded before the counter existed: replays keep their status.
      modelExtractions = addQueryModelExtractions(modelExtractions, r.modelExtractions);
      // Absent in histories recorded before the counters existed.
      if (r.taxonomyFallback === true) taxonomyFallbacks += 1;
      if (r.taxonomyModelSkipped === true) taxonomyModelSkips += 1;
      if (r.skippedForLease === true) countLeaseSkips('queries', 1);
      // Absent in histories recorded before the activity absorbed such a loss.
      const lost = r.unreplayable === true;
      if (lost) {
        unreplayableQueries += 1;
        failures += 1;
      }
      return lost;
    };
    /** Counts a failed query, or stops the run under the failure-stop patch. Never returns a result. */
    const accountQueryFailure = (query: QueryPlanEntry, ordinal: number, err: unknown): void => {
      const exhausted = usesQueryReceipts ? exhaustedQuery(err, ordinal) : undefined;
      if (exhausted && patched(QUERY_ABANDONMENT_PATCH)) {
        exhaustedQueries.push(exhausted);
        failures++;
        return;
      }
      if (isExecutionControlError(err)) throw err;
      // Preserve the historical stop for failures without an eligible exhaustion marker.
      if (usesQueryReceipts && patched(DISCOVERY_QUERY_FAILURE_STOP_PATCH)) throw err;
      failures += 1;
      if (!usesQueryReceipts) {
        perSource[query.source_class] = {
          rawCount: 0,
          provider: null,
          error: 'QUERY_EXECUTION_FAILED',
        };
      }
    };

    // A query that lost a provider to an operation it cannot replay ends with a zero receipt
    // and counts as failed; the plan goes on. The hand-off flag below is read by activity code
    // from before 2026-10-28 only: a lost operation is a remnant of an earlier attempt, so a
    // second query in a row is absorbed exactly like the first and never fails the run.
    if (patched(DISCOVERY_QUERY_BATCH_PATCH)) {
      // Two queries at a time: each is a search fan-out plus per-domain model calls, and the
      // batch halves the stage's wall clock. Accounting stays deterministic and in plan order;
      // a failure still stops the run (under the failure-stop patch) after the batch settles.
      for (let start = 0; start < queries.length; start += knobs.discoveryQueryBatchSize) {
        const batch = queries
          .slice(start, start + knobs.discoveryQueryBatchSize)
          .map((query, offset) => [start + offset, query] as const);
        // Named only when set, so histories recorded before the hand-off replay unchanged.
        const handOff: { previousQueryUnreplayable?: true } = previousQueryUnreplayable
          ? { previousQueryUnreplayable: true }
          : {};
        const settled = await Promise.allSettled(
          batch.map(([queryOrdinal, query]) => runQueryActivity(queryOrdinal, query, handOff)),
        );
        let everyQueryLost = batch.length > 0;
        // 先折叠所有已成功查询，再处理失败：失败会（在 failure-stop patch 下）立即停 run，
        // 若按计划顺序边走边抛，排在失败查询之后的成功查询——它的收据已经落盘——就进不了
        // FAILED 收尾统计，finalize 的收据核对会以 FINALIZE_DRIFT 拒绝整轮（2026-11-03 实踩）。
        for (const [offset, [, query]] of batch.entries()) {
          const outcome = settled[offset]!;
          if (outcome.status === 'fulfilled') {
            if (!accountQueryResult(query, outcome.value)) everyQueryLost = false;
          } else {
            everyQueryLost = false;
          }
        }
        for (const [offset, [, query]] of batch.entries()) {
          const outcome = settled[offset]!;
          if (outcome.status !== 'fulfilled') accountQueryFailure(query, start + offset, outcome.reason);
        }
        previousQueryUnreplayable = everyQueryLost;
      }
    } else {
      for (const [queryOrdinal, query] of queries.entries()) {
        // Named only when set, so histories recorded before the hand-off replay unchanged. The
        // annotation keeps the flag's control-flow type out of the activity result's inference.
        const handOff: { previousQueryUnreplayable?: true } = previousQueryUnreplayable
          ? { previousQueryUnreplayable: true }
          : {};
        try {
          previousQueryUnreplayable = accountQueryResult(
            query,
            await runQueryActivity(queryOrdinal, query, handOff),
          );
        } catch (err) {
          previousQueryUnreplayable = false;
          accountQueryFailure(query, queryOrdinal, err);
        }
      }
    }
    stage = 'canonicalize';
    const canonical = await acts.canonicalizeRun({ workspaceId, runId, ...command,
      ...(exhaustedQueries.length ? { exhaustedQueries } : {}),
    });
    for (const result of canonical.recoveredQueries ?? []) {
      // The receipt won the race against abandonment but Temporal missed the completion.
      failures--;
      accountQueryResult(queries[result.queryReceipt!.queryOrdinal]!, result);
    }
    abandonedQueries = exhaustedQueries.length - (canonical.recoveredQueries?.length ?? 0);
    companies = canonical.companies;
    suppressed = canonical.suppressed;
    poolCapSummary = canonical.poolCap;
    }

    // M0⑥ 影子模式：老路径是主产出；同一 run 上再跑一遍新快扫（不物化名单）用于对比召回与一致率。
    const usesRun2Shadow =
      !usesRun2QuickScan &&
      patched(DISCOVERY_RUN2_SHADOW_PATCH) &&
      input.run2Shadow === true;
    let shadowQuick:
      | {
          judged: number;
          verdicts: Record<string, number>;
          fallbackPerCompany: number;
          ruleFallback: number;
          failed: number;
          skipped: number;
        }
      | undefined;
    let shadowDiff:
      | {
          legacyJudged: number;
          legacyPositive: number;
          shadowJudged: number;
          shadowPositive: number;
          agreement: number;
          compared: number;
          recallNotLower: boolean;
        }
      | undefined;
    if (usesRun2Shadow) {
      stage = 'quickScan';
      await acts.prefilterPool({ workspaceId, runId, icpId: input.icpId, ...command });
      shadowQuick = await quickScanActs.quickJudgeBatch({
        workspaceId,
        runId,
        icpId: input.icpId,
        ...command,
      });
    }

    // Run 2.0（M0③）：快扫出口——搜索兜底跑过一轮后再预筛一次纳新，然后批量粗判与临时候选物化。
    if (usesRun2QuickScan) {
      if (needSearch) {
        run2Prefilter = await acts.prefilterPool({
          workspaceId,
          runId,
          icpId: input.icpId,
          ...(requiresProcurementSearch ? { planId, afterProcurementSearch: true } : {}),
          ...command,
        });
      }
      await acts.markRunPhase({ workspaceId, runId, phase: 'quick_started' });
      const quick = await quickScanActs.quickJudgeBatch({
        workspaceId,
        runId,
        icpId: input.icpId,
        ...command,
      });
      const provisional = await acts.materializeProvisionalLeads({
        workspaceId,
        runId,
        icpId: input.icpId,
        ...command,
      });

      // M0④：深挖——每家公司一个子工作流（父并发 16，500 仅为活动读批次）。被 RequestCancel 时停止推进新公司、
      // 取消在飞子工作流，未完成公司标 skipped(DEEP_STOPPED)，run 以 CANCELLED 收尾（可续：下一次 run 重新排队）。
      await acts.markRunPhase({ workspaceId, runId, phase: 'quick_done' });
      let deepTargets: { companyIds: string[] };
      if (patched(DISCOVERY_DEEP_TARGET_PAGINATION_PATCH)) {
        const companyIds: string[] = [];
        let cursor: string | undefined;
        const requestedTarget = input.deliveryTarget === 'all' ? undefined : (input.deliveryTarget ?? 500);
        let previousCursor: string | undefined;
        let pageCount = 0;
        do {
          if (++pageCount > 1_000) {
            throw ApplicationFailure.nonRetryable('DISCOVERY_DEEP_PAGE_LIMIT', 'DISCOVERY_DEEP_PAGE_LIMIT');
          }
          const remaining = requestedTarget === undefined ? 500 : Math.min(500, requestedTarget - companyIds.length);
          if (remaining <= 0) break;
          const page = await acts.listDeepTargets({ workspaceId, runId, cursor, limit: remaining });
          companyIds.push(...page.companyIds);
          if (page.nextCursor !== undefined && page.nextCursor === previousCursor) {
            throw ApplicationFailure.nonRetryable('DISCOVERY_DEEP_CURSOR_STALLED', 'DISCOVERY_DEEP_CURSOR_STALLED');
          }
          previousCursor = page.nextCursor;
          cursor = page.nextCursor;
        } while (cursor && (requestedTarget === undefined || companyIds.length < requestedTarget));
        deepTargets = { companyIds: [...new Set(companyIds)].slice(0, requestedTarget) };
      } else {
        // Preserve the old single-activity command for histories created before
        // pagination was introduced.  The patch marker keeps those histories
        // replayable without issuing new activity calls.
        deepTargets = await acts.listDeepTargets({ workspaceId, runId });
      }
      await acts.markRunPhase({ workspaceId, runId, phase: 'deep_started' });
      // 巡检（2026-11-04）：进入深挖后失败记录应写 'deep'；patch 前记录的旧历史重放保持原值。
      if (patched(DISCOVERY_DEEP_STAGE_LABEL_PATCH)) stage = 'deep';
      let deepStopped = false;
      try {
        let cursor = 0;
        const runCompany = async (): Promise<void> => {
          while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= deepTargets.companyIds.length) return;
            const companyId = deepTargets.companyIds[index]!;
            const result = await executeChild(companyPipelineWorkflow, {
              workflowId: `discovery-${runId}-company-${companyId}`,
              args: [
                {
                  workspaceId,
                  runId,
                  icpId: input.icpId,
                  companyId,
                  ...command,
                  enrichmentSlot: index,
                  ...(input.manufacturerNetworkExecution ? { manufacturerNetworkExecution: input.manufacturerNetworkExecution } : {}),
                },
              ],
            });
            if (result.contactRefreshFailed) contactRefreshFailures++;
          }
        };
        await Promise.all(
          Array.from(
            { length: Math.min(knobs.deepCompanyConcurrency, deepTargets.companyIds.length) },
            () => runCompany(),
          ),
        );
      } catch (error) {
        if (!isCancellation(error)) throw error;
        deepStopped = true;
      }
      if (deepStopped) {
        await CancellationScope.nonCancellable(async () => {
          await acts.skipUnfinishedDeepJobs({ workspaceId, runId, errorCode: 'DEEP_STOPPED' });
          const deepSummary = await acts.deepStageSummary({ workspaceId, runId });
          await finalize({
            status: 'CANCELLED',
            stats: {
              ...queryStats(),
              ...skipStats(),
              ...extractionStats(),
              companies,
              suppressed,
              quickScan: {
                ...(run2Prefilter ?? { poolSize: 0, candidates: 0, prefilteredOut: 0 }),
                ...quick,
                leads: provisional.leads,
              },
              deep: {
                ...deepSummary,
                targets: deepTargets.companyIds.length,
                stopped: true,
              },
            },
          });
        });
        return;
      }
      const deepSummary = await acts.deepStageSummary({ workspaceId, runId });
      await acts.markRunPhase({ workspaceId, runId, phase: 'deep_done' });
      // Phase 1：Run 2.0 深挖收尾补回持续信号监控注册（版本化 patch 保护旧历史重放，尽力而为不阻塞交付）。
      let run2Watches: { candidates: number; registered: number } | undefined;
      if (patched(DISCOVERY_RUN2_WATCHES_PATCH) && deepTargets.companyIds.length > 0) {
        try {
          const w = await signalActs.registerWatchesForRun({
            workspaceId,
            runId,
            icpId: input.icpId,
            ...command,
          });
          run2Watches = { candidates: w.candidates, registered: w.registered };
        } catch (error) {
          if (isExecutionControlError(error)) throw error;
        }
      }
      // M0⑥ 告警：预算耗尽 / 失败率 >30% / 超过 30 分钟未完成 → stats.alerts（站内通知与运维共用）。
      const elapsed = await acts.runElapsedMinutes({ workspaceId, runId });
      const { status: quickStatus, alerts } = summarizeRun2Outcome({
        quick,
        deepSummary,
        deepTargetCount: deepTargets.companyIds.length,
        elapsedMinutes: elapsed.minutes,
        legacyQueryTruncation,
        queryWorkSkipped: Boolean(leaseSkips.queries || unreplayableQueries || abandonedQueries),
        prefilterCandidates: run2Prefilter?.candidates ?? 0,
      });
      outcome = {
        status: quickStatus,
        stats: {
          ...queryStats(),
          ...skipStats(),
          ...extractionStats(),
          ...leaseStats(),
          ...(unreplayableQueries ? { unreplayableSkips: { queries: unreplayableQueries } } : {}),
          companies,
          suppressed,
          quickScan: {
            ...(run2Prefilter ?? { poolSize: 0, candidates: 0, prefilteredOut: 0 }),
            ...quick,
            leads: provisional.leads,
          },
          deep: { ...deepSummary, targets: deepTargets.companyIds.length, stopped: false },
          ...(run2Watches ? { watches: { registered: run2Watches.registered, of: run2Watches.candidates } } : {}),
          ...(alerts.length ? { alerts } : {}),
        },
      };
      await finalize(outcome);
      return;
    }

    // 官网画像（G3 5.4b）：Fit 之前以已建档公司为主体抓首页与 Impressum（慢 → 长活动）；
    // 尽力而为，失败不影响 run 状态，控制错误照旧上抛。patch 守卫：旧历史重放不产生新命令。
    let websiteProfile: WebsiteProfileTotals = { profiled: 0, matched: 0 };
    // Set when the stage ended on an error absorbed below: the companies after it go to fit
    // without their profile, so the run cannot report DONE. Derived from recorded history only.
    let websiteProfileStageFailed = false;
    if (patched(DISCOVERY_WEBSITE_PROFILE_PATCH)) {
      stage = 'websiteProfile';
      try {
        const profileArgs = { workspaceId, runId, icpId: input.icpId, ...command };
        // Historical results can truncate a stage even if they also return a cursor.
        let profileContinuation: { startIndex: number; previousUnreplayable: boolean } | undefined;
        do {
          const pass = await signalActs.profileWebsitesForRun(
            profileContinuation === undefined ? profileArgs : { ...profileArgs, ...profileContinuation },
          );
          websiteProfile =
            profileContinuation === undefined ? pass : addWebsiteProfilePass(websiteProfile, pass);
          countLeaseSkips('websiteProfile', pass.skippedForLease);
          profileContinuation =
            typeof pass.nextIndex === 'number' && !decodeDiscoveryStageStop(pass)
              ? { startIndex: pass.nextIndex, previousUnreplayable: pass.previousUnreplayable === true }
              : undefined;
        } while (profileContinuation !== undefined);
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
        /* 画像是 Fit 的补充证据，失败时 Fit 仍按已有信息判定 */
        websiteProfileStageFailed = true;
      }
    }

    // ICP 资格门：判定本次归一出的公司是否为该 ICP 的真实目标客户（评测驱动）
    stage = 'fit';
    const fitArgs = { workspaceId, runId, icpId: input.icpId, ...command };
    // Each activity hands the companies it did not reach to the next one. A result recorded
    // before the hand-off has no cursor, so replaying that history schedules nothing new.
    let fit: FitTotals | undefined;
    let fitContinuation: { afterCompanyId: string; previousCallCut: boolean } | undefined;
    do {
      const pass = await modelActs.qualifyFitForRun(
        fitContinuation === undefined ? fitArgs : { ...fitArgs, ...fitContinuation },
      );
      fit = fit === undefined ? pass : addFitPass(fit, pass);
      countLeaseSkips('fit', pass.skippedForLease);
      fitContinuation =
        typeof pass.nextCompanyId === 'string'
          ? { afterCompanyId: pass.nextCompanyId, previousCallCut: pass.previousCallCut === true }
          : undefined;
    } while (fitContinuation !== undefined);

    // M0⑥：老路径的 fit 判定已经落库，取它与影子快扫判定的对比（召回/一致率）写 run_shadow_diff。
    if (usesRun2Shadow) {
      shadowDiff = await acts.recordRunShadowDiff({
        workspaceId,
        runId,
        icpId: input.icpId,
        shadowFallback: shadowQuick?.ruleFallback ?? 0,
        ...command,
      });
    }

    // 富集（Waterfall 富化段）：只给过了本 run ICP fit 门的高价值公司补 GLEIF 法律身份 + 母子关系（快事实，2 分钟活动）
    stage = 'enrich';
    const enrichArgs = { workspaceId, runId, icpId: input.icpId, ...command };
    // An absent cursor or a recorded truncation ends this stage.
    let enrich: EnrichTotals | undefined;
    let enrichIndex: number | undefined;
    do {
      const pass = await acts.enrichRun(
        enrichIndex === undefined ? enrichArgs : { ...enrichArgs, startIndex: enrichIndex },
      );
      enrich = enrich === undefined ? pass : addEnrichPass(enrich, pass);
      countLeaseSkips('enrich', pass.skippedForLease);
      enrichIndex = typeof pass.nextIndex === 'number' && !decodeDiscoveryStageStop(pass) ? pass.nextIndex : undefined;
    } while (enrichIndex !== undefined);

    // 信号富集（数字足迹 + 结构化收割）：慢且时变，走独立长活动 + heartbeat；失败不拖垮整个 run
    let signals: {
      matched: number;
      enriched: number;
      provider: string | null;
      budgetTruncated?: boolean;
      skippedSubjects?: number;
      unreplayable?: number;
      skippedForLease?: number;
      /** Companies that lost a signal source to a dropped connection; present only when > 0. */
      transportFailed?: number;
    } = {
      matched: 0,
      enriched: 0,
      provider: null,
    };
    stage = 'signals';
    try {
      signals = await signalActs.enrichSignalsRun({ workspaceId, runId, icpId: input.icpId, ...command });
      countLeaseSkips('signals', signals.skippedForLease);
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      /* 信号富集是尽力而为的富化，失败不影响 run 状态 */
    }

    // 具名联系人发现（P0：run 内接线）：对 fit=match 的公司跑已启用的联系人适配器，
    // 无 lawful basis 时活动自身 fail-closed 返回 skipped；best-effort，失败不影响 run 状态。
    let contacts:
      | {
          companies: number;
          people: number;
          emails: number;
          phones: number;
          skipped: boolean;
          reason?: string;
          failed?: number;
          budgetTruncated: boolean;
          stopReason?: DiscoveryStageStop;
          nextCursor?: string;
          skippedForDeadline?: number;
          /** Companies left because the admission lease had no room for them. */
          skippedForLease?: number;
          diagnostics?: Record<string, number>;
          /** D7: derived contact-stage sub-account summary (microusd as decimal strings). */
          contactBudget?: {
            accountKey: string;
            capMicrousd: string;
            spentMicrousd: string;
            exhausted: boolean;
          };
          /** M3: automated email completion totals. */
          emailGuess?: {
            enabled: true;
            emaillessContacts: number;
            attempted: number;
            probes: number;
            persisted: number;
            verified: number;
            risky: number;
            blocked: number;
            failed: number;
          };
        }
      | undefined;
    if (patched(DISCOVERY_RUN_CONTACTS_PATCH)) {
      stage = 'contacts';
      try {
        if (!patched(DISCOVERY_CONTACT_PAGINATION_PATCH)) {
          contacts = await signalActs.discoverRunContacts({
            workspaceId,
            runId,
            icpId: input.icpId,
            ...command,
          });
          countLeaseSkips('contacts', contacts.skippedForLease);
        } else {
          const storedContinuation = await acts.readContactContinuation({ workspaceId, runId, ...(input.resumeRunId ? { resumeRunId: input.resumeRunId } : {}) });
          let cursor: string | undefined = storedContinuation.cursor;
          const snapshotAt = storedContinuation.snapshotAt;
          const expectedCandidateHash = storedContinuation.candidateHash;
          let previousCursor: string | undefined;
          let pageCount = 0;
          let merged: NonNullable<typeof contacts> | undefined;
          do {
            if (++pageCount > 1_000) {
              throw ApplicationFailure.nonRetryable('DISCOVERY_CONTACT_PAGE_LIMIT', 'DISCOVERY_CONTACT_PAGE_LIMIT');
            }
            const page = await signalActs.discoverRunContacts({
              workspaceId,
              runId,
              icpId: input.icpId,
              limit: input.deliveryTarget === 'all'
                ? 1_000 : (input.deliveryTarget ?? 500),
              ...(cursor ? { cursor } : {}),
              snapshotAt,
              ...(input.resumeRunId && expectedCandidateHash ? { resumeRunId: input.resumeRunId, expectedCandidateHash } : {}),
              ...command,
            });
            countLeaseSkips('contacts', page.skippedForLease);
            const diagnostics = {
              ...(merged?.diagnostics ?? {}),
              ...(page.diagnostics ?? {}),
            };
            for (const [key, value] of Object.entries(page.diagnostics ?? {})) {
              diagnostics[key] = (merged?.diagnostics?.[key] ?? 0) + value;
            }
            if (page.nextCursor !== undefined && page.nextCursor === previousCursor) {
              throw ApplicationFailure.nonRetryable('DISCOVERY_CONTACT_CURSOR_STALLED', 'DISCOVERY_CONTACT_CURSOR_STALLED');
            }
            previousCursor = page.nextCursor;
            const emailGuess = merged?.emailGuess || page.emailGuess
              ? {
                  enabled: true as const,
                  emaillessContacts: (merged?.emailGuess?.emaillessContacts ?? 0) + (page.emailGuess?.emaillessContacts ?? 0),
                  attempted: (merged?.emailGuess?.attempted ?? 0) + (page.emailGuess?.attempted ?? 0),
                  probes: (merged?.emailGuess?.probes ?? 0) + (page.emailGuess?.probes ?? 0),
                  persisted: (merged?.emailGuess?.persisted ?? 0) + (page.emailGuess?.persisted ?? 0),
                  verified: (merged?.emailGuess?.verified ?? 0) + (page.emailGuess?.verified ?? 0),
                  risky: (merged?.emailGuess?.risky ?? 0) + (page.emailGuess?.risky ?? 0),
                  blocked: (merged?.emailGuess?.blocked ?? 0) + (page.emailGuess?.blocked ?? 0),
                  failed: (merged?.emailGuess?.failed ?? 0) + (page.emailGuess?.failed ?? 0),
                }
              : undefined;
            merged = {
              companies: (merged?.companies ?? 0) + page.companies,
              people: (merged?.people ?? 0) + page.people,
              emails: (merged?.emails ?? 0) + page.emails,
              phones: (merged?.phones ?? 0) + page.phones,
              skipped: (merged?.skipped ?? true) && page.skipped,
              failed: (merged?.failed ?? 0) + (page.failed ?? 0) || undefined,
              budgetTruncated: Boolean(merged?.budgetTruncated || page.budgetTruncated),
              stopReason: page.stopReason,
              skippedForDeadline: (merged?.skippedForDeadline ?? 0) + (page.skippedForDeadline ?? 0) || undefined,
              skippedForLease: (merged?.skippedForLease ?? 0) + (page.skippedForLease ?? 0) || undefined,
              ...(Object.keys(diagnostics).length ? { diagnostics } : {}),
              ...(emailGuess ? { emailGuess } : {}),
              nextCursor: page.nextCursor,
            };
            await acts.persistContactContinuation({
              workspaceId,
              runId,
              cursor: page.nextCursor ?? null,
              snapshotAt,
              candidateHash: page.candidateHash ?? expectedCandidateHash ?? '',
            });
            cursor = page.skippedForLease ? undefined : page.nextCursor;
          } while (cursor);
          contacts = merged;
        }
      } catch (error) {
        // Resume binding and frozen-result validation are admission failures.
        // Do not downgrade them to best-effort contact enrichment, otherwise a
        // changed candidate set could silently continue under the old cursor.
        if (isExecutionControlError(error)
          || (error instanceof Error && (error.message.startsWith('CONTACT_RESUME_')
            || error.message === 'CONTACT_RESULT_SET_SNAPSHOT_INVALID'))) throw error;
        /* 联系人发现是尽力而为的补全，普通 provider 失败不影响 run 状态 */
      }
    }

    // 从 ICP 短名单自动注册网站变更监控（#4 loop）：对本 run ICP fit=match 公司建 web_watch，交给 intentSweep 持续盯变更。
    // best-effort（每家一次 sitemap 探测，慢）→ 长活动；失败不影响 run 状态。
    let watches: {
      candidates: number;
      registered: number;
      skippedSubjects?: number;
      unreplayable?: number;
      skippedForLease?: number;
    } = {
      candidates: 0,
      registered: 0,
    };
    stage = 'watches';
    try {
      watches = await signalActs.registerWatchesForRun({ workspaceId, runId, icpId: input.icpId, ...command });
      countLeaseSkips('watches', watches.skippedForLease);
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      /* 监控注册是尽力而为的收口，失败不影响 run 状态 */
    }

    // 专利缓存冷启动预热（scale-safe #89）：对本 run fit=match 公司 enqueue patent_lookup_request，populates 刷新队列。
    // cheap upsert（非慢活动）→ 走常规 2 分钟活动；best-effort，失败不影响 run 状态。
    let patentEnqueue: { candidates: number; enqueued: number } = { candidates: 0, enqueued: 0 };
    stage = 'patentEnqueue';
    try {
      patentEnqueue = await acts.enqueuePatentLookupsForRun({ workspaceId, runId, icpId: input.icpId, ...command });
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      /* 专利预热是尽力而为的收口，失败不影响 run 状态 */
    }

    const skippedForCountLimit = fit.skippedForCountLimit ?? 0;
    const contactStop = decodeDiscoveryStageStop(contacts);
    const legacyTruncation =
      (fit.skippedForBudget ?? 0) > skippedForCountLimit ||
      legacyQueryTruncation ||
      Boolean(decodeDiscoveryStageStop(enrich) || decodeDiscoveryStageStop(signals) || decodeDiscoveryStageStop(websiteProfile)) ||
      contactStop === 'legacy_truncation';
    // G3 5.5：按公司跳过的被拒主体（tombstone/SUPPRESSED/失效）意味着漏了活儿 → 至少 PARTIAL。
    const skippedSubjects =
      (websiteProfile.skippedSubjects ?? 0) +
      (signals.skippedSubjects ?? 0) +
      (watches.skippedSubjects ?? 0);
    // Queries and companies skipped because an operation could not be replayed. Absent in
    // results recorded before the counters existed.
    const unreplayableSkips = {
      queries: unreplayableQueries,
      websiteProfile: websiteProfile.unreplayable ?? 0,
      fit: fit.unreplayable ?? 0,
      signals: signals.unreplayable ?? 0,
      watches: watches.unreplayable ?? 0,
    };
    const unreplayableSkipCount = Object.values(unreplayableSkips).reduce((sum, count) => sum + count, 0);
    // A signal source lost to a dropped connection is work left undone: the company keeps the
    // sources it did get (it stays in the stage's `of` count), but the run is at least PARTIAL.
    const transportFailedSkips = signals.transportFailed ?? 0;
    const leaseSkipCount = Object.values(leaseSkips).reduce((sum, count) => sum + count, 0);
    let status = resolveRunStatus({
      failures,
      totalQueries: queryCount,
      stageTruncated: legacyTruncation || skippedForCountLimit > 0 || contactStop === 'deadline',
      skippedSubjects,
      // Absent in histories recorded before the counter existed: replays keep their status.
      fitUnjudged: fit.unjudged ?? 0,
      skippedQueries: skippedQueryCount,
      droppedExtractions: modelExtractions.failed,
      unreplayableSkips: unreplayableSkipCount,
      transportFailedSkips,
      profileStageFailed: websiteProfileStageFailed,
      leaseSkips: leaseSkipCount,
    });
    if (usesRawGovernance && governanceDenied > 0) {
      status = acceptedRaw === 0 ? 'FAILED' : status === 'DONE' ? 'PARTIAL' : status;
    }
    // Every extraction the run made failed and nothing was accepted: an upstream outage, not a
    // thin market. FAILED keeps the plan READY for another run (BI-25) instead of consuming it.
    if (
      modelExtractions.invoked > 0 &&
      modelExtractions.failed === modelExtractions.invoked &&
      acceptedRaw === 0
    ) {
      status = 'FAILED';
    }
    // The lease cut the query stage short and no query brought a single accepted record (the run
    // started late, say): the run found nothing, so it ends FAILED rather than a PARTIAL that marks
    // the plan EXECUTED. FAILED keeps the plan READY for another run (BI-25); since P1 an EXECUTED
    // plan can also be rerun with a fresh attemptId, so a consumed grant no longer bricks it.
    if ((leaseSkips.queries ?? 0) > 0 && acceptedRaw === 0) {
      status = 'FAILED';
    }
    outcome = {
      status,
      stats: {
        ...queryStats(),
        ...skipStats(),
        ...extractionStats(),
        // Shown only when a company was skipped, so runs without a skip keep their stats shape.
        ...(unreplayableSkipCount > 0 ? { unreplayableSkips } : {}),
        // Q33② 总池帽达界：只在真跳过时出现。
        ...(poolCapSummary ? { poolCap: poolCapSummary } : {}),
        ...(transportFailedSkips > 0 ? { transportFailed: { signals: transportFailedSkips } } : {}),
        ...leaseStats(),
        // Shown only when it happened; neither changes the status (the queries ran).
        ...(taxonomyFallbacks > 0 ? { taxonomyFallback: taxonomyFallbacks } : {}),
        ...(taxonomyModelSkips > 0 ? { taxonomyModelSkipped: taxonomyModelSkips } : {}),
        companies,
        suppressed,
        fit: fit.verdicts,
        fitUnjudged: fit.unjudged ?? 0,
        ...(skippedForCountLimit ? { skippedForCountLimit: { fit: skippedForCountLimit } } : {}),
        ...(contacts?.skippedForDeadline ? { skippedForDeadline: { contacts: contacts.skippedForDeadline } } : {}),
        ...(legacyTruncation ? { legacyTruncation: true } : {}),
        skippedSubjects,
        websiteProfile: {
          profiled: websiteProfile.profiled,
          matched: websiteProfile.matched,
          unclassified: websiteProfile.unclassified ?? 0,
          // Stats only (no command, replay-safe); results recorded before the counter existed report 0.
          backfilled: websiteProfile.backfilled ?? 0,
          // Shown only when the stage was cut short, so other runs keep their stats shape.
          ...(websiteProfileStageFailed ? { stageFailed: true } : {}),
        },
        enrich: { matched: enrich.matched, of: enrich.enriched, provider: enrich.provider },
        signals: { matched: signals.matched, of: signals.enriched, provider: signals.provider },
        ...(contacts ? { contacts } : {}),
        watches: { registered: watches.registered, of: watches.candidates },
        patentEnqueue: { enqueued: patentEnqueue.enqueued, of: patentEnqueue.candidates },
        // M0⑥：影子对比只在影子 run 上出现（新旧召回/一致率，连续两轮召回不降才切默认）。
        ...(shadowDiff ? { shadow: { ...shadowQuick, ...shadowDiff } } : {}),
        queries: queryCount,
        failures,
      },
    };
  } catch (error) {
    // BI-25：阶段失败（重试用尽、控制错误、超时或取消）不能让 run 永远停在 RUNNING。先记 FAILED
    // 再抛原错误，工作流照旧失败、控制错误照旧可见。只处理 Temporal 上报的失败：工作流代码自身的
    // 缺陷让工作流任务失败并重试，修好的版本还能接着跑，不在这里收尾。只在收尾之前的阶段生效：
    // 正常收尾本身失败时不再补写，免得覆盖一次可能已提交的结果。授权前的旧历史跳过（其
    // finalizeRun 会被 parked）；patch 守卫让旧历史重放时命令序列不变。补写放在不可取消的作用域里，
    // 取消的 run 也能收尾；补写失败时以阶段错误为准。
    if (
      error instanceof TemporalFailure &&
      patched(DISCOVERY_FAILURE_FINALIZE_PATCH)
    ) {
      try {
        await CancellationScope.nonCancellable(() =>
          finalize({
            status: 'FAILED',
            stats: {
              ...queryStats(),
              ...skipStats(),
              ...extractionStats(),
              // A run the lease cut short before a later stage failed says so (stats only).
              ...leaseStats(),
              queries: queryCount,
              failures,
              failure: describeDiscoveryRunFailure(stage, error),
            },
          }),
        );
      } catch {
        /* 阶段错误才是要报告的结果，收尾写入失败不能顶替它 */
      }
    }
    throw error;
  }
  await finalize(outcome);
}
