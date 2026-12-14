import { REPRESENTATIVE_LEAD_SQL } from '../lead/lead-query-hygiene';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { marketRunJoin, sourceYieldMarkets } from './source-yield-markets';

/**
 * 获客渠道真实合格率统计与动态查询配额分配器（Phase 3 Track 3B + Wave 4 Pillar 5.1）。
 *
 * 将渠道评估口径从「早期召回数 / 粗判 FIT 数」收紧到「最终合格 Lead / 召回候选数」与
 * 平台级零 PII Thompson Sampling Bandit 路由：
 * - 按 `(country, industryCode, sourceKey)` 聚合召回、匹配、`VALID` 邮箱产出与失败率；
 * - 85% 查询名额分配给 Thompson 采样表现较好的来源，15% 用于探索样本不足或新增的来源；
 * - 安全下限/上限权重保护健康源不饿死、单源不垄断，故障/熔断/停用源自动降权至 0。
 */

export const DEFAULT_BANDIT_EXPLOIT_SHARE = 0.85;
export const DEFAULT_BANDIT_EXPLORE_SHARE = 0.15;
export const DEFAULT_BANDIT_FX_CNY_PER_USD = 7.3;
export const DEFAULT_BANDIT_MIN_WEIGHT_FLOOR = 0.05;
export const DEFAULT_BANDIT_MAX_WEIGHT_CEILING = 0.65;
export const DEFAULT_BANDIT_PRIOR_ALPHA = 1.5;
export const DEFAULT_BANDIT_PRIOR_BETA = 3.5;
const BANDIT_HIGH_FAILURE_THRESHOLD = 0.5;
const BANDIT_MIN_ATTEMPTS_FOR_FAILURE_PENALTY = 5;
const BANDIT_UNDERSAMPLED_THRESHOLD = 15;

export interface SourceYieldInput {
  readonly providerKey: string;
  readonly recalledCandidates: number;
  readonly finalQualifiedLeads: number;
  readonly costMicrousd?: number;
}

export interface SourceYieldMetric {
  readonly providerKey: string;
  readonly recalledCandidates: number;
  readonly finalQualifiedLeads: number;
  readonly qualifiedRate: number;
  readonly costMicrousd: number;
  readonly costPerQualifiedLeadUsd: number | null;
}

export type SourceYieldTier = 'high_yield' | 'balanced' | 'low_yield_noise' | 'cold_start';

export interface SourceQuotaAllocation extends SourceYieldMetric {
  readonly effectiveWeight: number;
  readonly share: number;
  readonly allocatedQuota: number;
  readonly tier: SourceYieldTier;
}

export interface AllocateSourceQuotasInput {
  readonly sources: readonly SourceYieldInput[];
  readonly totalQuota: number;
  /** 保留给全渠道均匀探索的最低配额比例（默认 0.10 = 10%）。 */
  readonly minExplorationShare?: number;
  /** 冷启动/小样本渠道的先验合格率（默认 0.15）。 */
  readonly coldStartPriorRate?: number;
  /** 认定为「样本足够，可判定零产噪音」的最小召回样本数（默认 5）。 */
  readonly minSamplesForPenalty?: number;
}

export interface SourceQuotaAllocationPlan {
  readonly totalQuota: number;
  readonly minExplorationShare: number;
  readonly allocations: readonly SourceQuotaAllocation[];
}

function nonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export function computeSourceYieldMetrics(
  rows: readonly SourceYieldInput[],
): SourceYieldMetric[] {
  return rows.map((row) => {
    const recalled = nonNegativeInt(row.recalledCandidates);
    const qualified = Math.min(nonNegativeInt(row.finalQualifiedLeads), recalled > 0 ? recalled : nonNegativeInt(row.finalQualifiedLeads));
    const costMicrousd = nonNegativeInt(row.costMicrousd);
    const qualifiedRate = recalled > 0 ? qualified / recalled : 0;
    const costPerQualifiedLeadUsd =
      qualified > 0
        ? Math.round((costMicrousd / 1_000_000 / qualified) * 1_000_000) / 1_000_000
        : null;
    return {
      providerKey: row.providerKey.trim(),
      recalledCandidates: recalled,
      finalQualifiedLeads: qualified,
      qualifiedRate,
      costMicrousd,
      costPerQualifiedLeadUsd,
    };
  });
}

function classifySourceTier(
  metric: SourceYieldMetric,
  minSamplesForPenalty: number,
): SourceYieldTier {
  if (metric.recalledCandidates < minSamplesForPenalty) return 'cold_start';
  if (metric.finalQualifiedLeads === 0 || metric.qualifiedRate < 0.03) return 'low_yield_noise';
  if (metric.qualifiedRate >= 0.2) return 'high_yield';
  return 'balanced';
}

function computeEffectiveWeight(
  metric: SourceYieldMetric,
  tier: SourceYieldTier,
  coldStartPriorRate: number,
  minSamplesForPenalty: number,
): number {
  if (tier === 'low_yield_noise') {
    return metric.finalQualifiedLeads === 0 ? 0 : metric.qualifiedRate * 0.25;
  }
  if (tier === 'cold_start') {
    const priorWeight = minSamplesForPenalty;
    return (metric.finalQualifiedLeads + priorWeight * coldStartPriorRate) /
      (metric.recalledCandidates + priorWeight);
  }
  return metric.qualifiedRate;
}

function allocateByLargestRemainder(
  shares: readonly number[],
  totalSlots: number,
  baseQuotas: readonly number[],
): number[] {
  if (totalSlots <= 0) return [...baseQuotas];
  const raw = shares.map((share) => share * totalSlots);
  const floors = raw.map((val) => Math.floor(val));
  const quotas = baseQuotas.map((base, idx) => base + floors[idx]!);
  let remaining = totalSlots - floors.reduce((sum, val) => sum + val, 0);
  const ranked = raw
    .map((val, idx) => ({ idx, frac: val - floors[idx]!, share: shares[idx]! }))
    .sort((a, b) => b.frac - a.frac || b.share - a.share || a.idx - b.idx);
  for (let i = 0; i < ranked.length && remaining > 0; i++) {
    quotas[ranked[i]!.idx]! += 1;
    remaining -= 1;
  }
  return quotas;
}

/**
 * 动态重分配各发现渠道的查询配额：
 * 1. 先按 `minExplorationShare` 保障每个渠道的最低探索额度（配额充足时每渠道至少 1 条）；
 * 2. 剩余配额严格按 `finalQualifiedLeads / recalledCandidates`（小样本平滑、0 产噪音源归零）比例分配；
 * 3. 保证各渠道整数配额之和严格等于 `totalQuota`。
 */
