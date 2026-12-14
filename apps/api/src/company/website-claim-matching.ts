/**
 * 卖家官网两段式建档（PR-E2，审查第 11 条）同页事实归一化与相似度匹配。
 *
 * 解决的问题：首屏 deepseek-flash 与终稿 gpt-6.2-sol 对同一网页的同一条事实常出现
 * 措辞差异、数字单位格式差异（400 bar vs 400bar / 1,000 vs 1000 / ISO 9001 vs ISO9001）
 * 以及跨语种改写（flash 沿用原文西/德/英/法/意语，sol 输出中文），仅按全文精确相等
 * 匹配命中率极低（12 家 1,154 条仅命中 17 条 = 1.5%），会在已批准事实旁反复生成近义待审与假冲突。
 *
 * 阈值经已见 12 家（60 页）B1-1 deepseek_flash vs gpt_6_2_sol 实测标定：
 * - 命中率由 1.5%（17/1,154）提升至 45.1%（520/1,154），M1W-001 由 4%–6% 提升至 58.0%；
 * - 60 条分层随机人工抽查误合并率 0/60（0.0%）。
 */

/** 同页同类型直接语句 Dice 相似度阈值。 */
export const SAME_PAGE_CLAIM_STMT_DICE_THRESHOLD = 0.6;
/** 同语种语句 + 同页引句联合得分阈值（需同时满足最低语句相似度）。 */
export const SAME_PAGE_CLAIM_COMBO_THRESHOLD = 0.62;
export const SAME_PAGE_CLAIM_COMBO_MIN_STMT_DICE = 0.38;
/** 跨语种对（如首屏欧语 vs 终稿中文）依赖同页逐字引句对称 Dice 阈值。 */
export const SAME_PAGE_CLAIM_CROSS_LANG_EV_DICE_THRESHOLD = 0.85;
export const SAME_PAGE_CLAIM_CROSS_LANG_MIN_EV_TOKENS = 3;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_STRIP_PREFIX_RE = /^(?:该企业|该公司|企业|公司|本公司|卖方|其)\s*/u;

const UNIT_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bmillimet(?:er|re)s?\b/gu, 'mm'],
  [/\bcentimet(?:er|re)s?\b/gu, 'cm'],
  [/\bmet(?:er|re)s?\b/gu, 'm'],
  [/\bkilowatts?\b/gu, 'kw'],
  [/\bmegawatts?\b/gu, 'mw'],
  [/\bkilograms?\b/gu, 'kg'],
  [/\bgrams?\b/gu, 'g'],
  [/\bhertz\b/gu, 'hz'],
  [/\bkilohertz\b/gu, 'khz'],
  [/\bmegahertz\b/gu, 'mhz'],
  [/\bmegapascals?\b/gu, 'mpa'],
  [/\bkilopascals?\b/gu, 'kpa'],
  [/\bbars?\b/gu, 'bar'],
  [/\bdegrees?\s*celsius\b/gu, 'c'],
  [/°\s*c\b/gu, 'c'],
  [/℃/gu, 'c'],
  [/°\s*f\b/gu, 'f'],
  [/℉/gu, 'f'],
  [/m³\s*\/\s*h/gu, 'm3/h'],
  [/m3\s*\/\s*h/gu, 'm3/h'],
  [/\br\/min\b/gu, 'rpm'],
  [/\brevolutions?\s*per\s*minute\b/gu, 'rpm'],
  [/\bpercent\b/gu, '%'],
  [/\b(?:years?|yrs?)\b/gu, 'yr'],
  [/\bhours?\b/gu, 'h'],
  [/\bminutes?\b/gu, 'min'],
  [/\bseconds?\b/gu, 's'],
];

