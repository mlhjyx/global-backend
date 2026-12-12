/**
 * 确定性原句边界、数值/负号/单位量纲与跨型号归属校验（卖方官网与画册共用）。
 *
 * 设计红线：
 *  - 零外部依赖、纯确定性函数，不改变模型/提示词或人工审批门；
 *  - 只拦截可确定证明的错误（截断负号/数字/单位/型号、丢负号、倍率/量纲错、跨型号错绑），
 *    保留等价 SI 换算、双语单位等价、表头带单位行、章节标题下无型号句及定性事实，避免一刀切误杀。
 */

export interface NormalizedQuantity {
  readonly dimension: string;
  readonly value: number;
  readonly raw: string;
}

interface UnitSpec {
  readonly dimension: string;
  readonly factor: number;
  readonly requiresUnitInEvidence: boolean;
}

const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/u;
const ASCII_DIGIT_RE = /^[0-9]$/u;

/** 校验引句在全文中的起止字符边界，防止截断负号、数字首位/小数位、单位后缀或型号尾数。 */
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
    if (prevChar === '-' || prevChar === '−') {
      return false;
    }
  }
  if (ASCII_ALNUM_RE.test(lastChar) && ASCII_ALNUM_RE.test(nextChar)) {
    return false;
  }
  if (ASCII_DIGIT_RE.test(lastChar)) {
    if ((nextChar === '.' || nextChar === ',') && ASCII_DIGIT_RE.test(nextNextChar)) {
      return false;
    }
  }
  return true;
}

/**
 * 单位映射表：区分 SI 大小写前缀（如 mW 与 MW），同时支持常见中英文同义单位。
 * 键按正则匹配时先长后短排列。
 */