export function allocateSourceQueryQuotas(
  input: AllocateSourceQuotasInput,
): SourceQuotaAllocationPlan {
  const totalQuota = nonNegativeInt(input.totalQuota);
  const minExplorationShare = clampUnit(input.minExplorationShare ?? 0.1, 0.1);
  const coldStartPriorRate = clampUnit(input.coldStartPriorRate ?? 0.15, 0.15);
  const minSamplesForPenalty = Math.max(1, nonNegativeInt(input.minSamplesForPenalty ?? 5));

  const metrics = computeSourceYieldMetrics(input.sources).filter((m) => m.providerKey.length > 0);
  if (metrics.length === 0 || totalQuota === 0) {
    return { totalQuota, minExplorationShare, allocations: [] };
  }

  const enriched = metrics.map((metric) => {
    const tier = classifySourceTier(metric, minSamplesForPenalty);
    const effectiveWeight = computeEffectiveWeight(
      metric,
      tier,
      coldStartPriorRate,
      minSamplesForPenalty,
    );
    return { metric, tier, effectiveWeight };
  });

  const weightSum = enriched.reduce((sum, item) => sum + item.effectiveWeight, 0);
  const exploitShares = enriched.map((item) =>
    weightSum > 0 ? item.effectiveWeight / weightSum : 1 / enriched.length,
  );
  const explorationPerSource = minExplorationShare / enriched.length;
  const blendedShares = exploitShares.map(
    (exploit) => explorationPerSource + (1 - minExplorationShare) * exploit,
  );

  // Guarantee minimum 1 slot per enabled source whenever totalQuota covers all sources
  const minFloorPerSource = totalQuota >= enriched.length ? 1 : 0;
  const baseQuotas = enriched.map(() => minFloorPerSource);
  const remainingSlots = totalQuota - minFloorPerSource * enriched.length;
  const finalQuotas = allocateByLargestRemainder(
    weightSum > 0 ? exploitShares : blendedShares,
    remainingSlots,
    baseQuotas,
  );

  const allocations: SourceQuotaAllocation[] = enriched
    .map((item, idx) => ({
      ...item.metric,
      effectiveWeight: Math.round(item.effectiveWeight * 10_000) / 10_000,
      share: totalQuota > 0 ? Math.round((finalQuotas[idx]! / totalQuota) * 10_000) / 10_000 : 0,
      allocatedQuota: finalQuotas[idx]!,
      tier: item.tier,
    }))
    .sort((a, b) => b.allocatedQuota - a.allocatedQuota || b.qualifiedRate - a.qualifiedRate || a.providerKey.localeCompare(b.providerKey));

  return {
    totalQuota,
    minExplorationShare,
    allocations,
  };
}

/**
 * 面向查询规划器的可读配额建议摘要（无历史样本时返回 null）。
 */
export function formatSourceYieldAllocationNote(plan: SourceQuotaAllocationPlan): string | null {
  if (plan.allocations.length === 0) return null;
  const lines = plan.allocations.map(
    (row) =>
      `- ${row.providerKey}：建议配额 ${row.allocatedQuota}/${plan.totalQuota}（最终合格率 ${(row.qualifiedRate * 100).toFixed(1)}%，${row.finalQualifiedLeads}/${row.recalledCandidates}，档位=${row.tier}）`,
  );
  return ['按最终合格 Lead 产出动态分配的渠道查询配额建议：', ...lines].join('\n');
}

type RawQueryExecutor = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** Keep the two materialization paths under the same attribution window and ICP. */
function sourceAttributionInWindow(workspaceId: string, icpId: string | null, windowDays: number): Prisma.Sql {
  return Prisma.sql`
    SELECT source.run_id, source.query_key, source.canonical_company_id, source.provider_key, source.created_at
    FROM (
      SELECT workspace_id, run_id, query_key, canonical_company_id, provider_key, created_at
      FROM discovery_company_materialization_outcome
      WHERE workspace_id = ${workspaceId}::uuid
        AND outcome = 'CANONICALIZED' AND canonical_company_id IS NOT NULL
        AND created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      UNION ALL
      SELECT workspace_id, run_id, query_key, canonical_company_id, provider_key, created_at
      FROM discovery_source_company_attribution
      WHERE workspace_id = ${workspaceId}::uuid
        AND created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
    ) source
    JOIN discovery_run dr ON dr.workspace_id = source.workspace_id AND dr.id = source.run_id
    WHERE (${icpId}::uuid IS NULL OR dr.icp_id = ${icpId}::uuid)
  `;
}


/**
 * 从 `source_yield_ledger` 与真实 `lead` 表对齐读取各渠道的最终合格 Lead 产出：
 * 仅将 `queue = 'recommended'` 或已进入 `QUALIFIED`/`CONTACTED`/`CONVERTED` 且非 `REJECTED`/`SUPPRESSED`
 * 的线索计为最终合格产出，避免把早期空洞召回误当高产源。
 */
export async function loadFinalLeadAlignedSourceYields(
  db: RawQueryExecutor,
  scope: {
    readonly workspaceId: string;
    readonly icpId?: string;
    readonly windowDays?: number;
  },
): Promise<SourceYieldMetric[]> {
  const windowDays = Math.max(1, Math.min(365, nonNegativeInt(scope.windowDays ?? 30)));
  const rows = await db.$queryRaw<
    Array<{
      provider_key: string;
      recalled_candidates: bigint;
      final_qualified_leads: bigint;
      cost_microusd: bigint;
    }>
  >(Prisma.sql`
    WITH ledger_agg AS (
      SELECT
        provider_key,
        COALESCE(SUM(record_count), 0)::bigint AS recalled_candidates,
        COALESCE(SUM(cost_microusd), 0)::bigint AS cost_microusd
      FROM source_yield_ledger ledger
      JOIN discovery_run dr ON dr.workspace_id = ledger.workspace_id AND dr.id = ledger.run_id
      WHERE ledger.workspace_id = ${scope.workspaceId}::uuid
        AND (${scope.icpId ?? null}::uuid IS NULL OR dr.icp_id = ${scope.icpId ?? null}::uuid)
        AND ledger.computed_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      GROUP BY provider_key
    ),
    first_source AS (
      SELECT DISTINCT ON (source.canonical_company_id) source.canonical_company_id, source.provider_key
      FROM (${sourceAttributionInWindow(scope.workspaceId, scope.icpId ?? null, windowDays)}) source
      ORDER BY source.canonical_company_id, source.created_at, source.provider_key
    ),
    qualified_agg AS (
      SELECT
        fs.provider_key,
        COUNT(DISTINCT l.id)::bigint AS final_qualified_leads
      FROM first_source fs
      JOIN lead l
        ON l.workspace_id = ${scope.workspaceId}::uuid
       AND l.canonical_company_id = fs.canonical_company_id
       AND (${scope.icpId ?? null}::uuid IS NULL OR l.icp_id = ${scope.icpId ?? null}::uuid)
       AND l.status NOT IN ('REJECTED', 'SUPPRESSED')
       AND ${REPRESENTATIVE_LEAD_SQL}
       AND (l.queue = 'recommended' OR l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED'))
      GROUP BY fs.provider_key
    )
    SELECT
      l.provider_key,
      l.recalled_candidates,
      COALESCE(q.final_qualified_leads, 0)::bigint AS final_qualified_leads,
      l.cost_microusd
    FROM ledger_agg l
    LEFT JOIN qualified_agg q ON q.provider_key = l.provider_key
    ORDER BY l.provider_key ASC
  `);

  return computeSourceYieldMetrics(
    rows.map((r) => ({
      providerKey: r.provider_key,
      recalledCandidates: Number(r.recalled_candidates),
      finalQualifiedLeads: Number(r.final_qualified_leads),
      costMicrousd: Number(r.cost_microusd),
    })),
  );
}

// ── Wave 4 Pillar 5.1: Platform-Level Source-Yield Thompson Sampling Bandit ──

export interface BanditStratumKey {
  readonly country: string;
  readonly industryCode: string;
  readonly sourceKey: string;
}

export interface BanditSourceArmInput {
  readonly sourceKey: string;
  readonly country?: string | null;
  readonly industryCode?: string | null;
  readonly recalledCandidates: number;
  readonly matchedCompanies: number;
  readonly validEmailContacts?: number;
  readonly costMicrousd?: number;
  readonly totalAttempts?: number;
  readonly failedAttempts?: number;
  readonly enabled?: boolean;
  readonly circuitOpen?: boolean;
}

export type BanditAllocationTier =
  | 'exploit_leader'
  | 'exploit_balanced'
  | 'explore_undersampled'
  | 'deprioritized_failing'
  | 'disabled_excluded';