const MULTILINGUAL_STOPWORDS: ReadonlySet<string> = new Set([
  // EN
  'the', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'and', 'or', 'that', 'this', 'its',
  'their', 'our', 'we', 'they', 'company', 'offers', 'provides', 'supplies', 'produces', 'makes',
  // DE
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'und', 'oder',
  'für', 'mit', 'von', 'auf', 'aus', 'bei', 'im', 'in', 'zu', 'zur', 'zum', 'ist', 'sind', 'wird',
  'bietet', 'stellt', 'verfügt', 'über', 'unternehmen',
  // ES
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'en', 'con', 'por',
  'para', 'y', 'o', 'es', 'son', 'que', 'su', 'sus', 'ofrece', 'cuenta', 'dispone', 'presenta',
  // FR
  'le', 'les', 'du', 'des', 'au', 'aux', 'et', 'ou', 'est', 'sont', 'pour', 'avec', 'dans', 'par',
  'sur', 'qui', 'propose', 'offre', 'dispose',
  // IT
  'il', 'lo', 'gli', 'di', 'da', 'per', 'con', 'su', 'che', 'offre', 'produce', 'fornisce',
]);

const NUMERIC_TOKEN_RE =
  /(?:(?:iso|iec|din|en|asme|astm|iatf|api)\d+(?::\d+)?|\d+(?:\.\d+)?(?:mm|cm|m|kw|mw|kg|g|hz|khz|mhz|mpa|kpa|bar|rpm|m3\/h|nm|arcmin|v|a|w|c|f|%|yr|h|min|s)|\b\d+(?:\.\d+)?\b)/gu;

const QUANTITY_WITH_UNIT_RE = /^(\d+(?:\.\d+)?)(mm|cm|m|kw|mw|kg|g|hz|khz|mhz|mpa|kpa|bar|rpm|m3\/h|nm|arcmin|v|a|w|c|f|%|yr|h|min|s)$/u;

/** 归一化事实表述：大小写、Unicode 兼容形、数字千分位/小数点、标准号、数字单位与标点空白。 */
export function normalizeClaimStatement(raw: string | null | undefined): string {
  let text = String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase();
  // 千分位分隔符归并：1,000 / 10.000 / 1 000 -> 1000 / 10000
  text = text.replace(/(\d)[,.\u00a0](\d{3})(?!\d)/gu, '$1$2');
  // 欧洲小数逗号归并：1,5 mm -> 1.5 mm
  text = text.replace(/(\d),(\d{1,2})(?!\d)/gu, '$1.$2');
  // 标准编号去空格/连字符：ISO 9001:2015 -> iso9001:2015
  text = text.replace(
    /\b(iso|iec|din|en|asme|astm|ul|ce|iatf|as|api|rohs|reach)\s*[-/]?\s*(\d{2,5})/gu,
    '$1$2',
  );
  for (const [pattern, replacement] of UNIT_ALIASES) {
    text = text.replace(pattern, replacement);
  }
  // 数字与单位粘合：400 bar -> 400bar, 50 % -> 50%
  text = text.replace(
    /(\d(?:\.\d+)?)\s*(mm|cm|m|kw|mw|kg|g|hz|khz|mhz|mpa|kpa|bar|rpm|m3\/h|nm|arcmin|v|a|w|c|f|%|yr|h|min|s)\b/gu,
    '$1$2',
  );
  text = text.replace(/(\d(?:\.\d+)?)\s*%/gu, '$1%');
  text = text.replace(/[^\p{L}\p{N}.%/:+-]+/gu, ' ');
  text = text.replace(/\s+/gu, ' ').trim();
  text = text.replace(CJK_STRIP_PREFIX_RE, '');
  return text;
}

