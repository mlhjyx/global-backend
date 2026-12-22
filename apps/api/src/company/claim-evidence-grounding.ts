/**
 * 确定性原句边界、数值/负号/单位量纲与跨型号归属校验（卖方官网与画册共用）。
 *
 * 设计红线：
 *  - 零外部依赖、纯确定性函数，不改变模型/提示词或人工审批门；
 *  - 只拦截可确定证明的错误（截断负号/数字/空格千分位/单位/型号、丢负号、倍率/量纲错、跨型号错绑、错位表行与未定归属疑点），
 *    保留等价 SI 换算、双语单位等价、表头/单位列/单位子行、章节标题下无型号句及定性事实，避免一刀切误杀。
 */

import {
  extractFlatTabularLineQuantities,
  verifyFlatSeparatedHeaderTable,
  type FlatLineQuantityDeps,
  type FlatTableVerifyDeps,
} from './flat-table-grounding';

export interface NormalizedQuantity {
  readonly dimension: string;
  readonly value: number;
  readonly raw: string;
}

interface QuantityMatch extends NormalizedQuantity {
  readonly start: number;
  readonly end: number;
  readonly factor: number;
}

interface BareNumberMatch {
  readonly value: number;
  readonly start: number;
  readonly end: number;
}

interface UnitSpec {
  readonly dimension: string;
  readonly factor: number;
  readonly requiresUnitInEvidence: boolean;
}

const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/u;
const ASCII_DIGIT_RE = /^[0-9]$/u;
const THOUSANDS_SPACE_CLASS = '[ \\u00A0\\u2007\\u2009\\u202F]';
const THOUSANDS_SPACE_CHAR_RE = /^[ \u00A0\u2007\u2009\u202F]$/u;
const THOUSANDS_SPACE_GLOBAL_RE = /[ \u00A0\u2007\u2009\u202F]/gu;
const CLASSIFIER_WORD_BEFORE_NUM_RE =
  /(?:^|[^A-Za-z0-9])(?:pn|dn|ip|ik|ul|en|gb|iso|iec|din|astm|sae|nema|awg|tier|phase|class|stage|type|grade|level|mode|group|zone|model|series|gen|step|table|fig\.?|figure|drawing|dwg\.?|detail|sheet|note|ref\.?|pin|port|channel|slot|pos\.?|case|page|section|chapter|part|item|no\.?|ver\.?|rev\.?|mk)\s+$/iu;

function isModelNumber(text: string, start: number): boolean {
  return start >= 2 && text[start - 1] === '-' && ASCII_ALNUM_RE.test(text[start - 2]!);
}

function isPrecededByClassifierForAsciiSpace(
  fullText: string,
  numStart: number,
  sepChar: string,
): boolean {
  if (isModelNumber(fullText, numStart)) return true;
  if (sepChar !== ' ') return false;
  const before = fullText.slice(Math.max(0, numStart - 28), numStart);
  return CLASSIFIER_WORD_BEFORE_NUM_RE.test(before) || /#\s*$/u.test(before);
}

/** 回溯数字末尾所属的空格千分位链起点；若不构成合法千分位前缀则返回 -1。 */
function findSpaceThousandsPrefixStart(fullText: string, endExclusive: number): number {
  let cursor = endExclusive;
  let groups = 0;
  while (cursor > 0) {
    let runStart = cursor;
    while (runStart > 0 && ASCII_DIGIT_RE.test(fullText[runStart - 1] ?? '')) {
      runStart--;
    }
    const runLen = cursor - runStart;
    if (runLen === 0 || runLen > 3) return -1;
    const prev = runStart > 0 ? fullText[runStart - 1] ?? '' : '';
    const prevPrev = runStart > 1 ? fullText[runStart - 2] ?? '' : '';
    if ((prev === '.' || prev === ',') && ASCII_DIGIT_RE.test(prevPrev)) {
      return -1;
    }
    if (groups > 0 && runLen !== 3) {
      // 合法首位（1-3位）出现在连续 3 位组之前
      if (ASCII_ALNUM_RE.test(prev) || isModelNumber(fullText, runStart) || fullText[runStart] === '0') return -1;
      return runStart;
    }
    if (THOUSANDS_SPACE_CHAR_RE.test(prev) && runLen === 3 && runStart >= 2 && ASCII_DIGIT_RE.test(prevPrev)) {
      groups++;
      cursor = runStart - 1;
      continue;
    }
    if (ASCII_ALNUM_RE.test(prev) || isModelNumber(fullText, runStart) || fullText[runStart] === '0') return -1;
    return runStart;
  }
  return -1;
}

