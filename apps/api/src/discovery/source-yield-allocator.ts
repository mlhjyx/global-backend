import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';

/**
 * 获客渠道真实合格率统计与动态查询配额分配器（Phase 3 Track 3B + Wave 4 Pillar 5.1）。
 *
 * 将渠道评估口径从「早期召回数 / 粗判 FIT 数」收紧到「最终合格 Lead / 召回候选数」与
 * 平台级零 PII Thompson Sampling Bandit 路由：
 * - 按 `(country, industryCode, sourceKey)` 聚合召回、匹配、`VALID` 邮箱产出、人民币成本效率与失败率；
 * - 85% 预算投向高 ROI 源（Thompson Sampling 采样利用）+ 15% 探索欠采样/新源；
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
const BANDIT_REFERENCE_COST_PER_MATCH_CNY = 1.0;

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
      FROM source_yield_ledger
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND computed_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      GROUP BY provider_key
    ),
    first_source AS (
      SELECT DISTINCT ON (mo.canonical_company_id)
        mo.canonical_company_id,
        mo.provider_key
      FROM discovery_company_materialization_outcome mo
      WHERE mo.workspace_id = ${scope.workspaceId}::uuid
        AND mo.outcome = 'CANONICALIZED'
        AND mo.canonical_company_id IS NOT NULL
        AND mo.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      ORDER BY mo.canonical_company_id, mo.created_at ASC, mo.provider_key ASC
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
  readonly costEfficiency: number;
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

function computeCostEfficiency(costCny: number, matchedCompanies: number): number {
  if (costCny <= 0) return 1.2;
  const costPerMatchCny = costCny / Math.max(1, matchedCompanies);
  const raw = 1 / (1 + costPerMatchCny / BANDIT_REFERENCE_COST_PER_MATCH_CNY);
  // Bounded [0.35, 1.20]: rewards low-cost / zero-cost structured sources without zeroing paid sources.
  return Math.max(0.35, Math.min(1.2, 0.35 + raw * 0.85));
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
 * 2. 85% 预算投入 Thompson 采样的高 ROI 源（利用），15% 预算向欠采样/冷启动新源倾斜（探索）；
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
    const costEfficiency = computeCostEfficiency(costCny, matched);
    const reliability = 1 - Math.min(0.95, failureRate);
    const disabledOrOpen = arm.enabled === false || arm.circuitOpen === true;
    const severelyFailing =
      !disabledOrOpen &&
      totalAttempts >= BANDIT_MIN_ATTEMPTS_FOR_FAILURE_PENALTY &&
      failureRate >= BANDIT_HIGH_FAILURE_THRESHOLD;

    // Effective successes blend matched companies + verified VALID email bonus, scaled by cost efficiency & reliability.
    const emailReward = 0.5 * Math.min(validEmails, Math.max(matched, 1));
    const effectiveSuccesses = (matched + emailReward) * costEfficiency * reliability;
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
        : sampledTheta * costEfficiency * reliability;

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
      costEfficiency,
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
        costEfficiency: round4(item.costEfficiency),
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
        costEfficiency: round4(item.costEfficiency),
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

/** 面向查询规划器与人工审阅的 Thompson Sampling Bandit 预算摘要（金额统一人民币 ¥）。 */
export function formatBanditAllocationNote(plan: BanditSourceAllocationPlan): string | null {
  if (plan.allocations.length === 0) return null;
  const lines = plan.allocations.map((row) => {
    const costLabel =
      row.costPerMatchCny !== null ? `单匹配 ¥${row.costPerMatchCny.toFixed(2)}` : `累计 ¥${row.costCny.toFixed(2)}`;
    return `- ${row.sourceKey}：配额 ${row.allocatedQuota}/${plan.totalQuota}（匹配率 ${(row.matchRate * 100).toFixed(1)}%，VALID 邮箱 ${row.validEmailContacts}，${costLabel}，失败率 ${(row.failureRate * 100).toFixed(0)}%，档位=${row.banditTier}）`;
  });
  return [
    `Thompson Sampling 源收益 Bandit 配额（分层 ${plan.country}/${plan.industryCode}，利用 ${Math.round(plan.exploitShare * 100)}% / 探索 ${Math.round(plan.exploreShare * 100)}%）：`,
    ...lines,
  ].join('\n');
}

/**
 * 从现有账本表零 PII 聚合各数据源的 Bandit 臂观测值（无新增迁移）：
 * - `source_yield_ledger`（召回记录与成本）
 * - `discovery_company_materialization_outcome` + `lead` + `contact_point`（匹配与 VALID 邮箱计数，不读任何个人明文）
 * - `discovery_query_operation_attempt` + `data_provider`（尝试/空返失败率与熔断/启停状态）
 */
