/**
 * Wave 4 I5：供应商健康红黄绿灯与制裁源健康评估纯函数模块。
 *
 * 所有对外展示文案严格采用中文与人民币（¥），严禁输出原始美元 `$` 符号或凭据。
 */

import { formatCny, microusdToCny, roundCny } from '../common/cny-currency';
import type { ProviderProbeResult } from './provider-health-probes';
import {
  emptyTelemetry24h,
  type ProviderDescriptor,
  type ProviderFailoverHint,
  type ProviderHealthItem,
  type ProviderHealthSeverity,
  type ProviderHealthSummary,
  type ProviderTelemetry24h,
  type SanctionsSourceHealthItem,
} from './provider-health.types';

const SEVERITY_RANK: Readonly<Record<ProviderHealthSeverity, number>> = {
  green: 0,
  warn: 1,
  red: 2,
};

export interface ParsedCircuitSnapshot {
  readonly status: 'CLOSED' | 'HALF_OPEN' | 'OPEN';
  readonly openedAt: string | null;
  readonly windowFailures: number;
  readonly consecutiveFailures: number;
}

/** 从 data_provider.config JSON 中安全解析熔断器状态（不依赖 enrichment 模块）。 */
export function parseDataProviderCircuit(config: unknown): ParsedCircuitSnapshot {
  const empty: ParsedCircuitSnapshot = {
    status: 'CLOSED',
    openedAt: null,
    windowFailures: 0,
    consecutiveFailures: 0,
  };
  if (!config || typeof config !== 'object') return empty;
  const circuit = (config as Record<string, unknown>).circuit;
  if (!circuit || typeof circuit !== 'object') return empty;
  const rec = circuit as Record<string, unknown>;
  const status =
    rec.status === 'OPEN' || rec.status === 'HALF_OPEN' || rec.status === 'CLOSED'
      ? rec.status
      : 'CLOSED';
  const openedAt =
    typeof rec.openedAt === 'string' && !Number.isNaN(Date.parse(rec.openedAt))
      ? rec.openedAt
      : null;
  const nonNegInt = (v: unknown): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
  return {
    status,
    openedAt,
    windowFailures: nonNegInt(rec.windowFailures),
    consecutiveFailures: nonNegInt(rec.consecutiveFailures),
  };
}

export function maxSeverity(
  a: ProviderHealthSeverity,
  b: ProviderHealthSeverity,
): ProviderHealthSeverity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

function evaluateCreditRunway(input: {
  descriptor: ProviderDescriptor;
  remainingCredits: number | null;
  estimatedRemainingValueCny: number | null;
  hasPriorReasons: boolean;
}): { severity: ProviderHealthSeverity; reason: string | null } {
  const { descriptor, remainingCredits, estimatedRemainingValueCny, hasPriorReasons } = input;
  if (remainingCredits === null) return { severity: 'green', reason: null };
  const redThreshold = descriptor.redCreditsThreshold ?? 20;
  const warnThreshold = descriptor.warnCreditsThreshold ?? 100;
  const valueNote =
    estimatedRemainingValueCny !== null ? `（约 ${formatCny(estimatedRemainingValueCny, 2)}）` : '';
  if (remainingCredits <= 0) {
    return { severity: 'red', reason: '余额已耗尽（剩余 0 额度），请立即充值或切换备源' };
  }
  if (remainingCredits <= redThreshold) {
    return {
      severity: 'red',
      reason: `余额告急：仅余 ${Math.floor(remainingCredits)} 次${valueNote}，已低于红灯阈值 ${redThreshold}`,
    };
  }
  if (remainingCredits <= warnThreshold) {
    return {
      severity: 'warn',
      reason: `余额偏低：剩余 ${Math.floor(remainingCredits)} 次${valueNote}，建议提前补充`,
    };
  }
  return {
    severity: 'green',
    reason: hasPriorReasons ? null : `运行正常：剩余 ${Math.floor(remainingCredits)} 次${valueNote}`,
  };
}