/** 从 chunk.meta 中安全读取标题路径（用于 chunkMarkdown 拆出标题后的章节归属校验）。 */
export function readChunkHeadingPath(meta: unknown): readonly string[] | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const raw = (meta as { headingPath?: unknown }).headingPath;
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 校验引句在全文中的起止字符边界，防止截断负号、数字首位/小数位、空格千分位、单位后缀或型号尾数。 */
export function hasValidQuoteBoundaries(
  fullText: string,
  startChar: number,
  endChar: number,
): boolean {
  if (startChar < 0 || endChar <= startChar || endChar > fullText.length) return false;
  const firstChar = fullText[startChar] ?? '';
  const lastChar = fullText[endChar - 1] ?? '';
  const prevChar = startChar > 0 ? fullText[startChar - 1] : '';
  const prevPrevChar = startChar > 1 ? fullText[startChar - 2] : '';
  const nextChar = endChar < fullText.length ? fullText[endChar] : '';
  const nextNextChar = endChar + 1 < fullText.length ? fullText[endChar + 1] : '';

  if (ASCII_ALNUM_RE.test(firstChar) && ASCII_ALNUM_RE.test(prevChar)) {
    return false;
  }
  if (ASCII_DIGIT_RE.test(firstChar)) {
    if ((prevChar === '.' || prevChar === ',') && ASCII_DIGIT_RE.test(prevPrevChar)) {
      return false;
    }
    if (prevChar === '-' || prevChar === '−' || (prevChar === '–' && !ASCII_ALNUM_RE.test(prevPrevChar))) {
      return false;
    }
    // 防止从空格千分位数字中间截断（如 "1 500 W" 被截为 "500 W"）
    if (
      THOUSANDS_SPACE_CHAR_RE.test(prevChar) &&
      /^\d{3}(?!\d)/u.test(fullText.slice(startChar))
    ) {
      const prefixStart = findSpaceThousandsPrefixStart(fullText, startChar - 1);
      if (prefixStart >= 0 && !isPrecededByClassifierForAsciiSpace(fullText, prefixStart, prevChar)) {
        return false;
      }
    }
  }
  if (ASCII_ALNUM_RE.test(lastChar) && ASCII_ALNUM_RE.test(nextChar)) {
    return false;
  }
  if (ASCII_DIGIT_RE.test(lastChar)) {
    if ((nextChar === '.' || nextChar === ',') && ASCII_DIGIT_RE.test(nextNextChar)) {
      return false;
    }
    // 防止在空格千分位数字首位或中段截断（如 "1 500" 被截为 "1"，或 "1 250 000" 被截为 "1 250"）
    if (
      THOUSANDS_SPACE_CHAR_RE.test(nextChar) &&
      /^\d{3}(?!\d)/u.test(fullText.slice(endChar + 1))
    ) {
      const prefixStart = findSpaceThousandsPrefixStart(fullText, endChar);
      if (prefixStart >= 0 && !isPrecededByClassifierForAsciiSpace(fullText, prefixStart, nextChar)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 单位映射表：区分 SI 大小写前缀（如 mW 与 MW），同时支持常见中英文同义单位。
 * 键按正则匹配时先长后短排列。
 */
const UNIT_SPECS: ReadonlyArray<readonly [string, UnitSpec]> = [
  // 温度系数 / 传感器分辨率与热阻（必须在 %、°C 和 mg 之前）
  ['%RH/year', { dimension: 'humidity_drift', factor: 1, requiresUnitInEvidence: true }],
  ['%RH/yr', { dimension: 'humidity_drift', factor: 1, requiresUnitInEvidence: true }],
  ['%RH', { dimension: 'humidity_rh', factor: 1, requiresUnitInEvidence: true }],
  ['%rh', { dimension: 'humidity_rh', factor: 1, requiresUnitInEvidence: true }],
  ['°C/bit', { dimension: 'temp_res', factor: 1, requiresUnitInEvidence: true }],
  ['℃/bit', { dimension: 'temp_res', factor: 1, requiresUnitInEvidence: true }],
  ['°C/WATT', { dimension: 'thermal_res', factor: 1, requiresUnitInEvidence: true }],
  ['°C/W', { dimension: 'thermal_res', factor: 1, requiresUnitInEvidence: true }],
  ['℃/W', { dimension: 'thermal_res', factor: 1, requiresUnitInEvidence: true }],
  ['mg/°C', { dimension: 'accel_temp_drift', factor: 1, requiresUnitInEvidence: true }],
  ['mg/℃', { dimension: 'accel_temp_drift', factor: 1, requiresUnitInEvidence: true }],
  ['mg/LSB', { dimension: 'accel_sens', factor: 1, requiresUnitInEvidence: true }],
  ['mdps/LSB', { dimension: 'gyro_sens', factor: 1, requiresUnitInEvidence: true }],
  ['LSB/°C', { dimension: 'temp_sens', factor: 1, requiresUnitInEvidence: true }],
  ['LSB/℃', { dimension: 'temp_sens', factor: 1, requiresUnitInEvidence: true }],
  ['m°C/V', { dimension: 'temp_psrr', factor: 1, requiresUnitInEvidence: true }],
  ['Pa/K', { dimension: 'pressure_temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['%/°C', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['%/℃', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['%/K', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['％/°C', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['％/℃', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  // 光效 / 流量 / 质量流量 / 转速 / 线速度（复合单位优先）
  ['lm/W', { dimension: 'luminance_eff', factor: 1, requiresUnitInEvidence: true }],
  ['tonnes per hour', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['tons per hour', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['tonnes/hour', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['tons/hour', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['tonnes/hr', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['tons/hr', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['t/h', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['吨/小时', { dimension: 'mass_flow', factor: 1e3, requiresUnitInEvidence: true }],
  ['kilogrammes per hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kilograms per hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kgs per hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kg per hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kgs per minute', { dimension: 'mass_flow', factor: 60, requiresUnitInEvidence: true }],
  ['kg per minute', { dimension: 'mass_flow', factor: 60, requiresUnitInEvidence: true }],
  ['kgs/min', { dimension: 'mass_flow', factor: 60, requiresUnitInEvidence: true }],
  ['kg/min', { dimension: 'mass_flow', factor: 60, requiresUnitInEvidence: true }],
  ['kgs/hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kg/hour', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kgs/hr', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kg/hr', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kgs/h', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kg/h', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['kg/小时', { dimension: 'mass_flow', factor: 1, requiresUnitInEvidence: true }],
  ['pounds per hour', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['lbs per hour', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['lbs/hour', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['lb/hour', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['lbs/hr', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['lb/hr', { dimension: 'mass_flow', factor: 0.45359237, requiresUnitInEvidence: true }],
  ['Nm³/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['Nm3/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['cubic metres per hour', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['cubic meters per hour', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m³ per hour', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m3 per hour', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m³/min', { dimension: 'flow', factor: 60, requiresUnitInEvidence: true }],
  ['m3/min', { dimension: 'flow', factor: 60, requiresUnitInEvidence: true }],
  ['m³/hr', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m3/hr', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m³/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m3/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['litres per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['liters per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['litre per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['liter per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['L per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['l per hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['litres per minute', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['liters per minute', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['litres per min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['liters per min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['L per minute', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['L per min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['litres per second', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['liters per second', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['litres/hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['liters/hour', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['litres/hr', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['liters/hr', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['litres/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['liters/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['litres/sec', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['liters/sec', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['litres/s', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['liters/s', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['升/小时', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['L/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['l/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['L/hr', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['L/h', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['l/h', { dimension: 'flow_lpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['L/s', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['l/s', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['gallons per minute', { dimension: 'flow_gpm', factor: 1, requiresUnitInEvidence: true }],
  ['gallons/min', { dimension: 'flow_gpm', factor: 1, requiresUnitInEvidence: true }],
  ['gal/min', { dimension: 'flow_gpm', factor: 1, requiresUnitInEvidence: true }],
  ['GPM', { dimension: 'flow_gpm', factor: 1, requiresUnitInEvidence: true }],
  ['gpm', { dimension: 'flow_gpm', factor: 1, requiresUnitInEvidence: true }],
  ['gallons per hour', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['gallons/hour', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['gallons/hr', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['gal/hr', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['GPH', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['gph', { dimension: 'flow_gpm', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['CFM', { dimension: 'flow_cfm', factor: 1, requiresUnitInEvidence: true }],
  ['cfm', { dimension: 'flow_cfm', factor: 1, requiresUnitInEvidence: true }],
  ['dps', { dimension: 'angular_rate', factor: 1, requiresUnitInEvidence: true }],
  ['°/s', { dimension: 'angular_rate', factor: 1, requiresUnitInEvidence: true }],
  ['min⁻¹', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['r/min', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['1/min', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['RPM', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['rpm', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['转/分', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['mm/s', { dimension: 'velocity', factor: 1e-3, requiresUnitInEvidence: true }],
  ['cm/s', { dimension: 'velocity', factor: 1e-2, requiresUnitInEvidence: true }],
  ['m/min', { dimension: 'velocity', factor: 1 / 60, requiresUnitInEvidence: true }],
  ['km/h', { dimension: 'velocity', factor: 1 / 3.6, requiresUnitInEvidence: true }],
  ['m/s', { dimension: 'velocity', factor: 1, requiresUnitInEvidence: true }],
  // 能量（必须在功率之前，确保 kWh != kW）
  ['GWh', { dimension: 'energy', factor: 1e9, requiresUnitInEvidence: true }],
  ['MWh', { dimension: 'energy', factor: 1e6, requiresUnitInEvidence: true }],
  ['kWh', { dimension: 'energy', factor: 1e3, requiresUnitInEvidence: true }],
  ['KWh', { dimension: 'energy', factor: 1e3, requiresUnitInEvidence: true }],
  ['Wh', { dimension: 'energy', factor: 1, requiresUnitInEvidence: true }],
  ['MJ', { dimension: 'energy_j', factor: 1e6, requiresUnitInEvidence: true }],
  ['kJ', { dimension: 'energy_j', factor: 1e3, requiresUnitInEvidence: true }],
  // 视在功率 / 无功功率 / 马力（与有功功率量纲区分，防止 kVA 与 kW 混用）
  ['MVA', { dimension: 'apparent_power', factor: 1e6, requiresUnitInEvidence: true }],
  ['kVA', { dimension: 'apparent_power', factor: 1e3, requiresUnitInEvidence: true }],
  ['KVA', { dimension: 'apparent_power', factor: 1e3, requiresUnitInEvidence: true }],
  ['VA', { dimension: 'apparent_power', factor: 1, requiresUnitInEvidence: true }],
  ['Mvar', { dimension: 'reactive_power', factor: 1e6, requiresUnitInEvidence: true }],
  ['MVAR', { dimension: 'reactive_power', factor: 1e6, requiresUnitInEvidence: true }],
  ['kvar', { dimension: 'reactive_power', factor: 1e3, requiresUnitInEvidence: true }],
  ['kVar', { dimension: 'reactive_power', factor: 1e3, requiresUnitInEvidence: true }],
  ['kVAR', { dimension: 'reactive_power', factor: 1e3, requiresUnitInEvidence: true }],
  ['HP', { dimension: 'power_hp', factor: 1, requiresUnitInEvidence: true }],
  ['hp', { dimension: 'power_hp', factor: 1, requiresUnitInEvidence: true }],
  ['PS', { dimension: 'power_ps', factor: 1, requiresUnitInEvidence: true }],
  // 功率（Wp 与 W 同量纲同倍率，允许 580 Wp <-> 580 W，拦截 580 W -> 580 kW）
  ['GWp', { dimension: 'power', factor: 1e9, requiresUnitInEvidence: true }],
  ['MWp', { dimension: 'power', factor: 1e6, requiresUnitInEvidence: true }],
  ['kWp', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['KWp', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['GW', { dimension: 'power', factor: 1e9, requiresUnitInEvidence: true }],
  ['MW', { dimension: 'power', factor: 1e6, requiresUnitInEvidence: true }],
  ['kW', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['KW', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['mW', { dimension: 'power', factor: 1e-3, requiresUnitInEvidence: true }],
  ['Wp', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['Watts', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['Watt', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['watts', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['watt', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['W', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['吉瓦', { dimension: 'power', factor: 1e9, requiresUnitInEvidence: true }],
  ['兆瓦', { dimension: 'power', factor: 1e6, requiresUnitInEvidence: true }],
  ['千瓦', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['瓦', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  // 电池容量 / 电压 / 电流
  ['kAh', { dimension: 'charge', factor: 1e3, requiresUnitInEvidence: true }],
  ['mAh', { dimension: 'charge', factor: 1e-3, requiresUnitInEvidence: true }],
  ['Ah', { dimension: 'charge', factor: 1, requiresUnitInEvidence: true }],
  ['AH', { dimension: 'charge', factor: 1, requiresUnitInEvidence: true }],
  ['mVp-p', { dimension: 'voltage', factor: 1e-3, requiresUnitInEvidence: true }],
  ['mVpp', { dimension: 'voltage', factor: 1e-3, requiresUnitInEvidence: true }],
  ['VRMS', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['Vrms', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['VAC', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['VDC', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['Vac', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['Vdc', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['kV', { dimension: 'voltage', factor: 1e3, requiresUnitInEvidence: true }],
  ['KV', { dimension: 'voltage', factor: 1e3, requiresUnitInEvidence: true }],
  ['mV', { dimension: 'voltage', factor: 1e-3, requiresUnitInEvidence: true }],
  ['Volts', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['Volt', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['volts', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['volt', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['V', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['伏', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['kA', { dimension: 'current', factor: 1e3, requiresUnitInEvidence: true }],
  ['mA', { dimension: 'current', factor: 1e-3, requiresUnitInEvidence: true }],
  ['µA', { dimension: 'current', factor: 1e-6, requiresUnitInEvidence: true }],
  ['μA', { dimension: 'current', factor: 1e-6, requiresUnitInEvidence: true }],
  ['uA', { dimension: 'current', factor: 1e-6, requiresUnitInEvidence: true }],
  ['Amps', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  ['Amp', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  ['amps', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  ['amp', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  ['A', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  ['安培', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  // 压力
  ['GPa', { dimension: 'pressure', factor: 1e9, requiresUnitInEvidence: true }],
  ['MPa', { dimension: 'pressure', factor: 1e6, requiresUnitInEvidence: true }],
  ['kPa', { dimension: 'pressure', factor: 1e3, requiresUnitInEvidence: true }],
  ['hPa', { dimension: 'pressure', factor: 100, requiresUnitInEvidence: true }],
  ['Pa', { dimension: 'pressure', factor: 1, requiresUnitInEvidence: true }],
  ['mbar', { dimension: 'pressure', factor: 100, requiresUnitInEvidence: true }],
  ['bar', { dimension: 'pressure', factor: 1e5, requiresUnitInEvidence: true }],
  ['psig', { dimension: 'pressure_psi', factor: 1, requiresUnitInEvidence: true }],
  ['psi', { dimension: 'pressure_psi', factor: 1, requiresUnitInEvidence: true }],
  ['PSI', { dimension: 'pressure_psi', factor: 1, requiresUnitInEvidence: true }],
  ['Torr', { dimension: 'pressure_torr', factor: 1, requiresUnitInEvidence: true }],
  ['torr', { dimension: 'pressure_torr', factor: 1, requiresUnitInEvidence: true }],
  ['mmHg', { dimension: 'pressure_torr', factor: 1, requiresUnitInEvidence: true }],
  // 扭矩 / 力 / 噪声 / 光学 / 阻抗 / 容抗
  ['kN·m', { dimension: 'torque', factor: 1e3, requiresUnitInEvidence: true }],
  ['kNm', { dimension: 'torque', factor: 1e3, requiresUnitInEvidence: true }],
  ['N·m', { dimension: 'torque', factor: 1, requiresUnitInEvidence: true }],
  ['N.m', { dimension: 'torque', factor: 1, requiresUnitInEvidence: true }],
  ['N-m', { dimension: 'torque', factor: 1, requiresUnitInEvidence: true }],
  ['Nm', { dimension: 'torque', factor: 1, requiresUnitInEvidence: true }],
  ['MN', { dimension: 'force', factor: 1e6, requiresUnitInEvidence: true }],
  ['kN', { dimension: 'force', factor: 1e3, requiresUnitInEvidence: true }],
  ['dB(A)', { dimension: 'noise', factor: 1, requiresUnitInEvidence: true }],
  ['dBA', { dimension: 'noise', factor: 1, requiresUnitInEvidence: true }],
  ['dB', { dimension: 'noise', factor: 1, requiresUnitInEvidence: true }],
  ['分贝', { dimension: 'noise', factor: 1, requiresUnitInEvidence: true }],
  ['klm', { dimension: 'luminous_flux', factor: 1e3, requiresUnitInEvidence: true }],
  ['lm', { dimension: 'luminous_flux', factor: 1, requiresUnitInEvidence: true }],
  ['lux', { dimension: 'illuminance', factor: 1, requiresUnitInEvidence: true }],
  ['lx', { dimension: 'illuminance', factor: 1, requiresUnitInEvidence: true }],
  ['MΩ', { dimension: 'resistance', factor: 1e6, requiresUnitInEvidence: true }],
  ['kΩ', { dimension: 'resistance', factor: 1e3, requiresUnitInEvidence: true }],
  ['mΩ', { dimension: 'resistance', factor: 1e-3, requiresUnitInEvidence: true }],
  ['Ω', { dimension: 'resistance', factor: 1, requiresUnitInEvidence: true }],
  ['ohms', { dimension: 'resistance', factor: 1, requiresUnitInEvidence: true }],
  ['ohm', { dimension: 'resistance', factor: 1, requiresUnitInEvidence: true }],
  ['mF', { dimension: 'capacitance', factor: 1e-3, requiresUnitInEvidence: true }],
  ['µF', { dimension: 'capacitance', factor: 1e-6, requiresUnitInEvidence: true }],
  ['μF', { dimension: 'capacitance', factor: 1e-6, requiresUnitInEvidence: true }],
  ['uF', { dimension: 'capacitance', factor: 1e-6, requiresUnitInEvidence: true }],
  ['nF', { dimension: 'capacitance', factor: 1e-9, requiresUnitInEvidence: true }],
  ['pF', { dimension: 'capacitance', factor: 1e-12, requiresUnitInEvidence: true }],
  // 频率
  ['GHz', { dimension: 'frequency', factor: 1e9, requiresUnitInEvidence: true }],
  ['MHz', { dimension: 'frequency', factor: 1e6, requiresUnitInEvidence: true }],
  ['kHz', { dimension: 'frequency', factor: 1e3, requiresUnitInEvidence: true }],
  ['KHz', { dimension: 'frequency', factor: 1e3, requiresUnitInEvidence: true }],
  ['Hz', { dimension: 'frequency', factor: 1, requiresUnitInEvidence: true }],
  // 体积（必须在面积/长度之前，且不放单字母 L 避免误识型号后缀）
  ['m³', { dimension: 'volume', factor: 1e3, requiresUnitInEvidence: true }],
  ['m3', { dimension: 'volume', factor: 1e3, requiresUnitInEvidence: true }],
  ['cm³', { dimension: 'volume', factor: 1e-3, requiresUnitInEvidence: true }],
  ['cm3', { dimension: 'volume', factor: 1e-3, requiresUnitInEvidence: true }],
  ['mL', { dimension: 'volume', factor: 1e-3, requiresUnitInEvidence: true }],
  ['ml', { dimension: 'volume', factor: 1e-3, requiresUnitInEvidence: true }],
  ['gal', { dimension: 'volume_gal', factor: 1, requiresUnitInEvidence: true }],
  ['立方米', { dimension: 'volume', factor: 1e3, requiresUnitInEvidence: true }],
  ['毫升', { dimension: 'volume', factor: 1e-3, requiresUnitInEvidence: true }],
  ['litre', { dimension: 'volume', factor: 1, requiresUnitInEvidence: true }],
  ['litres', { dimension: 'volume', factor: 1, requiresUnitInEvidence: true }],
  ['liter', { dimension: 'volume', factor: 1, requiresUnitInEvidence: true }],
  ['liters', { dimension: 'volume', factor: 1, requiresUnitInEvidence: true }],
  ['升', { dimension: 'volume', factor: 1, requiresUnitInEvidence: true }],
  // 面积（必须在长度 m 之前）
  ['sqm', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['SQM', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['sqft', { dimension: 'area_ft', factor: 1, requiresUnitInEvidence: true }],
  ['ft²', { dimension: 'area_ft', factor: 1, requiresUnitInEvidence: true }],
  ['cm²', { dimension: 'area', factor: 1e-4, requiresUnitInEvidence: true }],
  ['cm2', { dimension: 'area', factor: 1e-4, requiresUnitInEvidence: true }],
  ['mm²', { dimension: 'area', factor: 1e-6, requiresUnitInEvidence: true }],
  ['mm2', { dimension: 'area', factor: 1e-6, requiresUnitInEvidence: true }],
  ['m²', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['m2', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['㎡', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['平方米', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['平米', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  // 长度（仅小写 mm/cm/m/km/µm/nm，避免把型号尾缀 580M 误识别为米）
  ['inches', { dimension: 'length_in', factor: 1, requiresUnitInEvidence: true }],
  ['inch', { dimension: 'length_in', factor: 1, requiresUnitInEvidence: true }],
  ['ft', { dimension: 'length_in', factor: 12, requiresUnitInEvidence: true }],
  ['km', { dimension: 'length', factor: 1e3, requiresUnitInEvidence: true }],
  ['mm', { dimension: 'length', factor: 1e-3, requiresUnitInEvidence: true }],
  ['cm', { dimension: 'length', factor: 1e-2, requiresUnitInEvidence: true }],
  ['µm', { dimension: 'length', factor: 1e-6, requiresUnitInEvidence: true }],
  ['μm', { dimension: 'length', factor: 1e-6, requiresUnitInEvidence: true }],
  ['um', { dimension: 'length', factor: 1e-6, requiresUnitInEvidence: true }],
  ['nm', { dimension: 'length', factor: 1e-9, requiresUnitInEvidence: true }],
  ['meters', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['meter', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['metres', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['metre', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['m', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['毫米', { dimension: 'length', factor: 1e-3, requiresUnitInEvidence: true }],
  ['厘米', { dimension: 'length', factor: 1e-2, requiresUnitInEvidence: true }],
  ['米', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  // 质量
  ['tonnes', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['tonne', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['tons', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['ton', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['kgs', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['kg', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['Kg', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['KG', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['mg', { dimension: 'mass', factor: 1e-3, requiresUnitInEvidence: true }],
  ['lbs', { dimension: 'mass_lb', factor: 1, requiresUnitInEvidence: true }],
  ['lb', { dimension: 'mass_lb', factor: 1, requiresUnitInEvidence: true }],
  ['oz', { dimension: 'mass_lb', factor: 1 / 16, requiresUnitInEvidence: true }],
  ['g', { dimension: 'mass', factor: 1, requiresUnitInEvidence: true }],
  ['吨', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['千克', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['公斤', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['克', { dimension: 'mass', factor: 1, requiresUnitInEvidence: true }],
  // 温度 / 百分比
  ['m°C', { dimension: 'temperature', factor: 1e-3, requiresUnitInEvidence: true }],
  ['m℃', { dimension: 'temperature', factor: 1e-3, requiresUnitInEvidence: true }],
  ['°C', { dimension: 'temperature', factor: 1, requiresUnitInEvidence: true }],
  ['℃', { dimension: 'temperature', factor: 1, requiresUnitInEvidence: true }],
  ['°F', { dimension: 'temperature_f', factor: 1, requiresUnitInEvidence: true }],
  ['℉', { dimension: 'temperature_f', factor: 1, requiresUnitInEvidence: true }],
  ['%', { dimension: 'percent', factor: 1, requiresUnitInEvidence: true }],
  ['％', { dimension: 'percent', factor: 1, requiresUnitInEvidence: true }],
  // 时间
  ['hours', { dimension: 'time_sec', factor: 3600, requiresUnitInEvidence: true }],
  ['hour', { dimension: 'time_sec', factor: 3600, requiresUnitInEvidence: true }],
  ['hrs', { dimension: 'time_sec', factor: 3600, requiresUnitInEvidence: true }],
  ['hr', { dimension: 'time_sec', factor: 3600, requiresUnitInEvidence: true }],
  ['小时', { dimension: 'time_sec', factor: 3600, requiresUnitInEvidence: true }],
  ['mins', { dimension: 'time_sec', factor: 60, requiresUnitInEvidence: true }],
  ['min', { dimension: 'time_sec', factor: 60, requiresUnitInEvidence: true }],
  ['分钟', { dimension: 'time_sec', factor: 60, requiresUnitInEvidence: true }],
  ['sec', { dimension: 'time_sec', factor: 1, requiresUnitInEvidence: true }],
  ['ms', { dimension: 'time_sec', factor: 1e-3, requiresUnitInEvidence: true }],
  ['µs', { dimension: 'time_sec', factor: 1e-6, requiresUnitInEvidence: true }],
  ['μs', { dimension: 'time_sec', factor: 1e-6, requiresUnitInEvidence: true }],
  // 周年 / 年份（周年必须在周之前，避免 50 周年被解析为 50 周）
  ['° anniversario', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['º aniversario', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['anniversario', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['anniversaire', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['anniversary', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['ANIVERSARIO', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['aniversario', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Jubiläum', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['周年', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['weeks', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['week', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['days', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['day', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['周', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['天', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['months', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['month', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['years', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Years', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['year', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Year', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['yrs', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['yr', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['años', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['AÑOS', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['año', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['anni', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['anno', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['années', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['année', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['ans', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Ans', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['ANS', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Jahren', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Jahre', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['Jahr', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['个月', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['年', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  // 循环寿命
  ['lines', { dimension: 'line_count', factor: 1, requiresUnitInEvidence: true }],
  ['条线', { dimension: 'line_count', factor: 1, requiresUnitInEvidence: true }],
  ['线', { dimension: 'line_count', factor: 1, requiresUnitInEvidence: true }],
  ['cycles', { dimension: 'cycle_count', factor: 1, requiresUnitInEvidence: true }],
  ['cycle', { dimension: 'cycle_count', factor: 1, requiresUnitInEvidence: true }],
  // 商业计数单位（允许匹配原句中的无单位同值数字，例如 MOQ: 100 -> 100 pcs）
  ['pieces', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['piece', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['units', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['unit', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['sets', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['set', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['pcs', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['PCS', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['台', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['套', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['件', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
  ['片', { dimension: 'count', factor: 1, requiresUnitInEvidence: false }],
];

const UNIT_MAP = new Map<string, UnitSpec>(UNIT_SPECS);

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const UNIT_PATTERN = [...UNIT_SPECS]
  .sort((a, b) => b[0].length - a[0].length)
  .map(([token]) => escapeRegex(token))
  .join('|');
const COMMA_GROUPED_INT = '[1-9]\\d{0,2}(?:,\\d{3})+(?!\\d)';
const ZERO_COMMA_DEC = '0,\\d{1,6}(?!\\d)';
const DOT_MULTI_GROUPED_INT = '[1-9]\\d{0,2}(?:\\.\\d{3}){2,}(?!\\d)';
const DOT_EU_DEC_GROUPED_INT = '[1-9]\\d{0,2}(?:\\.\\d{3})+,\\d+(?!\\d)';
const SPACE_GROUPED_INT = `[1-9]\\d{0,2}(?:${THOUSANDS_SPACE_CLASS}\\d{3})+(?!\\d)`;
const NUM_CORE = `(?:${DOT_EU_DEC_GROUPED_INT}|${DOT_MULTI_GROUPED_INT}|${COMMA_GROUPED_INT}(?:\\.\\d+)?|${SPACE_GROUPED_INT}(?:[.,]\\d+)?|${ZERO_COMMA_DEC}|\\d+(?:\\.\\d+|,\\d{1,2}(?!\\d))?)(?:[万亿])?`;
const RANGE_CONNECTOR = '(?:~|–|—|…+\\.?|\\.\\.(?:\\.)?|\\.\\s+\\.\\s+\\.|to|(?<=\\s)(?:a|à|bis)(?=\\s)|至|到|×|x|\\\\?\\*|(?<!-)-(?!-)|\\/(?=\\s*\\d{2,})|(?<=\\s)\\/(?=\\s))';
const GLUED_METRIC_UNIT = '(?:mm²|cm²|m²|mm³|cm³|m³|mm|cm|µm|μm|nm)';
const RANGE_CHAIN_RE = new RegExp(
  `(?:(?<![A-Za-z0-9.,])|(?<=${GLUED_METRIC_UNIT}))(?:([-−–+±])?(${NUM_CORE})(?:\\s*${RANGE_CONNECTOR}\\s*([-−–+])?(${NUM_CORE}))?(?:\\s*(?:[×x/]|\\\\?\\*)\\s*(${NUM_CORE}))?)(?:\\+\\s+|\\s*|-(?=(?:Hz|kHz|MHz|years?|yrs?|months?|weeks?|days?|hours?|hrs?|tons?|tonnes?|pieces?|units?|sets?)\\b))(${UNIT_PATTERN})(?![\\p{Script=Latin}°℃%²³]|\\d(?!\\d*(?:[.,]\\d+)?\\s*${GLUED_METRIC_UNIT}))`,
  'gu',
);

const BARE_SIGNED_NUMBER_RE = new RegExp(
  `(?<![A-Za-z0-9.,])([-−–+±])?(${NUM_CORE})(?![A-Za-z0-9])(?![.,]\\d)`,
  'gu',
);

const PREFIX_COUNT_METRIC_RE = new RegExp(
  `\\b(line\\s+counts?|cycle\\s+counts?)\\b[ \\t]*(?:(?:from|of|is|are|[:：=])[ \\t]*)?(?:([-−–+±])?(${NUM_CORE})(?:[ \\t]*${RANGE_CONNECTOR}[ \\t]*([-−–+])?(${NUM_CORE}))?)`,
  'giu',
);

const EURO_DECIMAL_LANG_RE =
  /[äöüßÄÖÜ]|\b(?:Breite|Länge|Laenge|Höhe|Hoehe|Tiefe|Durchmesser|Gewicht|Genauigkeit|Toleranz|Messbereich|Auflösung|Teilung|Steigung|Leistung|Spannung|Strom|Drehzahl|Temperatur|Druck|Klasse|Bereich|Abmessung|Präzision|Ausführung|largeur|longueur|hauteur|diamètre|précision|poids)\b/iu;
const UNAMBIGUOUS_COMMA_DEC_RE = /(?:^|[^\d,])(?:0,\d+|\d+,\d{1,2})(?!\d)/u;

function isEuropeanDecimalCommaContext(sample: string): boolean {
  if (/\d\.\d/u.test(sample)) return false;
  return UNAMBIGUOUS_COMMA_DEC_RE.test(sample) || EURO_DECIMAL_LANG_RE.test(sample);
}

const EU_DECIMAL_COMMA_RE = /\d,\d{1,2}(?!\d)/u;
const ENGLISH_DECIMAL_DOT_RE = /\d\.(?:\d{1,2}|\d{4,})(?!\d)/u;
const EU_THOUSANDS_LANG_WORD_RE =
  /\b(?:para|hasta|sobre|piezas|mesa|volteo|desde|planta|fabricaci[óo]n|kilogramos|für|über|bis|mit|von|traglast|werkstück|kilogramm|pour|jusqu|avec|pièces|charge|surface|fino|pezzi|tavola|portata|superficie|stabilimento)\b/giu;
const EU_THOUSANDS_BULK_DIMENSIONS = new Set([
  'mass', 'area', 'rotational_speed', 'force', 'flow', 'flow_lpm', 'mass_flow', 'energy',
]);

function isProvenEuSingleDotThousands(
  digits: string,
  text: string,
  spec?: UnitSpec,
): boolean {
  if (!/^[1-9]\d{0,2}\.\d{3}$/u.test(digits)) return false;
  if (ENGLISH_DECIMAL_DOT_RE.test(text)) return false;
  if (EU_DECIMAL_COMMA_RE.test(text)) return true;
  if (!spec || !/^[1-9]\d{0,2}\.000$/u.test(digits)) return false;
  if (!EU_THOUSANDS_BULK_DIMENSIONS.has(spec.dimension)) return false;
  if (spec.dimension === 'mass' && spec.factor < 1e3) return false;
  if (spec.dimension === 'area' && spec.factor < 1) return false;
  const words = new Set((text.match(EU_THOUSANDS_LANG_WORD_RE) ?? []).map((w) => w.toLowerCase()));
  return words.size >= 2;
}

function parseNumberCore(
  core: string,
  sign: string | undefined,
  text: string,
  matchIndex: number,
  euroDecimalComma = false,
  euDotThousands = false,
): number | null {
  let multiplier = 1;
  let digits = core;
  if (digits.endsWith('万')) {
    multiplier = 1e4;
    digits = digits.slice(0, -1);
  } else if (digits.endsWith('亿')) {
    multiplier = 1e8;
    digits = digits.slice(0, -1);
  }
  const hasSpaceGrouping = THOUSANDS_SPACE_GLOBAL_RE.test(digits);
  THOUSANDS_SPACE_GLOBAL_RE.lastIndex = 0;
  const isCommaDecimal =
    /^0,\d+$/u.test(digits) ||
    /^\d+,\d{1,2}$/u.test(digits) ||
    (euroDecimalComma && /^[1-9]\d{0,2},\d{3}$/u.test(digits));
  let cleaned: string;
  if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/u.test(digits)) {
    cleaned = digits.replace(/\./gu, '').replace(/,/gu, '.');
  } else if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/u.test(digits)) {
    cleaned = digits.replace(/\./gu, '');
  } else if (/^[1-9]\d{0,2}\.\d{3}$/u.test(digits) && euDotThousands) {
    cleaned = digits.replace(/\./gu, '');
  } else if (hasSpaceGrouping || isCommaDecimal) {
    cleaned = digits.replace(THOUSANDS_SPACE_GLOBAL_RE, '').replace(/,/gu, '.');
  } else {
    cleaned = digits.replace(/,/gu, '');
  }
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  let negative = false;
  if (sign === '-' || sign === '−' || sign === '–') {
    const beforeSign = matchIndex > 0 ? text[matchIndex - 1] : '';
    negative = !ASCII_ALNUM_RE.test(beforeSign);
  }
  return (negative ? -n : n) * multiplier;
}

function findFirstSpaceSeparatorIndex(core: string): number {
  for (let i = 0; i < core.length; i++) {
    if (THOUSANDS_SPACE_CHAR_RE.test(core[i] ?? '')) return i;
  }
  return -1;
}

// List values can share or overlap spans. Only the offsets refer to source text.
export function extractQuantitiesWithSpans(text: string, contextText?: string): QuantityMatch[] {
  const out: QuantityMatch[] = [];
  const euroComma = isEuropeanDecimalCommaContext(contextText ?? text);
  RANGE_CHAIN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RANGE_CHAIN_RE.exec(text)) !== null) {
    const sign = m[1];
    const core1 = m[2];
    const unitToken = m[6];
    const spec = UNIT_MAP.get(unitToken);
    if (!spec) continue;

    // 避免把分类词后的序号与后续物理量误合并（如 "Tier 1 550 W"、"Phase 3 400 V"、"Model 100 - 500 W"）
    const firstSep = findFirstSpaceSeparatorIndex(core1);
    const numStart = m.index + (sign?.length ?? 0);
    if (firstSep > 0) {
      if (isPrecededByClassifierForAsciiSpace(text, numStart, core1[firstSep]!)) {
        RANGE_CHAIN_RE.lastIndex = numStart + firstSep + 1;
        continue;
      }
    }
    if (m[4] && isPrecededByClassifierForAsciiSpace(text, numStart, ' ')) {
      RANGE_CHAIN_RE.lastIndex = numStart + core1.length;
      continue;
    }

    // 避免把连字符型号尾缀误识别为物理量或范围左端（如 "AX-100A"、"LD-500W"、"VP-100 - 500 W"）
    const precededByLetterHyphen =
      !sign && isModelNumber(text, m.index);
    if (unitToken === 'min' && /^\s+(?:speed|power|load|pressure|temp(?:erature)?|flow|voltage|current|capacity|torque|output)\b/iu.test(text.slice(RANGE_CHAIN_RE.lastIndex))) continue;
    if (precededByLetterHyphen) {
      if (!m[4] && !m[5] && m[0] === `${core1}${unitToken}`) {
        continue;
      }
      if (m[4]) {
        RANGE_CHAIN_RE.lastIndex = m.index + core1.length;
        continue;
      }
    }

    const start = m.index;
    const end = m.index + m[0].length;
    // "3 × 16 A" / "3 x 400 VAC" 中的前置 "3 ×" 表示相数或数量倍率，仅长度量纲（如 63*125.2*113.5mm）允许向乘数左端分发单位
    const afterCore1 = (sign?.length ?? 0) + core1.length;
    const m4Pos = m[4] ? m[0].indexOf(m[4], afterCore1) : -1;
    const between12 = m4Pos >= afterCore1 ? m[0].slice(afterCore1, m4Pos).replace(/[-−–+]\s*$/u, '') : '';
    const isNonLengthMultiplierPrefix =
      Boolean(m[4]) &&
      spec.dimension !== 'length' &&
      /^\s*(?:[×x]|\\?\*)\s*$/u.test(between12);
    const v1 = isNonLengthMultiplierPrefix
      ? null
      : parseNumberCore(core1, sign, text, m.index, euroComma, isProvenEuSingleDotThousands(core1, text, spec));
    if (v1 !== null) {
      // 跳过中文公元年份（如 1812年、2012年、2026年），避免误当成 1812/2012 年质保/年限时长
      const isChineseCalendarYear =
        unitToken === '年' && !m[4] && Number.isInteger(v1) && v1 >= 1500 && v1 <= 2099;
      if (!isChineseCalendarYear) {
        out.push({ dimension: spec.dimension, value: v1 * spec.factor, raw: m[0], start, end, factor: spec.factor });
        // 识别前置共享单位枚举（如 "40, 100 or 300 litre"、"800 / 900 / 1100 / 1300 mm"）
        if (!precededByLetterHyphen && !sign) {
          let cursor = start;
          for (let step = 0; step < 4 && cursor > 0; step += 1) {
            const winStart = Math.max(0, cursor - 32);
            const prefix = text.slice(winStart, cursor);
            const sepRe =
              step === 0
                ? /(?:^|[^\p{L}\d.,_-])(\d+(?:[.,]\d+)?)(?:,?\s+(?:or|and|und|oder|et|ou|y|o|e|或|和|及)\s+|\s*(?:,|、|\/)\s+)$/iu
                : /(?:^|[^\p{L}\d.,_-])(\d+(?:[.,]\d+)?)\s*(?:,|、|\/)\s+$/u;
            const lm = sepRe.exec(prefix);
            if (!lm?.[1]) break;
            const numCore = lm[1];
            const numPosInPrefix = prefix.lastIndexOf(numCore, prefix.length - 1);
            if (numPosInPrefix < 0) break;
            const absPos = winStart + numPosInPrefix;
            if (out.some((q) => absPos < q.end && absPos + numCore.length > q.start)) break;
            if (isModelNumber(text, absPos) || isPrecededByClassifierForAsciiSpace(text, absPos, ' ')) break;
            const prevVal = parseNumberCore(
              numCore,
              undefined,
              text,
              absPos,
              euroComma,
              isProvenEuSingleDotThousands(numCore, text, spec),
            );
            if (prevVal === null) break;
            // Guard calendar years followed by a comma/conjunction and an unrelated spec (e.g. "Launched in 2024, 150 kW").
            const isCalendarYearCandidate = Number.isInteger(prevVal) && prevVal >= 1800 && prevVal <= 2099;
            if (isCalendarYearCandidate) {
              const beforeNum = text.slice(Math.max(0, absPos - 28), absPos);
              const isPrecededByYearCue =
                /(?:\b(?:in|since|from|until|circa|est\.?|founded|established|launched|introduced|updated|revised|copyright|seit|ab|desde|dal|depuis|en|im\s+jahr(?:e)?|anno|año)|©)\s*$/iu.test(
                  beforeNum,
                );
              const sepText = prefix.slice(numPosInPrefix + numCore.length);
              const isCommaOnlySep = /^\s*,\s+$/u.test(sepText);
              if (isPrecededByYearCue || (isCommaOnlySep && prevVal >= 1900 && prevVal > Math.max(v1 * 5, 1000))) {
                break;
              }
            }
            out.push({
              dimension: spec.dimension,
              value: prevVal * spec.factor,
              raw: `${numCore} ${unitToken}`,
              start: absPos,
              end,
              factor: spec.factor,
            });
            cursor = absPos;
          }
        }
      }
    }
    if (m[4]) {
      // 第二个数若是 -40 ~ -10 形式，保留紧邻的负号；若是 500-600 形式，横杠已被消费为连接符故 m[3] 为空
      const secondSign = m[3];
      const secondNeg = secondSign === '-' || secondSign === '−' || secondSign === '–';
      const v2 = parseNumberCore(
        m[4],
        secondNeg ? '-' : undefined,
        ' ' + m[4],
        1,
        euroComma,
        isProvenEuSingleDotThousands(m[4], text, spec),
      );
      if (v2 !== null) {
        out.push({ dimension: spec.dimension, value: v2 * spec.factor, raw: m[0], start, end, factor: spec.factor });
      }
    }
    if (m[5]) {
      const v3 = parseNumberCore(
        m[5],
        undefined,
        ' ' + m[5],
        1,
        euroComma,
        isProvenEuSingleDotThousands(m[5], text, spec),
      );
      if (v3 !== null) {
        out.push({ dimension: spec.dimension, value: v3 * spec.factor, raw: m[0], start, end, factor: spec.factor });
      }
    }
  }
  // 识别前缀写法（如 "line counts from 8 to 86,400"），跳过已被后缀单位覆盖的区间（如 "Line count  20 µm"）
  PREFIX_COUNT_METRIC_RE.lastIndex = 0;
  let pm: RegExpExecArray | null;
  while ((pm = PREFIX_COUNT_METRIC_RE.exec(text)) !== null) {
    const dim = /^line/iu.test(pm[1]!) ? 'line_count' : 'cycle_count';
    const core1 = pm[3];
    if (!core1) continue;
    const matchEnd = pm.index + pm[0].length;
    const numOffset = pm[0].indexOf(core1);
    const numStart = pm.index + (numOffset >= 0 ? numOffset : 0);
    if (out.some((q) => numStart < q.end && matchEnd > q.start)) continue;
    const v1 = parseNumberCore(core1, pm[2], text, numStart, euroComma);
    if (v1 !== null) {
      out.push({ dimension: dim, value: v1, raw: pm[0], start: pm.index, end: matchEnd, factor: 1 });
    }
    if (pm[5]) {
      const s2 = pm[4];
      const neg2 = s2 === '-' || s2 === '−' || s2 === '–';
      const v2 = parseNumberCore(pm[5], neg2 ? '-' : undefined, ' ' + pm[5], 1, euroComma);
      if (v2 !== null) {
        out.push({ dimension: dim, value: v2, raw: pm[0], start: pm.index, end: matchEnd, factor: 1 });
      }
    }
  }
  return out;
}

/** 从文本提取带符号、归一化到基准量纲的数值+单位集合。 */
export function extractQuantities(text: string, contextText?: string): NormalizedQuantity[] {
  return extractQuantitiesWithSpans(text, contextText).map(({ dimension, value, raw }) => ({
    dimension,
    value,
    raw,
  }));
}

function extractBareSignedNumbersWithSpans(text: string, contextText?: string): BareNumberMatch[] {
  const out: BareNumberMatch[] = [];
  const euroComma = isEuropeanDecimalCommaContext(contextText ?? text);
  BARE_SIGNED_NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_SIGNED_NUMBER_RE.exec(text)) !== null) {
    const sign = m[1];
    const core = m[2];
    const firstSep = findFirstSpaceSeparatorIndex(core);
    if (firstSep > 0) {
      const numStart = m.index + (sign?.length ?? 0);
      if (isPrecededByClassifierForAsciiSpace(text, numStart, core[firstSep]!)) {
        // 拆出分类词后的序号，再继续匹配后面的真实数值
        const headCore = core.slice(0, firstSep);
        const headVal = parseNumberCore(headCore, sign, text, m.index, euroComma);
        if (headVal !== null) {
          out.push({ value: headVal, start: m.index, end: numStart + firstSep });
        }
        BARE_SIGNED_NUMBER_RE.lastIndex = numStart + firstSep + 1;
        continue;
      }
    }
    const val = parseNumberCore(core, sign, text, m.index, euroComma);
    if (val !== null) {
      out.push({ value: val, start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

/** 从文本提取裸数值（含负号与空格千分位，供表头带单位单元格或无单位计数回溯使用）。 */
export function extractBareSignedNumbers(text: string, contextText?: string): number[] {
  return extractBareSignedNumbersWithSpans(text, contextText).map((item) => item.value);
}

const HEADER_UNIT_RE = new RegExp(`(?:[(（\\[/]|\\s)(${UNIT_PATTERN})(?:[)）\\]]|\\s|$)`, 'gu');
const STANDALONE_UNIT_RE = new RegExp(`^(${UNIT_PATTERN})(?:\\s*\\/\\s*(${UNIT_PATTERN}))?$`, 'u');

function extractStandaloneCellUnits(cellText: string): UnitSpec[] {
  const trimmed = cellText.trim().replace(/^[(（[]\s*/u, '').replace(/\s*[)）\]]$/u, '').trim();
  if (!trimmed) return [];
  const m = STANDALONE_UNIT_RE.exec(trimmed);
  if (!m) return [];
  const specs: UnitSpec[] = [];
  const seen = new Set<string>();
  for (const token of [m[1], m[2]]) {
    if (!token) continue;
    const spec = UNIT_MAP.get(token);
    if (spec && !seen.has(`${spec.dimension}:${spec.factor}`)) {
      seen.add(`${spec.dimension}:${spec.factor}`);
      specs.push(spec);
    }
  }
  return specs;
}

/** 从表头或行标签中提取括号/斜杠标明的单位，如 "Rated Power (kW)"、"Operating Temp (°C)" 或独立单位 "kW"。 */
function extractHeaderUnits(label: string): UnitSpec[] {
  const standalone = extractStandaloneCellUnits(label);
  if (standalone.length > 0) return standalone;
  const specs: UnitSpec[] = [];
  const seen = new Set<string>();
  HEADER_UNIT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEADER_UNIT_RE.exec(label)) !== null) {
    const token = m[1];
    const spec = UNIT_MAP.get(token);
    if (spec && !seen.has(`${spec.dimension}:${spec.factor}`)) {
      seen.add(`${spec.dimension}:${spec.factor}`);
      specs.push(spec);
    }
  }
  return specs;
}

function mergeUnitSpecs(a: readonly UnitSpec[], b: readonly UnitSpec[]): UnitSpec[] {
  const out: UnitSpec[] = [];
  const seen = new Set<string>();
  for (const spec of [...a, ...b]) {
    const key = `${spec.dimension}:${spec.factor}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(spec);
    }
  }
  return out;
}

export function quantitiesMatch(a: NormalizedQuantity, b: NormalizedQuantity): boolean {
  if (a.dimension !== b.dimension) return false;
  if (a.value === 0 && b.value === 0) return true;
  if ((a.value < 0) !== (b.value < 0)) return false;
  const tol = Math.max(1e-9, Math.abs(b.value) * 1e-4);
  return Math.abs(a.value - b.value) <= tol;
}

const NON_MODEL_PREFIXES = new Set([
  'ISO', 'IEC', 'UL', 'EN', 'GB', 'DIN', 'ASTM', 'ASME', 'ANSI', 'IEEE', 'IATF',
  'CE', 'TUV', 'SGS', 'CSA', 'ETL', 'FCC', 'ROHS', 'REACH', 'GMP', 'HACCP', 'FDA',
  'EPA', 'DOT', 'UN', 'IP', 'IK', 'NEMA', 'CLASS', 'TIER', 'COVID', 'N', 'P', 'PID',
  'B2B', 'B2C', 'C2M', 'AC', 'DC', 'SS', 'SUS', 'AISI', 'AL', 'CR', 'NO', 'SO', 'CO',
  'DN', 'PN', 'NPT', 'BSP', 'JIS', 'BS', 'SAE', 'API', 'NFPA', 'VDE', 'WEEE', 'ATEX',
  'SEMI', 'MIL', 'STD', 'REV', 'VER', 'FIG', 'TAB', 'UTF', 'SHA', 'TLS', 'HTTP', 'SSL',
  'PHASE', 'STAGE', 'TYPE', 'GRADE', 'LEVEL', 'MODE', 'STEP', 'PART', 'PAGE', 'TABLE',
  'ITEM', 'NON', 'PRE', 'POST', 'SUB', 'ANTI', 'MULTI', 'AUTO', 'SELF', 'MAX', 'MIN',
  'HIGH', 'LOW', 'FULL', 'HALF', 'DUAL', 'SINGLE', 'DOUBLE', 'TRIPLE', 'YEAR', 'MONTH',
  'WEEK', 'DAY', 'HOUR', 'SERIES', 'MODEL', 'POWER', 'SPEED', 'WEIGHT', 'TEMP', 'LOAD',
  'FLOW', 'INPUT', 'OUTPUT', 'RATED', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'TEN',
  'OVER', 'UNDER', 'CROSS', 'INTER', 'TOP', 'SIDE', 'END', 'IN', 'OUT', 'ON', 'OFF',
  'UP', 'DOWN', 'RE', 'BI', 'TRI',
]);

const NON_MODEL_EXACT = new Set([
  '20GP', '40GP', '40HQ', '40HC', '20FT', '40FT',
  'R410A', 'R32', 'R290', 'R134A', 'R407C', 'R404A',
  'CO2', 'NO2', 'SO2', 'H2O', 'O2', 'N2', 'B2B', 'B2C', 'C2M', '3D', '4G', '5G',
  'SS304', 'SS316', 'SS316L', 'SUS304', 'SUS316', 'SUS316L', 'AISI304', 'AISI316',
  'Q235', 'Q345', 'AL6061', 'AL6063', 'CR2032', 'IP65', 'IP66', 'IP67', 'IP68', 'IP69', 'IP69K',
]);

const HYPHEN_MODEL_RE =
  /\b([A-Z][A-Za-z]{0,9}\d{0,2}-[A-Za-z0-9]+(?:\.\d+)?(?:-[A-Za-z0-9]+(?:\.\d+)?)*)\b/gu;
const COMPACT_MODEL_RE =
  /\b([A-Z]{2,6}\d{2,5}[A-Z0-9]{0,4}|[A-Z]\d{3,5}[A-Z0-9]{0,4}|[A-Z][a-z]{1,8}(?:[A-Z][a-z]{1,8})?\d{2,5}[A-Z0-9]{0,4})\b/gu;

function normalizeModelCode(token: string): string {
  return token
    .toUpperCase()
    .replace(/[^A-Z0-9.]+/gu, '')
    .replace(/(?<!\d)\.+|\.(?!\d)/gu, '');
}

function isLikelyModelCode(raw: string): boolean {
  const upper = raw.toUpperCase();
  const compact = normalizeModelCode(upper);
  if (/^(?:RS(?:232|422|485)|ROOM\d+|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:19|20)\d{2})$/u.test(compact)) return false;
  if (NON_MODEL_EXACT.has(compact) || NON_MODEL_EXACT.has(upper)) return false;
  if (!/[A-Z]/u.test(upper) || !/\d/u.test(upper)) return false;
  if (/^(?:IP|IK)\d{2}[A-Z]?$/u.test(compact)) return false;
  if (/^(?:AC|DC)\d+[VA]?$/u.test(compact)) return false;
  if (/^(?:ISO|IEC|UL|EN|GB|DIN|ASTM|IATF|DN|PN)\d+$/u.test(compact)) return false;
  if (upper.includes('-')) {
    const prefix = upper.split('-')[0] ?? '';
    const leadLetters = /^[A-Z]+/u.exec(prefix)?.[0] ?? '';
    if (NON_MODEL_PREFIXES.has(prefix) || NON_MODEL_PREFIXES.has(leadLetters)) return false;
    const afterFirstHyphen = upper.slice(upper.indexOf('-') + 1);
    if (!/\d/u.test(afterFirstHyphen)) return false;
  } else {
    const leadLetters = /^[A-Z]+/u.exec(upper)?.[0] ?? '';
    if (NON_MODEL_PREFIXES.has(leadLetters)) return false;
  }
  return true;
}

function isContextualCode(text: string, m: RegExpExecArray): boolean {
  const before = text.slice(Math.max(0, m.index - 14), m.index);
  if (/^V-[012]$/iu.test(m[1])) return /\bUL\s*94\s*$/iu.test(before);
  return /^S\d{3}$/iu.test(m[1]) && (
    /^\s+(?:steel|frame|plate|material)\b/iu.test(text.slice(m.index + m[0].length)) ||
    /\b(?:steel|grade|material)\s*$/iu.test(before)
  );
}

/** 提取高置信度产品型号/SKU 标识（排除标准号、防护等级、法兰/管径、集装箱、常见材质与电压标识）。 */
export function extractModelCodes(text: string): Set<string> {
  const out = new Set<string>();
  const matchedSpans: Array<[number, number]> = [];

  HYPHEN_MODEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HYPHEN_MODEL_RE.exec(text)) !== null) {
    if (isContextualCode(text, m)) continue;
    if (isLikelyModelCode(m[1])) {
      out.add(normalizeModelCode(m[1]));
      matchedSpans.push([m.index, m.index + m[0].length]);
    }
  }

  COMPACT_MODEL_RE.lastIndex = 0;
  while ((m = COMPACT_MODEL_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (matchedSpans.some(([s, e]) => start >= s && end <= e)) continue;
    if (isContextualCode(text, m)) continue;
    if (isLikelyModelCode(m[1])) {
      out.add(normalizeModelCode(m[1]));
    }
  }
  return out;
}

/** 两个型号键必须精确匹配（连字符/空格已归一，后缀变体如 VP-100 与 VP-100H 规格不同不得互通）。 */
function modelsCompatible(a: string, b: string): boolean {
  return a === b;
}

function anyModelCompatible(target: string, pool: ReadonlySet<string>): boolean {
  for (const item of pool) {
    if (modelsCompatible(target, item)) return true;
  }
  return false;
}

const BRACKET_PAIRS: ReadonlyMap<string, string> = new Map([
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
]);
const CLOSE_BRACKETS = new Set([')', '）', ']']);
const HAS_UNIT_CHAR_RE = /[A-Za-z°℃℉%％µμΩ\u4e00-\u9fff]/u;
const HEADER_CLASSIFIER_SINGLE_LETTER_RE =
  /\b(?:model|type|class|grade|series|version|variant|option|rev\.?|group|zone|section|part|phase|line|unit|tier|stage|level|mode)\s+[A-Za-z]\b/giu;
const HEADER_MIN_MODIFIER_RE =
  /\bmin\.?\s+(?:speed|power|load|pressure|temp(?:erature)?|flow|voltage|current|output|input|radius|weight|mass|torque|frequency|capacity|efficiency|vacuum|noise|height|width|length|size|order|qty|quantity|operating|working|rated|motor|discharge|suction)\b/giu;

function isBracketsBalanced(text: string): boolean {
  const stack: string[] = [];
  for (const ch of text) {
    const close = BRACKET_PAIRS.get(ch);
    if (close) {
      stack.push(close);
    } else if (CLOSE_BRACKETS.has(ch)) {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return false;
      stack.pop();
    }
  }
  return stack.length === 0;
}

function stripBalancedOuterBrackets(raw: string): string {
  let current = raw.trim();
  while (current.length >= 2) {
    const expectedClose = BRACKET_PAIRS.get(current[0]!);
    if (!expectedClose || current[current.length - 1] !== expectedClose) break;
    const inner = current.slice(1, -1).trim();
    if (!isBracketsBalanced(inner)) break;
    current = inner;
  }
  return current;
}

/** 解析独立单位单元格（仅剥离成对配平的外层括号，保护 dB(A) 等含内部括号的单位）。 */
function parseStandaloneCellUnits(cellText: string): UnitSpec[] {
  const trimmed = cellText.trim();
  if (!trimmed || !HAS_UNIT_CHAR_RE.test(trimmed)) return [];
  const inner = stripBalancedOuterBrackets(trimmed);
  if (!inner) return [];
  if (!/^[(（[]/u.test(inner) && !/[)）\]]$/u.test(inner)) {
    return extractStandaloneCellUnits(inner);
  }
  const m = STANDALONE_UNIT_RE.exec(inner);
  if (!m) return [];
  const specs: UnitSpec[] = [];
  const seen = new Set<string>();
  for (const token of [m[1], m[2]]) {
    if (!token) continue;
    const spec = UNIT_MAP.get(token);
    if (spec && !seen.has(`${spec.dimension}:${spec.factor}`)) {
      seen.add(`${spec.dimension}:${spec.factor}`);
      specs.push(spec);
    }
  }
  return specs;
}

/** 解析表头或行标签中的列/行单位：先掩码内嵌显式工况物理量（如 50 Hz、1 m），避免污染方向或量纲。 */
function parseHeaderUnits(label: string): UnitSpec[] {
  const standalone = parseStandaloneCellUnits(label);
  if (standalone.length > 0) return standalone;
  const qtySpans = extractQuantitiesWithSpans(label).map((q) => ({ start: q.start, end: q.end }));
  let masked = maskSpans(label, qtySpans);
  masked = masked.replace(HEADER_CLASSIFIER_SINGLE_LETTER_RE, (m) => ' '.repeat(m.length));
  masked = masked.replace(HEADER_MIN_MODIFIER_RE, (m) => ' '.repeat(m.length));
  const maskedStandalone = parseStandaloneCellUnits(masked);
  if (maskedStandalone.length > 0) return maskedStandalone;
  return extractHeaderUnits(masked);
}

interface CellSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function splitMarkdownTableRowWithSpans(line: string): CellSpan[] {
  const noCr = line.endsWith('\r') ? line.slice(0, -1) : line;
  let left = 0;
  let right = noCr.length;
  while (left < right && /\s/u.test(noCr[left] ?? '')) left++;
  while (right > left && /\s/u.test(noCr[right - 1] ?? '')) right--;
  if (left < right && noCr[left] === '|') left++;
  if (right > left && noCr[right - 1] === '|' && noCr[right - 2] !== '\\') right--;

  const cells: CellSpan[] = [];
  let cellStart = left;
  for (let i = left; i <= right; i++) {
    const isBoundary = i === right || (noCr[i] === '|' && noCr[i - 1] !== '\\');
    if (!isBoundary) continue;
    let s = cellStart;
    let e = i;
    while (s < e && /\s/u.test(noCr[s] ?? '')) s++;
    while (e > s && /\s/u.test(noCr[e - 1] ?? '')) e--;
    const raw = noCr.slice(s, e).replace(/\\\|/gu, '|');
    cells.push({
      text: raw,
      start: s < e ? s : cellStart,
      end: s < e ? e : i,
    });
    cellStart = i + 1;
  }
  return cells;
}

function splitMarkdownTableRow(line: string): string[] {
  return splitMarkdownTableRowWithSpans(line).map((c) => c.text);
}

const TABLE_SEP_CHARS_RE = /^[\s|:\-\r]+$/u;

function isMarkdownTableSeparator(line: string): boolean {
  if (!line.includes('|') || !TABLE_SEP_CHARS_RE.test(line)) return false;
  const cells = splitMarkdownTableRow(line);
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell));
}

const PARAM_HEADER_RE =
  /^(?:parameter|parameters|spec|specification|specifications|item|items|feature|features|property|properties|attribute|attributes|description|technical\s+(?:data|parameters?|specs?|specifications?)|characteristic|characteristics|metric|metrics|指标|参数|技术参数|规格参数|项目|性能指标|特性|merkmal|technische\s+daten|param[èe]tres?|caract[ée]ristiques?)$/iu;
const STRICT_MODEL_HEADER_RE =
  /^(?:model|models|model\s*(?:no\.?|number|name|code)?|sku|part\s*(?:no\.?|number)|code|item\s*(?:no\.?|code)|型号|产品型号|机型|规格型号|modell|artikel(?:nr\.?)?|mod[èe]le)$/iu;
const MODEL_HEADER_RE =
  /^(?:model|models|model\s*(?:no\.?|number|name|code)?|type|types|sku|part\s*(?:no\.?|number)|code|product|products|variant|variants|series|version|item\s*(?:no\.?|code)|型号|产品型号|机型|规格型号|款式|产品名称|类型|modell|typ|artikel(?:nr\.?)?|mod[èe]le)$/iu;
const UNIT_HEADER_RE = /^(?:unit|units|uom|单位|einheit|unit[ée])$/iu;
const STAT_SPEC_COL_HEADER_RE =
  /^(?:symbol|sym\.?|condition|conditions|test\s+conditions?|parameter|description|(?:(?:fast|standard|high|low|normal|full)[-\s]+mode\s+)?(?:min\.?|minimum|typ\.?|typical|nom\.?|nominal|max\.?|maximum)|unit|units|notes?|remarks?|comment|comments|limit|limits|rating|ratings|value|values|spec|specification|typical\s+value|最小值?|典型值?|最大值?|条件|测试条件|符号|单位|备注|说明)(?:\s*(?:\(\d+\)|\[\d+\]|[*†‡]+))?$/iu;
const INDEX_HEADER_RE = /^(?:no\.?|#|id|seq|序号|编号)$/iu;
const LOOKS_LIKE_PARAM_HEADER_RE =
  /\b(?:power|voltage|current|speed|weight|mass|temp(?:erature)?|pressure|vacuum|efficiency|capacity|flow|dimension|size|length|width|height|frequency|noise|torque|moq|warranty|efficiency|load|output|input|life(?:time)?|ratio|level|class|rate|range)\b|功率|电压|电流|转速|重量|尺寸|温度|压力|真空|效率|流量|频率|噪音|噪声|扭矩|容量|起订量|质保|寿命/iu;

const PURE_NUMERIC_CELL_RE =
  /^[-−+±]?(?:\d{1,3}(?:[,\s\u00A0\u2007\u2009\u202F]\d{3})+|\d+)(?:[.,]\d+)?(?:\s*(?:[~–—\-/×x*]|to|至|到)\s*[-−+±]?(?:\d{1,3}(?:[,\s\u00A0\u2007\u2009\u202F]\d{3})+|\d+)(?:[.,]\d+)?)*$/iu;
const LABEL_SEP_STRIP_RE = /[\s_\-()（）]+/gu;

function stripLabelSeparators(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(LABEL_SEP_STRIP_RE, '');
}

interface LineOffset {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface TableLabelEntry {
  readonly id: string;
  readonly label: string;
  readonly compactNorm: string;
  readonly modelCodeNorm: string;
  readonly isSimpleLabel: boolean;
}

function makeTableLabelEntry(id: string, label: string): TableLabelEntry {
  const trimmed = label.trim();
  const isSimpleLabel = !/[/,、()（）]/u.test(trimmed) && !LEADING_MODEL_PREFIX_RE.test(trimmed);
  return {
    id,
    label: trimmed,
    compactNorm: stripLabelSeparators(trimmed),
    modelCodeNorm: normalizeModelCode(trimmed),
    isSimpleLabel,
  };
}

interface CachedTableStructure {
  readonly tableStart: number;
  readonly sepLineIdx: number;
  readonly tableEnd: number;
  readonly tableStartChar: number;
  readonly columnCount: number;
  readonly rawHeaders: readonly string[];
  readonly headers: readonly string[];
  readonly dataStartLineIdx: number;
  readonly columnUnits: readonly (readonly UnitSpec[])[];
  readonly unitColIdx: number | null;
  readonly modelColIdx: number | null;
  readonly valueColIndices: readonly number[];
  readonly orientation: 'transposed' | 'horizontal' | 'key_value';
  readonly allDataRows: readonly (readonly string[])[];
  readonly horizontalLabels: readonly TableLabelEntry[] | null;
  readonly horizontalNonEmptyModelCount: number;
  readonly transposedLabels: readonly TableLabelEntry[] | null;
  readonly horizontalColQuantities: Map<number, readonly (readonly NormalizedQuantity[])[]>;
}

interface EphemeralContextCache {
  readonly text: string;
  readonly lineOffsets: readonly LineOffset[];
  readonly tablesBySepLine: Map<number, CachedTableStructure | null>;
  readonly resolvedTables: CachedTableStructure[];
}

// 仅在当前同步调用栈（同一微任务周期）内复用的单槽结构缓存：
// 通过 queueMicrotask 在本次同步执行结束后立即清空，绝不跨请求、跨异步边界保存用户原文。
let ephemeralContextCache: EphemeralContextCache | null = null;
let ephemeralCacheFlushScheduled = false;

function scheduleEphemeralCacheFlush(): void {
  if (ephemeralCacheFlushScheduled) return;
  ephemeralCacheFlushScheduled = true;
  queueMicrotask(() => {
    ephemeralContextCache = null;
    ephemeralCacheFlushScheduled = false;
  });
}

function getOrBuildContextCache(fullText: string): EphemeralContextCache {
  if (ephemeralContextCache && ephemeralContextCache.text === fullText) {
    return ephemeralContextCache;
  }
  const lines = fullText.split('\n');
  const lineOffsets: LineOffset[] = new Array<LineOffset>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    lineOffsets[i] = { start: offset, end: offset + text.length, text };
    offset += text.length + 1;
  }
  const entry: EphemeralContextCache = {
    text: fullText,
    lineOffsets,
    tablesBySepLine: new Map(),
    resolvedTables: [],
  };
  if (typeof queueMicrotask === 'function') {
    ephemeralContextCache = entry;
    scheduleEphemeralCacheFlush();
  }
  return entry;
}

function findOverlappingLineRange(
  lineOffsets: readonly LineOffset[],
  quoteStartChar: number,
  quoteEndChar: number,
): readonly [number, number] | null {
  if (lineOffsets.length === 0) return null;
  // 二分定位首个 line.end >= quoteStartChar 的行
  let lo = 0;
  let hi = lineOffsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lineOffsets[mid]!.end < quoteStartChar) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo >= lineOffsets.length || lineOffsets[lo]!.start >= quoteEndChar) {
    return null;
  }
  const firstLineIdx = lo;
  // 二分定位最后一个 line.start < quoteEndChar 的行
  let lastLo = firstLineIdx;
  let lastHi = lineOffsets.length - 1;
  while (lastLo < lastHi) {
    const mid = (lastLo + lastHi + 1) >>> 1;
    if (lineOffsets[mid]!.start < quoteEndChar) {
      lastLo = mid;
    } else {
      lastHi = mid - 1;
    }
  }
  return [firstLineIdx, lastLo];
}

interface ParsedTableRow {
  readonly lineIdx: number;
  readonly cells: readonly string[];
  readonly aligned: boolean;
  readonly overlappingCols: readonly number[];
}

interface MarkdownTableScope {
  readonly orientation: 'transposed' | 'horizontal' | 'key_value';
  readonly rawHeaders: readonly string[];
  readonly headers: readonly string[];
  readonly columnUnits: readonly (readonly UnitSpec[])[];
  readonly unitColIdx: number | null;
  readonly modelColIdx: number | null;
  readonly valueColIndices: readonly number[];
  readonly allDataRows: readonly (readonly string[])[];
  readonly quotedRows: readonly ParsedTableRow[];
  readonly tableStartChar: number;
  readonly structure: CachedTableStructure;
}

function isBannerHeaderRow(cells: readonly string[]): boolean {
  const nonEmpty = cells.map((c) => c.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return true;
  if (cells.slice(1).every((c) => !c.trim())) return true;
  const first = nonEmpty[0]!.toLowerCase();
  return nonEmpty.length === cells.length && nonEmpty.every((c) => c.toLowerCase() === first);
}

function isUnitSubRow(cells: readonly string[]): boolean {
  if (cells.length < 2) return false;
  const first = (cells[0] ?? '').trim();
  if (first !== '' && !UNIT_HEADER_RE.test(first)) return false;
  let unitCount = 0;
  for (const raw of cells.slice(1)) {
    const trimmed = raw.trim();
    if (!trimmed || /^[-—–/]+$/u.test(trimmed)) continue;
    if (parseStandaloneCellUnits(trimmed).length === 0) return false;
    unitCount++;
  }
  return unitCount >= 1;
}

function detectUnitColIndex(
  headers: readonly string[],
  columnUnits: readonly (readonly UnitSpec[])[],
  alignedDataRows: readonly (readonly string[])[],
  rawIsBanner: boolean,
): number | null {
  for (let c = 1; c < headers.length; c++) {
    if (UNIT_HEADER_RE.test((headers[c] ?? '').trim())) return c;
  }
  if (alignedDataRows.length === 1 && rawIsBanner) {
    const row = alignedDataRows[0]!;
    for (const c of [1, headers.length - 1]) {
      if (c < 1 || c >= headers.length) continue;
      if ((columnUnits[c]?.length ?? 0) > 0) continue;
      const cell = (row[c] ?? '').trim();
      if (parseStandaloneCellUnits(cell).length === 0) continue;
      const hasSiblingNumeric = row.some(
        (other, idx) => idx >= 1 && idx !== c && PURE_NUMERIC_CELL_RE.test(other.trim()),
      );
      if (hasSiblingNumeric) return c;
    }
    return null;
  }
  if (alignedDataRows.length < 2) return null;
  for (const c of [1, headers.length - 1]) {
    if (c < 1 || c >= headers.length) continue;
    if ((columnUnits[c]?.length ?? 0) > 0) continue;
    let nonEmpty = 0;
    let unitHits = 0;
    for (const row of alignedDataRows) {
      const cell = (row[c] ?? '').trim();
      if (!cell || /^[-—–/]+$/u.test(cell)) continue;
      nonEmpty++;
      if (parseStandaloneCellUnits(cell).length > 0) unitHits++;
    }
    if (nonEmpty >= 2 && unitHits / nonEmpty >= 0.7) return c;
  }
  return null;
}

function parseTableStructure(
  lineOffsets: readonly LineOffset[],
  tableStart: number,
  sepLineIdx: number,
  tableEnd: number,
): CachedTableStructure | null {
  const rawHeaders = splitMarkdownTableRow(lineOffsets[tableStart]!.text);
  const columnCount = rawHeaders.length;
  if (columnCount < 2) return null;

  const rawIsBanner = isBannerHeaderRow(rawHeaders);
  let headers = rawHeaders;
  let dataStartLineIdx = sepLineIdx + 1;

  // 提升 文档中常见的通栏标题行 / 双行表头中的真实型号或列名行（排除通栏键值表的首条数据行）
  if (dataStartLineIdx + 1 <= tableEnd) {
    const firstBodyCells = splitMarkdownTableRow(lineOffsets[dataStartLineIdx]!.text);
    const firstBodyDistinct = new Set(
      firstBodyCells.slice(1).map((c) => c.trim().toLowerCase()).filter(Boolean),
    );
    const rawHeaderHasModels = rawHeaders.slice(1).some((h) => extractModelCodes(h).size > 0);
    const rawHeaderHasUnits = rawHeaders.slice(1).some((h) => parseHeaderUnits(h).length > 0);
    const firstBody0 = (firstBodyCells[0] ?? '').trim();
    const firstBodyTail = firstBodyCells.slice(1);
    const firstBodyIsExplicitHeaderLabel =
      MODEL_HEADER_RE.test(firstBody0) || PARAM_HEADER_RE.test(firstBody0);
    const firstBodyHasModelCodes = firstBodyTail.some((c) => extractModelCodes(c).size > 0);
    const firstBodyHasPureNumeric = firstBodyTail.some((c) => PURE_NUMERIC_CELL_RE.test(c.trim()));
    const firstBodyHasQty = firstBodyTail.some((c) => extractQuantities(c).length > 0);
    const firstBodyHasStandaloneUnit = firstBodyTail.some((c) => parseStandaloneCellUnits(c).length > 0);
    const firstBodyLooksLikeDataRow =
      firstBodyHasQty ||
      (firstBodyHasPureNumeric && firstBodyHasStandaloneUnit) ||
      (!firstBodyIsExplicitHeaderLabel &&
        !firstBodyHasModelCodes &&
        (firstBodyHasPureNumeric || firstBodyHasStandaloneUnit));
    const promoteBanner =
      firstBodyCells.length === columnCount &&
      rawIsBanner &&
      firstBodyDistinct.size >= 2 &&
      !isUnitSubRow(firstBodyCells) &&
      !firstBodyLooksLikeDataRow &&
      (firstBodyIsExplicitHeaderLabel ||
        firstBodyHasModelCodes ||
        (!firstBodyHasQty && !firstBodyHasPureNumeric && !firstBodyHasStandaloneUnit));
    const promoteModelSubHeader =
      firstBodyCells.length === columnCount &&
      !rawHeaderHasModels &&
      !rawHeaderHasUnits &&
      MODEL_HEADER_RE.test(firstBody0) &&
      firstBodyDistinct.size >= 2;
    if (promoteBanner || promoteModelSubHeader) {
      headers = firstBodyCells;
      dataStartLineIdx++;
    }
  }

  // 检测横向表紧随表头后的单位子行（| Unit | kW | RPM | 或 | | kW | RPM |）
  const columnUnits: UnitSpec[][] = headers.map((h) => parseHeaderUnits(h));
  if (dataStartLineIdx <= tableEnd) {
    const candidateUnitRow = splitMarkdownTableRow(lineOffsets[dataStartLineIdx]!.text);
    if (candidateUnitRow.length === columnCount && isUnitSubRow(candidateUnitRow)) {
      for (let c = 1; c < columnCount; c++) {
        columnUnits[c] = mergeUnitSpecs(
          columnUnits[c] ?? [],
          parseStandaloneCellUnits(candidateUnitRow[c] ?? ''),
        );
      }
      dataStartLineIdx++;
    }
  }

  const allDataRows: string[][] = [];
  for (let i = dataStartLineIdx; i <= tableEnd; i++) {
    const cells = splitMarkdownTableRow(lineOffsets[i]!.text);
    if (cells.length === columnCount) {
      allDataRows.push(cells);
    }
  }

  const unitColIdx = detectUnitColIndex(headers, columnUnits, allDataRows, rawIsBanner);
  const valueColIndices: number[] = [];
  for (let c = 1; c < columnCount; c++) {
    if (c !== unitColIdx) valueColIndices.push(c);
  }
  if (valueColIndices.length === 0) return null;

  // 基于表结构与量纲分布识别纵向表 / 横向表 / 单型号键值表（按需懒计算昂贵启发式）
  const unpromotedBanner = headers === rawHeaders && rawIsBanner;
  const headerModelCols = unpromotedBanner
    ? []
    : valueColIndices.filter(
        (c) => extractModelCodes(headers[c] ?? '').size > 0 && (columnUnits[c]?.length ?? 0) === 0,
      );
  const headerUnitCols = valueColIndices.filter((c) => (columnUnits[c]?.length ?? 0) > 0);
  const col0Trimmed = (headers[0] ?? '').trim();
  const col0IsModelHeader = MODEL_HEADER_RE.test(col0Trimmed);
  const col0IsParamHeader = PARAM_HEADER_RE.test(col0Trimmed);

  let col0HasModelCodesCached: boolean | undefined;
  const getCol0HasModelCodes = (): boolean => {
    if (col0HasModelCodesCached === undefined) {
      col0HasModelCodesCached = allDataRows.some((r) => extractModelCodes(r[0] ?? '').size > 0);
    }
    return col0HasModelCodesCached;
  };
  const getCol0HasUnits = (): boolean => allDataRows.some((r) => parseHeaderUnits(r[0] ?? '').length > 0);
  const hasTransposedDimSignal = (): boolean => {
    let rowDimHomogeneousCount = 0;
    const dimsByCol = new Map<number, Set<string>>();
    for (const row of allDataRows) {
      const rowDims: string[] = [];
      for (const c of valueColIndices) {
        const qs = extractQuantities(row[c] ?? '');
        if (qs.length > 0) {
          const dim = qs[0]!.dimension;
          rowDims.push(dim);
          const set = dimsByCol.get(c) ?? new Set<string>();
          set.add(dim);
          dimsByCol.set(c, set);
        }
      }
      if (rowDims.length >= 2 && new Set(rowDims).size === 1) {
        rowDimHomogeneousCount++;
      }
    }
    return rowDimHomogeneousCount > 0 && [...dimsByCol.values()].some((set) => set.size >= 2);
  };

  const allValueHeadersAreStatSpec =
    headerModelCols.length === 0 &&
    !col0IsModelHeader &&
    !getCol0HasModelCodes() &&
    valueColIndices.some((c) => STAT_SPEC_COL_HEADER_RE.test((headers[c] ?? '').trim())) &&
    valueColIndices.every((c) => {
      const h = (headers[c] ?? '').trim();
      return h === '' || STAT_SPEC_COL_HEADER_RE.test(h);
    });

  let orientation: 'transposed' | 'horizontal' | 'key_value';
  if (valueColIndices.length === 1) {
    if (headerModelCols.length === 1) {
      orientation = 'transposed';
    } else if (col0IsModelHeader || headerUnitCols.length > 0 || getCol0HasModelCodes()) {
      orientation = 'horizontal';
    } else {
      orientation = 'key_value';
    }
  } else if (allValueHeadersAreStatSpec) {
    orientation = 'key_value';
  } else {
    if (headerModelCols.length >= 1) {
      orientation = 'transposed';
    } else if (unitColIdx !== null) {
      // 带 Unit 列的横向表（如 | Model | Min Power | Max Power | Unit |）保持 horizontal
      orientation =
        col0IsModelHeader || (!col0IsParamHeader && getCol0HasModelCodes())
          ? 'horizontal'
          : 'transposed';
    } else if (headerUnitCols.length > 0) {
      orientation = 'horizontal';
    } else if (!col0IsParamHeader && getCol0HasModelCodes()) {
      orientation = 'horizontal';
    } else if (getCol0HasUnits()) {
      orientation = 'transposed';
    } else {
      const allValueHeadersLookLikeParams = valueColIndices.every((c) =>
        LOOKS_LIKE_PARAM_HEADER_RE.test(headers[c] ?? ''),
      );
      if (!allValueHeadersLookLikeParams && (col0IsParamHeader || hasTransposedDimSignal())) {
        orientation = 'transposed';
      } else {
        orientation = 'horizontal';
      }
    }
  }

  let modelColIdx: number | null = null;
  let horizontalLabels: TableLabelEntry[] | null = null;
  let horizontalNonEmptyModelCount = 0;
  let transposedLabels: TableLabelEntry[] | null = null;

  if (orientation === 'horizontal') {
    const strictIdx = headers.findIndex((h) => STRICT_MODEL_HEADER_RE.test(h.trim()));
    if (strictIdx >= 0) {
      modelColIdx = strictIdx;
    } else {
      const explicitIdx = headers.findIndex((h) => MODEL_HEADER_RE.test(h.trim()));
      if (explicitIdx >= 0) {
        modelColIdx = explicitIdx;
      } else if (INDEX_HEADER_RE.test(col0Trimmed) && columnCount >= 3) {
        modelColIdx = 1;
      } else {
        modelColIdx = 0;
      }
    }
    const tableLabelsByKey = new Map<string, TableLabelEntry>();
    for (const row of allDataRows) {
      const label = (row[modelColIdx] ?? '').trim();
      if (!label) continue;
      const key = label.toLowerCase();
      if (!tableLabelsByKey.has(key)) {
        tableLabelsByKey.set(key, makeTableLabelEntry(`model:${key}`, label));
      }
    }
    horizontalLabels = [...tableLabelsByKey.values()];
    horizontalNonEmptyModelCount = tableLabelsByKey.size;
  } else if (orientation === 'transposed') {
    transposedLabels = valueColIndices.map((c) => makeTableLabelEntry(`col:${c}`, headers[c] ?? ''));
  }

  return {
    tableStart,
    sepLineIdx,
    tableEnd,
    tableStartChar: lineOffsets[tableStart]!.start,
    columnCount,
    rawHeaders,
    headers,
    dataStartLineIdx,
    columnUnits,
    unitColIdx,
    modelColIdx,
    valueColIndices,
    orientation,
    allDataRows,
    horizontalLabels,
    horizontalNonEmptyModelCount,
    transposedLabels,
    horizontalColQuantities: new Map(),
  };
}

function findMarkdownTableScope(
  fullText: string,
  quoteStartChar: number,
  quoteEndChar: number,
): MarkdownTableScope | null {
  const ctx = getOrBuildContextCache(fullText);
  const { lineOffsets } = ctx;
  const lineRange = findOverlappingLineRange(lineOffsets, quoteStartChar, quoteEndChar);
  if (!lineRange) return null;
  const [firstLineIdx, lastLineIdx] = lineRange;
  for (let i = firstLineIdx; i <= lastLineIdx; i++) {
    if (!lineOffsets[i]!.text.includes('|')) return null;
  }

  // 命中同上下文已解析的表格行范围时直接 O(1) 复用，跳过重复向上扫描分隔行
  let structure: CachedTableStructure | null | undefined;
  for (const cached of ctx.resolvedTables) {
    if (firstLineIdx >= cached.tableStart && firstLineIdx <= cached.tableEnd) {
      structure = cached;
      break;
    }
  }

  if (structure === undefined) {
    // 定位当前 Markdown 表格的分隔行与首尾边界（相邻无空行双表也隔离）
    let sepLineIdx = -1;
    if (
      firstLineIdx + 1 < lineOffsets.length &&
      isMarkdownTableSeparator(lineOffsets[firstLineIdx + 1]!.text)
    ) {
      sepLineIdx = firstLineIdx + 1;
    } else {
      for (let i = firstLineIdx; i >= 0 && lineOffsets[i]!.text.includes('|'); i--) {
        if (isMarkdownTableSeparator(lineOffsets[i]!.text)) {
          sepLineIdx = i;
          break;
        }
      }
    }
    const tableStart = sepLineIdx - 1;
    if (sepLineIdx < 1 || !lineOffsets[tableStart]!.text.includes('|')) {
      return null;
    }

    structure = ctx.tablesBySepLine.get(sepLineIdx);
    if (structure === undefined) {
      let tableEnd = sepLineIdx;
      for (let i = sepLineIdx + 1; i < lineOffsets.length && lineOffsets[i]!.text.includes('|'); i++) {
        if (isMarkdownTableSeparator(lineOffsets[i]!.text)) {
          tableEnd = i - 2;
          break;
        }
        tableEnd = i;
      }
      structure =
        tableEnd < sepLineIdx + 1
          ? null
          : parseTableStructure(lineOffsets, tableStart, sepLineIdx, tableEnd);
      ctx.tablesBySepLine.set(sepLineIdx, structure);
      if (structure) {
        ctx.resolvedTables.push(structure);
      }
    }
  }
  if (!structure || lastLineIdx > structure.tableEnd) return null;

  const quotedRows: ParsedTableRow[] = [];
  for (let i = Math.max(firstLineIdx, structure.dataStartLineIdx); i <= lastLineIdx; i++) {
    const lineInfo = lineOffsets[i]!;
    const spans = splitMarkdownTableRowWithSpans(lineInfo.text);
    const cells = spans.map((s) => s.text);
    const overlappingCols: number[] = [];
    for (let c = 0; c < spans.length; c++) {
      const absStart = lineInfo.start + spans[c]!.start;
      const absEnd = lineInfo.start + spans[c]!.end;
      if (absEnd > quoteStartChar && absStart < quoteEndChar) {
        overlappingCols.push(c);
      }
    }
    quotedRows.push({
      lineIdx: i,
      cells,
      aligned: cells.length === structure.columnCount,
      overlappingCols,
    });
  }
  if (quotedRows.length === 0) return null;

  return {
    orientation: structure.orientation,
    rawHeaders: structure.rawHeaders,
    headers: structure.headers,
    columnUnits: structure.columnUnits,
    unitColIdx: structure.unitColIdx,
    modelColIdx: structure.modelColIdx,
    valueColIndices: structure.valueColIndices,
    allDataRows: structure.allDataRows,
    quotedRows,
    tableStartChar: structure.tableStartChar,
    structure,
  };
}

export function isMultiModelMarkdownTableQuote(
  contextText: string,
  quoteStartChar: number,
  quoteEndChar: number,
): boolean {
  const scope = findMarkdownTableScope(contextText, quoteStartChar, quoteEndChar);
  if (!scope || scope.orientation === 'key_value') return false;
  if (scope.orientation === 'horizontal') return scope.structure.horizontalNonEmptyModelCount >= 2;
  return scope.valueColIndices.length >= 2;
}

export function readCachedPageLines(fullText: string) {
  const { lineOffsets } = getOrBuildContextCache(fullText);
  return {
    lines: lineOffsets,
    rangeOf: (startChar: number, endChar: number) => findOverlappingLineRange(lineOffsets, startChar, endChar),
    isTableSep: isMarkdownTableSeparator,
    tableSpan: (startChar: number, endChar: number) => {
      const r = findOverlappingLineRange(lineOffsets, startChar, endChar);
      if (!r || lineOffsets.slice(r[0], r[1] + 1).some((l) => !l.text.includes('|'))) return null;
      const scope = findMarkdownTableScope(fullText, startChar, endChar);
      if (scope) return { startChar: scope.tableStartChar, endChar: lineOffsets[scope.structure.tableEnd]!.end, inDataRow: true };
      if (r[0] !== r[1] || !isMarkdownTableSeparator(lineOffsets[r[0] + 1]?.text ?? '')) return null;
      let endIdx = r[0] + 1;
      while (endIdx + 1 < lineOffsets.length && lineOffsets[endIdx + 1]!.text.includes('|') && !isMarkdownTableSeparator(lineOffsets[endIdx + 1]!.text)) endIdx++;
      return endIdx >= r[0] + 2 ? { startChar: lineOffsets[r[0]]!.start, endChar: lineOffsets[endIdx]!.end, inDataRow: false } : null;
    },
  };
}

function findPrecedingHeading(fullText: string, quoteStartChar: number): string | null {
  const before = fullText.slice(0, quoteStartChar);
  const lines = before.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^---+$/.test(line)) return null;
    if (/^#{1,6}\s+/.test(line)) return line.replace(/^#{1,6}\s+/u, '').trim();
  }
  return null;
}

function resolveSectionModels(
  contextText: string | undefined,
  anchorChar: number | undefined,
  headingPath: readonly string[] | undefined,
  bannerHeaders?: readonly string[],
): Set<string> {
  if (bannerHeaders && isBannerHeaderRow(bannerHeaders)) {
    const bannerModels = new Set<string>();
    for (const cell of bannerHeaders) {
      for (const code of extractModelCodes(cell)) bannerModels.add(code);
    }
    if (bannerModels.size > 0) return bannerModels;
  }
  if (contextText !== undefined && anchorChar !== undefined) {
    const heading = findPrecedingHeading(contextText, anchorChar);
    if (heading) {
      const models = extractModelCodes(heading);
      if (models.size > 0) return models;
    }
  }
  if (headingPath && headingPath.length > 0) {
    for (let i = headingPath.length - 1; i >= 0; i--) {
      const models = extractModelCodes(headingPath[i] ?? '');
      if (models.size > 0) return models;
    }
  }
  return new Set();
}

function quantitiesFromCellWithHeaderUnits(
  cellText: string,
  headerUnits: readonly UnitSpec[],
): NormalizedQuantity[] {
  const directMatches = extractQuantitiesWithSpans(cellText);
  const direct: NormalizedQuantity[] = directMatches.map(({ dimension, value, raw }) => ({
    dimension,
    value,
    raw,
  }));
  if (headerUnits.length === 0) return direct;
  const out = [...direct];
  // 仅将未被显式单位消费的裸数值与表头/行标签单位合成，防止 "850 W" 在 (kW) 表头下误乘成 "850 kW"
  const bareMatches = extractBareSignedNumbersWithSpans(cellText).filter(
    (bm) => !directMatches.some((dm) => bm.start < dm.end && bm.end > dm.start),
  );
  for (const bm of bareMatches) {
    for (const unit of headerUnits) {
      out.push({
        dimension: unit.dimension,
        value: bm.value * unit.factor,
        raw: `${cellText} (${unit.dimension})`,
      });
    }
  }
  return out;
}

interface EntityEvidence {
  readonly id: string;
  readonly label: string;
  readonly quantities: NormalizedQuantity[];
  readonly headerQuantities: readonly NormalizedQuantity[];
  readonly bareNumbers: number[];
  readonly hasNumericCell: boolean;
  readonly cellModelCodes: ReadonlySet<string>;
}

interface LabelCandidate {
  readonly entityId: string;
  readonly label: string;
  readonly priority: number;
}

const LEADING_MODEL_PREFIX_RE = /^(?:model|type|series|version|variant|型号|机型|产品型号|款式)\s*[:：-]?\s*/iu;
const MODEL_CUE_BEFORE_RE = /(?:^|[^A-Za-z0-9])(?:model|type|series|version|class|grade|no\.?|#|型号|机型|款式)\s*$/iu;
const TRAILING_PAREN_RE = /^(.+?)\s*[(\uFF08]([^()\uFF08\uFF09]{1,40})[)\uFF09]$/u;
const DIGIT_UNIT_TOKEN_RE =
  /^(\d+(?:\.\d+)?)(Hz|kHz|MHz|GHz|V|VAC|VDC|kV|W|kW|MW|A|mA|bar|mbar|Pa|kPa|MPa|RPM|rpm|mm|cm|kg|kVA|HP)$/iu;

function deriveLabelCandidates(entityId: string, rawLabel: string): LabelCandidate[] {
  const normalized = rawLabel.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!normalized) return [];
  const out: LabelCandidate[] = [];
  const seen = new Set<string>();
  const add = (label: string, priority: number) => {
    const clean = label.trim().replace(/\s+/gu, ' ');
    if (!clean) return;
    const key = `${priority}:${clean.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ entityId, label: clean, priority });
  };

  add(normalized, 2);
  const parts = normalized
    .split(/\s*(?:\/|,|、)\s*/u)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4) {
    for (const part of parts) add(part, 2);
  }
  const parenMatch = TRAILING_PAREN_RE.exec(normalized);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const inside = parenMatch[2]!.trim();
    if (base && inside) {
      // 允许无括号写法命中带括号变体/工况子列（如 "HX-200 Standard" -> "HX-200 (Standard)"）
      add(`${base} ${inside}`, 2);
    }
    if (base && base !== normalized) {
      add(base, 1);
    }
  }
  const withoutPrefix = normalized.replace(LEADING_MODEL_PREFIX_RE, '').trim();
  if (withoutPrefix && withoutPrefix !== normalized) {
    add(withoutPrefix, 1);
  }
  return out;
}

function buildCoreLabelPattern(part: string, allowAnyDigitLetterSpace: boolean): string {
  const trimmed = part.trim();
  const isAsciiAlnum = /^[A-Za-z0-9][A-Za-z0-9.\s_-]*[A-Za-z0-9]$/u.test(trimmed) || /^[A-Za-z0-9]$/u.test(trimmed);
  if (isAsciiAlnum) {
    const rawTokens = trimmed.split(/[\s_-]+/u).filter(Boolean);
    const hasLetter = /[A-Za-z]/u.test(trimmed);
    const hasDigit = /\d/u.test(trimmed);
    const sepPattern = hasLetter && hasDigit ? '[\\s_-]?' : '[\\s_-]+';
    const tokenPatterns = rawTokens.map((tok) => {
      if (allowAnyDigitLetterSpace) {
        const splitPieces = tok.split(/(?<=\d)(?=[A-Za-z])|(?<=[A-Za-z])(?=\d)/u).filter(Boolean);
        if (splitPieces.length >= 2 && /^\d/u.test(tok)) {
          return splitPieces.map(escapeRegex).join('\\s*');
        }
      } else {
        const unitTok = DIGIT_UNIT_TOKEN_RE.exec(tok);
        if (unitTok) {
          return `${escapeRegex(unitTok[1]!)}\\s*${escapeRegex(unitTok[2]!)}`;
        }
      }
      return escapeRegex(tok);
    });
    return tokenPatterns.join(sepPattern);
  }
  if (/\s/u.test(trimmed)) {
    const segs = trimmed.split(/\s+/u).filter(Boolean);
    return segs.map((s) => buildCoreLabelPattern(s, allowAnyDigitLetterSpace)).join('\\s*');
  }
  return escapeRegex(trimmed);
}

function buildLabelRegex(label: string): { regex: RegExp; isPureDigits: boolean; isSingleAsciiLetter: boolean } {
  const isPureDigits = /^\d+$/u.test(label);
  const isSingleAsciiLetter = /^[A-Za-z]$/u.test(label);

  if (isSingleAsciiLetter) {
    return {
      regex: new RegExp(`(?<![A-Za-z0-9.])(${escapeRegex(label)})(?![A-Za-z0-9.])`, 'gu'),
      isPureDigits: false,
      isSingleAsciiLetter: true,
    };
  }
  if (isPureDigits) {
    return {
      regex: new RegExp(`(?<![A-Za-z0-9.])(${escapeRegex(label)})(?![A-Za-z0-9.])`, 'gu'),
      isPureDigits: true,
      isSingleAsciiLetter: false,
    };
  }
  const parenMatch = TRAILING_PAREN_RE.exec(label);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const inside = parenMatch[2]!.trim();
    const basePat = buildCoreLabelPattern(base, false);
    const insidePat = buildCoreLabelPattern(inside, true);
    const leadBoundary = /^[A-Za-z0-9]/u.test(base) ? '(?<![A-Za-z0-9.])' : '';
    return {
      regex: new RegExp(`${leadBoundary}(${basePat}\\s*[(\\uFF08]\\s*${insidePat}\\s*[)\\uFF09])`, 'giu'),
      isPureDigits: false,
      isSingleAsciiLetter: false,
    };
  }
  const isAsciiAlnumLabel = /^[A-Za-z0-9][A-Za-z0-9.\s_-]*[A-Za-z0-9]$/u.test(label);
  if (isAsciiAlnumLabel) {
    // 兼容空格/连字符/下划线等价（如 "Thermo 100" <-> "Thermo-100" <-> "Thermo100"），保留数字间小数点
    const body = buildCoreLabelPattern(label, false);
    return {
      regex: new RegExp(`(?<![A-Za-z0-9.])(${body})(?![A-Za-z0-9.])`, 'giu'),
      isPureDigits: false,
      isSingleAsciiLetter: false,
    };
  }
  if (/\s/u.test(label)) {
    const body = buildCoreLabelPattern(label, false);
    const leadBoundary = /^[A-Za-z0-9]/u.test(label) ? '(?<![A-Za-z0-9.])' : '';
    const trailBoundary = /[A-Za-z0-9]$/u.test(label) ? '(?![A-Za-z0-9.])' : '';
    return {
      regex: new RegExp(`${leadBoundary}(${body})${trailBoundary}`, 'giu'),
      isPureDigits: false,
      isSingleAsciiLetter: false,
    };
  }
  return {
    regex: new RegExp(`(${escapeRegex(label)})`, 'giu'),
    isPureDigits: false,
    isSingleAsciiLetter: false,
  };
}

function maskSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  if (spans.length === 0) return text;
  // 按 UTF-16 索引掩码
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const masked = spans.some((s) => i >= s.start && i < s.end);
    out.push(masked ? ' ' : text[i]!);
  }
  return out.join('');
}

interface OrderedLabelMatch {
  readonly start: number;
  readonly end: number;
  readonly entityIds: ReadonlySet<string>;
}

interface LabelMatchResult {
  readonly matchedIds: Set<string>;
  readonly unmatchedStmtModels: Set<string>;
  readonly orderedMatches: readonly OrderedLabelMatch[];
}

function normalizeBaseModelKey(label: string): string {
  return label
    .normalize('NFKC')
    .trim()
    .replace(/\s*[（(][^()（）]{1,40}[)）]\s*$/u, '')
    .replace(/\s+/gu, ' ')
    .toLowerCase();
}

/**
 * 区分同基名下的变体后缀与工况后缀：
 *  - 若表内无同基名兄弟标签，沿用去括号基名；
 *  - 若表内存在同基名不同括号后缀的兄弟（如 HX-200 (Standard) 与 HX-200 (Pro)），非物理量变体后缀保留不折叠；
 *  - 若括号内为显式工况物理量（如 50Hz / 60Hz），仅在句中指定工况时锁定对应子列，未指定工况时归属同一基名产品。
 */
function getEntityIdentityKey(label: string, allTableLabels: readonly TableLabelEntry[]): string {
  const norm = label.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const parenMatch = TRAILING_PAREN_RE.exec(norm);
  if (!parenMatch) return norm.toLowerCase();
  const base = parenMatch[1]!.trim().toLowerCase();
  const inside = parenMatch[2]!.trim();
  const fullLower = `${base} (${inside.toLowerCase()})`;
  let hasDifferentSibling = false;
  for (const entry of allTableLabels) {
    const otherNorm = entry.label.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    const otherParen = TRAILING_PAREN_RE.exec(otherNorm);
    const otherBase = (otherParen ? otherParen[1]!.trim() : otherNorm).toLowerCase();
    if (otherBase !== base) continue;
    const otherFull = otherParen
      ? `${otherBase} (${otherParen[2]!.trim().toLowerCase()})`
      : otherBase;
    if (otherFull !== fullLower) {
      hasDifferentSibling = true;
      break;
    }
  }
  if (!hasDifferentSibling) return base;
  if (extractQuantities(inside).length > 0) return base;
  return fullLower;
}

/** 最长跨度非重叠匹配语句中指向的表格型号实体（表头列或横向表行）。 */
function matchStatementToTableLabels(
  statement: string,
  entityLabels: readonly TableLabelEntry[],
): LabelMatchResult {
  const normStmt = statement.normalize('NFKC');
  const stmtModels = extractModelCodes(normStmt);
  const stmtStripSep = stripLabelSeparators(normStmt);
  let stmtWithoutQuantities: string | null = null;
  const getStmtWithoutQuantities = (): string => {
    if (stmtWithoutQuantities === null) {
      const qtySpans = extractQuantitiesWithSpans(normStmt).map((q) => ({ start: q.start, end: q.end }));
      stmtWithoutQuantities = maskSpans(normStmt, qtySpans);
    }
    return stmtWithoutQuantities;
  };

  const groupedCandidates = new Map<
    string,
    { readonly label: string; readonly priority: number; readonly entityIds: Set<string> }
  >();
  const entityModelMap = new Map<string, Set<string>>();
  const stmtModelArr = [...stmtModels];

  for (const entity of entityLabels) {
    if (
      stmtModelArr.length > 0 &&
      stmtModelArr.some((sm) => entity.modelCodeNorm.includes(sm))
    ) {
      entityModelMap.set(entity.id, extractModelCodes(entity.label));
    }
    // 纯字面简单标签先做 O(1) 去分隔符子串预筛，避免对 300+ 行大表全量编译动态正则
    if (entity.isSimpleLabel && !stmtStripSep.includes(entity.compactNorm)) {
      continue;
    }
    for (const cand of deriveLabelCandidates(entity.id, entity.label)) {
      if (!stmtStripSep.includes(stripLabelSeparators(cand.label))) continue;
      const key = `${cand.priority}:${cand.label.toLowerCase()}`;
      const existing = groupedCandidates.get(key);
      if (existing) {
        existing.entityIds.add(cand.entityId);
      } else {
        groupedCandidates.set(key, {
          label: cand.label,
          priority: cand.priority,
          entityIds: new Set([cand.entityId]),
        });
      }
    }
  }

  const candidates = [...groupedCandidates.values()].sort(
    (a, b) => b.priority - a.priority || b.label.length - a.label.length,
  );

  const occupied: Array<{ start: number; end: number; priority: number; entityIds: ReadonlySet<string> }> = [];
  const matchedIds = new Set<string>();

  for (const cand of candidates) {
    const { regex, isPureDigits, isSingleAsciiLetter } = buildLabelRegex(cand.label);
    const haystack = isPureDigits ? getStmtWithoutQuantities() : normStmt;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(haystack)) !== null) {
      const start = m.index;
      const end = m.index + m[0].length;
      if (occupied.some((o) => start < o.end && end > o.start)) continue;

      if (isSingleAsciiLetter) {
        const before = normStmt.slice(Math.max(0, start - 20), start);
        const after = normStmt.slice(end, end + 2);
        const hasCue = MODEL_CUE_BEFORE_RE.test(before) || /^(?:型|款|:|：)/u.test(after);
        if (!hasCue) continue;
      } else if (isPureDigits) {
        const before = normStmt.slice(Math.max(0, start - 20), start);
        const after = normStmt.slice(end, end + 4);
        const hasCue = MODEL_CUE_BEFORE_RE.test(before) || /^(?:型|款|号|\s*model\b)/iu.test(after);
        if (cand.label.length <= 2 && !hasCue) continue;
        const asNum = Number(cand.label);
        if (asNum >= 1900 && asNum <= 2099 && !hasCue) continue;
      }

      for (const id of cand.entityIds) matchedIds.add(id);
      occupied.push({ start, end, priority: cand.priority, entityIds: cand.entityIds });
    }
  }

  // 同时用标准化型号码校验 statement 中的显式型号，未命中表型号标签的编码交由调用方核对单元格属性编码
  const unmatchedStmtModels = new Set<string>();
  const entityById =
    stmtModels.size > 0 && matchedIds.size > 0
      ? new Map(entityLabels.map((e) => [e.id, e]))
      : null;
  if (stmtModels.size > 0) {
    let orderedModelSpans: Array<{ start: number; end: number; code: string }> | null = null;
    for (const sm of stmtModels) {
      const hitEntities: string[] = [];
      for (const [id, codes] of entityModelMap.entries()) {
        if (anyModelCompatible(sm, codes)) {
          hitEntities.push(id);
        }
      }
      if (hitEntities.length > 0) {
        // 仅当同一实体未被更高优先级的带括号完整标签覆盖时补充
        const anyAlreadyMatched = hitEntities.some((id) => matchedIds.has(id));
        if (!anyAlreadyMatched) {
          for (const id of hitEntities) matchedIds.add(id);
          if (orderedModelSpans === null) {
            orderedModelSpans = extractOrderedModelCodeSpans(normStmt);
          }
          const span = orderedModelSpans.find((s) => s.code === sm);
          if (span && !occupied.some((o) => span.start < o.end && span.end > o.start)) {
            occupied.push({
              start: span.start,
              end: span.end,
              priority: 1,
              entityIds: new Set(hitEntities),
            });
          }
        }
      } else {
        // 检查该型号码是否已经通过带空格/特殊格式标签匹配到某个实体
        const coveredByLabel = [...matchedIds].some((id) => {
          const ent = entityById?.get(id);
          if (!ent) return false;
          return ent.modelCodeNorm.includes(sm);
        });
        if (!coveredByLabel) {
          unmatchedStmtModels.add(sm);
        }
      }
    }
  }

  const orderedMatches: OrderedLabelMatch[] = [...occupied]
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, entityIds }) => ({ start, end, entityIds }));

  return { matchedIds, unmatchedStmtModels, orderedMatches };
}

const STANDARD_NUMBER_RE =
  /\b(?:ISO|IEC|UL|EN|GB|DIN|ASTM|ASME|ANSI|IEEE|IATF|DN|PN|IP|IK|NEMA)\s*[-:]?\s*\d+(?:[.-]\d+)?\b/giu;
const DESCRIPTIVE_HYPHEN_NUM_RE =
  /\b\d+\s*[- ]\s*(?:phase|stage|way|wire|pole|channel|axis|tier|class|grade|level|gen|nd|rd|th)\b/giu;

function extractResidualDimensionlessNumbers(
  statement: string,
  matchedLabels: readonly string[],
): number[] {
  let cleaned = statement.normalize('NFKC');
  for (const label of [...matchedLabels].sort((a, b) => b.length - a.length)) {
    if (!label.trim()) continue;
    const { regex } = buildLabelRegex(label.trim());
    cleaned = cleaned.replace(regex, ' ');
  }
  cleaned = cleaned
    .replace(STANDARD_NUMBER_RE, ' ')
    .replace(/\b[A-Za-z]{1,6}\d{2,6}-\d+\b/gu, ' ')
    .replace(HYPHEN_MODEL_RE, ' ')
    .replace(COMPACT_MODEL_RE, ' ')
    .replace(DESCRIPTIVE_HYPHEN_NUM_RE, ' ');
  return extractBareSignedNumbers(cleaned).filter((n) => !(Number.isInteger(n) && n >= 1900 && n <= 2099));
}

function quantitiesSatisfiedByEvidence(
  stmtQuantities: readonly NormalizedQuantity[],
  evidenceQuantities: readonly NormalizedQuantity[],
  evidenceBareNumbers: readonly number[],
  quote: string,
): boolean {
  const evidenceHasFoundingYear = /\b(?:19|20)\d{2}\b/u.test(quote);
  const evidenceHasTimeMonth = evidenceQuantities.some((q) => q.dimension === 'time_month');

  for (const sq of stmtQuantities) {
    if (evidenceQuantities.some((eq) => quantitiesMatch(sq, eq))) continue;
    // 允许商业计数单位（如 100 pcs）匹配原句中无单位的同值数字（如 MOQ: 100）
    if (sq.dimension === 'count' && evidenceBareNumbers.some((n) => Math.abs(n - sq.value) <= 1e-6)) {
      continue;
    }
    // 允许由成立年份推导的年限表述（如 Founded in 2016 -> 10 years experience），仅当原句自身未写明确年限时
    if (sq.dimension === 'time_month' && evidenceHasFoundingYear && !evidenceHasTimeMonth) {
      continue;
    }
    return false;
  }
  return true;
}

const MAX_EXTREME_CUE_RE = /\b(?:max(?:imum)?|up\s+to|peak|highest)\b|最高|最大|可达|至多|上限/iu;
const MIN_EXTREME_CUE_RE = /\b(?:min(?:imum)?|from|starting\s+at|lowest|at\s+least)\b|最低|最小|起|下限|至少/iu;
const RESPECTIVELY_RE = /\brespectively\b|分别/iu;

function unmatchedModelsAllowedInCells(
  unmatchedModels: ReadonlySet<string>,
  entities: readonly EntityEvidence[],
): boolean {
  if (unmatchedModels.size === 0) return true;
  if (entities.length === 0) return false;
  for (const sm of unmatchedModels) {
    const found = entities.some((ent) => anyModelCompatible(sm, ent.cellModelCodes));
    if (!found) return false;
  }
  return true;
}

/** 当同基名多子列携带不同工况条件（如 50Hz vs 60Hz）且语句明确给出工况时，收敛到对应子列。 */
function narrowEntitiesByHeaderCondition(
  entities: readonly EntityEvidence[],
  stmtQuantities: readonly NormalizedQuantity[],
): readonly EntityEvidence[] {
  if (entities.length < 2 || stmtQuantities.length === 0) return entities;
  const baseKeys = new Set(entities.map((e) => normalizeBaseModelKey(e.label)));
  if (baseKeys.size !== 1) return entities;

  let narrowed = entities;
  for (const sq of stmtQuantities) {
    const matching = narrowed.filter((ent) =>
      ent.headerQuantities.some((hq) => quantitiesMatch(sq, hq)),
    );
    const conflicting = narrowed.filter(
      (ent) =>
        ent.headerQuantities.some((hq) => hq.dimension === sq.dimension) &&
        !ent.headerQuantities.some((hq) => quantitiesMatch(sq, hq)),
    );
    if (matching.length > 0 && conflicting.length > 0) {
      narrowed = matching;
    }
  }
  return narrowed;
}

function verifyEntitySet(
  statement: string,
  stmtQuantities: readonly NormalizedQuantity[],
  entities: readonly EntityEvidence[],
  quote: string,
  allTableLabels?: readonly TableLabelEntry[],
): boolean {
  if (entities.length === 0) return false;
  const mergedQuantities = entities.flatMap((e) => e.quantities);
  const mergedBareNumbers = entities.flatMap((e) => e.bareNumbers);
  const distinctLabels = new Set(
    entities.map((e) =>
      allTableLabels ? getEntityIdentityKey(e.label, allTableLabels) : normalizeBaseModelKey(e.label),
    ),
  );

  if (stmtQuantities.length === 0) {
    // 无单位纯数值规格行（如传动比 1 200 | 2 400）：校对残余裸数值，防止空格千分位截断与跨型号错绑
    if (distinctLabels.size === 1 && entities.some((e) => e.hasNumericCell && e.bareNumbers.length > 0)) {
      const residual = extractResidualDimensionlessNumbers(
        statement,
        entities.map((e) => e.label),
      );
      if (residual.length > 0) {
        return residual.every((rv) => mergedBareNumbers.some((bn) => Math.abs(bn - rv) <= 1e-6));
      }
    }
    return true;
  }

  return quantitiesSatisfiedByEvidence(stmtQuantities, mergedQuantities, mergedBareNumbers, quote);
}

function verifyMultiModelUnqualifiedSummary(
  statement: string,
  stmtQuantities: readonly NormalizedQuantity[],
  entities: readonly EntityEvidence[],
  quote: string,
): boolean {
  if (stmtQuantities.length === 0) return true;
  const byDim = new Map<string, NormalizedQuantity[]>();
  for (const sq of stmtQuantities) {
    const list = byDim.get(sq.dimension) ?? [];
    list.push(sq);
    byDim.set(sq.dimension, list);
  }

  for (const [dim, dimStmtQs] of byDim.entries()) {
    const entityValues: number[][] = [];
    for (const ent of entities) {
      const vals = ent.quantities.filter((q) => q.dimension === dim).map((q) => q.value);
      if (vals.length > 0) entityValues.push(vals);
    }
    if (entityValues.length === 0) {
      // 允许无单位商业计数或年份推导走统一校验
      if (
        !quantitiesSatisfiedByEvidence(
          dimStmtQs,
          entities.flatMap((e) => e.quantities),
          entities.flatMap((e) => e.bareNumbers),
          quote,
        )
      ) {
        return false;
      }
      continue;
    }

    const flatValues = entityValues.flat();
    // 每个 statement 数值必须存在于某列/行中
    const allPresent = dimStmtQs.every((sq) =>
      flatValues.some((v) => quantitiesMatch(sq, { dimension: dim, value: v, raw: '' })),
    );
    if (!allPresent) return false;

    const minVal = Math.min(...flatValues);
    const maxVal = Math.max(...flatValues);
    const allAgree = Math.abs(maxVal - minVal) <= Math.max(1e-9, Math.abs(maxVal) * 1e-4);
    if (allAgree) continue;

    // 多型号数值不一致时，仅允许：全覆盖区间（min..max）、明确极值表述（max/up to / min/from）或列出全部不同值
    const coversMin = dimStmtQs.some((sq) => quantitiesMatch(sq, { dimension: dim, value: minVal, raw: '' }));
    const coversMax = dimStmtQs.some((sq) => quantitiesMatch(sq, { dimension: dim, value: maxVal, raw: '' }));
    if (coversMin && coversMax) continue;
    if (MAX_EXTREME_CUE_RE.test(statement) && coversMax && dimStmtQs.length === 1) continue;
    if (MIN_EXTREME_CUE_RE.test(statement) && coversMin && dimStmtQs.length === 1) continue;

    // 从多型号不一致的表格行中未指明型号、单挑一个值 -> 疑点留待核验
    return false;
  }
  return true;
}

function verifyRespectivelyTableStatement(
  labelMatch: LabelMatchResult,
  stmtQuantities: readonly NormalizedQuantity[],
  quotedEntities: readonly EntityEvidence[],
  allTableLabels: readonly TableLabelEntry[],
  quote: string,
): boolean {
  const entityById = new Map(quotedEntities.map((e) => [e.id, e]));
  const orderedGroups: EntityEvidence[][] = [];
  const seenGroupKeys = new Set<string>();
  for (const m of labelMatch.orderedMatches) {
    const ents: EntityEvidence[] = [];
    for (const id of m.entityIds) {
      const ent = entityById.get(id);
      if (ent) ents.push(ent);
    }
    if (ents.length === 0) continue;
    const keys = [...new Set(ents.map((e) => getEntityIdentityKey(e.label, allTableLabels)))].sort();
    const groupKey = keys.join('|');
    if (seenGroupKeys.has(groupKey)) continue;
    seenGroupKeys.add(groupKey);
    orderedGroups.push(ents);
  }
  if (orderedGroups.length < 2) return false;
  if (!unmatchedModelsAllowedInCells(labelMatch.unmatchedStmtModels, quotedEntities)) return false;
  if (stmtQuantities.length === 0) return false;

  const byDim = new Map<string, NormalizedQuantity[]>();
  for (const sq of stmtQuantities) {
    const list = byDim.get(sq.dimension) ?? [];
    list.push(sq);
    byDim.set(sq.dimension, list);
  }

  for (const dimQs of byDim.values()) {
    if (dimQs.length === orderedGroups.length) {
      for (let i = 0; i < orderedGroups.length; i++) {
        const group = orderedGroups[i]!;
        if (
          !quantitiesSatisfiedByEvidence(
            [dimQs[i]!],
            group.flatMap((e) => e.quantities),
            group.flatMap((e) => e.bareNumbers),
            quote,
          )
        ) {
          return false;
        }
      }
    } else if (dimQs.length === 1) {
      // 所有并列型号共享的单一前置条件（如 "At 50 Hz, HX-100 and HX-200 ..."）
      for (const group of orderedGroups) {
        if (
          !quantitiesSatisfiedByEvidence(
            dimQs,
            group.flatMap((e) => e.quantities),
            group.flatMap((e) => e.bareNumbers),
            quote,
          )
        ) {
          return false;
        }
      }
    } else {
      return false;
    }
  }
  return true;
}

const STATEMENT_CLAUSE_SPLIT_RE =
  /(?:(?<!\b(?:No|Fig|Ref|Rev|Ver|Min|Max|Approx|Est|Vol|Sec|vs))\.(?=\s+)|[。！？!?;；，]|,(?!\d)|\s+(?:and|while|whereas|vs\.?|versus)\s+|而)/iu;

function verifyStatementAgainstTableEntities(
  statement: string,
  allTableLabels: readonly TableLabelEntry[],
  quotedEntities: readonly EntityEvidence[],
  quote: string,
  getFullTableSummaryEntities?: () => readonly EntityEvidence[],
  precomputedLabelMatch?: LabelMatchResult,
  precomputedStmtQuantities?: readonly NormalizedQuantity[],
): boolean {
  const quotedIdSet = new Set(quotedEntities.map((e) => e.id));
  const labelMatch = precomputedLabelMatch ?? matchStatementToTableLabels(statement, allTableLabels);
  const stmtQuantities = precomputedStmtQuantities ?? extractQuantities(statement);

  if (labelMatch.matchedIds.size === 0) {
    if (!unmatchedModelsAllowedInCells(labelMatch.unmatchedStmtModels, quotedEntities)) {
      return false;
    }
    const localOk =
      quotedEntities.length === 1
        ? verifyEntitySet(statement, stmtQuantities, quotedEntities, quote, allTableLabels)
        : verifyMultiModelUnqualifiedSummary(statement, stmtQuantities, quotedEntities, quote);
    if (!localOk) return false;

    // 多型号表仅引单行/单格且省略型号名时，按全表各型号数值分布复核，防止单挑一值绕过 C3
    if (stmtQuantities.length > 0 && getFullTableSummaryEntities && allTableLabels.length >= 2) {
      const tableDistinctModels = new Set(
        allTableLabels.map((e) => getEntityIdentityKey(e.label, allTableLabels)),
      );
      if (tableDistinctModels.size >= 2 && quotedEntities.length < allTableLabels.length) {
        const fullSummary = getFullTableSummaryEntities();
        if (fullSummary.length >= 2) {
          return verifyMultiModelUnqualifiedSummary(statement, stmtQuantities, fullSummary, quote);
        }
      }
    }
    return true;
  }

  // statement 提到的任何表内型号必须存在于本次引用的行/列中
  for (const id of labelMatch.matchedIds) {
    if (!quotedIdSet.has(id)) return false;
  }

  const rawMatchedEntities = quotedEntities.filter((e) => labelMatch.matchedIds.has(e.id));
  const matchedEntities = narrowEntitiesByHeaderCondition(rawMatchedEntities, stmtQuantities);
  const distinctMatchedLabels = new Set(
    matchedEntities.map((e) => getEntityIdentityKey(e.label, allTableLabels)),
  );

  if (distinctMatchedLabels.size === 1) {
    if (!unmatchedModelsAllowedInCells(labelMatch.unmatchedStmtModels, matchedEntities)) {
      return false;
    }
    return verifyEntitySet(statement, stmtQuantities, matchedEntities, quote, allTableLabels);
  }

  // 含 respectively / 分别 的多型号句必须按序逐一对齐，禁止回退到无序范围汇总
  if (RESPECTIVELY_RE.test(statement)) {
    return verifyRespectivelyTableStatement(
      labelMatch,
      stmtQuantities,
      matchedEntities,
      allTableLabels,
      quote,
    );
  }

  // 多型号对比句：按分句隔离各自型号与数值/子部件属性；
  // 排除复合主语（如 "HX-100 and HX-200 rated power range is 5.5 to 11.0 kW"）后，任意单型号分句失败立即返回 false
  const clauses = statement
    .split(STATEMENT_CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length >= 2) {
    const parsedClauses = clauses.map((clause) => ({
      clause,
      clauseQs: extractQuantities(clause),
      clauseMatch: matchStatementToTableLabels(clause, allTableLabels),
    }));
    const hasUnpairedModelClause = parsedClauses.some(
      ({ clauseQs, clauseMatch }) =>
        clauseMatch.matchedIds.size > 0 &&
        clauseQs.length === 0 &&
        clauseMatch.unmatchedStmtModels.size === 0,
    );
    if (!hasUnpairedModelClause) {
      let clauseTargeted = false;
      let allModelClausesSingle = true;
      const verifiedIds = new Set<string>();
      const sharedConditionClauses: Array<{ readonly clause: string; readonly qs: NormalizedQuantity[] }> = [];

      for (const { clause, clauseQs, clauseMatch } of parsedClauses) {
        if (clauseMatch.matchedIds.size === 0) {
          if (!unmatchedModelsAllowedInCells(clauseMatch.unmatchedStmtModels, matchedEntities)) {
            return false;
          }
          if (clauseQs.length > 0) {
            sharedConditionClauses.push({ clause, qs: clauseQs });
          }
          continue;
        }

        for (const id of clauseMatch.matchedIds) {
          if (!quotedIdSet.has(id)) return false;
        }
        const rawClauseEntities = quotedEntities.filter((e) => clauseMatch.matchedIds.has(e.id));
        const clauseEntities = narrowEntitiesByHeaderCondition(rawClauseEntities, clauseQs);
        const clauseDistinct = new Set(
          clauseEntities.map((e) => getEntityIdentityKey(e.label, allTableLabels)),
        );
        if (clauseEntities.length === 0 || clauseDistinct.size !== 1) {
          allModelClausesSingle = false;
          if (!unmatchedModelsAllowedInCells(clauseMatch.unmatchedStmtModels, clauseEntities)) {
            return false;
          }
          if (
            clauseQs.length > 0 &&
            !verifyMultiModelUnqualifiedSummary(clause, clauseQs, clauseEntities, quote)
          ) {
            return false;
          }
          continue;
        }

        if (!unmatchedModelsAllowedInCells(clauseMatch.unmatchedStmtModels, clauseEntities)) {
          return false;
        }
        if (clauseQs.length === 0) {
          clauseTargeted = true;
          for (const id of clauseMatch.matchedIds) verifiedIds.add(id);
          continue;
        }

        clauseTargeted = true;
        if (!verifyEntitySet(clause, clauseQs, clauseEntities, quote, allTableLabels)) {
          return false;
        }
        for (const id of clauseMatch.matchedIds) verifiedIds.add(id);
      }

      if (clauseTargeted && allModelClausesSingle) {
        for (const sc of sharedConditionClauses) {
          if (!verifyMultiModelUnqualifiedSummary(sc.clause, sc.qs, matchedEntities, quote)) {
            return false;
          }
        }
        if ([...labelMatch.matchedIds].every((id) => verifiedIds.has(id))) {
          return true;
        }
      }
    }
  }

  if (!unmatchedModelsAllowedInCells(labelMatch.unmatchedStmtModels, matchedEntities)) {
    return false;
  }
  if (stmtQuantities.length === 0) return true;

  // 同一分句同时提多个型号：每个数值要么为全部所提型号共有，要么构成其合法范围
  return verifyMultiModelUnqualifiedSummary(statement, stmtQuantities, matchedEntities, quote);
}

const QUOTE_SENTENCE_SPLIT_RE =
  /(?:\r?\n+|[。！？!?;；]+|(?<!\b(?:[Nn]o|[Ff]ig|[Rr]ef|[Rr]ev|[Vv]er|[Mm]in|[Mm]ax|[Vv]s))\.(?=\s+[A-Z0-9\u4e00-\u9fff]))/u;
const QUOTE_CLAUSE_SPLIT_RE = /(?:,?\s+(?:while|whereas|compared\s+to|vs\.?)\s+|,?\s+and\s+|[，])/iu;

function splitQuoteIntoModelSegments(quote: string): string[] {
  const sentences = quote
    .split(QUOTE_SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);
  const segments: string[] = [];

  for (const sent of sentences) {
    const sentModels = extractModelCodes(sent);
    if (sentModels.size <= 1 || RESPECTIVELY_RE.test(sent)) {
      segments.push(sent);
      continue;
    }
    const parts = sent
      .split(QUOTE_CLAUSE_SPLIT_RE)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length < 2) {
      segments.push(sent);
      continue;
    }

    const prefixParts: string[] = [];
    const groups: Array<{ text: string; hasQty: boolean }> = [];
    for (const part of parts) {
      const pModels = extractModelCodes(part);
      const pHasQty = extractQuantities(part).length > 0;
      if (pModels.size === 0) {
        if (groups.length === 0) {
          prefixParts.push(part);
        } else {
          const prev = groups[groups.length - 1]!;
          prev.text = `${prev.text}, ${part}`;
          prev.hasQty = prev.hasQty || pHasQty;
        }
      } else {
        groups.push({ text: part, hasQty: pHasQty });
      }
    }

    // 仅当每个型号子句均自带独立物理量（排除 "HX-100 and HX-200 have ..." 复合主语）时才拆分
    if (groups.length >= 2 && groups.every((g) => g.hasQty)) {
      const prefix = prefixParts.length > 0 ? `${prefixParts.join(', ')}, ` : '';
      for (const g of groups) {
        segments.push(`${prefix}${g.text}`);
      }
    } else {
      segments.push(sent);
    }
  }

  return segments;
}

function extractOrderedModelCodeSpans(
  text: string,
): Array<{ start: number; end: number; code: string }> {
  const matches: Array<{ start: number; end: number; code: string }> = [];
  const spans: Array<[number, number]> = [];
  HYPHEN_MODEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HYPHEN_MODEL_RE.exec(text)) !== null) {
    if (isLikelyModelCode(m[1]!)) {
      const end = m.index + m[0].length;
      matches.push({ start: m.index, end, code: normalizeModelCode(m[1]!) });
      spans.push([m.index, end]);
    }
  }
  COMPACT_MODEL_RE.lastIndex = 0;
  while ((m = COMPACT_MODEL_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (spans.some(([s, e]) => start >= s && end <= e)) continue;
    if (isLikelyModelCode(m[1]!)) {
      matches.push({ start, end, code: normalizeModelCode(m[1]!) });
    }
  }
  matches.sort((a, b) => a.start - b.start);
  return matches;
}

function extractOrderedModelCodes(text: string): string[] {
  const matches = extractOrderedModelCodeSpans(text);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of matches) {
    if (!seen.has(item.code)) {
      seen.add(item.code);
      out.push(item.code);
    }
  }
  return out;
}

function verifySingleModelAgainstQuoteSegments(
  targetModel: string,
  stmtQuantities: readonly NormalizedQuantity[],
  segments: readonly string[],
  quote: string,
): boolean {
  const exclusiveSegs = segments.filter((seg) => {
    const segModels = extractModelCodes(seg);
    return segModels.size === 1 && anyModelCompatible(targetModel, segModels);
  });
  if (exclusiveSegs.length > 0) {
    const segQuantities = exclusiveSegs.flatMap((s) => extractQuantities(s));
    const segBare = exclusiveSegs.flatMap((s) => extractBareSignedNumbers(s));
    return quantitiesSatisfiedByEvidence(stmtQuantities, segQuantities, segBare, exclusiveSegs.join('\n'));
  }

  // 若含该型号的独立分段同时带有子部件编码（如 PLC S7-1200），但在目标量纲上无冲突多值，仍可安全按段校验
  const containingSegs = segments.filter((seg) => anyModelCompatible(targetModel, extractModelCodes(seg)));
  if (containingSegs.length > 0 && containingSegs.length < segments.length) {
    const segQs = containingSegs.flatMap((s) => extractQuantities(s));
    const segBare = containingSegs.flatMap((s) => extractBareSignedNumbers(s));
    let unambiguous = true;
    for (const sq of stmtQuantities) {
      const sameDim = segQs.filter((q) => q.dimension === sq.dimension);
      const distinctVals: NormalizedQuantity[] = [];
      for (const item of sameDim) {
        if (!distinctVals.some((existing) => quantitiesMatch(existing, item))) {
          distinctVals.push(item);
        }
      }
      if (distinctVals.length >= 2) {
        unambiguous = false;
        break;
      }
    }
    if (unambiguous) {
      return quantitiesSatisfiedByEvidence(stmtQuantities, segQs, segBare, containingSegs.join('\n'));
    }
  }

  // 不可分拆的混排多型号句：若同量纲出现多个不同数值，则归属有疑点，拒绝盲目混并
  const quoteQs = extractQuantities(quote);
  for (const sq of stmtQuantities) {
    const sameDim = quoteQs.filter((q) => q.dimension === sq.dimension);
    const distinctVals: NormalizedQuantity[] = [];
    for (const item of sameDim) {
      if (!distinctVals.some((existing) => quantitiesMatch(existing, item))) {
        distinctVals.push(item);
      }
    }
    if (distinctVals.length >= 2) return false;
    if (!sameDim.some((eq) => quantitiesMatch(sq, eq))) return false;
  }
  return true;
}

function verifyNonTableMultiModelQuote(
  statement: string,
  stmtModels: ReadonlySet<string>,
  stmtQuantities: readonly NormalizedQuantity[],
  quote: string,
): boolean {
  const segments = splitQuoteIntoModelSegments(quote);

  // 多型号 statement 处理 respectively / 分别 按序对齐
  if (stmtModels.size > 1 && RESPECTIVELY_RE.test(statement)) {
    const orderedModels = extractOrderedModelCodes(statement);
    if (orderedModels.length < 2) return false;
    const byDim = new Map<string, NormalizedQuantity[]>();
    for (const sq of stmtQuantities) {
      const list = byDim.get(sq.dimension) ?? [];
      list.push(sq);
      byDim.set(sq.dimension, list);
    }
    for (const dimQs of byDim.values()) {
      if (dimQs.length === orderedModels.length) {
        for (let i = 0; i < orderedModels.length; i++) {
          if (!verifySingleModelAgainstQuoteSegments(orderedModels[i]!, [dimQs[i]!], segments, quote)) {
            return false;
          }
        }
      } else if (dimQs.length === 1) {
        for (const model of orderedModels) {
          if (!verifySingleModelAgainstQuoteSegments(model, dimQs, segments, quote)) {
            return false;
          }
        }
      } else {
        return false;
      }
    }
    return true;
  }

  // 多型号对比 statement 先按分句拆分再逐分句核对；排除复合主语后，任意单型号分句失败立即返回 false
  if (stmtModels.size > 1) {
    const clauses = statement
      .split(STATEMENT_CLAUSE_SPLIT_RE)
      .map((c) => c.trim())
      .filter(Boolean);
    if (clauses.length >= 2) {
      const parsed = clauses.map((clause) => ({
        clause,
        cQs: extractQuantities(clause),
        cModels: extractModelCodes(clause),
      }));
      const hasUnpairedModel = parsed.some(({ cQs, cModels }) => cModels.size > 0 && cQs.length === 0);
      if (!hasUnpairedModel) {
        let checkedAny = false;
        let allSingle = true;
        const verifiedModels = new Set<string>();
        const sharedQs: NormalizedQuantity[] = [];

        for (const { cQs, cModels } of parsed) {
          if (cModels.size === 0) {
            if (cQs.length > 0) sharedQs.push(...cQs);
            continue;
          }
          if (cModels.size !== 1) {
            allSingle = false;
            continue;
          }
          const onlyModel = [...cModels][0]!;
          checkedAny = true;
          if (!verifySingleModelAgainstQuoteSegments(onlyModel, cQs, segments, quote)) {
            return false;
          }
          verifiedModels.add(onlyModel);
        }

        if (checkedAny && allSingle && [...stmtModels].every((m) => verifiedModels.has(m))) {
          if (sharedQs.length > 0) {
            for (const model of stmtModels) {
              if (!verifySingleModelAgainstQuoteSegments(model, sharedQs, segments, quote)) {
                return false;
              }
            }
          }
          return true;
        }
      }
    }
  }

  for (const targetModel of stmtModels) {
    if (!verifySingleModelAgainstQuoteSegments(targetModel, stmtQuantities, segments, quote)) {
      return false;
    }
  }
  return true;
}

export interface ClaimGroundingInput {
  readonly statement: string;
  readonly quote: string;
  readonly contextText?: string;
  readonly quoteStartChar?: number;
  readonly quoteEndChar?: number;
  readonly headingPath?: readonly string[];
}

/**
 * 校验模型生成的 statement 与其引用的 verbatim quote（及所在表格/章节上下文）是否一致：
 *  1. 跨型号校验：statement 指定型号时，不能绑定到只含其它型号的引句、表格列/行或章节标题；
 *  2. 数值/负号/空格千分位/单位量纲校验：statement 中出现的物理量必须在对应型号的引句或表格单元格+单位中存在等价值；
 *  3. 结构疑点拦截：错位表行、无型号续行、未定归属的多型号单挑数值留待人工核验。
 */
export function isClaimGroundedInQuote(input: ClaimGroundingInput): boolean {
  const { statement, quote, contextText, quoteStartChar, quoteEndChar, headingPath } = input;

  const tableScope =
    contextText !== undefined && quoteStartChar !== undefined && quoteEndChar !== undefined
      ? findMarkdownTableScope(contextText, quoteStartChar, quoteEndChar)
      : null;

  if (tableScope && tableScope.orientation === 'transposed') {
    // 错位表行（单元格数与表头不一致）：列归属不可证，留待核验
    if (tableScope.quotedRows.some((r) => !r.aligned)) return false;

    const allColLabels =
      tableScope.structure.transposedLabels ??
      tableScope.valueColIndices.map((c) => makeTableLabelEntry(`col:${c}`, tableScope.headers[c] ?? ''));
    const quotedColIndices = tableScope.valueColIndices.filter((colIdx) =>
      tableScope.quotedRows.some((r) => r.overlappingCols.includes(colIdx)),
    );
    if (quotedColIndices.length === 0) return false;

    const quotedIdSet = new Set(quotedColIndices.map((c) => `col:${c}`));
    const labelMatch = matchStatementToTableLabels(statement, allColLabels);
    for (const id of labelMatch.matchedIds) {
      if (!quotedIdSet.has(id)) return false;
    }

    const buildColEntity = (colIdx: number, requireOverlap: boolean): EntityEvidence => {
      const headerText = tableScope.headers[colIdx] ?? '';
      const headerQuantities = extractQuantities(headerText);
      const quantities: NormalizedQuantity[] = [...headerQuantities];
      const bareNumbers: number[] = [];
      const cellModelCodes = new Set<string>();
      let hasNumericCell = false;
      for (const row of tableScope.quotedRows) {
        if (requireOverlap && !row.overlappingCols.includes(colIdx)) continue;
        const unitFromCol0 = parseHeaderUnits(row.cells[0] ?? '');
        const unitFromUnitCol =
          tableScope.unitColIdx !== null
            ? parseStandaloneCellUnits(row.cells[tableScope.unitColIdx] ?? '')
            : [];
        const rowUnits = mergeUnitSpecs(unitFromCol0, unitFromUnitCol);
        const cell = row.cells[colIdx] ?? '';
        quantities.push(...quantitiesFromCellWithHeaderUnits(cell, rowUnits));
        // 保留行标签中已有的显式物理量条件（如 "Power at 50 Hz (kW)" 中的 50 Hz）
        quantities.push(...extractQuantities(row.cells[0] ?? ''));
        for (const code of extractModelCodes(cell)) cellModelCodes.add(code);
        for (const code of extractModelCodes(row.cells[0] ?? '')) cellModelCodes.add(code);
        const cellBare = extractBareSignedNumbers(cell);
        if (cellBare.length > 0) hasNumericCell = true;
        bareNumbers.push(...cellBare);
      }
      return {
        id: `col:${colIdx}`,
        label: headerText,
        quantities,
        headerQuantities,
        bareNumbers,
        hasNumericCell,
        cellModelCodes,
      };
    };

    const quotedColEntities = quotedColIndices.map((colIdx) => buildColEntity(colIdx, true));
    const stmtQuantities = extractQuantities(statement);

    return verifyStatementAgainstTableEntities(
      statement,
      allColLabels,
      quotedColEntities,
      quote,
      () => tableScope.valueColIndices.map((colIdx) => buildColEntity(colIdx, false)),
      labelMatch,
      stmtQuantities,
    );
  }

  if (tableScope && tableScope.orientation === 'horizontal') {
    if (tableScope.quotedRows.some((r) => !r.aligned)) return false;
    const modelColIdx = tableScope.modelColIdx ?? 0;
    const allLabels = tableScope.structure.horizontalLabels ?? [];

    // 多型号横向表中出现型号列为空的续行：归属有疑点，留待核验
    if (
      tableScope.structure.horizontalNonEmptyModelCount >= 1 &&
      tableScope.quotedRows.some((r) => !(r.cells[modelColIdx] ?? '').trim())
    ) {
      return false;
    }

    const quotedIdSet = new Set(
      tableScope.quotedRows.map((r) => `model:${(r.cells[modelColIdx] ?? '').trim().toLowerCase()}`),
    );
    const labelMatch = matchStatementToTableLabels(statement, allLabels);
    for (const id of labelMatch.matchedIds) {
      if (!quotedIdSet.has(id)) return false;
    }

    const quotedValueColsSet = new Set<number>();
    const quotedEntities: EntityEvidence[] = tableScope.quotedRows.map((row) => {
      const label = (row.cells[modelColIdx] ?? '').trim();
      const key = label.toLowerCase();
      const headerQuantities = extractQuantities(label);
      const quantities: NormalizedQuantity[] = [...headerQuantities];
      const bareNumbers: number[] = [];
      const cellModelCodes = new Set<string>();
      let hasNumericCell = false;
      const rowUnitFromUnitCol =
        tableScope.unitColIdx !== null
          ? parseStandaloneCellUnits(row.cells[tableScope.unitColIdx] ?? '')
          : [];

      for (const colIdx of row.overlappingCols) {
        if (colIdx === modelColIdx && (tableScope.columnUnits[colIdx]?.length ?? 0) === 0) {
          continue;
        }
        if (colIdx === tableScope.unitColIdx) {
          continue;
        }
        quotedValueColsSet.add(colIdx);
        const cell = row.cells[colIdx] ?? '';
        const colHeaderUnits = tableScope.columnUnits[colIdx] ?? [];
        const effectiveUnits = colHeaderUnits.length > 0 ? colHeaderUnits : rowUnitFromUnitCol;
        quantities.push(...quantitiesFromCellWithHeaderUnits(cell, effectiveUnits));
        quantities.push(...extractQuantities(tableScope.headers[colIdx] ?? ''));
        for (const code of extractModelCodes(cell)) cellModelCodes.add(code);
        for (const code of extractModelCodes(tableScope.headers[colIdx] ?? '')) cellModelCodes.add(code);
        const cellBare = extractBareSignedNumbers(cell);
        if (cellBare.length > 0) hasNumericCell = true;
        bareNumbers.push(...cellBare);
      }
      return {
        id: `model:${key}`,
        label,
        quantities,
        headerQuantities,
        bareNumbers,
        hasNumericCell,
        cellModelCodes,
      };
    });

    const getFullHorizontalSummaryEntities = (): readonly EntityEvidence[] => {
      const cols = [...quotedValueColsSet];
      if (cols.length === 0) return quotedEntities;
      const colCache = tableScope.structure.horizontalColQuantities;
      for (const colIdx of cols) {
        if (!colCache.has(colIdx)) {
          const colHeaderUnits = tableScope.columnUnits[colIdx] ?? [];
          const headerQs = extractQuantities(tableScope.headers[colIdx] ?? '');
          const perRow: NormalizedQuantity[][] = tableScope.allDataRows.map((dataRow) => {
            const rowUnitFromUnitCol =
              tableScope.unitColIdx !== null
                ? parseStandaloneCellUnits(dataRow[tableScope.unitColIdx] ?? '')
                : [];
            const effectiveUnits = colHeaderUnits.length > 0 ? colHeaderUnits : rowUnitFromUnitCol;
            return [
              ...quantitiesFromCellWithHeaderUnits(dataRow[colIdx] ?? '', effectiveUnits),
              ...headerQs,
            ];
          });
          colCache.set(colIdx, perRow);
        }
      }
      const emptyModels: ReadonlySet<string> = new Set();
      return tableScope.allDataRows
        .map((dataRow, rowIdx): EntityEvidence | null => {
          const label = (dataRow[modelColIdx] ?? '').trim();
          if (!label) return null;
          const quantities: NormalizedQuantity[] = [];
          for (const colIdx of cols) {
            const rowQs = colCache.get(colIdx)?.[rowIdx];
            if (rowQs) quantities.push(...rowQs);
          }
          return {
            id: `model:${label.toLowerCase()}`,
            label,
            quantities,
            headerQuantities: [],
            bareNumbers: [],
            hasNumericCell: false,
            cellModelCodes: emptyModels,
          };
        })
        .filter((e): e is EntityEvidence => e !== null);
    };

    const stmtQuantities = extractQuantities(statement);

    return verifyStatementAgainstTableEntities(
      statement,
      allLabels,
      quotedEntities,
      quote,
      getFullHorizontalSummaryEntities,
      labelMatch,
      stmtQuantities,
    );
  }

  const stmtModels = extractModelCodes(statement);
  const stmtQuantities = extractQuantities(statement);

  if (tableScope && tableScope.orientation === 'key_value') {
    if (tableScope.quotedRows.some((r) => !r.aligned)) return false;

    const evidenceQuantities: NormalizedQuantity[] = [];
    const evidenceBareNumbers: number[] = [];
    const quotedCellModels = new Set<string>();
    let hasNumericCell = false;
    for (const row of tableScope.quotedRows) {
      const unitFromCol0 = parseHeaderUnits(row.cells[0] ?? '');
      const unitFromUnitCol =
        tableScope.unitColIdx !== null
          ? parseStandaloneCellUnits(row.cells[tableScope.unitColIdx] ?? '')
          : [];
      const rowUnits = mergeUnitSpecs(unitFromCol0, unitFromUnitCol);
      let rowHadOverlap = false;
      for (const valueCol of tableScope.valueColIndices) {
        if (!row.overlappingCols.includes(valueCol)) continue;
        rowHadOverlap = true;
        const colUnits = tableScope.columnUnits[valueCol] ?? [];
        const effectiveUnits = colUnits.length > 0 ? colUnits : rowUnits;
        const cell = row.cells[valueCol] ?? '';
        evidenceQuantities.push(...quantitiesFromCellWithHeaderUnits(cell, effectiveUnits));
        evidenceQuantities.push(...extractQuantities(tableScope.headers[valueCol] ?? ''));
        for (const code of extractModelCodes(cell)) quotedCellModels.add(code);
        const bare = extractBareSignedNumbers(cell);
        if (bare.length > 0) hasNumericCell = true;
        evidenceBareNumbers.push(...bare);
      }
      if (rowHadOverlap) {
        evidenceQuantities.push(...extractQuantities(row.cells[0] ?? ''));
        for (const code of extractModelCodes(row.cells[0] ?? '')) quotedCellModels.add(code);
      }
    }

    if (stmtModels.size > 0) {
      const sectionModels = resolveSectionModels(
        contextText,
        tableScope.tableStartChar,
        headingPath,
        tableScope.rawHeaders,
      );
      if (sectionModels.size > 0) {
        for (const sm of stmtModels) {
          if (!anyModelCompatible(sm, sectionModels) && !anyModelCompatible(sm, quotedCellModels)) {
            return false;
          }
        }
      }
    }

    if (stmtQuantities.length === 0) {
      if (hasNumericCell && evidenceBareNumbers.length > 0) {
        const residual = extractResidualDimensionlessNumbers(statement, []);
        if (residual.length > 0) {
          return residual.every((rv) => evidenceBareNumbers.some((bn) => Math.abs(bn - rv) <= 1e-6));
        }
      }
      return true;
    }

    return quantitiesSatisfiedByEvidence(stmtQuantities, evidenceQuantities, evidenceBareNumbers, quote);
  }

  // 非表格正文/列表项
  const quoteModels = extractModelCodes(quote);
  if (stmtModels.size > 0) {
    if (quoteModels.size > 0) {
      for (const sm of stmtModels) {
        if (!anyModelCompatible(sm, quoteModels)) return false;
      }
    } else {
      const sectionModels = resolveSectionModels(contextText, quoteStartChar, headingPath);
      if (sectionModels.size > 0) {
        for (const sm of stmtModels) {
          if (!anyModelCompatible(sm, sectionModels)) return false;
        }
      }
    }
  }

  if (stmtQuantities.length === 0) return true;

  // 先执行扁平分离表头结构校验：命中表结构时直接以表行列隔离结论为准，避免普通行兜底漏放跨列/跨型号
  const flatVerdict = verifyFlatSeparatedHeaderTable(
    input,
    stmtModels,
    stmtQuantities,
    FLAT_TABLE_VERIFY_DEPS,
  );
  if (flatVerdict !== null) return flatVerdict;

  if (quoteModels.size >= 2 && stmtModels.size > 0) {
    return verifyNonTableMultiModelQuote(statement, stmtModels, stmtQuantities, quote);
  }

  const evidenceQuantities = extractFlatTabularLineQuantities(quote, FLAT_LINE_QUANTITY_DEPS, contextText);
  const evidenceBareNumbers = extractBareSignedNumbers(quote, contextText);
  return quantitiesSatisfiedByEvidence(stmtQuantities, evidenceQuantities, evidenceBareNumbers, quote);
}

const FLAT_LINE_QUANTITY_DEPS: FlatLineQuantityDeps = {
  extractQuantitiesWithSpans,
  extractBareSignedNumbersWithSpans,
  extractModelCodes,
  isModelNumber,
  isPrecededByClassifierForAsciiSpace,
  parseHeaderUnits,
};

const FLAT_TABLE_VERIFY_DEPS: FlatTableVerifyDeps = {
  getLineOffsets: (contextText) => getOrBuildContextCache(contextText).lineOffsets,
  findOverlappingLineRange,
  parseHeaderUnits,
  mergeUnitSpecs,
  quantitiesFromCellWithHeaderUnits,
  extractQuantities,
  extractBareSignedNumbers,
  extractModelCodes,
  anyModelCompatible,
  quantitiesMatch,
  quantitiesSatisfiedByEvidence,
  pureNumericCellRe: PURE_NUMERIC_CELL_RE,
};