export interface BanditSourceArmAllocation {
  readonly stratum: BanditStratumKey;
  readonly sourceKey: string;
  readonly recalledCandidates: number;
  readonly matchedCompanies: number;
  readonly validEmailContacts: number;
  readonly matchRate: number;
  readonly validEmailYield: number;
  readonly failureRate: number;
  readonly costMicrousd: number;
  readonly costCny: number;
  readonly costPerMatchCny: number | null;
  readonly posteriorAlpha: number;
  readonly posteriorBeta: number;
  readonly sampledTheta: number;
  readonly exploitScore: number;
  readonly exploreBonus: number;
  readonly blendedShare: number;
  readonly allocatedQuota: number;
  readonly banditTier: BanditAllocationTier;
  readonly healthy: boolean;
}

export interface AllocateBanditQuotasInput {
  readonly arms: readonly BanditSourceArmInput[];
  readonly totalQuota: number;
  readonly country?: string | null;
  readonly industryCode?: string | null;
  /** 高 ROI 利用预算占比（默认 0.85 = 85%）。 */
  readonly exploitShare?: number;
  /** 欠采样/新源探索预算占比（默认 0.15 = 15%）。 */
  readonly exploreShare?: number;
  /** 健康源安全最小权重下限（防止健康源饿死，默认 0.05）。 */
  readonly minWeightFloor?: number;
  /** 单源安全最大份额上限（>=3 个健康源时生效，防止单源垄断，默认 0.65）。 */
  readonly maxWeightCeiling?: number;
  /** 美元兑人民币汇率（仅用于将历史 microusd 成本换算为人民币 ¥，默认 7.3）。 */
  readonly fxRateCnyPerUsd?: number;
  /** 可选确定性种子（单测与可复现回放）。 */
  readonly seed?: number | string;
  /** 可选自定义 [0, 1) 均匀随机源（覆盖 seed）。 */
  readonly rng?: () => number;
}

export interface BanditSourceAllocationPlan {
  readonly country: string;
  readonly industryCode: string;
  readonly totalQuota: number;
  readonly exploitShare: number;
  readonly exploreShare: number;
  readonly exploitSlots: number;
  readonly exploreSlots: number;
  readonly fxRateCnyPerUsd: number;
  readonly seedUsed: number;
  readonly allocations: readonly BanditSourceArmAllocation[];
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sanitizeCountryCode(raw: string | null | undefined): string {
  const cleaned = (raw ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/u.test(cleaned) ? cleaned : 'GLOBAL';
}

function stripEmailTokensLinear(raw: string): string {
  return raw
    .split(/\s+/u)
    .filter((token) => !token.includes('@'))
    .join(' ');
}

function sanitizeIndustryCode(raw: string | null | undefined): string {
  const cleaned = stripEmailTokensLinear(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 64);
  return cleaned || 'general';
}

function sanitizeSourceKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/gu, '')
    .slice(0, 64);
}

/** 构造严格零 PII 的 `(country, industryCode, sourceKey)` 分层键。 */
export function normalizeBanditStratum(input: {
  readonly country?: string | null;
  readonly industryCode?: string | null;
  readonly sourceKey: string;
}): BanditStratumKey {
  return {
    country: sanitizeCountryCode(input.country),
    industryCode: sanitizeIndustryCode(input.industryCode),
    sourceKey: sanitizeSourceKey(input.sourceKey),
  };
}

function resolveNumericSeed(seed: number | string | undefined, fallbackBasis: string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.trunc(seed) >>> 0) || 0x9e3779b9;
  }
  const source = typeof seed === 'string' && seed.length > 0 ? seed : fallbackBasis;
  const digest = createHash('sha256').update(source, 'utf8').digest();
  return (digest.readUInt32BE(0) >>> 0) || 0x9e3779b9;
}