const UNIT_SPECS: ReadonlyArray<readonly [string, UnitSpec]> = [
  // 温度系数（必须在 % 和 °C 之前）
  ['%/°C', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['%/℃', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['%/K', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['％/°C', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  ['％/℃', { dimension: 'temp_coeff', factor: 1, requiresUnitInEvidence: true }],
  // 光效 / 流量 / 转速（复合单位优先）
  ['lm/W', { dimension: 'luminance_eff', factor: 1, requiresUnitInEvidence: true }],
  ['m³/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['m3/h', { dimension: 'flow', factor: 1, requiresUnitInEvidence: true }],
  ['L/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['l/min', { dimension: 'flow_lpm', factor: 1, requiresUnitInEvidence: true }],
  ['L/s', { dimension: 'flow_lpm', factor: 60, requiresUnitInEvidence: true }],
  ['CFM', { dimension: 'flow_cfm', factor: 1, requiresUnitInEvidence: true }],
  ['cfm', { dimension: 'flow_cfm', factor: 1, requiresUnitInEvidence: true }],
  ['r/min', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['RPM', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['rpm', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  ['转/分', { dimension: 'speed', factor: 1, requiresUnitInEvidence: true }],
  // 能量（必须在功率之前，确保 kWh != kW）
  ['GWh', { dimension: 'energy', factor: 1e9, requiresUnitInEvidence: true }],
  ['MWh', { dimension: 'energy', factor: 1e6, requiresUnitInEvidence: true }],
  ['kWh', { dimension: 'energy', factor: 1e3, requiresUnitInEvidence: true }],
  ['KWh', { dimension: 'energy', factor: 1e3, requiresUnitInEvidence: true }],
  ['Wh', { dimension: 'energy', factor: 1, requiresUnitInEvidence: true }],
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
  ['W', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  ['吉瓦', { dimension: 'power', factor: 1e9, requiresUnitInEvidence: true }],
  ['兆瓦', { dimension: 'power', factor: 1e6, requiresUnitInEvidence: true }],
  ['千瓦', { dimension: 'power', factor: 1e3, requiresUnitInEvidence: true }],
  ['瓦', { dimension: 'power', factor: 1, requiresUnitInEvidence: true }],
  // 电压 / 电流
  ['kV', { dimension: 'voltage', factor: 1e3, requiresUnitInEvidence: true }],
  ['KV', { dimension: 'voltage', factor: 1e3, requiresUnitInEvidence: true }],
  ['mV', { dimension: 'voltage', factor: 1e-3, requiresUnitInEvidence: true }],
  ['V', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['伏', { dimension: 'voltage', factor: 1, requiresUnitInEvidence: true }],
  ['kA', { dimension: 'current', factor: 1e3, requiresUnitInEvidence: true }],
  ['mA', { dimension: 'current', factor: 1e-3, requiresUnitInEvidence: true }],
  ['A', { dimension: 'current', factor: 1, requiresUnitInEvidence: true }],
  // 压力
  ['MPa', { dimension: 'pressure', factor: 1e6, requiresUnitInEvidence: true }],
  ['kPa', { dimension: 'pressure', factor: 1e3, requiresUnitInEvidence: true }],
  ['Pa', { dimension: 'pressure', factor: 1, requiresUnitInEvidence: true }],
  ['mbar', { dimension: 'pressure', factor: 100, requiresUnitInEvidence: true }],
  ['bar', { dimension: 'pressure', factor: 1e5, requiresUnitInEvidence: true }],
  // 频率
  ['GHz', { dimension: 'frequency', factor: 1e9, requiresUnitInEvidence: true }],
  ['MHz', { dimension: 'frequency', factor: 1e6, requiresUnitInEvidence: true }],
  ['kHz', { dimension: 'frequency', factor: 1e3, requiresUnitInEvidence: true }],
  ['Hz', { dimension: 'frequency', factor: 1, requiresUnitInEvidence: true }],
  // 面积（必须在长度 m 之前）
  ['sqm', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['SQM', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['m²', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['m2', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['㎡', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['平方米', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  ['平米', { dimension: 'area', factor: 1, requiresUnitInEvidence: true }],
  // 长度（仅小写 mm/cm/m，避免把型号尾缀 580M 误识别为米）
  ['mm', { dimension: 'length', factor: 1e-3, requiresUnitInEvidence: true }],
  ['cm', { dimension: 'length', factor: 1e-2, requiresUnitInEvidence: true }],
  ['m', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  ['毫米', { dimension: 'length', factor: 1e-3, requiresUnitInEvidence: true }],
  ['厘米', { dimension: 'length', factor: 1e-2, requiresUnitInEvidence: true }],
  ['米', { dimension: 'length', factor: 1, requiresUnitInEvidence: true }],
  // 质量
  ['tonnes', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['tonne', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['tons', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['ton', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['kg', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['KG', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['g', { dimension: 'mass', factor: 1, requiresUnitInEvidence: true }],
  ['吨', { dimension: 'mass', factor: 1e6, requiresUnitInEvidence: true }],
  ['千克', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['公斤', { dimension: 'mass', factor: 1e3, requiresUnitInEvidence: true }],
  ['克', { dimension: 'mass', factor: 1, requiresUnitInEvidence: true }],
  // 温度 / 百分比
  ['°C', { dimension: 'temperature', factor: 1, requiresUnitInEvidence: true }],
  ['℃', { dimension: 'temperature', factor: 1, requiresUnitInEvidence: true }],
  ['°F', { dimension: 'temperature_f', factor: 1, requiresUnitInEvidence: true }],
  ['℉', { dimension: 'temperature_f', factor: 1, requiresUnitInEvidence: true }],
  ['%', { dimension: 'percent', factor: 1, requiresUnitInEvidence: true }],
  ['％', { dimension: 'percent', factor: 1, requiresUnitInEvidence: true }],
  // 时间
  ['weeks', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['week', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['days', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['day', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['周', { dimension: 'time_day', factor: 7, requiresUnitInEvidence: true }],
  ['天', { dimension: 'time_day', factor: 1, requiresUnitInEvidence: true }],
  ['months', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['month', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['years', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['year', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['yrs', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['yr', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
  ['个月', { dimension: 'time_month', factor: 1, requiresUnitInEvidence: true }],
  ['年', { dimension: 'time_month', factor: 12, requiresUnitInEvidence: true }],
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

const UNIT_PATTERN = UNIT_SPECS.map(([token]) => escapeRegex(token)).join('|');
const NUM_CORE = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?:[万亿])?';
const RANGE_CHAIN_RE = new RegExp(
  `(?<![A-Za-z0-9.])(?:([-−+±])?(${NUM_CORE})(?:\\s*(?:~|–|—|to|至|到|×|x|\\*|(?<![\\s-])-(?![\\s-]))\\s*([-−+])?(${NUM_CORE}))?(?:\\s*[×x*]\\s*(${NUM_CORE}))?)(?:\\s*|-(?=(?:years?|yrs?|months?|weeks?|days?|tons?|tonnes?|pieces?|units?|sets?)\\b))(${UNIT_PATTERN})(?![A-Za-z0-9°℃%])`,
  'gu',
);

const BARE_SIGNED_NUMBER_RE = new RegExp(
  `(?<![A-Za-z0-9.])([-−+±])?(${NUM_CORE})(?![A-Za-z0-9.,])`,
  'gu',
);

function parseNumberCore(core: string, sign: string | undefined, text: string, matchIndex: number): number | null {
  let multiplier = 1;
  let digits = core;
  if (digits.endsWith('万')) {
    multiplier = 1e4;
    digits = digits.slice(0, -1);
  } else if (digits.endsWith('亿')) {
    multiplier = 1e8;
    digits = digits.slice(0, -1);
  }
  const n = Number(digits.replace(/,/gu, ''));
  if (!Number.isFinite(n)) return null;
  let negative = false;
  if (sign === '-' || sign === '−') {
    const beforeSign = matchIndex > 0 ? text[matchIndex - 1] : '';
    negative = !ASCII_ALNUM_RE.test(beforeSign);
  }
  return (negative ? -n : n) * multiplier;
}

/** 从文本提取带符号、归一化到基准量纲的数值+单位集合。 */
export function extractQuantities(text: string): NormalizedQuantity[] {
  const out: NormalizedQuantity[] = [];
  RANGE_CHAIN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RANGE_CHAIN_RE.exec(text)) !== null) {
    const unitToken = m[6];
    const spec = UNIT_MAP.get(unitToken);
    if (!spec) continue;
    const v1 = parseNumberCore(m[2], m[1], text, m.index);
    if (v1 !== null) {
      // 跳过中文公元年份（如 2012年、2026年），避免误当成 2012 年质保/年限时长
      const isChineseCalendarYear =
        unitToken === '年' && !m[4] && Number.isInteger(v1) && v1 >= 1900 && v1 <= 2099;
      if (!isChineseCalendarYear) {
        out.push({ dimension: spec.dimension, value: v1 * spec.factor, raw: m[0] });
      }
    }
    if (m[4]) {
      // 第二个数若是 -40 ~ -10 形式，保留紧邻的负号；若是 500-600 形式，横杠已被消费为连接符故 m[3] 为空
      const secondSign = m[3];
      const secondNeg = secondSign === '-' || secondSign === '−';
      const v2 = parseNumberCore(m[4], secondNeg ? '-' : undefined, ' ' + m[4], 1);
      if (v2 !== null) {
        out.push({ dimension: spec.dimension, value: v2 * spec.factor, raw: m[0] });
      }
    }
    if (m[5]) {
      const v3 = parseNumberCore(m[5], undefined, ' ' + m[5], 1);
      if (v3 !== null) {
        out.push({ dimension: spec.dimension, value: v3 * spec.factor, raw: m[0] });
      }
    }
  }
  return out;
}

/** 从文本提取裸数值（含负号，供表头带单位单元格或无单位计数回溯使用）。 */
function extractBareSignedNumbers(text: string): number[] {
  const out: number[] = [];
  BARE_SIGNED_NUMBER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_SIGNED_NUMBER_RE.exec(text)) !== null) {
    const val = parseNumberCore(m[2], m[1], text, m.index);
    if (val !== null) out.push(val);
  }
  return out;
}

const HEADER_UNIT_RE = new RegExp(`(?:[(（\\[/]|\\s)(${UNIT_PATTERN})(?:[)）\\]]|\\s|$)`, 'gu');

/** 从表头或行标签中提取括号/斜杠标明的单位，如 "Rated Power (kW)"、"Operating Temp (°C)"。 */
function extractHeaderUnits(label: string): UnitSpec[] {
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

function quantitiesMatch(a: NormalizedQuantity, b: NormalizedQuantity): boolean {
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
]);

const NON_MODEL_EXACT = new Set([
  '20GP', '40GP', '40HQ', '40HC', '20FT', '40FT',
  'R410A', 'R32', 'R290', 'R134A', 'R407C', 'R404A',
  'CO2', 'NO2', 'SO2', 'H2O', 'O2', 'N2', 'B2B', 'B2C', 'C2M', '3D', '4G', '5G',
  'SS304', 'SS316', 'SS316L', 'SUS304', 'SUS316', 'SUS316L', 'AISI304', 'AISI316',
  'Q235', 'Q345', 'AL6061', 'AL6063', 'CR2032', 'IP65', 'IP66', 'IP67', 'IP68', 'IP69', 'IP69K',
]);

const HYPHEN_MODEL_RE = /\b([A-Z]{1,6}\d{0,2}-[A-Z0-9]{2,12}(?:-[A-Z0-9]{1,12})*)\b/gu;
const COMPACT_MODEL_RE = /\b([A-Z]{2,6}\d{2,5}[A-Z0-9]{0,4})\b/gu;

function normalizeModelCode(token: string): string {
  return token.toUpperCase().replace(/[^A-Z0-9]/gu, '');
}

function isLikelyModelCode(raw: string): boolean {
  const upper = raw.toUpperCase();
  const compact = normalizeModelCode(upper);
  if (NON_MODEL_EXACT.has(compact) || NON_MODEL_EXACT.has(upper)) return false;
  if (!/[A-Z]/u.test(upper) || !/\d/u.test(upper)) return false;
  if (/^(?:IP|IK)\d{2}[A-Z]?$/u.test(compact)) return false;
  if (/^(?:AC|DC)\d+[VA]?$/u.test(compact)) return false;
  if (/^(?:ISO|IEC|UL|EN|GB|DIN|ASTM|IATF)\d+$/u.test(compact)) return false;
  if (upper.includes('-')) {
    const prefix = upper.split('-')[0] ?? '';
    if (NON_MODEL_PREFIXES.has(prefix)) return false;
    // 连字符型号至少含 2 个数字，或字母前缀+连字符+数字段
    const afterFirstHyphen = upper.slice(upper.indexOf('-') + 1);
    if (!/\d/u.test(afterFirstHyphen)) return false;
  } else {
    const leadLetters = /^[A-Z]+/u.exec(upper)?.[0] ?? '';
    if (NON_MODEL_PREFIXES.has(leadLetters)) return false;
  }
  return true;
}

/** 提取高置信度产品型号/SKU 标识（排除标准号、防护等级、集装箱、常见材质与电压标识）。 */
export function extractModelCodes(text: string): Set<string> {
  const out = new Set<string>();
  const matchedSpans: Array<[number, number]> = [];

  HYPHEN_MODEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HYPHEN_MODEL_RE.exec(text)) !== null) {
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
    if (isLikelyModelCode(m[1])) {
      out.add(normalizeModelCode(m[1]));
    }
  }
  return out;
}

/** 两个型号键是否兼容：完全相等，或一方为另一方的纯字母后缀变体（VP100 <-> VP100A，但 VP100 != VP1000）。 */
function modelsCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith(b) && /^[A-Z]/u.test(a.slice(b.length))) return true;
  if (b.startsWith(a) && /^[A-Z]/u.test(b.slice(a.length))) return true;
  return false;
}

function anyModelCompatible(target: string, pool: ReadonlySet<string>): boolean {
  for (const item of pool) {
    if (modelsCompatible(target, item)) return true;
  }
  return false;
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = splitMarkdownTableRow(line);
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/u.test(cell));
}

interface MarkdownTableScope {
  readonly orientation: 'transposed' | 'horizontal';
  readonly headers: readonly string[];
  readonly quotedRows: readonly (readonly string[])[];
}

function findMarkdownTableScope(
  fullText: string,
  quoteStartChar: number,
  quoteEndChar: number,
): MarkdownTableScope | null {
  const lines = fullText.split('\n');
  const lineOffsets: Array<{ start: number; end: number; text: string }> = [];
  let offset = 0;
  for (const text of lines) {
    lineOffsets.push({ start: offset, end: offset + text.length, text });
    offset += text.length + 1;
  }

  let firstLineIdx = -1;
  let lastLineIdx = -1;
  for (let i = 0; i < lineOffsets.length; i++) {
    const line = lineOffsets[i];
    if (line.end >= quoteStartChar && line.start < quoteEndChar) {
      if (firstLineIdx < 0) firstLineIdx = i;
      lastLineIdx = i;
    }
  }
  if (firstLineIdx < 0) return null;
  for (let i = firstLineIdx; i <= lastLineIdx; i++) {
    if (!lineOffsets[i].text.includes('|')) return null;
  }

  // 向上找到当前 Markdown 表格的起止行
  let tableStart = firstLineIdx;
  while (tableStart > 0 && lineOffsets[tableStart - 1].text.includes('|')) {
    tableStart--;
  }
  if (tableStart + 1 >= lineOffsets.length || !isMarkdownTableSeparator(lineOffsets[tableStart + 1].text)) {
    return null;
  }
  const headers = splitMarkdownTableRow(lineOffsets[tableStart].text);
  if (headers.length < 2) return null;

  const quotedRows: string[][] = [];
  for (let i = Math.max(firstLineIdx, tableStart + 2); i <= lastLineIdx; i++) {
    quotedRows.push(splitMarkdownTableRow(lineOffsets[i].text));
  }
  if (quotedRows.length === 0) return null;

  const headerModelCols = headers.slice(1).filter((h) => extractModelCodes(h).size > 0);
  const orientation = headerModelCols.length >= 1 ? 'transposed' : 'horizontal';
  return { orientation, headers, quotedRows };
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

function quantitiesFromCellWithHeaderUnits(cellText: string, headerUnits: readonly UnitSpec[]): NormalizedQuantity[] {
  const direct = extractQuantities(cellText);
  if (headerUnits.length === 0) return direct;
  const out = [...direct];
  // 单元格内如 "-40 ~ +85" 或 "5.5" 与表头/行标签单位合成
  const bareNums = extractBareSignedNumbers(cellText);
  for (const val of bareNums) {
    for (const unit of headerUnits) {
      out.push({ dimension: unit.dimension, value: val * unit.factor, raw: `${cellText} (${unit.dimension})` });
    }
  }
  return out;
}

export interface ClaimGroundingInput {
  readonly statement: string;
  readonly quote: string;
  readonly contextText?: string;
  readonly quoteStartChar?: number;
  readonly quoteEndChar?: number;
}

/**
 * 校验模型生成的 statement 与其引用的 verbatim quote（及所在表格/章节上下文）是否一致：
 *  1. 跨型号校验：statement 指定型号时，不能绑定到只含其它型号的引句、表格列或章节标题；
 *  2. 数值/负号/单位量纲校验：statement 中出现的物理量（含负号与单位）必须在引句或对应表格列+表头单位中存在等价值。
 */
export function isClaimGroundedInQuote(input: ClaimGroundingInput): boolean {
  const { statement, quote, contextText, quoteStartChar, quoteEndChar } = input;
  const stmtModels = extractModelCodes(statement);
  const stmtQuantities = extractQuantities(statement);

  const tableScope =
    contextText !== undefined && quoteStartChar !== undefined && quoteEndChar !== undefined
      ? findMarkdownTableScope(contextText, quoteStartChar, quoteEndChar)
      : null;

  let evidenceQuantities: NormalizedQuantity[];
  let evidenceBareNumbers: number[];

  if (tableScope && tableScope.orientation === 'transposed') {
    // 纵向规格表：| Parameter | VP-100 | VP-200 |
    const modelColumns = tableScope.headers.map((h) => extractModelCodes(h));
    let allowedColIndices: number[];

    if (stmtModels.size > 0) {
      const matchedCols: number[] = [];
      for (let col = 1; col < modelColumns.length; col++) {
        if ([...stmtModels].some((sm) => anyModelCompatible(sm, modelColumns[col]))) {
          matchedCols.push(col);
        }
      }
      if (matchedCols.length === 0) {
        // statement 提到的型号不在表头型号列中 -> 跨型号错绑
        return false;
      }
      allowedColIndices = [0, ...matchedCols];
    } else {
      allowedColIndices = tableScope.headers.map((_, idx) => idx);
    }

    evidenceQuantities = [];
    evidenceBareNumbers = [];
    for (const row of tableScope.quotedRows) {
      const rowUnits = extractHeaderUnits(row[0] ?? '');
      for (const colIdx of allowedColIndices) {
        const cell = row[colIdx] ?? '';
        evidenceQuantities.push(...quantitiesFromCellWithHeaderUnits(cell, colIdx === 0 ? [] : rowUnits));
        evidenceBareNumbers.push(...extractBareSignedNumbers(cell));
      }
    }
  } else if (tableScope && tableScope.orientation === 'horizontal') {
    // 横向规格表：| Model | Rated Power (kW) | Ultimate Vacuum (mbar) |
    const rowModels = new Set<string>();
    for (const row of tableScope.quotedRows) {
      for (const cell of row) {
        for (const code of extractModelCodes(cell)) rowModels.add(code);
      }
    }
    if (stmtModels.size > 0 && rowModels.size > 0) {
      for (const sm of stmtModels) {
        if (!anyModelCompatible(sm, rowModels)) return false;
      }
    }
    evidenceQuantities = [];
    evidenceBareNumbers = [];
    for (const row of tableScope.quotedRows) {
      for (let colIdx = 0; colIdx < row.length; colIdx++) {
        const headerUnits = extractHeaderUnits(tableScope.headers[colIdx] ?? '');
        const cell = row[colIdx] ?? '';
        evidenceQuantities.push(...quantitiesFromCellWithHeaderUnits(cell, headerUnits));
        evidenceBareNumbers.push(...extractBareSignedNumbers(cell));
      }
    }
  } else {
    // 非表格正文/列表项
    const quoteModels = extractModelCodes(quote);
    if (stmtModels.size > 0) {
      if (quoteModels.size > 0) {
        for (const sm of stmtModels) {
          if (!anyModelCompatible(sm, quoteModels)) return false;
        }
      } else if (contextText !== undefined && quoteStartChar !== undefined) {
        const heading = findPrecedingHeading(contextText, quoteStartChar);
        if (heading) {
          const headingModels = extractModelCodes(heading);
          if (headingModels.size > 0) {
            for (const sm of stmtModels) {
              if (!anyModelCompatible(sm, headingModels)) return false;
            }
          }
        }
      }
    }
    evidenceQuantities = extractQuantities(quote);
    evidenceBareNumbers = extractBareSignedNumbers(quote);
  }

  if (stmtQuantities.length === 0) return true;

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
