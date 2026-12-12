import type { Prisma } from '@prisma/client';
import { MAX_QUERY_PLANNER_QUERIES } from '../discovery/execution-envelope';
import {
  applyQueryCoverageLedger,
  formatQueryCoveragePlannerNote,
  loadQueryCoverageHistory,
  type QueryCoverageObservation,
} from '../discovery/query-coverage-ledger';
import { targetCountryCodes } from '../discovery/search-localization';
import {
  allocateBanditSourceQuotas,
  formatBanditAllocationNote,
  loadBanditSourceYieldArms,
  type BanditSourceAllocationPlan,
  type BanditSourceArmInput,
} from '../discovery/source-yield-allocator';
import type { PlanQueryShape } from '../discovery/icp-to-cpv';
import { applyBanditSourceBudgets, withBanditAllocationNote } from '../discovery/plan-query-sources';

export interface AdaptiveQueryPlanSignals {
  readonly targetCountryIso2s: readonly string[];
  readonly industryCode: string | null;
  readonly banditArms: readonly BanditSourceArmInput[];
  readonly coverageHistory: readonly QueryCoverageObservation[];
  readonly historyUnavailable?: readonly ('source_yield' | 'query_coverage')[];
}

function extractPrimaryIndustryCode(companyAttributes: unknown): string | null {
  const attrs = (companyAttributes ?? {}) as Record<string, unknown>;
  if (typeof attrs.industry === 'string') return attrs.industry;
  if (Array.isArray(attrs.industry) && typeof attrs.industry[0] === 'string') {
    return attrs.industry[0];
  }
  return null;
}

/**
 * Loads zero-PII adaptive planning signals (Wave 4 Pillar 5.1 Bandit source-yield arms +
 * Pillar 5.2 Query Coverage Ledger history) inside the workspace RLS transaction.
 */
export async function loadAdaptiveQueryPlanSignals(
  tx: Prisma.TransactionClient,
  input: {
    readonly workspaceId: string;
    readonly icpId: string;
    readonly icp: { targetMarkets: Prisma.JsonValue; companyAttributes: Prisma.JsonValue } | null;
    readonly providerKeys: readonly string[];
  },
): Promise<AdaptiveQueryPlanSignals> {
  const targetCountryIso2s = targetCountryCodes({
    filters: { country: input.icp?.targetMarkets },
  }).map((c) => c.toUpperCase());
  const industryCode = extractPrimaryIndustryCode(input.icp?.companyAttributes);
  const hasRawQuery = typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function';
  if (!input.icp || !hasRawQuery) {
    return { targetCountryIso2s, industryCode, banditArms: [], coverageHistory: [],
      historyUnavailable: ['source_yield', 'query_coverage'] };
  }

  const banditCountryScope =
    targetCountryIso2s.length === 1 ? (targetCountryIso2s[0] ?? null) : null;

  const [yieldRead, coverageRead] = await Promise.allSettled([
    loadBanditSourceYieldArms(tx, {
      workspaceId: input.workspaceId,
      icpId: input.icpId,
      country: banditCountryScope,
      countries: targetCountryIso2s,
      industryCode,
      providerKeys: input.providerKeys,
    }),
    loadQueryCoverageHistory(tx, {
      workspaceId: input.workspaceId,
      icpId: input.icpId,
    }),
  ]);
  const historyUnavailable: ('source_yield' | 'query_coverage')[] = [];
  if (yieldRead.status === 'rejected') historyUnavailable.push('source_yield');
  if (coverageRead.status === 'rejected') historyUnavailable.push('query_coverage');
  return {
    targetCountryIso2s, industryCode, historyUnavailable,
    banditArms: yieldRead.status === 'fulfilled' ? yieldRead.value : [],
    coverageHistory: coverageRead.status === 'fulfilled' ? coverageRead.value : [],
  };
}

export function resolveAdaptiveBanditPlan(
  signals: AdaptiveQueryPlanSignals,
  baseSourceBudgets: Readonly<Record<string, number | undefined>>,
  targetCountryCount: number,
): {
  readonly banditPlan: BanditSourceAllocationPlan | undefined;
  readonly sourceBudgets: Readonly<Record<string, number | undefined>>;
  readonly promptNotes: string;
} {
  const hasBanditHistory = signals.banditArms.some(
    (arm) => arm.recalledCandidates > 0 || (arm.totalAttempts ?? 0) > 0 || arm.circuitOpen === true,
  );
  const banditCountryScope =
    signals.targetCountryIso2s.length === 1 ? (signals.targetCountryIso2s[0] ?? null) : null;
  const banditPlan: BanditSourceAllocationPlan | undefined = hasBanditHistory
    ? allocateBanditSourceQuotas({
        arms: signals.banditArms,
        totalQuota: MAX_QUERY_PLANNER_QUERIES,
        country: banditCountryScope,
        industryCode: signals.industryCode,
      })
    : undefined;
  const sourceBudgets = applyBanditSourceBudgets(baseSourceBudgets, banditPlan, {
    targetCountryCount,
  });
  const banditNote = banditPlan ? formatBanditAllocationNote(banditPlan) : null;
  const coverageNote = formatQueryCoveragePlannerNote(
    signals.coverageHistory,
    signals.targetCountryIso2s,
  );
  const promptNotes = [banditNote, coverageNote].filter(Boolean).map((n) => `\n\n${n}`).join('');
  return { banditPlan, sourceBudgets, promptNotes };
}

export function applyAdaptivePostPlanning<Q extends PlanQueryShape>(
  queries: readonly Q[],
  signals: AdaptiveQueryPlanSignals,
  banditPlan: BanditSourceAllocationPlan | undefined,
): Q[] {
  let next = [...queries];
  if (signals.coverageHistory.length > 0) {
    // Let the final market-aware pass trim drill-downs, not a global priority slice here.
    next = applyQueryCoverageLedger(next, signals.coverageHistory, { cap: next.length * 2 }).queries;
  }
  if (banditPlan) {
    next = withBanditAllocationNote(next, banditPlan);
  }
  const first = next[0];
  if (first && signals.historyUnavailable?.length) {
    const reason = signals.historyUnavailable.join(', ');
    next[0] = { ...first, rationale: first.rationale + '\n[history_unavailable] 历史读取失败，本次未采用对应历史信号 ' + reason };
  }
  return next;
}