function evaluateTelemetryAndCircuit(
  circuit: ParsedCircuitSnapshot,
  telemetry24h: ProviderTelemetry24h,
): { severity: ProviderHealthSeverity; reasons: string[] } {
  let severity: ProviderHealthSeverity = 'green';
  const reasons: string[] = [];

  if (telemetry24h.http402Count > 0) {
    severity = 'red';
    reasons.push(`近 24 小时出现 ${telemetry24h.http402Count} 次 402/额度不足告警`);
  }
  if (circuit.status === 'OPEN') {
    severity = 'red';
    reasons.push('熔断器当前处于 OPEN 阻断状态');
  } else if (circuit.status === 'HALF_OPEN') {
    severity = maxSeverity(severity, 'warn');
    reasons.push('熔断器处于 HALF_OPEN 试探恢复状态');
  }
  if (telemetry24h.circuitOpenCount >= 5) {
    severity = 'red';
    reasons.push(`近 24 小时熔断跳过 ${telemetry24h.circuitOpenCount} 次`);
  } else if (telemetry24h.circuitOpenCount > 0) {
    severity = maxSeverity(severity, 'warn');
    reasons.push(`近 24 小时触发熔断 ${telemetry24h.circuitOpenCount} 次`);
  }
  if (telemetry24h.http429Count >= 10) {
    severity = 'red';
    reasons.push(`近 24 小时限流 429 达 ${telemetry24h.http429Count} 次`);
  } else if (telemetry24h.http429Count >= 3) {
    severity = maxSeverity(severity, 'warn');
    reasons.push(`近 24 小时限流 429 共 ${telemetry24h.http429Count} 次`);
  }
  if (telemetry24h.http5xxCount >= 5) {
    severity = 'red';
    reasons.push(`近 24 小时上游 5xx 错误 ${telemetry24h.http5xxCount} 次`);
  } else if (telemetry24h.http5xxCount > 0) {
    severity = maxSeverity(severity, 'warn');
    reasons.push(`近 24 小时上游 5xx 错误 ${telemetry24h.http5xxCount} 次`);
  }
  return { severity, reasons };
}

export function evaluateProviderItem(input: {
  descriptor: ProviderDescriptor;
  enabled: boolean;
  configured: boolean;
  unitCostMicrousd: number | null;
  circuit: ParsedCircuitSnapshot;
  telemetry24h: ProviderTelemetry24h;
  probe: ProviderProbeResult | null;
  fxRateCnyPerUsd: number;
  checkedAt: string;
}): ProviderHealthItem {
  const { descriptor, enabled, configured, circuit, telemetry24h, probe, fxRateCnyPerUsd, checkedAt } = input;
  const unitCostCny =
    input.unitCostMicrousd !== null && input.unitCostMicrousd >= 0
      ? microusdToCny(input.unitCostMicrousd, fxRateCnyPerUsd, 4)
      : null;

  if (!enabled) {
    return buildStaticProviderItem({
      descriptor,
      enabled: false,
      configured,
      severity: 'green',
      probeStatus: 'skipped_disabled',
      unitCostCny,
      circuit,
      telemetry24h,
      zhSummary: '已停用（Kill Switch 关闭），本次巡检跳过探测。',
      checkedAt,
    });
  }
  if (!configured) {
    return buildStaticProviderItem({
      descriptor,
      enabled: true,
      configured: false,
      severity: 'red',
      probeStatus: 'skipped_unconfigured',
      unitCostCny,
      circuit,
      telemetry24h,
      zhSummary: `已启用但未配置凭据（${descriptor.envVar ?? '环境变量缺失'}），请立即补配或关闭开关。`,
      checkedAt,
    });
  }

  const remainingCredits = probe?.remainingCredits ?? null;
  const estimatedRemainingCalls = remainingCredits !== null ? Math.floor(remainingCredits) : null;
  const estimatedRemainingValueCny =
    remainingCredits !== null && unitCostCny !== null
      ? roundCny(remainingCredits * unitCostCny, 2)
      : null;

  let severity: ProviderHealthSeverity = 'green';
  const reasons: string[] = [];
  if (probe?.probeStatus === 'error') {
    severity = 'red';
    reasons.push(probe.detail);
  } else if (probe?.probeStatus === 'degraded') {
    severity = 'warn';
    reasons.push(probe.detail);
  }

  const creditEval = evaluateCreditRunway({
    descriptor,
    remainingCredits,
    estimatedRemainingValueCny,
    hasPriorReasons: reasons.length > 0,
  });
  severity = maxSeverity(severity, creditEval.severity);
  if (creditEval.reason) reasons.push(creditEval.reason);

  const telemetryEval = evaluateTelemetryAndCircuit(circuit, telemetry24h);
  severity = maxSeverity(severity, telemetryEval.severity);
  reasons.push(...telemetryEval.reasons);

  if (reasons.length === 0) {
    reasons.push(probe?.detail || '近 24 小时状态健康，无 402/429/熔断异常');
  }

  return {
    key: descriptor.key,
    displayName: descriptor.displayName,
    category: descriptor.category,
    enabled: true,
    configured: true,
    severity,
    probeStatus: probe?.probeStatus ?? 'unsupported',
    probeLatencyMs: probe?.latencyMs ?? null,
    remainingCredits,
    remainingUnit: probe?.remainingUnit ?? null,
    estimatedRemainingCalls,
    unitCostCny,
    estimatedRemainingValueCny,
    circuitStatus: circuit.status,
    circuitOpenedAt: circuit.openedAt,
    telemetry24h,
    failoverHint: null,
    zhSummary: reasons.join('；'),
    checkedAt,
  };
}

