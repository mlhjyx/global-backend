/**
 * 卖家官网两段式建档（PR-E2，审查第 11 条与 #1437 独立审查第 4 条加固）同页事实归一化与相似度匹配。
 *
 * 设计约束：
 * 1. 严格数字、单位、标准号与型号对称相等：任一侧出现对方没有的数字、带单位数值、标准号/认证码
 *    （含年份版本如 ISO 9001:2008 vs ISO 9001:2015，及 CE/UL 等认证缩写）或字母数字型号
 *    （如 X100 vs X200、XK714 vs XK716、AISI 316L）即判冲突，绝不靠共享单个数字放行。
 * 2. 否定极性校验（排除模型诚实附注「未给出/未指明/未明确」等元表述后）：正反极性不同禁止合并。
 * 3. 同句多事实防误并：
 *    - 同语种下若双方各自独占的不同实词均直接出自同一条引句（典型如同一并列句抽出的两种产品/行业/客户），禁止合并；
 *    - 市场类（market）国家/地区集合不一致禁止合并；
 *    - 跨语种通道与引句主导的联合通道仅在同页该引句与事实一一对应（`evidenceIsOneToOne !== false`）
 *      且单对引句非多目并列子句抽提时才放行。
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

const UNIT_PATTERN =
  'm3\\/h|mm|cm|kw|mw|kg|hz|khz|mhz|mpa|kpa|bar|psi|rpm|nm|arcmin|axis|week|month|day|yr|min|t|g|m|v|a|w|c|f|%|h|s';

const UNIT_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bmillimet(?:er|re)s?\b/gu, 'mm'],
  [/毫米/gu, 'mm'],
  [/\bcentimet(?:er|re)s?\b/gu, 'cm'],
  [/厘米/gu, 'cm'],
  [/\bmet(?:er|re)s?\b/gu, 'm'],
  [/\bkilowatts?\b/gu, 'kw'],
  [/千瓦/gu, 'kw'],
  [/\bmegawatts?\b/gu, 'mw'],
  [/\bkilograms?\b/gu, 'kg'],
  [/公斤|千克/gu, 'kg'],
  [/\bgrams?\b/gu, 'g'],
  [/\b(?:metric\s+)?ton(?:ne)?s?\b/gu, 't'],
  [/吨/gu, 't'],
  [/\bhertz\b/gu, 'hz'],
  [/\bkilohertz\b/gu, 'khz'],
  [/\bmegahertz\b/gu, 'mhz'],
  [/\bmegapascals?\b/gu, 'mpa'],
  [/\bkilopascals?\b/gu, 'kpa'],
  [/\bbars?\b/gu, 'bar'],
  [/\bdegrees?\s*celsius\b/gu, 'c'],
  [/°\s*c\b/gu, 'c'],
  [/℃/gu, 'c'],
  [/\bdegrees?\s*fahrenheit\b/gu, 'f'],
  [/°\s*f\b/gu, 'f'],
  [/℉/gu, 'f'],
  [/m[³3]\s*\/\s*h/gu, 'm3/h'],
  [/\br\/min\b/gu, 'rpm'],
  [/\brevolutions?\s*per\s*minute\b/gu, 'rpm'],
  [/\bpercent\b/gu, '%'],
  [/\bweeks?\b/gu, 'week'],
  [/\bmonths?\b/gu, 'month'],
  [/\bdays?\b/gu, 'day'],
  [/\b(?:years?|yrs?)\b/gu, 'yr'],
  [/\bhours?\b/gu, 'h'],
  [/小时/gu, 'h'],
  [/\bminutes?\b/gu, 'min'],
  [/分钟/gu, 'min'],
  [/\bseconds?\b/gu, 's'],
  [/(\d)\s*[-–]?\s*(?:axes|axis|ejes|achsen|assi)\b/gu, '$1axis'],
  [/(\d)\s*轴/gu, '$1axis'],
];

const MULTILINGUAL_STOPWORDS: ReadonlySet<string> = new Set([
  // EN
  'the', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'and', 'or', 'that', 'this', 'its',
  'their', 'our', 'we', 'they', 'company', 'offers', 'provides', 'supplies', 'produces', 'makes',
  'designs', 'manufactures', 'delivers', 'main', 'product', 'products', 'industry', 'industries',
  // DE
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'und', 'oder',
  'sowie', 'für', 'mit', 'von', 'auf', 'aus', 'bei', 'im', 'in', 'zu', 'zur', 'zum', 'ist', 'sind',
  'wird', 'bietet', 'stellt', 'verfügt', 'über', 'unternehmen',
  // ES
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'en', 'con', 'por',
  'para', 'y', 'o', 'es', 'son', 'que', 'su', 'sus', 'ofrece', 'cuenta', 'dispone', 'presenta',
  'fabrica', 'fabricamos', 'exporta', 'exportamos',
  // FR
  'le', 'les', 'du', 'des', 'au', 'aux', 'et', 'ou', 'est', 'sont', 'pour', 'avec', 'dans', 'par',
  'sur', 'qui', 'propose', 'offre', 'dispose',
  // IT
  'il', 'lo', 'gli', 'di', 'da', 'per', 'con', 'su', 'che', 'offre', 'produce', 'fornisce',
]);

const NUMERIC_STANDARD_RE =
  /\b(?:iso|iec|din|en|asme|astm|iatf|api|aisi|ped|sae|jis|ansi)\d+[a-z]*(?::\d{2,4})?\b/gu;

const UPPER_CERT_ACRONYM_RE =
  /(?<![A-Za-z0-9])(CE|UL|CSA|FDA|GMP|ATEX|ROHS|RoHS|REACH|TUV|TÜV|NSF|NADCAP|BIKAIN|UKCA|CCC|EAC|EHEDG|3-A|3A|HALAL|KOSHER)(?![A-Za-z0-9])/gu;

const QUANTITY_WITH_UNIT_RE = new RegExp(
  `(?<![a-z0-9])(\\d+(?:\\.\\d+)?)(${UNIT_PATTERN})(?![a-z0-9])`,
  'gu',
);

const BARE_NUMBER_RE = /(?<![a-z0-9.])\d+(?:\.\d+)?(?![a-z0-9.])/gu;

// 字母数字型号（排除纯量纲与常见化学/维度缩写）
const MODEL_CODE_RE =
  /(?<![a-z0-9])(?:[a-z]{1,6}-?\d+[a-z0-9-]*|\d+[a-z]{1,4}\d*[a-z0-9-]*)(?![a-z0-9])/gu;

const MODEL_CODE_EXCLUSIONS: ReadonlySet<string> = new Set([
  'm2', 'm3', 'cm2', 'cm3', 'mm2', 'mm3', 'co2', 'h2o', 'o2', 'n2', '2d', '3d', '4d', '5g', '4g',
]);

// 模型诚实声明（不是对事实谓词的否定）
const EPISTEMIC_DISCLAIMER_RE =
  /(?:未给出|未指明|未明确|未标明|未说明|未提及|未提供具体|未在所给文本中|未界定|无具体|没有给出|not specified|unspecified|not stated|not mentioned|no specific|without specifying)[^。；;.]*/giu;