/** 确定性 mulberry32 伪随机数生成器，输出 [0, 1) 均匀分布（纯标准库，零外部依赖）。 */
export function createSeededPrng(seed: number | string): () => number {
  let state = resolveNumericSeed(seed, 'gainos-bandit-default');
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function safeUniform(rng: () => number): number {
  const u = rng();
  if (!Number.isFinite(u) || u <= 0) return 1e-12;
  if (u >= 1) return 1 - 1e-12;
  return u;
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = safeUniform(rng);
  const u2 = safeUniform(rng);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Marsaglia-Tsang 精确 Gamma(shape, 1) 采样器（含 shape < 1 的 Ahrens-Dieter 变换）。 */
function sampleGamma(shape: number, rng: () => number): number {
  const k = Math.max(1e-3, shape);
  if (k < 1) {
    const g = sampleGamma(k + 1, rng);
    return g * Math.pow(safeUniform(rng), 1 / k);
  }
  const d = k - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let guard = 0; guard < 128; guard += 1) {
    const x = sampleStandardNormal(rng);
    const v = Math.pow(1 + c * x, 3);
    if (v <= 0) continue;
    const u = safeUniform(rng);
    const x2 = x * x;
    if (u < 1 - 0.0331 * x2 * x2) return d * v;
    if (Math.log(u) < 0.5 * x2 + d * (1 - v + Math.log(v))) return d * v;
  }
  return Math.max(1e-6, k);
}

/** 精确 Beta(alpha, beta) Thompson 采样器，返回值严格落在 (0, 1)。 */
export function sampleBetaDistribution(
  alpha: number,
  beta: number,
  rng: () => number,
): number {
  const a = Number.isFinite(alpha) && alpha > 0 ? alpha : DEFAULT_BANDIT_PRIOR_ALPHA;
  const b = Number.isFinite(beta) && beta > 0 ? beta : DEFAULT_BANDIT_PRIOR_BETA;
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  const sum = x + y;
  if (!Number.isFinite(sum) || sum <= 0) return a / (a + b);
  return clampUnit(x / sum, a / (a + b));
}

function resolveBanditSplit(
  exploitInput: number | undefined,
  exploreInput: number | undefined,
): { exploitShare: number; exploreShare: number } {
  const rawExploit =
    exploitInput !== undefined
      ? clampUnit(exploitInput, DEFAULT_BANDIT_EXPLOIT_SHARE)
      : exploreInput !== undefined
        ? clampUnit(1 - exploreInput, DEFAULT_BANDIT_EXPLOIT_SHARE)
        : DEFAULT_BANDIT_EXPLOIT_SHARE;
  const rawExplore =
    exploreInput !== undefined
      ? clampUnit(exploreInput, DEFAULT_BANDIT_EXPLORE_SHARE)
      : 1 - rawExploit;
  const sum = rawExploit + rawExplore;
  if (sum <= 0) {
    return {
      exploitShare: DEFAULT_BANDIT_EXPLOIT_SHARE,
      exploreShare: DEFAULT_BANDIT_EXPLORE_SHARE,
    };
  }
  return {
    exploitShare: round4(rawExploit / sum),
    exploreShare: round4(rawExplore / sum),
  };
}

function normalizeSharesWithBounds(
  weights: readonly number[],
  healthyFlags: readonly boolean[],
  minFloor: number,
  maxCeiling: number,
): number[] {
  const healthyCount = healthyFlags.filter(Boolean).length;
  if (healthyCount === 0) return weights.map(() => 0);

  const effectiveFloor = Math.min(minFloor, 0.5 / healthyCount);
  const effectiveCeiling =
    healthyCount >= 3 ? Math.max(maxCeiling, 1 / healthyCount + 0.05) : 1;

  const totalWeight = weights.reduce(
    (sum, w, idx) => sum + (healthyFlags[idx] ? Math.max(0, w) : 0),
    0,
  );
  const shares = weights.map((w, idx) => {
    if (!healthyFlags[idx]) return 0;
    return totalWeight > 0 ? Math.max(0, w) / totalWeight : 1 / healthyCount;
  });

  // Iteratively project onto the bounded simplex {s_i in [floor, ceiling], sum s_i = 1}.
  for (let iter = 0; iter < 12; iter += 1) {
    let clampedSum = 0;
    const freeIndices: number[] = [];
    for (let i = 0; i < shares.length; i += 1) {
      if (!healthyFlags[i]) continue;
      if (shares[i]! < effectiveFloor) {
        shares[i] = effectiveFloor;
        clampedSum += shares[i]!;
      } else if (shares[i]! > effectiveCeiling) {
        shares[i] = effectiveCeiling;
        clampedSum += shares[i]!;
      } else {
        freeIndices.push(i);
      }
    }
    const remaining = 1 - clampedSum;
    if (freeIndices.length === 0 || Math.abs(remaining - freeIndices.reduce((s, idx) => s + shares[idx]!, 0)) < 1e-6) {
      break;
    }
    const freeSum = freeIndices.reduce((s, idx) => s + shares[idx]!, 0);
    if (remaining <= 0) {
      for (const idx of freeIndices) shares[idx] = effectiveFloor;
      break;
    }
    for (const idx of freeIndices) {
      shares[idx] = freeSum > 0 ? (shares[idx]! / freeSum) * remaining : remaining / freeIndices.length;
    }
  }

  const finalSum = shares.reduce((s, v) => s + v, 0);
  if (finalSum <= 0) return shares;
  return shares.map((s) => s / finalSum);
}

/**
 * 平台级零 PII Thompson Sampling Bandit 渠道预算分配器（Wave 4 Pillar 5.1）：
 * 1. 按 `(country, industryCode, sourceKey)` 计算 Beta 后验（综合匹配率、`VALID` 邮箱产出、
 *    人民币成本效率与失败率）；
 * 2. 85% 查询名额按 Thompson 采样表现分配，15% 向样本不足或新增的来源倾斜；
 * 3. 健康源受最小权重下限与最大单源上限保护，故障/熔断/停用源自动降权至 0；
 * 4. 支持 `seed` / `rng` 注入保证测试 100% 可复现。
 */
export function allocateBanditSourceQuotas(
  input: AllocateBanditQuotasInput,
): BanditSourceAllocationPlan {
  const totalQuota = nonNegativeInt(input.totalQuota);
  const country = sanitizeCountryCode(input.country);
  const industryCode = sanitizeIndustryCode(input.industryCode);
  const { exploitShare, exploreShare } = resolveBanditSplit(input.exploitShare, input.exploreShare);
  const fxRateCnyPerUsd =
    typeof input.fxRateCnyPerUsd === 'number' &&
    Number.isFinite(input.fxRateCnyPerUsd) &&
    input.fxRateCnyPerUsd > 0
      ? input.fxRateCnyPerUsd
      : DEFAULT_BANDIT_FX_CNY_PER_USD;
  const minWeightFloor = clampUnit(
    input.minWeightFloor ?? DEFAULT_BANDIT_MIN_WEIGHT_FLOOR,
    DEFAULT_BANDIT_MIN_WEIGHT_FLOOR,
  );
  const maxWeightCeiling = Math.max(
    minWeightFloor,
    clampUnit(input.maxWeightCeiling ?? DEFAULT_BANDIT_MAX_WEIGHT_CEILING, DEFAULT_BANDIT_MAX_WEIGHT_CEILING),
  );
  const seedBasis = `${country}:${industryCode}:${input.arms.map((a) => a.sourceKey).join(',')}:${totalQuota}`;
  const seedUsed = resolveNumericSeed(input.seed, seedBasis);
  const rng = input.rng ?? createSeededPrng(seedUsed);

  // Deduplicate arms by normalized sourceKey while merging observations deterministically.
  const mergedArms = new Map<string, BanditSourceArmInput>();
  for (const rawArm of input.arms) {
    const key = sanitizeSourceKey(rawArm.sourceKey);
    if (!key) continue;
    const prev = mergedArms.get(key);
    if (!prev) {
      mergedArms.set(key, { ...rawArm, sourceKey: key });
    } else {
      mergedArms.set(key, {
        sourceKey: key,
        country: prev.country ?? rawArm.country,
        industryCode: prev.industryCode ?? rawArm.industryCode,
        recalledCandidates: nonNegativeInt(prev.recalledCandidates) + nonNegativeInt(rawArm.recalledCandidates),
        matchedCompanies: nonNegativeInt(prev.matchedCompanies) + nonNegativeInt(rawArm.matchedCompanies),
        validEmailContacts: nonNegativeInt(prev.validEmailContacts) + nonNegativeInt(rawArm.validEmailContacts),
        costMicrousd: nonNegativeInt(prev.costMicrousd) + nonNegativeInt(rawArm.costMicrousd),
        totalAttempts: nonNegativeInt(prev.totalAttempts) + nonNegativeInt(rawArm.totalAttempts),
        failedAttempts: nonNegativeInt(prev.failedAttempts) + nonNegativeInt(rawArm.failedAttempts),
        enabled: prev.enabled !== false && rawArm.enabled !== false,
        circuitOpen: prev.circuitOpen === true || rawArm.circuitOpen === true,
      });
    }
  }

  const orderedArms = [...mergedArms.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  if (orderedArms.length === 0 || totalQuota === 0) {
    return {
      country,
      industryCode,
      totalQuota,
      exploitShare,
      exploreShare,
      exploitSlots: 0,
      exploreSlots: 0,
      fxRateCnyPerUsd,
      seedUsed,
      allocations: [],
    };
  }

  const evaluated = orderedArms.map((arm) => {
    const stratum = normalizeBanditStratum({
      country: arm.country ?? country,
      industryCode: arm.industryCode ?? industryCode,
      sourceKey: arm.sourceKey,
    });
    const recalled = nonNegativeInt(arm.recalledCandidates);
    const matched = Math.min(
      nonNegativeInt(arm.matchedCompanies),
      recalled > 0 ? recalled : nonNegativeInt(arm.matchedCompanies),
    );
    const validEmails = nonNegativeInt(arm.validEmailContacts);
    const costMicrousd = nonNegativeInt(arm.costMicrousd);
    const costCny = round6((costMicrousd / 1_000_000) * fxRateCnyPerUsd);
    const costPerMatchCny = matched > 0 ? round6(costCny / matched) : null;
    const totalAttempts = nonNegativeInt(arm.totalAttempts);
    const failedAttempts = Math.min(
      nonNegativeInt(arm.failedAttempts),
      totalAttempts > 0 ? totalAttempts : nonNegativeInt(arm.failedAttempts),
    );
    const failureRate = totalAttempts > 0 ? failedAttempts / totalAttempts : 0;
    const matchRate = recalled > 0 ? matched / recalled : 0;
    const validEmailYield = matched > 0 ? Math.min(1, validEmails / matched) : 0;
    const reliability = 1 - Math.min(0.95, failureRate);
    const disabledOrOpen = arm.enabled === false || arm.circuitOpen === true;
    const severelyFailing =
      !disabledOrOpen &&
      totalAttempts >= BANDIT_MIN_ATTEMPTS_FOR_FAILURE_PENALTY &&
      failureRate >= BANDIT_HIGH_FAILURE_THRESHOLD;

    // Effective successes blend matched companies + verified VALID email bonus, scaled by reliability.
    const emailReward = 0.5 * Math.min(validEmails, Math.max(matched, 1));
    const effectiveSuccesses = (matched + emailReward) * reliability;
    const nonMatchObservations = Math.max(0, recalled - matched);
    const posteriorAlpha = DEFAULT_BANDIT_PRIOR_ALPHA + effectiveSuccesses;
    const posteriorBeta = DEFAULT_BANDIT_PRIOR_BETA + nonMatchObservations + failedAttempts * 2;
    const sampledTheta = disabledOrOpen
      ? 0
      : sampleBetaDistribution(posteriorAlpha, posteriorBeta, rng);

    const exploitScore = disabledOrOpen
      ? 0
      : severelyFailing
        ? sampledTheta * 0.15
        : sampledTheta * reliability;

    // Explore pool favors under-sampled / cold-start healthy arms via inverse-sqrt observation decay.
    const exploreBonus = disabledOrOpen
      ? 0
      : severelyFailing
        ? 0.05 / Math.sqrt(recalled + 4)
        : 1 / Math.sqrt(recalled + 1);

    return {
      stratum,
      sourceKey: arm.sourceKey,
      recalledCandidates: recalled,
      matchedCompanies: matched,
      validEmailContacts: validEmails,
      matchRate,
      validEmailYield,
      failureRate,
      costMicrousd,
      costCny,
      costPerMatchCny,
      posteriorAlpha,
      posteriorBeta,
      sampledTheta,
      exploitScore,
      exploreBonus,
      disabledOrOpen,
      severelyFailing,
      healthy: !disabledOrOpen,
    };
  });

  const healthyFlags = evaluated.map((item) => item.healthy);
  const healthyCount = healthyFlags.filter(Boolean).length;
  if (healthyCount === 0) {
    return {
      country,
      industryCode,
      totalQuota,
      exploitShare,
      exploreShare,
      exploitSlots: 0,
      exploreSlots: 0,
      fxRateCnyPerUsd,
      seedUsed,
      allocations: evaluated.map((item) => ({
        stratum: item.stratum,
        sourceKey: item.sourceKey,
        recalledCandidates: item.recalledCandidates,
        matchedCompanies: item.matchedCompanies,
        validEmailContacts: item.validEmailContacts,
        matchRate: round4(item.matchRate),
        validEmailYield: round4(item.validEmailYield),
        failureRate: round4(item.failureRate),
        costMicrousd: item.costMicrousd,
        costCny: item.costCny,
        costPerMatchCny: item.costPerMatchCny,
        posteriorAlpha: round4(item.posteriorAlpha),
        posteriorBeta: round4(item.posteriorBeta),
        sampledTheta: 0,
        exploitScore: 0,
        exploreBonus: 0,
        blendedShare: 0,
        allocatedQuota: 0,
        banditTier: 'disabled_excluded',
        healthy: false,
      })),
    };
  }

  // Strictly separate 85% exploit + 15% explore weight distributions, then project onto safe bounds.
  const exploitWeightSum = evaluated.reduce((s, item) => s + (item.healthy ? item.exploitScore : 0), 0);
  const exploreWeightSum = evaluated.reduce((s, item) => s + (item.healthy ? item.exploreBonus : 0), 0);
  const rawBlended = evaluated.map((item) => {
    if (!item.healthy) return 0;
    const exploitPart = exploitWeightSum > 0 ? item.exploitScore / exploitWeightSum : 1 / healthyCount;
    const explorePart = exploreWeightSum > 0 ? item.exploreBonus / exploreWeightSum : 1 / healthyCount;
    const combined = exploitShare * exploitPart + exploreShare * explorePart;
    return item.severelyFailing ? combined * 0.25 : combined;
  });

  const strictHealthyFlags = evaluated.map((item) => item.healthy && !item.severelyFailing);
  const hasNonFailingHealthy = strictHealthyFlags.some(Boolean);
  const boundedShares = normalizeSharesWithBounds(
    rawBlended,
    hasNonFailingHealthy ? strictHealthyFlags : healthyFlags,
    minWeightFloor,
    maxWeightCeiling,
  );

  // Give failing-but-still-enabled sources a minimal degraded share only if no floor starves healthy arms.
  const finalShares = evaluated.map((item, idx) => {
    if (!item.healthy) return 0;
    if (hasNonFailingHealthy && item.severelyFailing) return 0;
    return boundedShares[idx]!;
  });

  const activeHealthyIndices = evaluated
    .map((item, idx) => ({ item, idx }))
    .filter(({ idx }) => finalShares[idx]! > 0);
  const floorPerActive = totalQuota >= activeHealthyIndices.length ? 1 : 0;
  const baseQuotas: number[] = evaluated.map((_, idx) => (finalShares[idx]! > 0 ? floorPerActive : 0));
  const remainingSlots = Math.max(0, totalQuota - baseQuotas.reduce((s, q) => s + q, 0));
  const finalQuotas = allocateByLargestRemainder(finalShares, remainingSlots, baseQuotas);

  const exploitSlots = Math.round(totalQuota * exploitShare);
  const exploreSlots = totalQuota - exploitSlots;
  const maxShare = Math.max(...finalShares);

  const allocations: BanditSourceArmAllocation[] = evaluated
    .map((item, idx) => {
      const quota = finalQuotas[idx]!;
      const share = totalQuota > 0 ? quota / totalQuota : 0;
      let banditTier: BanditAllocationTier;
      if (item.disabledOrOpen) {
        banditTier = 'disabled_excluded';
      } else if (item.severelyFailing) {
        banditTier = 'deprioritized_failing';
      } else if (item.recalledCandidates < BANDIT_UNDERSAMPLED_THRESHOLD) {
        banditTier = 'explore_undersampled';
      } else if (finalShares[idx]! >= maxShare * 0.8 && item.matchRate >= 0.15) {
        banditTier = 'exploit_leader';
      } else {
        banditTier = 'exploit_balanced';
      }
      return {
        stratum: item.stratum,
        sourceKey: item.sourceKey,
        recalledCandidates: item.recalledCandidates,
        matchedCompanies: item.matchedCompanies,
        validEmailContacts: item.validEmailContacts,
        matchRate: round4(item.matchRate),
        validEmailYield: round4(item.validEmailYield),
        failureRate: round4(item.failureRate),
        costMicrousd: item.costMicrousd,
        costCny: item.costCny,
        costPerMatchCny: item.costPerMatchCny,
        posteriorAlpha: round4(item.posteriorAlpha),
        posteriorBeta: round4(item.posteriorBeta),
        sampledTheta: round4(item.sampledTheta),
        exploitScore: round4(item.exploitScore),
        exploreBonus: round4(item.exploreBonus),
        blendedShare: round4(share),
        allocatedQuota: quota,
        banditTier,
        healthy: item.healthy,
      };
    })
    .sort(
      (a, b) =>
        b.allocatedQuota - a.allocatedQuota ||
        b.exploitScore - a.exploitScore ||
        a.sourceKey.localeCompare(b.sourceKey),
    );

  return {
    country,
    industryCode,
    totalQuota,
    exploitShare,
    exploreShare,
    exploitSlots,
    exploreSlots,
    fxRateCnyPerUsd,
    seedUsed,
    allocations,
  };
}

/** 面向查询规划器与人工审阅的 Thompson Sampling 名额摘要。 */
export function formatBanditAllocationNote(plan: BanditSourceAllocationPlan): string | null {
  if (plan.allocations.length === 0) return null;
  const lines = plan.allocations.map((row) =>
    `- ${row.sourceKey}：配额 ${row.allocatedQuota}/${plan.totalQuota}（匹配率 ${(row.matchRate * 100).toFixed(1)}%，VALID 邮箱 ${row.validEmailContacts}，失败率 ${(row.failureRate * 100).toFixed(0)}%，档位=${row.banditTier}）`,
  );
  return [
    `Thompson Sampling 源收益 Bandit 配额（分层 ${plan.country}/${plan.industryCode}，利用 ${Math.round(plan.exploitShare * 100)}% / 探索 ${Math.round(plan.exploreShare * 100)}%）：`,
    ...lines,
  ].join('\n');
}

export interface StreamingBanditSqlRow {
  readonly row_kind: string;
  readonly run_id: string | null;
  readonly stats: unknown;
  readonly include_attempts: boolean | null;
  readonly include_usage?: boolean;
  readonly provider_key: string | null;
  readonly provider_status: string | null;
  readonly circuit_status: string | null;
  readonly matched_companies: bigint | number | null;
  readonly valid_email_contacts: bigint | number | null;
}

export interface StreamingBanditPerQueryAggregate {
  readonly recalledCandidates: number;
  readonly costMicrousd: number;
  readonly totalAttempts: number;
  readonly failedAttempts: number;
}

type V3BanditSqlRow = Readonly<{
  provider_key: string; provider_status: string | null; circuit_status: string | null;
  recalled_candidates: bigint; matched_companies: bigint; valid_email_contacts: bigint;
  cost_microusd: bigint; total_attempts: bigint; failed_attempts: bigint;
}>;

function nonNegFromUnknown(value: unknown): number {
  if (typeof value === 'bigint') return value > 0n ? Number(value) : 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function extractStreamingPerQueryItems(stats: unknown): Record<string, unknown>[] {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return [];
  const raw = (stats as Record<string, unknown>).perQuery;
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>);
  return list.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item));
}