function buildStaticProviderItem(input: {
  descriptor: ProviderDescriptor;
  enabled: boolean;
  configured: boolean;
  severity: ProviderHealthSeverity;
  probeStatus: 'skipped_disabled' | 'skipped_unconfigured';
  unitCostCny: number | null;
  circuit: ParsedCircuitSnapshot;
  telemetry24h: ProviderTelemetry24h;
  zhSummary: string;
  checkedAt: string;
}): ProviderHealthItem {
  return {
    key: input.descriptor.key,
    displayName: input.descriptor.displayName,
    category: input.descriptor.category,
    enabled: input.enabled,
    configured: input.configured,
    severity: input.severity,
    probeStatus: input.probeStatus,
    probeLatencyMs: null,
    remainingCredits: null,
    remainingUnit: null,
    estimatedRemainingCalls: null,
    unitCostCny: input.unitCostCny,
    estimatedRemainingValueCny: null,
    circuitStatus: input.circuit.status,
    circuitOpenedAt: input.circuit.openedAt,
    telemetry24h: input.telemetry24h,
    failoverHint: null,
    zhSummary: input.zhSummary,
    checkedAt: input.checkedAt,
  };
}

/** 为处于 warn/red 状态的供应商附加自动切流备源建议。 */
export function attachFailoverHints(
  items: readonly ProviderHealthItem[],
  descriptorsByKey: ReadonlyMap<string, ProviderDescriptor>,
): ProviderHealthItem[] {
  const itemByKey = new Map(items.map((item) => [item.key, item]));
  return items.map((item) => {
    if (!item.enabled || item.severity === 'green') return item;
    const candidates = descriptorsByKey.get(item.key)?.fallbackCandidates ?? [];
    if (candidates.length === 0) return item;
    const healthyFallback = candidates
      .map((key) => itemByKey.get(key))
      .find((c) => c && c.enabled && c.configured && c.severity !== 'red');
    const hint: ProviderFailoverHint = healthyFallback
      ? {
          fallbackProviderKey: healthyFallback.key,
          fallbackAvailable: true,
          zhHint: `备源 ${healthyFallback.displayName} 当前可用，系统将自动降级或可立即切换流量至该备源。`,
        }
      : {
          fallbackProviderKey: candidates[0] ?? null,
          fallbackAvailable: false,
          zhHint: `暂无健康的已启用同轨备源（备选：${candidates.join(' / ')}），请及时充值或启用备源。`,
        };
    return { ...item, failoverHint: hint };
  });
}

export interface SanctionsSourceRow {
  readonly key: string;
  readonly label: string;
  readonly status: string;
  readonly publishDate: Date | null;
  readonly recordCount: number | null;
  readonly lastRefreshedAt: Date | null;
  readonly lastFetchStatus: string | null;
}

const SANCTIONS_STALE_WARN_DAYS = 14;
const SANCTIONS_STALE_RED_DAYS = 30;

export function evaluateSanctionsSourceItem(
  row: SanctionsSourceRow,
  now: Date,
): SanctionsSourceHealthItem {
  const enabled = row.status === 'ENABLED';
  const staleDays =
    row.lastRefreshedAt !== null
      ? Math.max(0, Math.floor((now.getTime() - row.lastRefreshedAt.getTime()) / 86_400_000))
      : null;

  if (!enabled) {
    return {
      key: row.key,
      label: row.label,
      enabled: false,
      severity: 'green',
      lastFetchStatus: row.lastFetchStatus,
      recordCount: row.recordCount,
      publishDate: row.publishDate ? row.publishDate.toISOString() : null,
      lastRefreshedAt: row.lastRefreshedAt ? row.lastRefreshedAt.toISOString() : null,
      staleDays,
      zhSummary: '该制裁名单源当前处于 DISABLED 状态。',
    };
  }

  let severity: ProviderHealthSeverity = 'green';
  let zhSummary = `制裁名单正常（已入库 ${row.recordCount ?? 0} 条实体）。`;

  if (row.lastFetchStatus === 'FAILED' || !row.lastFetchStatus) {
    severity = 'red';
    zhSummary = `制裁名单最近同步状态为 ${row.lastFetchStatus ?? '未同步'}（非 DONE），请立即检查并执行名单刷新。`;
  } else if (row.lastFetchStatus !== 'DONE') {
    severity = 'warn';
    zhSummary = `制裁名单最近同步状态为 ${row.lastFetchStatus}（非 DONE），建议尽快重新拉取。`;
  } else if (staleDays !== null && staleDays >= SANCTIONS_STALE_RED_DAYS) {
    severity = 'red';
    zhSummary = `制裁名单已超过 ${staleDays} 天未刷新，存在合规陈旧风险，请立即刷新。`;
  } else if (staleDays !== null && staleDays >= SANCTIONS_STALE_WARN_DAYS) {
    severity = 'warn';
    zhSummary = `制裁名单已 ${staleDays} 天未刷新（阈值 ${SANCTIONS_STALE_WARN_DAYS} 天），建议安排刷新。`;
  } else if ((row.recordCount ?? 0) === 0) {
    severity = 'red';
    zhSummary = '制裁名单已启用但实体记录数为 0，请核查同步数据。';
  }

  return {
    key: row.key,
    label: row.label,
    enabled: true,
    severity,
    lastFetchStatus: row.lastFetchStatus,
    recordCount: row.recordCount,
    publishDate: row.publishDate ? row.publishDate.toISOString() : null,
    lastRefreshedAt: row.lastRefreshedAt ? row.lastRefreshedAt.toISOString() : null,
    staleDays,
    zhSummary,
  };
}

