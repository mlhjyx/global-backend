/**
 * 人民币（CNY / ¥）金额换算与格式化工具。
 *
 * 所有对外展示的金额摘要、成本对账与告警说明统一采用人民币（¥），
 * 底层数据库微美元（microusd）及美元列继续保持向后兼容。
 */

export const DEFAULT_CNY_PER_USD = 7.3;
export const CNY_PER_USD_ENV = 'CNY_PER_USD' as const;
export const MICROUSD_PER_USD_SCALE = 1_000_000;

/** 解析环境变量 CNY_PER_USD；缺失或非法时回落至默认汇率 7.3。 */
export function resolveCnyPerUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CNY_PER_USD_ENV]?.trim();
  if (!raw) return DEFAULT_CNY_PER_USD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000) {
    return DEFAULT_CNY_PER_USD;
  }
  return Math.round(parsed * 10_000) / 10_000;
}

/** 精确舍入人民币数值（默认保留 4 位小数，避免试点期小额调用被抹零）。 */
export function roundCny(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 微美元整数 -> 人民币数值。 */
export function microusdToCny(
  microusd: number,
  fxRateCnyPerUsd: number = DEFAULT_CNY_PER_USD,
  decimals = 4,
): number {
  if (!Number.isFinite(microusd) || !Number.isFinite(fxRateCnyPerUsd)) return 0;
  return roundCny((microusd / MICROUSD_PER_USD_SCALE) * fxRateCnyPerUsd, decimals);
}

/** 美元浮点数 -> 人民币数值。 */
export function usdToCny(
  usd: number,
  fxRateCnyPerUsd: number = DEFAULT_CNY_PER_USD,
  decimals = 4,
): number {
  if (!Number.isFinite(usd) || !Number.isFinite(fxRateCnyPerUsd)) return 0;
  return roundCny(usd * fxRateCnyPerUsd, decimals);
}

/** 格式化为带 ¥ 前缀的人民币文案（不暴露原始美元符号）。 */
export function formatCny(value: number, decimals = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  const normalized = Object.is(safe, -0) ? 0 : safe;
  return `¥${normalized.toFixed(Math.max(0, Math.min(6, Math.trunc(decimals))))}`;
}