function extractStreamingProviderKeys(entry: Record<string, unknown>): string[] {
  const raw = Array.isArray(entry.providers) ? entry.providers : typeof entry.source === 'string' ? [entry.source] : [];
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = sanitizeSourceKey(item);
    if (clean && !keys.includes(clean)) keys.push(clean);
  }
  return keys;
}

function accumulateStreamingPerQueryEntry(
  totals: Map<string, { recalledCandidates: number; costMicrousd: number; totalAttempts: number; failedAttempts: number }>,
  entry: Record<string, unknown>,
  includeAttempts: boolean,
  includeUsage: boolean,
): void {
  const providers = extractStreamingProviderKeys(entry);
  if (providers.length === 0) return;
  const accepted = nonNegFromUnknown(entry.accepted ?? entry.fetched ?? entry.recalled);
  const sum = accepted + nonNegFromUnknown(entry.rejected) + nonNegFromUnknown(entry.quarantined) + nonNegFromUnknown(entry.duplicate);
  const totalRecalled = Math.max(sum, nonNegFromUnknown(entry.usageQuantity ?? entry.usage_quantity));
  const explicitMicrousd = nonNegFromUnknown(entry.costMicrousd ?? entry.cost_microusd);
  const totalCostMicrousd = explicitMicrousd > 0 ? explicitMicrousd : nonNegFromUnknown(entry.costCents ?? entry.cost_cents) * 10_000;
  const n = providers.length;
  const recalledEach = n === 1 ? totalRecalled : totalRecalled > 0 ? Math.max(1, Math.round(totalRecalled / n)) : 0;
  const costEach = n === 1 ? totalCostMicrousd : Math.round(totalCostMicrousd / n);
  for (const providerKey of providers) {
    const agg = totals.get(providerKey) ?? { recalledCandidates: 0, costMicrousd: 0, totalAttempts: 0, failedAttempts: 0 };
    totals.set(providerKey, {
      recalledCandidates: agg.recalledCandidates + (includeUsage ? recalledEach : 0),
      costMicrousd: agg.costMicrousd + (includeUsage ? costEach : 0),
      totalAttempts: agg.totalAttempts + (includeAttempts ? 1 : 0),
      failedAttempts: agg.failedAttempts + (includeAttempts && totalRecalled === 0 ? 1 : 0),
    });
  }
}