export function tokenizeClaimText(normalized: string): Set<string> {
  const tokens = new Set<string>();
  if (!normalized) return tokens;
  for (const part of normalized.split(/\s+/u)) {
    const clean = part.replace(/^[.+-]+|[.+-]+$/gu, '');
    if (!clean) continue;
    if (CJK_RE.test(clean)) {
      const cjkChars = [...clean].filter((ch) => CJK_RE.test(ch));
      if (cjkChars.length === 1) tokens.add(cjkChars[0]);
      for (let i = 0; i < cjkChars.length - 1; i += 1) {
        tokens.add(cjkChars[i] + cjkChars[i + 1]);
      }
      for (const seg of clean.split(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u,
      )) {
        if (seg.length >= 2 && !MULTILINGUAL_STOPWORDS.has(seg)) {
          tokens.add(seg);
        }
      }
    } else {
      if (clean.length === 1 && !/\d/u.test(clean)) continue;
      if (MULTILINGUAL_STOPWORDS.has(clean)) continue;
      tokens.add(clean);
    }
  }
  return tokens;
}

export function extractClaimNumericTokens(normalized: string): Set<string> {
  const matches = normalized.match(NUMERIC_TOKEN_RE);
  return new Set(matches ?? []);
}

export function hasClaimNumericConflict(
  numsA: ReadonlySet<string>,
  numsB: ReadonlySet<string>,
): boolean {
  if (numsA.size === 0 || numsB.size === 0) return false;
  let shared = 0;
  for (const token of numsA) {
    if (numsB.has(token)) shared += 1;
  }
  // 双方都有明确数字/标准号且完全没有交集（如 200bar vs 400bar、1998 vs 2005、ISO9001 vs ISO14001）。
  if (shared === 0) return true;

  // 双方都含标准编号时，必须至少命中同一标准编号。
  const stdA = [...numsA].filter((token) => /^[a-z]+\d/u.test(token));
  const stdB = [...numsB].filter((token) => /^[a-z]+\d/u.test(token));
  if (stdA.length > 0 && stdB.length > 0 && !stdA.some((code) => stdB.includes(code))) {
    return true;
  }

  // 同一物理单位在双方均有数值但数值集合完全不相交（如 5arcmin vs 8arcmin），判为不同规格事实。
  const byUnit = (nums: ReadonlySet<string>): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>();
    for (const token of nums) {
      const match = QUANTITY_WITH_UNIT_RE.exec(token);
      if (!match) continue;
      const [, value, unit] = match;
      let values = map.get(unit);
      if (!values) {
        values = new Set<string>();
        map.set(unit, values);
      }
      values.add(value);
    }
    return map;
  };
  const unitsA = byUnit(numsA);
  const unitsB = byUnit(numsB);
  for (const [unit, valsA] of unitsA) {
    const valsB = unitsB.get(unit);
    if (!valsB) continue;
    let unitOverlap = false;
    for (const v of valsA) {
      if (valsB.has(v)) {
        unitOverlap = true;
        break;
      }
    }
    if (!unitOverlap) return true;
  }

  return false;
}

function diceCoefficient(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const token of a) {
    if (b.has(token)) inter += 1;
  }
  return (2 * inter) / (a.size + b.size);
}

export interface PreparedClaimSignature {
  readonly type: string;
  readonly normalizedStatement: string;
  readonly isCjk: boolean;
  readonly statementTokens: ReadonlySet<string>;
  readonly statementNumbers: ReadonlySet<string>;
  readonly evidenceSignatures: ReadonlyArray<{
    readonly tokens: ReadonlySet<string>;
    readonly numbers: ReadonlySet<string>;
  }>;
}

export function prepareClaimSignature(input: {
  type: string;
  statement: string;
  evidenceSnippets: readonly (string | null | undefined)[];
}): PreparedClaimSignature {
  const normalizedStatement = normalizeClaimStatement(input.statement);
  const evidenceSignatures: Array<{
    tokens: ReadonlySet<string>;
    numbers: ReadonlySet<string>;
  }> = [];
  for (const raw of input.evidenceSnippets) {
    const normalizedEv = normalizeClaimStatement(raw);
    if (!normalizedEv) continue;
    evidenceSignatures.push({
      tokens: tokenizeClaimText(normalizedEv),
      numbers: extractClaimNumericTokens(normalizedEv),
    });
  }
  return {
    type: input.type,
    normalizedStatement,
    isCjk: CJK_RE.test(input.statement),
    statementTokens: tokenizeClaimText(normalizedStatement),
    statementNumbers: extractClaimNumericTokens(normalizedStatement),
    evidenceSignatures,
  };
}