const NON_NEGATION_ZH_WORDS_RE =
  /不仅|不断|不止|不限于|不可或缺|不容|不同|不少于|不超过|不高于|不低于|不小于|不大于/gu;

const NEGATION_LATIN_RE =
  /(?<![a-zäöüßáéíóúñàâçéèêëîïôûùüÿœ])(?:not|never|without|none|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|non-[a-z]+|nicht|kein|keine|keinen|keinem|keiner|keines|ohne|niemals|nunca|sin|jamás|ningún|ninguno|ninguna|aucun|aucune|sans|jamais|non|senza|mai|nessun|nessuno|nessuna)(?![a-zäöüßáéíóúñàâçéèêëîïôûùüÿœ])|(?<![a-z])no(?!\.\s*\d)(?![a-z])|(?<![a-z])(?:ne\s+\S+\s+pas|pas\s+de|n['’])(?![a-z])/iu;

const NEGATION_ZH_RE =
  /(?:不能|不得|不可|不含|不支持|不提供|不需要|不适用|不具备|不会|无需|没有|并非|绝不|不[\u4e00-\u9fff]|无[\u4e00-\u9fff])/u;

// 跨语种多目并列引句特征（用于单对场景下识别「从列表句里只抽其中一项」的子事实）
const LIST_EVIDENCE_RE =
  /(?:,\s*[^,.;:!?]{1,60}\s+(?:and|or|as well as|y|e|o|und|sowie|oder|et|ou|ainsi que)\b|\bsowie\b[^.;:!?]{1,80}\bund\b|\band\b[^.;:!?]{1,60},|、[^。；！？]{1,40}(?:和|与|及|或))/iu;

const COUNTRY_ENTITY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['germany', /(?<![a-z])(?:germany|alemania|deutschland|allemagne|germania)(?![a-z])|德国/iu],
  ['france', /(?<![a-z])(?:france|francia|frankreich)(?![a-z])|法国/iu],
  ['spain', /(?<![a-z])(?:spain|españa|espana|spanien|espagne|spagna)(?![a-z])|西班牙/iu],
  ['italy', /(?<![a-z])(?:italy|italia|italien|italie)(?![a-z])|意大利/iu],
  ['uk', /(?<![a-z])(?:united kingdom|britain|reino unido|royaume-uni|großbritannien|uk)(?![a-z])|英国/iu],
  ['usa', /(?<![a-z])(?:united states|estados unidos|états-unis|usa|u\.s\.a?\.)(?![a-z])|美国/iu],
  ['mexico', /(?<![a-z])(?:mexico|méxico|mexiko|mexique|messico)(?![a-z])|墨西哥/iu],
  ['brazil', /(?<![a-z])(?:brazil|brasil|brasilien|brésil|brasile)(?![a-z])|巴西/iu],
  ['china', /(?<![a-z])(?:china|chine|cina)(?![a-z])|中国/iu],
  ['japan', /(?<![a-z])(?:japan|japón|japon|giappone)(?![a-z])|日本/iu],
  ['india', /(?<![a-z])(?:india|indien|inde)(?![a-z])|印度/iu],
  ['canada', /(?<![a-z])(?:canada|canadá|kanada)(?![a-z])|加拿大/iu],
  ['sweden', /(?<![a-z])(?:sweden|suecia|schweden|suède|svezia)(?![a-z])|瑞典/iu],
  ['switzerland', /(?<![a-z])(?:switzerland|suiza|schweiz|suisse|svizzera)(?![a-z])|瑞士/iu],
  ['netherlands', /(?<![a-z])(?:netherlands|holanda|niederlande|pays-bas|paesi bassi)(?![a-z])|荷兰/iu],
  ['poland', /(?<![a-z])(?:poland|polonia|polen|pologne)(?![a-z])|波兰/iu],
  ['denmark', /(?<![a-z])(?:denmark|dinamarca|dänemark|danemark|danimarca)(?![a-z])|丹麦/iu],
  ['portugal', /(?<![a-z])(?:portugal|portogallo)(?![a-z])|葡萄牙/iu],
  ['austria', /(?<![a-z])(?:austria|österreich|autriche)(?![a-z])|奥地利/iu],
  ['belgium', /(?<![a-z])(?:belgium|bélgica|belgien|belgique|belgio)(?![a-z])|比利时/iu],
  ['korea', /(?<![a-z])(?:south korea|korea|corea|korée)(?![a-z])|韩国/iu],
  ['australia', /(?<![a-z])(?:australia|australien|australie)(?![a-z])|澳大利亚/iu],
];

function setEquals(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/** 归一化事实表述：大小写、Unicode 兼容形、数字千分位/小数点、标准号、数字单位与标点空白。 */
export function normalizeClaimStatement(raw: string | null | undefined): string {
  let text = String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase();
  // 千分位分隔符归并：1,000 / 10.000 / 1 000 -> 1000 / 10000
  text = text.replace(/(\d)[,.\u00a0](\d{3})(?!\d)/gu, '$1$2');
  // 欧洲小数逗号归并：1,5 mm -> 1.5 mm
  text = text.replace(/(\d),(\d{1,2})(?!\d)/gu, '$1.$2');
  // 4 位年份后的中文「年」归一化为纯年份（1998年 -> 1998），与英文 Founded in 1998 对齐
  text = text.replace(/\b(18\d{2}|19\d{2}|20\d{2})\s*年/gu, '$1');
  // 中文周/月/天/年（非 4 位年份）转标准单位
  text = text.replace(/(\d+(?:\.\d+)?)\s*周/gu, '$1week');
  text = text.replace(/(\d+(?:\.\d+)?)\s*(?:个月|月)/gu, '$1month');
  text = text.replace(/(\d+(?:\.\d+)?)\s*天/gu, '$1day');
  text = text.replace(/(\d+(?:\.\d+)?)\s*年/gu, '$1yr');
  // 标准编号去空格/连字符：ISO 9001:2015 -> iso9001:2015，AISI 316L -> aisi316l
  text = text.replace(
    /\b(iso|iec|din|en|asme|astm|ul|ce|iatf|as|api|aisi|ped|sae|jis|ansi|rohs|reach)\s*[-/]?\s*(\d{2,5}[a-z]?(?::\d{2,4})?)/gu,
    '$1$2',
  );
  for (const [pattern, replacement] of UNIT_ALIASES) {
    text = text.replace(pattern, replacement);
  }
  // 数字与单位粘合：400 bar -> 400bar, 50 % -> 50%, 1000 m3/h -> 1000m3/h
  const glueUnitRe = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})(?![a-z0-9])`, 'gu');
  text = text.replace(glueUnitRe, '$1$2');
  text = text.replace(/(\d+(?:\.\d+)?)\s*%/gu, '$1%');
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

export interface ClaimFactEntities {
  readonly standards: ReadonlySet<string>;
  readonly modelCodes: ReadonlySet<string>;
  readonly quantities: ReadonlySet<string>;
}

/**
 * 提取事实中的结构化敏感实体：标准/认证号、字母数字型号、数字与带单位数值。
 * 顺序剥离（标准号 -> 带单位数值 -> 型号 -> 裸数字），避免同一片段重复污染多集合。
 */
export function extractClaimFactEntities(
  normalized: string,
  raw = '',
  claimType = '',
): ClaimFactEntities {
  const standards = new Set<string>();
  const modelCodes = new Set<string>();
  const quantities = new Set<string>();

  if (claimType === 'certification' || raw) {
    const rawNfkc = String(raw ?? '').normalize('NFKC');
    for (const match of rawNfkc.matchAll(UPPER_CERT_ACRONYM_RE)) {
      const code = match[1].toLowerCase().replace(/-/gu, '');
      // 仅对 certification 类或 >=3 字符明确缩写提取，防止普通句中 2 字母拼写误判
      if (claimType === 'certification' || code.length >= 3) {
        standards.add(code);
      }
    }
  }

  let remainder = normalized.replace(NUMERIC_STANDARD_RE, (token) => {
    standards.add(token);
    return ' ';
  });

  remainder = remainder.replace(QUANTITY_WITH_UNIT_RE, (full, val: string, unit: string) => {
    quantities.add(`${val}${unit}`);
    return ' ';
  });

  remainder = remainder.replace(MODEL_CODE_RE, (token) => {
    const compact = token.replace(/-/gu, '');
    if (MODEL_CODE_EXCLUSIONS.has(compact)) return ' ';
    modelCodes.add(compact);
    return ' ';
  });

  for (const match of remainder.matchAll(BARE_NUMBER_RE)) {
    quantities.add(match[0]);
  }

  return { standards, modelCodes, quantities };
}

/** 兼容旧导出的扁平集合视图：汇总标准号、型号、带单位数值与裸数字。 */
export function extractClaimNumericTokens(normalized: string): Set<string> {
  const { standards, modelCodes, quantities } = extractClaimFactEntities(normalized);
  return new Set([...standards, ...modelCodes, ...quantities]);
}

/**
 * 严格数字、单位、标准号与型号冲突判定：
 * 任一侧出现对方没有的数字、带单位数值、标准号或型号即判冲突，杜绝「共享一个数字就放行」。
 */
export function hasClaimNumericConflict(
  numsA: ReadonlySet<string>,
  numsB: ReadonlySet<string>,
): boolean {
  return !setEquals(numsA, numsB);
}

export function hasClaimEntityConflict(
  a: ClaimFactEntities,
  b: ClaimFactEntities,
): boolean {
  return (
    !setEquals(a.standards, b.standards) ||
    !setEquals(a.modelCodes, b.modelCodes) ||
    !setEquals(a.quantities, b.quantities)
  );
}

export function detectClaimNegation(raw: string): boolean {
  const cleaned = String(raw ?? '')
    .normalize('NFKC')
    .replace(EPISTEMIC_DISCLAIMER_RE, ' ')
    .replace(NON_NEGATION_ZH_WORDS_RE, ' ');
  return NEGATION_LATIN_RE.test(cleaned) || NEGATION_ZH_RE.test(cleaned);
}

function extractCountries(raw: string): Set<string> {
  const found = new Set<string>();
  const text = String(raw ?? '').normalize('NFKC');
  for (const [key, pattern] of COUNTRY_ENTITY_PATTERNS) {
    if (pattern.test(text)) found.add(key);
  }
  return found;
}

function diceCoefficient(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const token of a) {
    if (b.has(token)) inter += 1;
  }
  return (2 * inter) / (a.size + b.size);
}

function tokenCoverage(subset: ReadonlySet<string>, superset: ReadonlySet<string>): number {
  if (!superset.size) return 0;
  let covered = 0;
  for (const token of superset) {
    if (subset.has(token)) covered += 1;
  }
  return covered / superset.size;
}

export interface PreparedEvidenceSignature {
  readonly normalized: string;
  readonly raw: string;
  readonly tokens: ReadonlySet<string>;
  readonly entities: ClaimFactEntities;
  readonly isListSentence: boolean;
}

export interface PreparedClaimSignature {
  readonly type: string;
  readonly normalizedStatement: string;
  readonly isCjk: boolean;
  readonly hasNegation: boolean;
  readonly statementTokens: ReadonlySet<string>;
  readonly statementNumbers: ReadonlySet<string>;
  readonly entities: ClaimFactEntities;
  readonly countries: ReadonlySet<string>;
  readonly evidenceSignatures: ReadonlyArray<PreparedEvidenceSignature>;
}

export function prepareClaimSignature(input: {
  type: string;
  statement: string;
  evidenceSnippets: readonly (string | null | undefined)[];
}): PreparedClaimSignature {
  const normalizedStatement = normalizeClaimStatement(input.statement);
  const entities = extractClaimFactEntities(normalizedStatement, input.statement, input.type);
  const evidenceSignatures: PreparedEvidenceSignature[] = [];
  for (const raw of input.evidenceSnippets) {
    const rawStr = String(raw ?? '').trim();
    const normalizedEv = normalizeClaimStatement(rawStr);
    if (!normalizedEv) continue;
    evidenceSignatures.push({
      normalized: normalizedEv,
      raw: rawStr,
      tokens: tokenizeClaimText(normalizedEv),
      entities: extractClaimFactEntities(normalizedEv, rawStr, input.type),
      isListSentence: LIST_EVIDENCE_RE.test(rawStr),
    });
  }
  return {
    type: input.type,
    normalizedStatement,
    isCjk: CJK_RE.test(input.statement),
    hasNegation: detectClaimNegation(input.statement),
    statementTokens: tokenizeClaimText(normalizedStatement),
    statementNumbers: new Set([
      ...entities.standards,
      ...entities.modelCodes,
      ...entities.quantities,
    ]),
    entities,
    countries: input.type === 'market' ? extractCountries(input.statement) : new Set(),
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

export interface SamePageClaimMatchOptions {
  /**
   * 指示双方共享的引句在本页同类型事实中是否严格一一对应（旧侧 1 条、终稿侧 1 条）。
   * 为 false 时，关闭跨语种通道与引句主导的联合通道，防止同一列举句里的不同子事实误并。
   */
  readonly evidenceIsOneToOne?: boolean;
}

/**
 * 判定同页、同类型的两条事实是否为同一事实。
 * 不匹配返回 null；匹配返回相似度分值与命中通道（供 1 对 1 按分数优先贪心排序）。
 */
export function scoreSamePageClaimMatch(
  existing: PreparedClaimSignature,
  incoming: PreparedClaimSignature,
  options?: SamePageClaimMatchOptions,
): SamePageClaimMatchResult | null {
  if (existing.type !== incoming.type) return null;

  let bestEvDice = 0;
  let bestEvPair: {
    existing: PreparedEvidenceSignature;
    incoming: PreparedEvidenceSignature;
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

  // 1) 严格数字/单位/标准号/型号冲突拦截
  if (hasClaimEntityConflict(existing.entities, incoming.entities)) {
    return null;
  }

  // 2) 否定极性冲突拦截（如 require lubrication vs require no lubrication、geeignet vs nicht geeignet）
  if (existing.hasNegation !== incoming.hasNegation) {
    return null;
  }

  // 3) 市场类国家/地区集合不一致拦截（如 Alemania vs 巴西、Germany+France vs Mexico+Brazil）
  if (
    existing.type === 'market' &&
    (existing.countries.size > 0 || incoming.countries.size > 0) &&
    !setEquals(existing.countries, incoming.countries)
  ) {
    return null;
  }

  const stmtDice = diceCoefficient(existing.statementTokens, incoming.statementTokens);
  const crossLang = existing.isCjk !== incoming.isCjk;
  const allowEvidenceDrivenChannels = options?.evidenceIsOneToOne !== false;

  // 4) 同语种同引句互斥项拦截：双方各自独占的不同实词均直接出自同一条引句时，
  //    属于从同一并列/复合句抽出的不同子事实（如 hydraulic presses vs laser cutting machines），绝不合并。
  if (!crossLang && bestEvPair !== null && bestEvDice >= 0.5) {
    const sharedEvTokens = new Set<string>([
      ...bestEvPair.existing.tokens,
      ...bestEvPair.incoming.tokens,
    ]);
    let onlyAInEv = false;
    for (const token of existing.statementTokens) {
      if (!incoming.statementTokens.has(token) && sharedEvTokens.has(token)) {
        onlyAInEv = true;
        break;
      }
    }
    let onlyBInEv = false;
    if (onlyAInEv) {
      for (const token of incoming.statementTokens) {
        if (!existing.statementTokens.has(token) && sharedEvTokens.has(token)) {
          onlyBInEv = true;
          break;
        }
      }
    }
    if (onlyAInEv && onlyBInEv) {
      return null;
    }
  }

  // 通道 1：规范化语句直接相似度达标
  if (stmtDice >= SAME_PAGE_CLAIM_STMT_DICE_THRESHOLD) {
    return {
      score: 0.7 * stmtDice + 0.3 * bestEvDice,
      reason: 'statement_similarity',
      statementDice: stmtDice,
      evidenceDice: bestEvDice,
    };
  }

  // 通道 2：同语种语句 + 同页引句联合达标（要求原句一一对应与最低语句相似度）
  if (
    !crossLang &&
    allowEvidenceDrivenChannels &&
    stmtDice >= SAME_PAGE_CLAIM_COMBO_MIN_STMT_DICE
  ) {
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

  // 通道 3：跨语种对（如首屏欧语 vs 终稿中文），要求原句与事实一一对应、引句高度重合、
  // 无引句数字/实体冲突，且单对场景下不得是「多目并列列表句只覆盖局部子项」。
  if (
    crossLang &&
    allowEvidenceDrivenChannels &&
    bestEvPair !== null &&
    bestEvPair.existing.tokens.size >= SAME_PAGE_CLAIM_CROSS_LANG_MIN_EV_TOKENS &&
    bestEvPair.incoming.tokens.size >= SAME_PAGE_CLAIM_CROSS_LANG_MIN_EV_TOKENS &&
    bestEvDice >= SAME_PAGE_CLAIM_CROSS_LANG_EV_DICE_THRESHOLD &&
    !hasClaimEntityConflict(bestEvPair.existing.entities, bestEvPair.incoming.entities)
  ) {
    const isListEvidence =
      bestEvPair.existing.isListSentence || bestEvPair.incoming.isListSentence;
    if (isListEvidence) {
      const latinSig = existing.isCjk ? incoming : existing;
      const latinEv = existing.isCjk ? bestEvPair.incoming : bestEvPair.existing;
      // 多目列举句（如 "prensas hidráulicas, cizallas y plegadoras"）若欧语陈述仅覆盖原句局部实词，
      // 说明抽取的是列表中某一项子事实，跨语种无法确认另一侧对应同一子项，直接拒绝合并。
      if (tokenCoverage(latinSig.statementTokens, latinEv.tokens) < 0.75) {
        return null;
      }
    }
    return {
      score: bestEvDice * 0.9,
      reason: 'cross_lang_evidence',
      statementDice: stmtDice,
      evidenceDice: bestEvDice,
    };
  }

  return null;
}