/** 从流式寻源 `discovery_run.stats->'perQuery'` 提取各数据源的召回、人民币口径成本基础（microUSD）与尝试/空返统计（fail-open、按 `run_id` 去重）。 */
export function extractStreamingBanditPerQueryTotals(
  rows: readonly Pick<StreamingBanditSqlRow, 'row_kind' | 'run_id' | 'stats' | 'include_attempts' | 'include_usage'>[],
  excludedRunIds: ReadonlySet<string> = new Set<string>(),
): Map<string, StreamingBanditPerQueryAggregate> {
  const totals = new Map<string, { recalledCandidates: number; costMicrousd: number; totalAttempts: number; failedAttempts: number }>();
  const seenRunIds = new Set<string>(excludedRunIds);
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.row_kind !== 'streaming_run') continue;
    if (typeof row.run_id !== 'string' || !row.run_id || seenRunIds.has(row.run_id)) continue;
    const entries = extractStreamingPerQueryItems(row.stats);
    if (entries.length === 0) continue;
    seenRunIds.add(row.run_id);
    const includeAttempts = row.include_attempts !== false;
    const includeUsage = row.include_usage !== false;
    if (!includeAttempts && !includeUsage) continue;
    for (const entry of entries) accumulateStreamingPerQueryEntry(totals, entry, includeAttempts, includeUsage);
  }
  return totals;
}

function mergeStreamingBanditRows(
  byKey: Map<string, BanditSourceArmInput>,
  streamingRows: readonly StreamingBanditSqlRow[],
  meta: { readonly country: string; readonly industryCode: string },
): Map<string, { enabled: boolean; circuitOpen: boolean }> {
  const providerStatusMap = new Map<string, { enabled: boolean; circuitOpen: boolean }>();
  const outcomeByKey = new Map<string, { matchedCompanies: number; validEmailContacts: number }>();
  if (!Array.isArray(streamingRows) || streamingRows.length === 0) return providerStatusMap;
  const perQueryTotals = extractStreamingBanditPerQueryTotals(streamingRows);
  for (const row of streamingRows) {
    if (!row || typeof row !== 'object' || row.row_kind !== 'streaming_outcome' || typeof row.provider_key !== 'string') continue;
    const clean = sanitizeSourceKey(row.provider_key);
    if (!clean) continue;
    providerStatusMap.set(clean, { enabled: row.provider_status === null ? true : row.provider_status === 'ENABLED', circuitOpen: row.circuit_status === 'OPEN' });
    const matched = nonNegFromUnknown(row.matched_companies);
    const validEmails = nonNegFromUnknown(row.valid_email_contacts);
    if (matched > 0 || validEmails > 0) {
      const prev = outcomeByKey.get(clean);
      outcomeByKey.set(clean, { matchedCompanies: (prev?.matchedCompanies ?? 0) + matched, validEmailContacts: (prev?.validEmailContacts ?? 0) + validEmails });
    }
  }
  for (const key of new Set<string>([...perQueryTotals.keys(), ...outcomeByKey.keys()])) {
    const pq = perQueryTotals.get(key);
    const out = outcomeByKey.get(key);
    const status = providerStatusMap.get(key);
    const prev = byKey.get(key);
    byKey.set(key, {
      sourceKey: key, country: meta.country, industryCode: meta.industryCode,
      recalledCandidates: (prev?.recalledCandidates ?? 0) + (pq?.recalledCandidates ?? 0),
      matchedCompanies: (prev?.matchedCompanies ?? 0) + (out?.matchedCompanies ?? 0),
      validEmailContacts: (prev?.validEmailContacts ?? 0) + (out?.validEmailContacts ?? 0),
      costMicrousd: (prev?.costMicrousd ?? 0) + (pq?.costMicrousd ?? 0),
      totalAttempts: (prev?.totalAttempts ?? 0) + (pq?.totalAttempts ?? 0),
      failedAttempts: (prev?.failedAttempts ?? 0) + (pq?.failedAttempts ?? 0),
      enabled: prev ? (status ? prev.enabled !== false && status.enabled : prev.enabled) : (status ? status.enabled : true),
      circuitOpen: prev ? (status ? prev.circuitOpen === true || status.circuitOpen : prev.circuitOpen) : (status ? status.circuitOpen : false),
    });
  }
  return providerStatusMap;
}