export function buildProviderHealthSummary(
  providers: readonly ProviderHealthItem[],
  sanctions: readonly SanctionsSourceHealthItem[],
): ProviderHealthSummary {
  let greenCount = 0;
  let warnCount = 0;
  let redCount = 0;
  let enabledProviders = 0;
  let totalHttp402Last24h = 0;
  let totalHttp429Last24h = 0;
  let totalHttp5xxLast24h = 0;
  let totalCircuitOpenLast24h = 0;
  let overall: ProviderHealthSeverity = 'green';

  for (const p of providers) {
    if (p.enabled) {
      enabledProviders += 1;
      overall = maxSeverity(overall, p.severity);
    }
    if (p.severity === 'red') redCount += 1;
    else if (p.severity === 'warn') warnCount += 1;
    else greenCount += 1;
    totalHttp402Last24h += p.telemetry24h.http402Count;
    totalHttp429Last24h += p.telemetry24h.http429Count;
    totalHttp5xxLast24h += p.telemetry24h.http5xxCount;
    totalCircuitOpenLast24h += p.telemetry24h.circuitOpenCount;
  }

  let sanctionsGreenCount = 0;
  let sanctionsWarnCount = 0;
  let sanctionsRedCount = 0;
  for (const s of sanctions) {
    if (s.enabled) overall = maxSeverity(overall, s.severity);
    if (s.severity === 'red') sanctionsRedCount += 1;
    else if (s.severity === 'warn') sanctionsWarnCount += 1;
    else sanctionsGreenCount += 1;
  }

  const totalRed = redCount + sanctionsRedCount;
  const totalWarn = warnCount + sanctionsWarnCount;
  const zhHeadline =
    totalRed > 0
      ? `发现 ${totalRed} 项红灯告警（供应商 ${redCount} 项、制裁源 ${sanctionsRedCount} 项），请及时充值、刷新或切换备源。`
      : totalWarn > 0
        ? `当前有 ${totalWarn} 项黄灯预警（供应商 ${warnCount} 项、制裁源 ${sanctionsWarnCount} 项），建议提前关注。`
        : '全部已启用外部供应商与制裁名单源状态健康。';

  return {
    overallSeverity: overall,
    totalProviders: providers.length,
    enabledProviders,
    greenCount,
    warnCount,
    redCount,
    sanctionsTotal: sanctions.length,
    sanctionsGreenCount,
    sanctionsWarnCount,
    sanctionsRedCount,
    totalHttp402Last24h,
    totalHttp429Last24h,
    totalHttp5xxLast24h,
    totalCircuitOpenLast24h,
    zhHeadline,
  };
}

export function mergeTelemetry(
  base: ProviderTelemetry24h,
  delta: Partial<ProviderTelemetry24h>,
): ProviderTelemetry24h {
  return {
    http402Count: base.http402Count + (delta.http402Count ?? 0),
    http429Count: base.http429Count + (delta.http429Count ?? 0),
    http5xxCount: base.http5xxCount + (delta.http5xxCount ?? 0),
    circuitOpenCount: base.circuitOpenCount + (delta.circuitOpenCount ?? 0),
    totalErrors: base.totalErrors + (delta.totalErrors ?? 0),
    totalCalls: base.totalCalls + (delta.totalCalls ?? 0),
  };
}

export { emptyTelemetry24h };