export async function loadBanditSourceYieldArms(
  db: RawQueryExecutor,
  scope: {
    readonly workspaceId: string;
    readonly icpId?: string;
    readonly country?: string | null;
    readonly industryCode?: string | null;
    readonly providerKeys?: readonly string[];
    readonly windowDays?: number;
  },
): Promise<BanditSourceArmInput[]> {
  const windowDays = Math.max(1, Math.min(365, nonNegativeInt(scope.windowDays ?? 30)));
  const normalizedCountry = sanitizeCountryCode(scope.country);
  const countryFilter = normalizedCountry === 'GLOBAL' ? null : normalizedCountry;
  const industryCode = sanitizeIndustryCode(scope.industryCode);

  const rows = await db.$queryRaw<
    Array<{
      provider_key: string;
      provider_status: string | null;
      circuit_status: string | null;
      recalled_candidates: bigint;
      matched_companies: bigint;
      valid_email_contacts: bigint;
      cost_microusd: bigint;
      total_attempts: bigint;
      failed_attempts: bigint;
    }>
  >(Prisma.sql`
    WITH ledger_agg AS (
      SELECT
        provider_key,
        COALESCE(SUM(record_count), 0)::bigint AS recalled_candidates,
        COALESCE(SUM(cost_microusd), 0)::bigint AS cost_microusd
      FROM source_yield_ledger
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND computed_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      GROUP BY provider_key
    ),
    first_source AS (
      SELECT DISTINCT ON (mo.canonical_company_id)
        mo.canonical_company_id,
        mo.provider_key
      FROM discovery_company_materialization_outcome mo
      JOIN canonical_company c
        ON c.workspace_id = ${scope.workspaceId}::uuid
       AND c.id = mo.canonical_company_id
      WHERE mo.workspace_id = ${scope.workspaceId}::uuid
        AND mo.outcome = 'CANONICALIZED'
        AND mo.canonical_company_id IS NOT NULL
        AND mo.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
        AND (${countryFilter}::text IS NULL OR upper(trim(COALESCE(c.country, ''))) = ${countryFilter}::text)
      ORDER BY mo.canonical_company_id, mo.created_at ASC, mo.provider_key ASC
    ),
    matched_agg AS (
      SELECT
        fs.provider_key,
        COUNT(DISTINCT l.canonical_company_id)::bigint AS matched_companies
      FROM first_source fs
      JOIN lead l
        ON l.workspace_id = ${scope.workspaceId}::uuid
       AND l.canonical_company_id = fs.canonical_company_id
       AND (${scope.icpId ?? null}::uuid IS NULL OR l.icp_id = ${scope.icpId ?? null}::uuid)
       AND l.status NOT IN ('REJECTED', 'SUPPRESSED')
       AND (
         l.fit_verdict = 'match'
         OR l.queue = 'recommended'
         OR l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED')
       )
      GROUP BY fs.provider_key
    ),
    valid_email_agg AS (
      SELECT
        fs.provider_key,
        COUNT(DISTINCT cp.id)::bigint AS valid_email_contacts
      FROM first_source fs
      JOIN canonical_contact cc
        ON cc.workspace_id = ${scope.workspaceId}::uuid
       AND cc.company_id = fs.canonical_company_id
      JOIN contact_point cp
        ON cp.workspace_id = ${scope.workspaceId}::uuid
       AND cp.contact_id = cc.id
       AND cp.type = 'email'
       AND cp.verification_state = 'VALID'
      GROUP BY fs.provider_key
    ),
    attempt_agg AS (
      SELECT
        provider_key,
        COUNT(*)::bigint AS total_attempts,
        COUNT(*) FILTER (WHERE provider_record_count = 0 AND covered_item_count = 0)::bigint AS failed_attempts
      FROM discovery_query_operation_attempt
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
      GROUP BY provider_key
    ),
    all_keys AS (
      SELECT provider_key FROM ledger_agg
      UNION SELECT provider_key FROM matched_agg
      UNION SELECT provider_key FROM attempt_agg
    )
    SELECT
      k.provider_key,
      dp.status AS provider_status,
      dp.config->'circuit'->>'status' AS circuit_status,
      COALESCE(l.recalled_candidates, 0)::bigint AS recalled_candidates,
      COALESCE(m.matched_companies, 0)::bigint AS matched_companies,
      COALESCE(v.valid_email_contacts, 0)::bigint AS valid_email_contacts,
      COALESCE(l.cost_microusd, 0)::bigint AS cost_microusd,
      COALESCE(a.total_attempts, 0)::bigint AS total_attempts,
      COALESCE(a.failed_attempts, 0)::bigint AS failed_attempts
    FROM all_keys k
    LEFT JOIN ledger_agg l ON l.provider_key = k.provider_key
    LEFT JOIN matched_agg m ON m.provider_key = k.provider_key
    LEFT JOIN valid_email_agg v ON v.provider_key = k.provider_key
    LEFT JOIN attempt_agg a ON a.provider_key = k.provider_key
    LEFT JOIN data_provider dp ON dp.key = k.provider_key
    ORDER BY k.provider_key ASC
  `);

  const byKey = new Map<string, BanditSourceArmInput>();
  for (const row of rows) {
    byKey.set(row.provider_key, {
      sourceKey: row.provider_key,
      country: normalizedCountry,
      industryCode,
      recalledCandidates: Number(row.recalled_candidates),
      matchedCompanies: Number(row.matched_companies),
      validEmailContacts: Number(row.valid_email_contacts),
      costMicrousd: Number(row.cost_microusd),
      totalAttempts: Number(row.total_attempts),
      failedAttempts: Number(row.failed_attempts),
      enabled: row.provider_status === null ? true : row.provider_status === 'ENABLED',
      circuitOpen: row.circuit_status === 'OPEN',
    });
  }

  for (const providerKey of scope.providerKeys ?? []) {
    const clean = sanitizeSourceKey(providerKey);
    if (!clean || byKey.has(clean)) continue;
    byKey.set(clean, {
      sourceKey: clean,
      country: normalizedCountry,
      industryCode,
      recalledCandidates: 0,
      matchedCompanies: 0,
      validEmailContacts: 0,
      costMicrousd: 0,
      totalAttempts: 0,
      failedAttempts: 0,
      enabled: true,
      circuitOpen: false,
    });
  }

  return [...byKey.values()];
}