function resolveBanditCountryFilters(scope: { readonly country?: string | null; readonly countries?: readonly string[] }) {
  const normalizedCountries = [...new Set((scope.countries ?? []).map((c) => sanitizeCountryCode(c)).filter((c) => c !== 'GLOBAL'))];
  const normalizedCountry = sanitizeCountryCode(scope.country ?? (normalizedCountries.length === 1 ? normalizedCountries[0] : null));
  const multiCountryFilter = normalizedCountries.length > 1 ? normalizedCountries : null;
  const countryFilter = multiCountryFilter !== null || normalizedCountry === 'GLOBAL' ? null : normalizedCountry;
  return { normalizedCountry, countryFilter, multiCountryFilter };
}

/**
 * 从现有账本表聚合来源用量及独有的有证据匹配或已采纳公司：
 * v3 账本 + v2 流式补全（`discovery_run.stats->'perQuery'` + `raw_source_record`/`identity_link`/`lead`/`contact_point`，已入账的 run 仅补缺少的尝试次数，已归因的公司从旧路径排除）+ `data_provider`。
 */
export async function loadBanditSourceYieldArms(
  db: RawQueryExecutor,
  scope: { readonly workspaceId: string; readonly icpId?: string; readonly country?: string | null; readonly countries?: readonly string[]; readonly industryCode?: string | null; readonly providerKeys?: readonly string[]; readonly windowDays?: number },
): Promise<BanditSourceArmInput[]> {
  const windowDays = Math.max(1, Math.min(365, nonNegativeInt(scope.windowDays ?? 30)));
  const { normalizedCountry, countryFilter, multiCountryFilter } = resolveBanditCountryFilters(scope);
  const industryCode = sanitizeIndustryCode(scope.industryCode);
  const icpFilter = scope.icpId ?? null;
  const sourceAttribution = sourceAttributionInWindow(scope.workspaceId, icpFilter, windowDays);
  const markets = multiCountryFilter ?? (countryFilter ? [countryFilter] : []);
  const selection = await sourceYieldMarkets(db, scope.workspaceId, icpFilter, windowDays, markets);
  const marketJoin = marketRunJoin(selection);
  const matchesCountry = markets.length
    ? Prisma.sql`upper(trim(c.country)) = ANY(${markets}::text[])`
    : Prisma.sql`TRUE`;
  const queryMarket = selection === null ? Prisma.empty : Prisma.sql`
    AND (selected.whole OR COALESCE(
      (SELECT receipt.query_ordinal::text FROM discovery_query_receipt receipt
       WHERE receipt.workspace_id = dr.workspace_id AND receipt.run_id = dr.id
         AND receipt.query_key = item.query_key),
      dr.stats->'perQuery'->(item.query_key::text)->>'queryOrdinal'
    ) = ANY(selected.ordinals::text[]))`;
  const rows = await db.$queryRaw<V3BanditSqlRow[]>(Prisma.sql`
    WITH scoped_ledger AS MATERIALIZED (
      SELECT item.run_id, item.query_key, item.provider_key, item.record_count, item.cost_microusd
      FROM source_yield_ledger item
      JOIN discovery_run dr ON dr.workspace_id = item.workspace_id AND dr.id = item.run_id
      ${marketJoin}
      WHERE item.workspace_id = ${scope.workspaceId}::uuid
        AND (${icpFilter}::uuid IS NULL OR dr.icp_id = ${icpFilter}::uuid)
        AND item.computed_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        ${queryMarket}
    ),
    ledger_agg AS (
      SELECT provider_key, SUM(record_count)::bigint AS recalled_candidates, SUM(cost_microusd)::bigint AS cost_microusd
      FROM scoped_ledger GROUP BY provider_key
    ),
    exclusive_source AS (
      SELECT source.canonical_company_id, MIN(source.provider_key) AS provider_key
      FROM (${sourceAttribution}) source
      JOIN scoped_ledger ledger ON ledger.run_id = source.run_id AND ledger.query_key = source.query_key
        AND ledger.provider_key = source.provider_key
      JOIN canonical_company c ON c.workspace_id = ${scope.workspaceId}::uuid AND c.id = source.canonical_company_id
      WHERE ${matchesCountry}
      GROUP BY source.canonical_company_id
      HAVING COUNT(DISTINCT source.provider_key) = 1
    ),
    matched_agg AS (
      SELECT fs.provider_key, COUNT(DISTINCT l.canonical_company_id)::bigint AS matched_companies
      FROM exclusive_source fs JOIN lead l ON l.workspace_id = ${scope.workspaceId}::uuid AND l.canonical_company_id = fs.canonical_company_id
        AND (${icpFilter}::uuid IS NULL OR l.icp_id = ${icpFilter}::uuid) AND l.status NOT IN ('REJECTED', 'SUPPRESSED')
        AND ${REPRESENTATIVE_LEAD_SQL}
        AND (l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED') OR (
          l.fit_verdict = 'match' AND EXISTS (
            SELECT 1 FROM field_evidence fe
            WHERE fe.workspace_id = l.workspace_id AND fe.entity_type = 'company'
              AND fe.entity_id = l.canonical_company_id AND fe.source_url IS NOT NULL
              AND fe.field IN ('company_website_overview', 'website_profile.products', 'website_profile.trade_role')
          )
        )) GROUP BY fs.provider_key
    ),
    valid_email_agg AS (
      SELECT fs.provider_key, COUNT(DISTINCT cp.id)::bigint AS valid_email_contacts
      FROM exclusive_source fs JOIN canonical_contact cc ON cc.workspace_id = ${scope.workspaceId}::uuid AND cc.company_id = fs.canonical_company_id
      JOIN contact_point cp ON cp.workspace_id = ${scope.workspaceId}::uuid AND cp.contact_id = cc.id AND cp.type = 'email' AND cp.verification_state = 'VALID' GROUP BY fs.provider_key
    ),
    attempt_agg AS (
      SELECT item.provider_key, COUNT(*)::bigint AS total_attempts,
        COUNT(*) FILTER (WHERE item.provider_record_count = 0 AND item.covered_item_count = 0)::bigint AS failed_attempts
      FROM discovery_query_operation_attempt item
      JOIN discovery_run dr ON dr.workspace_id = item.workspace_id AND dr.id = item.run_id
      ${marketJoin}
      WHERE item.workspace_id = ${scope.workspaceId}::uuid AND item.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        AND (${icpFilter}::uuid IS NULL OR dr.icp_id = ${icpFilter}::uuid)
        ${queryMarket}
      GROUP BY item.provider_key
    ),
    all_keys AS (SELECT provider_key FROM ledger_agg UNION SELECT provider_key FROM matched_agg UNION SELECT provider_key FROM valid_email_agg UNION SELECT provider_key FROM attempt_agg)
    SELECT k.provider_key, dp.status AS provider_status, dp.config->'circuit'->>'status' AS circuit_status,
      COALESCE(l.recalled_candidates, 0)::bigint AS recalled_candidates, COALESCE(m.matched_companies, 0)::bigint AS matched_companies,
      COALESCE(v.valid_email_contacts, 0)::bigint AS valid_email_contacts, COALESCE(l.cost_microusd, 0)::bigint AS cost_microusd,
      COALESCE(a.total_attempts, 0)::bigint AS total_attempts, COALESCE(a.failed_attempts, 0)::bigint AS failed_attempts
    FROM all_keys k LEFT JOIN ledger_agg l ON l.provider_key = k.provider_key LEFT JOIN matched_agg m ON m.provider_key = k.provider_key
    LEFT JOIN valid_email_agg v ON v.provider_key = k.provider_key LEFT JOIN attempt_agg a ON a.provider_key = k.provider_key
    LEFT JOIN data_provider dp ON dp.key = k.provider_key ORDER BY k.provider_key ASC
  `);
  const byKey = new Map<string, BanditSourceArmInput>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || typeof row.provider_key !== 'string') continue;
    const clean = sanitizeSourceKey(row.provider_key);
    if (!clean) continue;
    byKey.set(clean, {
      sourceKey: clean, country: normalizedCountry, industryCode,
      recalledCandidates: Number(row.recalled_candidates), matchedCompanies: Number(row.matched_companies),
      validEmailContacts: Number(row.valid_email_contacts), costMicrousd: Number(row.cost_microusd),
      totalAttempts: Number(row.total_attempts), failedAttempts: Number(row.failed_attempts),
      enabled: row.provider_status === null ? true : row.provider_status === 'ENABLED', circuitOpen: row.circuit_status === 'OPEN',
    });
  }
  const streamingRows = await db.$queryRaw<StreamingBanditSqlRow[]>(Prisma.sql`
    WITH streaming_runs AS MATERIALIZED (
      SELECT dr.id AS run_id, dr.stats,
        ${selection === null ? Prisma.sql`TRUE` : Prisma.sql`selected.whole`} AS whole,
        NOT EXISTS (
          SELECT 1 FROM discovery_query_operation_attempt a WHERE a.workspace_id = dr.workspace_id AND a.run_id = dr.id
            AND a.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        ) AS include_attempts,
        NOT EXISTS (
          SELECT 1 FROM source_yield_ledger syl WHERE syl.workspace_id = dr.workspace_id AND syl.run_id = dr.id
            AND syl.computed_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        ) AS include_usage
      FROM discovery_run dr
      ${marketJoin}
      WHERE dr.workspace_id = ${scope.workspaceId}::uuid AND dr.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        AND (${icpFilter}::uuid IS NULL OR dr.icp_id = ${icpFilter}::uuid)
        AND jsonb_typeof(dr.stats) = 'object' AND jsonb_typeof(dr.stats->'perQuery') IN ('object', 'array')
      ORDER BY dr.created_at DESC LIMIT 200
    ),
    matched_companies AS MATERIALIZED (
      SELECT DISTINCT l.canonical_company_id
      FROM lead l
      WHERE l.workspace_id = ${scope.workspaceId}::uuid
        AND (${icpFilter}::uuid IS NULL OR l.icp_id = ${icpFilter}::uuid)
        AND l.status NOT IN ('REJECTED', 'SUPPRESSED')
        AND ${REPRESENTATIVE_LEAD_SQL}
        AND (l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED') OR (
          l.fit_verdict = 'match' AND EXISTS (
            SELECT 1 FROM field_evidence fe
            WHERE fe.workspace_id = l.workspace_id AND fe.entity_type = 'company'
              AND fe.entity_id = l.canonical_company_id AND fe.source_url IS NOT NULL
              AND fe.field IN ('company_website_overview', 'website_profile.products', 'website_profile.trade_role')
          )
        ))
    ),
    valid_email_by_company AS MATERIALIZED (
      SELECT cc.company_id AS canonical_company_id, COUNT(DISTINCT cp.id)::bigint AS valid_email_count
      FROM contact_point cp JOIN canonical_contact cc ON cc.workspace_id = ${scope.workspaceId}::uuid AND cc.id = cp.contact_id
      WHERE cp.workspace_id = ${scope.workspaceId}::uuid AND cp.type = 'email' AND cp.verification_state = 'VALID' GROUP BY cc.company_id
    ),
    filtered_companies AS MATERIALIZED (
      SELECT c.id AS canonical_company_id FROM (SELECT canonical_company_id FROM matched_companies UNION SELECT canonical_company_id FROM valid_email_by_company) rc
      JOIN canonical_company c ON c.workspace_id = ${scope.workspaceId}::uuid AND c.id = rc.canonical_company_id
      WHERE NOT EXISTS (
        SELECT 1 FROM (${sourceAttribution}) source WHERE source.canonical_company_id = c.id
      ) AND ${matchesCountry}
    ),
    streaming_exclusive_source AS (
      SELECT il.canonical_id AS canonical_company_id, MIN(lower(trim(r.provider_key))) AS provider_key
      FROM filtered_companies fc JOIN identity_link il ON il.workspace_id = ${scope.workspaceId}::uuid AND il.canonical_id = fc.canonical_company_id AND il.canonical_type = 'company'
      JOIN raw_source_record r ON r.workspace_id = ${scope.workspaceId}::uuid AND r.id = il.raw_record_id
      WHERE r.run_id IN (SELECT run_id FROM streaming_runs WHERE include_usage AND whole) AND r.ingest_status = 'ACCEPTED'
      GROUP BY il.canonical_id
      HAVING COUNT(DISTINCT lower(trim(r.provider_key))) = 1
    ),
    streaming_outcomes AS (
      SELECT fs.provider_key, COUNT(DISTINCT mc.canonical_company_id)::bigint AS matched_companies, COALESCE(SUM(ve.valid_email_count), 0)::bigint AS valid_email_contacts
      FROM streaming_exclusive_source fs LEFT JOIN matched_companies mc ON mc.canonical_company_id = fs.canonical_company_id
      LEFT JOIN valid_email_by_company ve ON ve.canonical_company_id = fs.canonical_company_id GROUP BY fs.provider_key
    )
    SELECT 'streaming_run'::text AS row_kind, sr.run_id::text AS run_id, sr.stats AS stats, sr.include_attempts, sr.include_usage,
      NULL::text AS provider_key, NULL::text AS provider_status, NULL::text AS circuit_status, 0::bigint AS matched_companies, 0::bigint AS valid_email_contacts FROM streaming_runs sr
    UNION ALL
    SELECT 'streaming_outcome'::text AS row_kind, NULL::text AS run_id, NULL::jsonb AS stats, false AS include_attempts, false AS include_usage,
      dp.key AS provider_key, dp.status AS provider_status, dp.config->'circuit'->>'status' AS circuit_status,
      COALESCE(o.matched_companies, 0)::bigint AS matched_companies, COALESCE(o.valid_email_contacts, 0)::bigint AS valid_email_contacts
    FROM data_provider dp LEFT JOIN streaming_outcomes o ON o.provider_key = dp.key
  `);
  const allowed = new Map(selection?.map(row => [row.run_id, row]));
  const scopedStreaming = streamingRows.map(row => {
    const run = row.run_id && allowed.get(row.run_id);
    if (!run || run.whole) return row;
    const perQuery = extractStreamingPerQueryItems(row.stats).filter(entry => {
      const ordinal = entry.queryOrdinal ?? entry.query_ordinal;
      return typeof ordinal === 'number' && run.ordinals.includes(ordinal);
    });
    return { ...row, stats: { perQuery } };
  });
  const providerStatusMap = mergeStreamingBanditRows(byKey, scopedStreaming, { country: normalizedCountry, industryCode });
  for (const providerKey of scope.providerKeys ?? []) {
    const clean = sanitizeSourceKey(providerKey);
    if (!clean || byKey.has(clean)) continue;
    const status = providerStatusMap.get(clean);
    byKey.set(clean, {
      sourceKey: clean, country: normalizedCountry, industryCode,
      recalledCandidates: 0, matchedCompanies: 0, validEmailContacts: 0, costMicrousd: 0, totalAttempts: 0, failedAttempts: 0,
      enabled: status ? status.enabled : true, circuitOpen: status ? status.circuitOpen : false,
    });
  }
  const enabled = scope.providerKeys ? new Set(scope.providerKeys.map(sanitizeSourceKey)) : null;
  return [...byKey.values()].filter(arm => !enabled || enabled.has(arm.sourceKey))
    .sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
}