export type SamePageClaimMatchReason =
  | 'exact_normalized'
  | 'statement_similarity'
  | 'same_lang_combined'
  | 'cross_lang_evidence';

export interface SamePageClaimMatchResult {
  readonly score: number;
  readonly reason: SamePageClaimMatchReason;
  readonly statementDice: number;
  readonly evidenceDice: number;
}

/**
 * 判定同页、同类型的两条事实是否为同一事实。
 * 不匹配返回 null；匹配返回相似度分值与命中通道（供 1 对 1 贪心排序）。
 */
export function scoreSamePageClaimMatch(
  existing: PreparedClaimSignature,
  incoming: PreparedClaimSignature,
): SamePageClaimMatchResult | null {
  if (existing.type !== incoming.type) return null;

  let bestEvDice = 0;
  let bestEvPair: {
    existing: { tokens: ReadonlySet<string>; numbers: ReadonlySet<string> };
    incoming: { tokens: ReadonlySet<string>; numbers: ReadonlySet<string> };
  } | null = null;
  for (const evA of existing.evidenceSignatures) {
    for (const evB of incoming.evidenceSignatures) {
      const dice = diceCoefficient(evA.tokens, evB.tokens);
      if (dice > bestEvDice) {
        bestEvDice = dice;
        bestEvPair = { existing: evA, incoming: evB };
      }
    }
  }

  if (
    existing.normalizedStatement.length > 0 &&
    existing.normalizedStatement === incoming.normalizedStatement
  ) {
    return {
      score: 1,
      reason: 'exact_normalized',
      statementDice: 1,
      evidenceDice: bestEvDice,
    };
  }

  if (hasClaimNumericConflict(existing.statementNumbers, incoming.statementNumbers)) {
    return null;
  }

  const stmtDice = diceCoefficient(existing.statementTokens, incoming.statementTokens);
  const crossLang = existing.isCjk !== incoming.isCjk;

  // 通道 1：规范化语句直接相似度达标
  if (stmtDice >= SAME_PAGE_CLAIM_STMT_DICE_THRESHOLD) {
    return {
      score: 0.7 * stmtDice + 0.3 * bestEvDice,
      reason: 'statement_similarity',
      statementDice: stmtDice,
      evidenceDice: bestEvDice,
    };
  }

  // 通道 2：同语种语句 + 同页引句联合达标（要求最低语句相似度，避免同段不同事实误并）
  if (!crossLang && stmtDice >= SAME_PAGE_CLAIM_COMBO_MIN_STMT_DICE) {
    const combined = 0.6 * stmtDice + 0.4 * bestEvDice;
    if (combined >= SAME_PAGE_CLAIM_COMBO_THRESHOLD) {
      return {
        score: combined,
        reason: 'same_lang_combined',
        statementDice: stmtDice,
        evidenceDice: bestEvDice,
      };
    }
  }

  // 通道 3：跨语种对（如首屏欧语 vs 终稿中文），要求同页同类型且对称引句高度重合且无数字冲突
  if (
    crossLang &&
    bestEvPair !== null &&
    bestEvPair.existing.tokens.size >= SAME_PAGE_CLAIM_CROSS_LANG_MIN_EV_TOKENS &&
    bestEvPair.incoming.tokens.size >= SAME_PAGE_CLAIM_CROSS_LANG_MIN_EV_TOKENS &&
    bestEvDice >= SAME_PAGE_CLAIM_CROSS_LANG_EV_DICE_THRESHOLD &&
    !hasClaimNumericConflict(bestEvPair.existing.numbers, bestEvPair.incoming.numbers)
  ) {
    return {
      score: bestEvDice * 0.9,
      reason: 'cross_lang_evidence',
      statementDice: stmtDice,
      evidenceDice: bestEvDice,
    };
  }

  return null;
}
