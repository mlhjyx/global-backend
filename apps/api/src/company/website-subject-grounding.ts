import countries from 'world-countries';
import { extractModelCodes } from './claim-evidence-grounding';

/**
 * 生产官网理解的确定性主体与证据语义收紧（主链与无页面重放共用）：
 *  1. 仅有发源地/创立地点不能推断现总部或未写明的具体国家；
 *  2. 仅行业资讯/科普问题标题（无陈述性正文或回答）不能当作制造商明确提供能力或产品；
 *  3. 新闻稿/动态中具名第三方子公司或合作方的产品不能自动归属为本企业产品；
 *     明确由我方制造/发布或主体与当前官网一致的证据一律保留，不整页拒绝新闻/ESG。
 */

export interface WebsiteEvidenceSiteContext {
  sourceUrl?: string | null;
  website?: string | null;
  companyName?: string | null;
  pageText?: string;
}

const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/gu;
const CJK_CHAR = /\p{Script=Han}/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// ============================================================================
// 1. Origin / Founding Place vs Current HQ & Country Grounding
// ============================================================================

const EXTRA_TERRITORY_CODES = new Set(['HK', 'MO', 'TW']);

const COUNTRY_ABBREV_MAP: Readonly<Record<string, string>> = {
  'U.S.A.': 'US',
  'U.S.': 'US',
  USA: 'US',
  US: 'US',
  'U.K.': 'GB',
  UK: 'GB',
  'U.A.E.': 'AE',
  UAE: 'AE',
  'P.R.C.': 'CN',
  PRC: 'CN',
};

const COUNTRY_ABBREV_RE =
  /(?<![\p{Script=Latin}\p{N}])(U\.S\.A\.|U\.S\.|USA|US|U\.K\.|UK|U\.A\.E\.|UAE|P\.R\.C\.|PRC)(?![\p{Script=Latin}\p{N}])/gu;

const EXTRA_COUNTRY_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['britain', 'GB'],
  ['great britain', 'GB'],
  ['england', 'GB'],
  ['scotland', 'GB'],
  ['wales', 'GB'],
  ['holland', 'NL'],
  ['america', 'US'],
  ['korea', 'KR'],
  ['czech republic', 'CZ'],
  ['republic of china', 'TW'],
  ['mainland china', 'CN'],
  ['中华人民共和国', 'CN'],
  ['中国大陆', 'CN'],
  ['中国香港', 'HK'],
  ['香港', 'HK'],
  ['中国台湾', 'TW'],
  ['台湾', 'TW'],
  ['中国澳门', 'MO'],
  ['澳门', 'MO'],
  ['阿联酋', 'AE'],
  ['南韩', 'KR'],
];

const DEMONYM_ENTITY_NOUNS =
  'company|companies|corporation|corp\\.?|enterprise|enterprises|manufacturer|manufacturers|maker|makers|producer|producers|supplier|suppliers|brand|brands|group|firm|firms|business|factory|factories|plant|plants|headquarters?|hq|origin|heritage|roots?|subsidiary|entity|exporter|specialist|leader|pioneer';

interface CountryMatcher {
  latinRe: RegExp;
  latinMap: Map<string, string>;
  cjkRe: RegExp;
  cjkMap: Map<string, string>;
  demonymRe: RegExp;
  demonymMap: Map<string, string>;
}

let cachedCountryMatcher: CountryMatcher | null = null;

function getCountryMatcher(): CountryMatcher {
  if (cachedCountryMatcher) return cachedCountryMatcher;

  const latinMap = new Map<string, string>();
  const cjkMap = new Map<string, string>();
  const demonymMap = new Map<string, string>();

  const addTerm = (raw: string | undefined, code: string) => {
    if (!raw) return;
    const norm = raw.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!norm) return;
    if (CJK_CHAR.test(norm)) {
      if (norm.length >= 2 && !cjkMap.has(norm)) cjkMap.set(norm, code);
      return;
    }
    const lower = norm.toLowerCase();
    // Skip short Latin tokens (< 4 chars) to avoid matching ordinary words.
    if (lower.length >= 4 && !latinMap.has(lower)) latinMap.set(lower, code);
  };

  let zhHans: Intl.DisplayNames | null = null;
  let zhHant: Intl.DisplayNames | null = null;
  try {
    zhHans = new Intl.DisplayNames(['zh-Hans'], { type: 'region' });
    zhHant = new Intl.DisplayNames(['zh-Hant'], { type: 'region' });
  } catch {
    /* fallback to world-countries translations only */
  }

  for (const c of countries) {
    const code = c.cca2;
    if (!code || (!c.independent && !EXTRA_TERRITORY_CODES.has(code))) continue;
    addTerm(c.name?.common, code);
    addTerm(c.name?.official, code);
    if (c.translations) {
      for (const lang of ['zho', 'deu', 'fra', 'ita', 'spa', 'jpn', 'nld', 'por'] as const) {
        addTerm(c.translations[lang]?.common, code);
      }
    }
    if (zhHans) {
      const name = zhHans.of(code);
      if (name && name !== code && !name.endsWith('特别行政区')) addTerm(name, code);
    }
    if (zhHant) {
      const name = zhHant.of(code);
      if (name && name !== code && !name.endsWith('特別行政區')) addTerm(name, code);
    }
    for (const dem of [c.demonyms?.eng?.m, c.demonyms?.eng?.f]) {
      if (!dem) continue;
      const lower = dem.normalize('NFKC').trim().toLowerCase();
      if (lower.length >= 4 && !demonymMap.has(lower)) demonymMap.set(lower, code);
    }
  }

  for (const [alias, code] of EXTRA_COUNTRY_ALIASES) {
    addTerm(alias, code);
  }

  const sortLongest = (keys: Iterable<string>) =>
    [...keys].sort((a, b) => b.length - a.length || a.localeCompare(b));

  const latinTerms = sortLongest(latinMap.keys()).map(escapeRegExp);
  const cjkTerms = sortLongest(cjkMap.keys()).map(escapeRegExp);
  const demonymTerms = sortLongest(demonymMap.keys()).map(escapeRegExp);

  cachedCountryMatcher = {
    latinRe: new RegExp(
      `(?<![\\p{Script=Latin}\\p{N}])(${latinTerms.join('|')})(?![\\p{Script=Latin}\\p{N}])`,
      'giu',
    ),
    latinMap,
    cjkRe: new RegExp(`(${cjkTerms.join('|')})(?![语文])`, 'gu'),
    cjkMap,
    demonymRe: new RegExp(
      `(?<![\\p{Script=Latin}\\p{N}])(${demonymTerms.join('|')})(?:-(?:based|owned|headquartered)|(?:\\s+[\\p{Script=Latin}-]{2,20}){0,2}\\s+(?:${DEMONYM_ENTITY_NOUNS}))(?![\\p{Script=Latin}\\p{N}])`,
      'giu',
    ),
    demonymMap,
  };
  return cachedCountryMatcher;
}

/** Extract ISO-3166 alpha-2 country codes explicitly named in text (excluding language names and common US state collisions). */
export function extractMentionedCountries(raw: string): Set<string> {
  const matcher = getCountryMatcher();
  const text = raw
    .normalize('NFKC')
    .replace(/\bnew\s+mexico\b/giu, ' ')
    .replace(/\b(?:atlanta,\s*georgia|georgia,\s*(?:us|usa|u\.s\.a?\.|ga\b))\b/giu, ' ')
    .replace(/马里(?:兰|亚纳)/gu, ' ');
  const found = new Set<string>();

  for (const m of text.matchAll(COUNTRY_ABBREV_RE)) {
    const code = COUNTRY_ABBREV_MAP[m[1]!];
    if (code) found.add(code);
  }
  for (const m of text.matchAll(matcher.latinRe)) {
    const code = matcher.latinMap.get(m[1]!.toLowerCase());
    if (code) found.add(code);
  }
  for (const m of text.matchAll(matcher.cjkRe)) {
    const code = matcher.cjkMap.get(m[1]!);
    if (code) found.add(code);
  }
  for (const m of text.matchAll(matcher.demonymRe)) {
    const code = matcher.demonymMap.get(m[1]!.toLowerCase());
    if (code) found.add(code);
  }
  return found;
}

const EXPLICIT_HQ_RE =
  /\b(?:(?:current(?:ly)?|global|corporate|group|world|main)\s+)?(?:headquarters?|headquartered|head\s+office|corporate\s+office|main\s+office|registered\s+office|global\s+office|domiciled|hq)\b|(?:现|目前|当前|全球|集团|公司)?(?:总部|总公司)(?:位于|设在|坐落于|处于|在|落户)?|总部(?:位于|设在|坐落于|处于|落户)|注册地(?:位于|设在|在)?|\b(?:quartier\s+generale|hauptsitz|firmensitz|unternehmenssitz|geschäftssitz|sitz\s+der\s+gesellschaft|siège\s+social|siège\s+mondial|sede\s+legale|sede\s+centrale|sede\s+principale|sede\s+central|sede\s+social|oficina\s+central|casa\s+matriz)\b|本社(?:所在地|は|を|が|ビル)?/iu;

const EXPLICIT_CURRENT_BASE_RE =
  /\b(?:currently|now|today)\s+(?:based|located|operating)\s+in\b|\b(?:we\s+are|company\s+is)\s+(?:based|located)\s+in\b|(?:现|目前|当前)(?:位于|设在|坐落于)/iu;

const QUOTE_ORIGIN_RE =
  /(?<![\p{Script=Latin}\p{N}])(?:founded|established|originated|originating|born|started|began|created|formed|roots?|heritage|birthplace|origin(?:s)?|gegründet|gründungsort|ursprung|ursprünglich|fondée?s?|fondat[ao]|fundad[ao]|originaire|nata\s+a|nacida\s+en)(?![\p{Script=Latin}\p{N}])|(?:发源地|发源于|起源地|起源于|创立地|创立于|创始地|创始于|创办于|始创于|始建于|成立于|诞生于|诞生在|起家于|起步于|源自|源于)|創業|発祥|設立/iu;

const STATEMENT_CURRENT_LOCATION_RE =
  /\b(?:currently|now|today)\s+(?:based|located|headquartered)\b|\b(?:based|located)\s+in\b|(?:现|目前|当前)(?:位于|设在|坐落于)|(?:(?:公司|企业|本公司|我司|该企业|品牌)(?:目前|现)?(?:位于|坐落于|设在)|(?:位于|坐落于)[^\s，。；！？]{1,24}的(?:企业|公司|制造商|生产商|厂商|品牌))/iu;

const TECH_ORIGIN_ONLY_RE =
  /(?:(?:核心)?技术|工艺|研发|设计|理念)(?:源自|源于)|\b(?:technology|engineering|design|craftsmanship)\s+(?:originat(?:ed|ing)|derived)\s+from\b|\bderived\s+from\s+[\p{L}\s-]{1,24}(?:technology|engineering|design)\b/iu;

const STATEMENT_COMPANY_IDENTITY_RE =
  /\b(?:company|corporation|enterprise|manufacturer|maker|producer|supplier|brand|firm|group)\b|(?:企业|公司|制造商|生产商|厂商|品牌)/iu;

const REGION_ONLY_RE =
  /\b(?:europe|european|asia|asian|north\s+america|latin\s+america|south\s+america|americas|africa|oceania|middle\s+east|nordic|scandinavia|alpine|apac|emea)\b|欧洲|亚洲|北美|南美|拉美|美洲|非洲|大洋洲|中东|北欧|西欧|东欧|南欧|东南亚|亚太|长三角|珠三角|京津冀/iu;

function extractHqClauseText(quote: string): string {
  const parts: string[] = [];
  const sentences = quote.split(/(?<=[.!?;。！？；])\s+|\n+/u).filter(Boolean);
  for (const sentence of sentences) {
    const hqMatch = EXPLICIT_HQ_RE.exec(sentence) ?? EXPLICIT_CURRENT_BASE_RE.exec(sentence);
    if (!hqMatch) continue;
    // If both founding and HQ live in one sentence, isolate only the HQ half.
    const originMatch = QUOTE_ORIGIN_RE.exec(sentence);
    if (originMatch) {
      if (originMatch.index < hqMatch.index) {
        parts.push(sentence.slice(hqMatch.index));
      } else {
        parts.push(sentence.slice(0, originMatch.index));
      }
    } else {
      parts.push(sentence);
    }
  }
  return parts.join(' ');
}

/**
 * 仅有发源地/创立地点时，不能推断现总部或未在原句中写明的具体国家；
 * 若原句同时写了发源地与现总部，statement 声称的总部国家不得与现总部子句冲突。
 */
export function isOriginOnlyClaimUnsupported(
  claim: { type: string; statement: string },
  quote: string,
): boolean {
  const statement = claim.statement.replace(INVISIBLE, '').trim();
  const cleanQuote = quote.replace(INVISIBLE, '').trim();
  if (!statement || !cleanQuote) return false;

  const stmtHasHq = EXPLICIT_HQ_RE.test(statement);
  const quoteHasHq = EXPLICIT_HQ_RE.test(cleanQuote);
  const quoteHasCurrentBase = EXPLICIT_CURRENT_BASE_RE.test(cleanQuote);
  const quoteHasOrigin = QUOTE_ORIGIN_RE.test(cleanQuote);
  if (!quoteHasOrigin && !stmtHasHq && !(claim.type === 'company_fact' && REGION_ONLY_RE.test(cleanQuote))) return false;
  const stmtCountries = extractMentionedCountries(statement);
  const quoteCountries = extractMentionedCountries(cleanQuote);

  // Rule 1: Quote only provides origin/founding place without explicit current HQ / current base.
  if (quoteHasOrigin && !quoteHasHq && !quoteHasCurrentBase) {
    if (stmtHasHq) return true;
    if (STATEMENT_CURRENT_LOCATION_RE.test(statement)) return true;
    if (stmtCountries.size > 0) {
      for (const code of stmtCountries) {
        if (!quoteCountries.has(code)) return true;
      }
      if (TECH_ORIGIN_ONLY_RE.test(cleanQuote) && STATEMENT_COMPANY_IDENTITY_RE.test(statement)) {
        return true;
      }
    }
  }

  // Rule 2: Statement explicitly claims current HQ -> check against HQ clause or country support.
  if (stmtHasHq) {
    if (quoteHasHq || quoteHasCurrentBase) {
      const hqCountries = extractMentionedCountries(extractHqClauseText(cleanQuote));
      if (hqCountries.size > 0 && stmtCountries.size > 0) {
        for (const code of stmtCountries) {
          if (!hqCountries.has(code)) return true;
        }
      }
      if (quoteCountries.size > 0 && stmtCountries.size > 0) {
        for (const code of stmtCountries) {
          if (!quoteCountries.has(code)) return true;
        }
      }
    } else if (stmtCountries.size > 0) {
      // No HQ/base wording in quote AND claimed HQ country isn't even stated in quote.
      for (const code of stmtCountries) {
        if (!quoteCountries.has(code)) return true;
      }
    }
  }

  // Rule 3: Region/continent-only company_fact cannot be narrowed into an unstated specific country.
  if (
    claim.type === 'company_fact' &&
    REGION_ONLY_RE.test(cleanQuote) &&
    quoteCountries.size === 0 &&
    stmtCountries.size > 0
  ) {
    return true;
  }

  return false;
}

// ============================================================================
// 2. Industry News / Editorial Question Title Guard
// ============================================================================

const LOCATOR_PREFIX_RE = /^\[\d+(?:\.\d+)*(?:#[^\]\s]+)?\]\s+/u;
const MARKDOWN_PREFIX_RE = /^(?:[#>*+\-•·]\s*)+/u;
const MD_LINK_RE = /\[([^\]\n]+)\]\(\s*<?(?:https?:\/\/|\/)[^)\s>]*>?(?:\s+"[^"\n]*")?\s*\)/gu;

const PURE_DATE_LINE_RE =
  /^(?:\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4})$/iu;

const PURE_NEWS_CHROME_LINE_RE =
  /^(?:(?:industry\s+)?(?:news|insights?|blog|articles?|updates?|press(?:\s+releases?)?|knowledge(?:\s+center)?|faqs?|technical\s+articles?|guide|tips)|read\s+more|learn\s+more|view\s+(?:more|details?)|see\s+more|continue\s+reading|行业资讯|行业动态|新闻动态|新闻资讯|新闻中心|技术文章|常见问题|知识库|资讯中心|问答|阅读全文|阅读更多|查看详情|了解更多|点击查看)(?:\s*[>»→.…|·:：-]+)?$/iu;

const LEADING_CHROME_RE =
  /^(?:(?:\[[^\]]{1,24}\]|【[^】]{1,24}】|\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?|(?:industry\s+)?(?:news|insights?|blog|articles?|faqs?|knowledge(?:\s+center)?|guide|tips)|行业资讯|行业动态|新闻动态|新闻资讯|技术文章|常见问题|知识库|问答)\s*(?:[|:：—–\-·•/]\s*|\s+))+/iu;

const TRAILING_CHROME_RE =
  /(?:\s*(?:[|:：—–\-·•]\s*)?(?:read\s+more|learn\s+more|view\s+(?:more|details?)|see\s+more|continue\s+reading|阅读全文|阅读更多|查看详情|了解更多|点击查看|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)(?:\s*[>»→.…]+)?)+$/iu;

const FIRST_PARTY_DECLARATIVE_COLON_RE =
  /(?:\b(?:what|how)\s+we\s+(?:manufacture|produce|make|build|offer|provide|deliver|do|ensure|achieve|test)\s*[:：]\s*\S|(?:我司|本公司|我们)[^：:]{0,12}[:：]\s*\S)/iu;

const QUESTION_OPENER_RE =
  /^(?:(?:how\s+to|(?:how|what|why|which|when|where)\s+(?:is|are|was|were|do|does|did|can|could|should|will|would|has|have|to)|why\s+(?:choose|use|select|switch|upgrade|invest|adopt|consider|need)|wie\s+(?:wählt|findet|funktioniert|kann|lässt|man)|was\s+(?:ist|sind)|warum\s+(?:ist|sind|braucht|setzen)|comment\s+(?:choisir|fonctionne|réduire|optimiser|sélectionner)|qu['’]est[- ]ce\s+que|pourquoi\s+(?:choisir|utiliser)|cómo\s+(?:elegir|seleccionar|funciona|reducir)|qué\s+(?:es|son)|por\s+qué\s+(?:elegir|usar)|come\s+(?:scegliere|funziona|ridurre)|cos['’]è|che\s+cos['’]è|perché\s+(?:scegliere|usare))(?![\p{Script=Latin}\p{N}])|(?:\d+[、.．]\s*)?(?:如何|怎么|怎样|什么是|为什么|为何|哪些|该如何|应当如何|应该怎么|怎样才能))/iu;

const QUESTION_ENDING_RE =
  /(?:[?？]|(?:吗|呢|有哪些|有什么区别|有何区别|怎么选|如何选|(?:如何|怎么|怎样)(?:选型|选择|挑选|选购|保养|维护|安装|使用|判断|区分|提升|降低|解决)|哪家好|哪个好|哪种好|是什么|行不行|靠谱吗|值不值得|要不要|能否实现|怎么办|需要注意什么|要注意什么|有(?:什么|哪些)(?:优势|特点|区别|应用|作用|分类|类型|原因|好处|问题|故障)|とは|選び方|ですか|でしょうか))$/u;

function cleanQuoteLine(rawLine: string): string {
  let line = rawLine
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .trim()
    .replace(LOCATOR_PREFIX_RE, '')
    .replace(MARKDOWN_PREFIX_RE, '')
    .replace(MD_LINK_RE, '$1')
    .replace(/^\*\*|\*\*$/gu, '')
    .replace(/^__|__$/gu, '')
    .trim();
  if (!line || PURE_DATE_LINE_RE.test(line) || PURE_NEWS_CHROME_LINE_RE.test(line)) return '';
  line = line.replace(LEADING_CHROME_RE, '').replace(TRAILING_CHROME_RE, '').trim();
  if (!line || PURE_DATE_LINE_RE.test(line) || PURE_NEWS_CHROME_LINE_RE.test(line)) return '';
  return line;
}

function isQuestionUnit(unit: string): boolean {
  const text = unit.trim();
  if (!text) return false;
  if (/[?？]$/u.test(text) || /^¿/u.test(text)) return true;
  if (text.length > 160 || /[.。!！]$/u.test(text)) return false;
  if (FIRST_PARTY_DECLARATIVE_COLON_RE.test(text)) return false;
  return QUESTION_OPENER_RE.test(text) || QUESTION_ENDING_RE.test(text);
}

/**
 * 仅当整段引文去除日期/栏目/阅读全文等外壳后，只剩一个或多个问题标题、没有任何陈述性正文或回答时返回 true。
 * 带陈述性回答的 FAQ、带明确制造或产品发布正文的 News/ESG 段落一律返回 false。
 */
export function isIndustryQuestionTitleOnly(quote: string): boolean {
  const lines = quote
    .split(/\r?\n/u)
    .map(cleanQuoteLine)
    .filter(Boolean);
  if (lines.length === 0) return false;

  const units: string[] = [];
  for (const line of lines) {
    const parts = line
      .split(/(?<=[?？!！。])\s*|(?<!\b[A-Z]\.)(?<=\.)\s+(?=[¿¡A-Z\p{Script=Han}])/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !PURE_NEWS_CHROME_LINE_RE.test(part));
    units.push(...parts);
  }
  return units.length > 0 && units.every(isQuestionUnit);
}

// ============================================================================
// 3. Named Third-Party Subsidiary / Partner Product Attribution Guard
// ============================================================================

const SITE_GENERIC_TOKENS = new Set([
  'www', 'http', 'https', 'com', 'net', 'org', 'cn', 'de', 'fr', 'it', 'es', 'uk', 'co', 'io', 'ai',
  'eu', 'jp', 'kr', 'us', 'ch', 'sg', 'nl', 'se', 'at', 'be', 'pl', 'cz', 'example', 'biz', 'info',
  'inc', 'ltd', 'llc', 'gmbh', 'ag', 'sa', 'sas', 'sarl', 'srl', 'sl', 'bv', 'nv', 'ab', 'as', 'oy',
  'plc', 'corp', 'corporation', 'company', 'group', 'holding', 'holdings', 'industrial', 'industry',
  'industries', 'tech', 'technology', 'technologies', 'manufacturing', 'systems', 'solutions',
  'global', 'international', 'china', 'europe', 'asia', 'news', 'newsroom', 'press', 'media',
  'blog', 'about', 'home', 'official', 'site', 'web', 'online', 'shop', 'store', 'products',
  'services', 'engineering', 'new', 'the', 'and', 'for', 'of', 'with',
  '公司', '有限公司', '股份有限公司', '有限责任公司', '集团', '控股', '科技', '科技有限公司',
  '工业', '制造', '技术', '国际', '中国', '全球', '官方', '官网', '首页', '新闻', '新闻中心',
  '资讯', '关于', '产品', '服务', '实业', '贸易', '工程', '系统',
]);

const LATIN_LEGAL_SUFFIX_RE =
  /(?:,?\s+(?:co\.?,?\s*ltd\.?|ltd\.?|inc\.?|llc|l\.l\.c\.|corp\.?|corporation|gmbh|ag|s\.a\.s\.|sas|s\.r\.l\.|srl|s\.l\.|sl|b\.v\.|bv|n\.v\.|nv|a\.s\.|as|ab|oy|plc|holdings?|group|company|co\.?))+$/iu;

const ZH_LEGAL_SUFFIX_RE =
  /(?:股份有限公司|有限责任公司|集团有限公司|科技有限公司|有限公司|集团|控股|股份|公司)$/u;

function extractDistinctiveEntityTokens(raw: string): Set<string> {
  const out = new Set<string>();
  const cleaned = raw.normalize('NFKC').trim();
  if (!cleaned) return out;

  const latinWithoutLegal = cleaned.replace(LATIN_LEGAL_SUFFIX_RE, '').trim();
  const latinWords = (latinWithoutLegal.toLowerCase().match(/[a-z][a-z0-9]{2,}/gu) ?? []).filter(
    (w) => !SITE_GENERIC_TOKENS.has(w),
  );
  for (const w of latinWords) out.add(w);
  const latinJoined = latinWords.join('');
  if (latinJoined.length >= 4 && !SITE_GENERIC_TOKENS.has(latinJoined)) out.add(latinJoined);

  for (const zhChunk of cleaned.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const stripped = zhChunk.replace(ZH_LEGAL_SUFFIX_RE, '');
    const core = stripped.length >= 2 ? stripped : zhChunk;
    if (core.length >= 2 && !SITE_GENERIC_TOKENS.has(core)) out.add(core);
  }
  return out;
}

function addHostTokens(rawUrl: string | null | undefined, out: Set<string>): void {
  if (!rawUrl) return;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./u, '');
    const labels = host.split('.').filter(Boolean);
    // Drop TLD(s) such as .com / .co.uk / .com.cn / .example
    const stemParts =
      labels.length >= 3 && /^(?:co|com|org|net|gov|edu)$/u.test(labels[labels.length - 2]!)
        ? labels.slice(0, -2)
        : labels.length >= 2
          ? labels.slice(0, -1)
          : labels;
    const stem = stemParts.join('-');
    const parts = stem.split(/[^a-z0-9]+/u).filter((p) => p.length >= 3 && !SITE_GENERIC_TOKENS.has(p));
    for (const p of parts) out.add(p);
    const joined = stem.replace(/[^a-z0-9]+/gu, '');
    if (joined.length >= 4 && !SITE_GENERIC_TOKENS.has(joined)) out.add(joined);
  } catch {
    /* ignore invalid URL */
  }
}

const ARTICLE_HEADLINE_HINT_RE =
  /\b(?:launch(?:es|ed)?|unveil(?:s|ed)?|releas(?:es|ed)?|announc(?:es|ed)?|introduc(?:es|ed)?|partner(?:s|ed)?|report|newsroom|press\s+releases?|insights?|industry\s+news|esg)\b|[?？]|发布|推出|宣布|新闻|资讯|动态|报告/iu;

const NEWS_LIKE_PATH_RE =
  /(?:^|\/)(?:news(?:room)?|press|media|blogs?|articles?|insights?|esg|sustainability|actualit[eé]s?|aktuelles|notizie|noticias|新闻|资讯)(?:\/|$)/iu;

function isNewsLikeUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return NEWS_LIKE_PATH_RE.test(decodeURIComponent(new URL(rawUrl).pathname));
  } catch {
    return false;
  }
}

function extractSiteSubjectTokens(context?: WebsiteEvidenceSiteContext): Set<string> {
  const out = new Set<string>();
  if (!context) return out;
  addHostTokens(context.sourceUrl, out);
  addHostTokens(context.website, out);
  if (context.companyName) {
    for (const t of extractDistinctiveEntityTokens(context.companyName)) out.add(t);
  }
  if (context.pageText) {
    const srcMatch = /^Source:\s+(https?:\/\/\S+)/imu.exec(context.pageText);
    if (srcMatch) addHostTokens(srcMatch[1], out);

    const copyrightMatch =
      /(?:©|copyright(?:\s+\(c\))?)\s*(?:19|20)\d{2}(?:\s*[-–]\s*(?:19|20)\d{2})?\s+([^.\n|]{2,60})/iu.exec(
        context.pageText,
      );
    if (copyrightMatch) {
      const holder = copyrightMatch[1]!.replace(/\ball\s+rights\s+reserved\b.*$/iu, '').trim();
      for (const t of extractDistinctiveEntityTokens(holder)) out.add(t);
    }

    const skipH1 = isNewsLikeUrl(context.sourceUrl) || (srcMatch ? isNewsLikeUrl(srcMatch[1]) : false);
    if (!skipH1) {
      const h1Match = /^#\s+([^\n]{2,60})$/mu.exec(context.pageText);
      if (h1Match && !ARTICLE_HEADLINE_HINT_RE.test(h1Match[1]!)) {
        for (const t of extractDistinctiveEntityTokens(h1Match[1]!)) out.add(t);
      }
    }
  }
  return out;
}

function entityMatchesSiteSubject(entityName: string, siteTokens: ReadonlySet<string>): boolean {
  if (siteTokens.size === 0) return false;
  const entityTokens = extractDistinctiveEntityTokens(entityName);
  for (const et of entityTokens) {
    if (siteTokens.has(et)) return true;
    if (et.length >= 4 && !CJK_CHAR.test(et)) {
      for (const st of siteTokens) {
        if (st.length >= 4 && !CJK_CHAR.test(st) && (st.includes(et) || et.includes(st))) {
          return true;
        }
      }
    }
  }
  return false;
}

const LATIN_ENTITY_CONNECTORS = new Set(['&', 'and', 'of', 'de', 'di', 'der', 'von', 'du', 'la']);
const LATIN_NON_ENTITY_START = new Set([
  'The', 'This', 'That', 'These', 'Those', 'We', 'Our', 'In', 'On', 'At', 'By', 'For', 'To',
  'From', 'With', 'As', 'After', 'Before', 'During', 'Today', 'Yesterday', 'Recently', 'However',
  'News', 'Press', 'Release', 'Update', 'Partner', 'Customer', 'Client', 'Supplier', 'Subsidiary',
]);

function scanLatinEntityForward(text: string, startIndex: number): { name: string; start: number; end: number } | null {
  const slice = text.slice(startIndex);
  const lead = /^[\s,:：-]+/u.exec(slice)?.[0] ?? '';
  let cursor = startIndex + lead.length;
  const tokens: string[] = [];
  let entityStart = cursor;

  while (cursor < text.length && tokens.length < 7) {
    const rest = text.slice(cursor);
    const legalAfterComma = /^,\s*(Co\.?,?\s*Ltd\.?|Ltd\.?|Inc\.?|LLC|L\.L\.C\.|Corp\.?|GmbH|AG|S\.A\.S\.|S\.r\.l\.|S\.L\.|PLC)\b/u.exec(rest);
    if (tokens.length > 0 && legalAfterComma) {
      tokens.push(legalAfterComma[0]);
      cursor += legalAfterComma[0].length;
      break;
    }
    const wordMatch = /^([A-Z][\p{Script=Latin}\d&.-]*|&)/u.exec(rest);
    if (wordMatch) {
      const tok = wordMatch[1]!;
      if (tokens.length === 0 && LATIN_NON_ENTITY_START.has(tok)) return null;
      if (tokens.length === 0) entityStart = cursor;
      tokens.push(tok);
      cursor += tok.length;
      const space = /^[ \t]+/u.exec(text.slice(cursor))?.[0];
      if (!space) break;
      // Look ahead to see if a connector + capitalized word follows.
      const afterSpace = text.slice(cursor + space.length);
      const connMatch = /^([a-z]+)[ \t]+(?=[A-Z])/u.exec(afterSpace);
      if (connMatch && LATIN_ENTITY_CONNECTORS.has(connMatch[1]!)) {
        tokens.push(connMatch[1]!);
        cursor += space.length + connMatch[1]!.length;
        const nextSpace = /^[ \t]+/u.exec(text.slice(cursor))?.[0] ?? '';
        cursor += nextSpace.length;
        continue;
      }
      if (/^[A-Z&]/u.test(afterSpace)) {
        cursor += space.length;
        continue;
      }
      break;
    }
    break;
  }

  if (tokens.length === 0) return null;
  const rawName = text
    .slice(entityStart, cursor)
    .replace(/(?:'s|’s)$/u, '')
    .replace(/[,;:]+$/u, '')
    .trim();
  if (rawName.length < 2) return null;
  return { name: rawName, start: entityStart, end: entityStart + rawName.length };
}

function scanLatinEntityBackward(text: string, endIndex: number): { name: string; start: number; end: number } | null {
  const prefix = text.slice(Math.max(0, endIndex - 120), endIndex);
  const trimmed = prefix
    .replace(/(?:['’]s|s['’])?\s*$/u, '')
    .replace(/(?:,|\()?\s*(?:a|an|the|eine?|une?|una)\s*$/iu, '')
    .replace(/[,(\s]+$/u, '');
  const m =
    /((?:[A-Z][\p{Script=Latin}\d&.-]*(?:(?:[ \t]+(?:(?:&|and|of|de|di|der|von)\s+)?[A-Z][\p{Script=Latin}\d&.-]*)|(?:,\s*(?:Co\.?,?\s*Ltd\.?|Ltd\.?|Inc\.?|LLC|Corp\.?|GmbH|AG|S\.A\.S\.|S\.r\.l\.|S\.L\.))){0,5}))$/u.exec(
      trimmed,
    );
  if (!m) return null;
  const candidate = m[1]!.trim();
  const firstWord = candidate.split(/\s+/u)[0] ?? '';
  if (LATIN_NON_ENTITY_START.has(firstWord)) {
    const rest = candidate.slice(firstWord.length).trim();
    if (!rest || !/^[A-Z]/u.test(rest)) return null;
    const start = endIndex - (prefix.length - (trimmed.length - rest.length));
    return { name: rest, start, end: start + rest.length };
  }
  const start = endIndex - (prefix.length - (trimmed.length - candidate.length));
  return { name: candidate, start, end: start + candidate.length };
}

const ZH_ENTITY_STOP_RE =
  /(?:正式|近日|日前|全新|联合|率先|共同|一起|发布|推出|宣布|研发|研制|生产|制造|打造|提供|供应|交付|亮相|上市|展出|展示|部署|搭载|采用|使用|达成|签署|签订|建立|开展|合作|携手|旗下|全资|控股|参股|关联|下属|子公司|作为|成为|进行|完成|实现|获得|通过|遍布|关系|网络|体系|认证|标准|模式|方案|的|在|于|将|已|为|向|与|同|和|及|被|由|并|其|该)/u;

function scanZhEntityForward(text: string, startIndex: number): { name: string; start: number; end: number } | null {
  const rest = text.slice(startIndex);
  const lead = /^[\s:：]+/u.exec(rest)?.[0] ?? '';
  const body = rest.slice(lead.length);
  const chunkMatch = /^([\p{Script=Han}A-Za-z0-9·-]{2,28})/u.exec(body);
  if (!chunkMatch) return null;
  let candidate = chunkMatch[1]!;
  // Keep company legal suffix intact while stopping at verbs/particles.
  const stopMatch = ZH_ENTITY_STOP_RE.exec(candidate);
  if (stopMatch) {
    candidate = candidate.slice(0, stopMatch.index);
  }
  candidate = candidate.trim();
  if (candidate.length < 2 || /^(?:我司|本公司|本企业|本集团|我们|公司|企业|客户|合作伙伴|合作方|第三方)$/u.test(candidate)) {
    return null;
  }
  const start = startIndex + lead.length;
  return { name: candidate, start, end: start + candidate.length };
}

function scanZhEntityBackward(text: string, endIndex: number): { name: string; start: number; end: number } | null {
  const prefix = text.slice(Math.max(0, endIndex - 48), endIndex).replace(/[（(\s的]+$/u, '');
  const segMatch = /([\p{Script=Han}A-Za-z0-9·-]{2,24})$/u.exec(prefix);
  if (!segMatch) return null;
  let candidate = segMatch[1]!;
  // Strip any leading role/clause words before the Chinese entity name.
  const boundaryRe =
    /^.*?(?:合作方|合作伙伴|战略合作伙伴|客户|供应商|第三方|外部|新闻稿|近日|日前|据报道|据悉|宣布|与|同|携手|向|为|在|由|，|。|；|：|:)/u;
  const b = boundaryRe.exec(candidate);
  if (b) candidate = candidate.slice(b[0].length);
  candidate = candidate.trim();
  if (candidate.length < 2 || /^(?:我司|本公司|本企业|本集团|我们|公司|企业)$/u.test(candidate)) {
    return null;
  }
  const start = endIndex - (text.slice(Math.max(0, endIndex - 48), endIndex).length - prefix.length) - candidate.length;
  return { name: candidate, start, end: start + candidate.length };
}

interface ThirdPartyActor {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly kind: 'partner' | 'third_party_subsidiary' | 'counterparty';
  readonly index: number;
}

function buildActorAliases(name: string): string[] {
  const aliases = new Set<string>();
  const trimmed = name.trim();
  if (trimmed.length >= 2) aliases.add(trimmed);
  const withoutLatinLegal = trimmed.replace(LATIN_LEGAL_SUFFIX_RE, '').trim();
  if (withoutLatinLegal.length >= 3) aliases.add(withoutLatinLegal);
  const firstToken = withoutLatinLegal.split(/\s+/u)[0] ?? '';
  if (firstToken.length >= 4 && !SITE_GENERIC_TOKENS.has(firstToken.toLowerCase())) {
    aliases.add(firstToken);
  }
  const withoutZhLegal = trimmed.replace(ZH_LEGAL_SUFFIX_RE, '').trim();
  if (withoutZhLegal.length >= 2 && !SITE_GENERIC_TOKENS.has(withoutZhLegal)) {
    aliases.add(withoutZhLegal);
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}

const LATIN_ROLE_RE =
  /\b(?:(?:strategic|technology|tech|manufacturing|industrial|global|regional|local|channel|distribution|sales|business|commercial|ecosystem|solution|integration|oem|odm|joint[- ]venture|jv|alliance|innovation|research|supply[- ]chain|cooperation|key|major|enterprise|automotive|end|upstream|component|equipment|material|authorized|official|exclusive)\s+){0,2}(?:partners?(?:\s+(?:company|firm|manufacturer|group|brand))?|collaborators?|collaborating\s+(?:company|partner|manufacturer|firm)|co-?developers?|alliance\s+members?|third[- ]party(?:\s+(?:manufacturer|supplier|vendor|provider|company|brand|partner|subsidiary))?|customers?(?:\s+company)?|clients?(?:\s+company)?|suppliers?|vendors?|subcontractors?|distributors?|dealers?|resellers?|integrators?|competitors?|rivals?|kooperationspartner|partnerunternehmen|partenaires?|socios?|kunden?|lieferanten?|fournisseurs?|proveedores?|fornitori)\b/giu;

const LATIN_SELF_ROLE_GUARD_RE =
  /(?:\b(?:we|our\s+company|us)\s+(?:are|is|remain|serve\s+as|act\s+as|become)\s+(?:a|an|the|your|their)?\s*[\p{L}\s-]{0,24}|\bas\s+(?:a|an|the|your)\s+[\p{L}\s-]{0,24})$/iu;

const ZH_ROLE_RE =
  /(?:战略|核心|全球|区域|行业|生态|技术|研发|制造|渠道|商业|长期|深度|项目|重要|上游|终端|授权)?(?:合作伙伴|合作方|合作企业|合作厂商|合作公司|客户企业|客户公司|终端客户|客户|供应商|代理商|经销商|分销商|系统集成商|集成商|第三方(?:子公司|企业|公司|厂商|品牌|供应商|合作方)?|外部(?:合作方|企业|厂商|公司|子公司)|友商|竞争对手|合资方)/gu;

const ZH_SELF_ROLE_GUARD_RE =
  /(?:成为|作为|致力于成为|做|当)(?:客户|您|全球|行业)?[^，。！？；]{0,12}$/u;

const EN_FIRST_PARTY_COUNTERPARTY_RE =
  /\b(?:we|our\s+(?:company|team|group))\b[^.!?;]{0,80}\b(?:partnered|collaborated|cooperated|teamed\s+up|joined\s+forces|worked|signed\s+(?:an?\s+)?(?:agreement|mou|deal|contract|partnership))\s+with\s+(?:(?:our|the|a)\s+)?(?:(?:strategic|technology|local|global)\s+)?(?:(?:partner|client|customer|supplier|subsidiary)\s+)?/giu;

const ZH_FIRST_PARTY_COUNTERPARTY_RE =
  /(?:我司|本公司|本企业|我们)[^，。！？；]{0,18}(?:与|同|携手)(?:(?:战略|长期)?(?:合作伙伴|合作方|客户))?/gu;

const EN_SUBSIDIARY_RE =
  /\b(?:(?:wholly[- ]owned|majority[- ]owned|indirect|operating|regional|overseas|foreign|local|affiliated)\s+)?subsidiar(?:y|ies)\b|\b(?:tochtergesellschaft(?:en)?|tochterunternehmen|konzerntochter|filiales?|controllata|subsidiaria)\b/giu;

const EN_OWN_SUBSIDIARY_PREFIX_RE =
  /\b(?:our|my)\s+(?:(?:wholly[- ]owned|majority[- ]owned|indirect|operating|regional|overseas|foreign|local|affiliated|group['’]s)\s+){0,3}$/iu;

const ZH_SUBSIDIARY_RE = /(?:旗下|下属)?(?:全资|控股|参股|关联|海外|境外)?子公司/gu;
const ZH_OWN_SUBSIDIARY_PREFIX_RE = /(?:我司|本公司|本企业|本集团|我们)(?:的)?(?:旗下|下属)?$/u;

const THIRD_PARTY_PRECEDING_ROLE_RE =
  /(?:\b(?:partner|customer|client|supplier|third[- ]party|collaborator)\b|合作(?:伙伴|方|企业)|客户|供应商|第三方|外部)[^.!?;。！？；]{0,40}$/iu;

function extractThirdPartyActors(
  quote: string,
  siteTokens: ReadonlySet<string>,
): ThirdPartyActor[] {
  const actors: ThirdPartyActor[] = [];
  const seen = new Set<string>();
  const pushActor = (name: string, kind: ThirdPartyActor['kind'], index: number) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    actors.push({ name, aliases: buildActorAliases(name), kind, index });
  };

  // 1a. Latin role + named entity
  for (const m of quote.matchAll(LATIN_ROLE_RE)) {
    const before = quote.slice(Math.max(0, m.index! - 45), m.index!);
    if (LATIN_SELF_ROLE_GUARD_RE.test(before)) continue;
    const afterPos = m.index! + m[0].length;
    const fwd = scanLatinEntityForward(quote, afterPos);
    if (fwd) pushActor(fwd.name, 'partner', fwd.start);
    // Appositive: "Acme Robotics, our strategic partner,"
    if (/,\s*(?:a|an|our|the)\s*$/iu.test(before) || /\(\s*(?:a|an|our|the)?\s*$/iu.test(before)) {
      const back = scanLatinEntityBackward(quote, m.index!);
      if (back) pushActor(back.name, 'partner', back.start);
    }
  }

  // 1b. Chinese role + named entity
  for (const m of quote.matchAll(ZH_ROLE_RE)) {
    const before = quote.slice(Math.max(0, m.index! - 24), m.index!);
    if (ZH_SELF_ROLE_GUARD_RE.test(before)) continue;
    const fwd = scanZhEntityForward(quote, m.index! + m[0].length);
    if (fwd) pushActor(fwd.name, 'partner', fwd.start);
    if (/[（(]\s*(?:我司|本公司)?(?:的)?$/u.test(before)) {
      const back = scanZhEntityBackward(quote, m.index!);
      if (back) pushActor(back.name, 'partner', back.start);
    }
  }

  // 2a. English first-party + cooperation preposition + counterparty
  for (const m of quote.matchAll(EN_FIRST_PARTY_COUNTERPARTY_RE)) {
    const fwd = scanLatinEntityForward(quote, m.index! + m[0].length);
    if (fwd) pushActor(fwd.name, 'counterparty', fwd.start);
  }

  // 2b. Chinese first-party + 与/同/携手 + counterparty
  for (const m of quote.matchAll(ZH_FIRST_PARTY_COUNTERPARTY_RE)) {
    const fwd = scanZhEntityForward(quote, m.index! + m[0].length);
    if (fwd) pushActor(fwd.name, 'counterparty', fwd.start);
  }

  const pushSubsidiaryIfExternal = (
    sub: { name: string; start: number },
    parent: { name: string; start: number } | null,
    forcedThirdParty: boolean,
  ) => {
    const matchesOwnSite =
      !forcedThirdParty &&
      (entityMatchesSiteSubject(sub.name, siteTokens) ||
        (parent ? entityMatchesSiteSubject(parent.name, siteTokens) : false));
    if (matchesOwnSite) return;
    pushActor(sub.name, 'third_party_subsidiary', sub.start);
    if (parent) pushActor(parent.name, 'third_party_subsidiary', parent.start);
  };

  // 3a. English/EU named subsidiary of named parent
  for (const m of quote.matchAll(EN_SUBSIDIARY_RE)) {
    const before = quote.slice(Math.max(0, m.index! - 60), m.index!);
    if (EN_OWN_SUBSIDIARY_PREFIX_RE.test(before)) continue;
    const afterPos = m.index! + m[0].length;
    const after = quote.slice(afterPos);
    const forcedThirdParty = THIRD_PARTY_PRECEDING_ROLE_RE.test(before);

    // Form A: "<Sub>, a subsidiary of <Parent>" or "<Sub> (subsidiary of <Parent>)"
    const ofMatch = /^\s+(?:of|der|des|von|de|du|di|della)\s+(?:(?:the|la|le|el)\s+)?(?:group\s+|groupe\s+)?/iu.exec(after);
    if (ofMatch) {
      const parent = scanLatinEntityForward(quote, afterPos + ofMatch[0].length);
      const sub = scanLatinEntityBackward(quote, m.index!);
      if (parent && sub) {
        pushSubsidiaryIfExternal(sub, parent, forcedThirdParty);
        continue;
      }
    }

    // Form B: "<Parent>'s subsidiary[,] <Sub>" / "<Parent> subsidiary <Sub>" / "Subsidiary <Sub> of <Parent>"
    const subFwd = scanLatinEntityForward(quote, afterPos);
    const parentBack = scanLatinEntityBackward(quote, m.index!);
    if (subFwd && parentBack) {
      pushSubsidiaryIfExternal(subFwd, parentBack, forcedThirdParty);
      continue;
    }

    if (subFwd) {
      const ofAfterSub = /^\s+(?:of|der|des|von|de|du|di|della)\s+(?:(?:the|la|le|el)\s+)?/iu.exec(
        quote.slice(subFwd.end),
      );
      if (ofAfterSub) {
        const parentAfter = scanLatinEntityForward(quote, subFwd.end + ofAfterSub[0].length);
        if (parentAfter) pushSubsidiaryIfExternal(subFwd, parentAfter, forcedThirdParty);
      }
    }
  }

  // 3b. Chinese named subsidiary of named parent
  for (const m of quote.matchAll(ZH_SUBSIDIARY_RE)) {
    const before = quote.slice(Math.max(0, m.index! - 40), m.index!);
    if (ZH_OWN_SUBSIDIARY_PREFIX_RE.test(before)) continue;
    const forcedThirdParty = THIRD_PARTY_PRECEDING_ROLE_RE.test(before);
    const parentBack = scanZhEntityBackward(quote, m.index!);
    const subFwd = scanZhEntityForward(quote, m.index! + m[0].length);

    // Form A: "<Parent>旗下/全资子公司<Sub>"
    if (subFwd && (parentBack || forcedThirdParty)) {
      pushSubsidiaryIfExternal(subFwd, parentBack, forcedThirdParty);
      continue;
    }

    // Form B: "<Sub>（<Parent>全资子公司）"
    if (parentBack && /[）)]/u.test(quote.slice(m.index! + m[0].length, m.index! + m[0].length + 2))) {
      const openIdx = quote.lastIndexOf('（', m.index!);
      const asciiOpenIdx = quote.lastIndexOf('(', m.index!);
      const parenIdx = Math.max(openIdx, asciiOpenIdx);
      if (parenIdx > 0) {
        const subBefore = scanZhEntityBackward(quote, parenIdx);
        if (subBefore) pushSubsidiaryIfExternal(subBefore, parentBack, forcedThirdParty);
      }
    }
  }

  return actors;
}

const THIRD_PARTY_ACTION_VERB_RE =
  /(?<![\p{Script=Latin}\p{N}])(?:launch(?:es|ed|ing)?|unveil(?:s|ed|ing)?|releas(?:es|ed|ing)?|introduc(?:es|ed|ing)?|debut(?:s|ed|ing)?|announc(?:es|ed|ing)?(?:\s+the\s+(?:launch|release|debut)\s+of)?|roll(?:s|ed|ing)?\s+out|present(?:s|ed|ing)?|develop(?:s|ed|ing)?|manufactur(?:es|ed|ing)?|produc(?:es|ed|ing)?|build(?:s|ing)?|built|offer(?:s|ed|ing)?|suppl(?:y|ies|ied|ying)|deploy(?:s|ed|ing)?|showcase(?:s|d|ing)?|sells?|sold|is\s+(?:the|a)\s+(?:manufacturer|maker|developer|producer|supplier|provider)\s+of|stellt(?:e)?|entwickelt|produziert|fertigt|präsentiert|lance|a\s+lancé|présente|développe|fabrique|lanza|lanzó|lancia|ha\s+lanciato)(?![\p{Script=Latin}\p{N}])|(?:正式|近日|日前|全新|率先)?(?:发布|推出|上市|亮相|研发|研制|生产|制造|打造|提供|供应|交付|展示|展出|部署|主营|主打)/iu;

const THIRD_PARTY_ANAPHOR_RE =
  /(?<![\p{Script=Latin}\p{N}])(?:the|that|this)\s+(?:subsidiary|partner(?:\s+company)?|customer|client|affiliate|joint\s+venture)(?![\p{Script=Latin}\p{N}])|(?:该|此|上述)(?:子公司|合作方|合作伙伴|合作企业|客户|第三方)/iu;

const FIRST_PARTY_LOCAL_POSSESSIVE_RE =
  /(?:\b(?:our|my)\s+(?:(?!(?:strategic|technology|global|local|channel|oem|odm|key|major|authorized|official|partner|customer|client|supplier|vendor|distributor|dealer|subsidiary|collaborator)s?\b)[\p{Script=Latin}-]{2,20}\s+){0,3}|(?:我司|本公司|本企业|本集团|我们|(?<=^|[，。！？；;\s])公司)(?:的|自主研发(?:的)?|自研(?:的)?|自主生产(?:的)?|全新(?:一代)?|最新)?)$/iu;

const FIRST_PARTY_LOCAL_VERB_RE =
  /(?:\b(?:we|our\s+(?:company|factory|plant|team|facility))\s+(?:[\p{L}-]+\s+){0,4}(?:manufactur|produc|build|built|make|made|develop|co-?develop|design|launch|unveil|releas|introduc|offer|suppl|provid|deliver|export)\w*\s+(?:our\s+|the\s+|a\s+|an\s+)?[^,.;!?]{0,28}|(?:我司|本公司|本企业|我们)[^，。！？；]{0,22}(?:生产|制造|研发|推出|发布|提供|供应|交付|打造)(?:了|出)?[^，。！？；]{0,16})$/iu;

const ANY_FIRST_PARTY_PRODUCT_CLAUSE_RE =
  /\b(?:we|our\s+(?:company|factory|plant|team|facility))\s+(?:[\p{L}-]+\s+){0,4}(?:manufactur|produc|build|built|make|made|develop|co-?develop|launch|unveil|releas|introduc|offer|suppl|provid|deliver|export|demonstrat|showcas|integrat)\w*\b|\b(?:with|using|powered\s+by|featuring|equipped\s+with)\s+our\s+(?!(?:partner|customer|client|supplier|subsidiary|press|news|esg|report|blog|website|event)s?\b)[\p{L}\d]|(?:我司|本公司|本企业|我们)(?:自主|自研|[^，。！？；]{0,16}(?:生产|制造|研发|推出|发布|提供|供应|交付|打造))|(?:搭载|采用|配备|使用|集成)(?:我司|本公司|我们)/iu;

function actorRegexPart(actor: ThirdPartyActor): string {
  return actor.aliases.map(escapeRegExp).join('|');
}

function findTargetPositions(targetText: string, quote: string): number[] {
  const positions = new Set<number>();
  const lowerQuote = quote.toLowerCase();
  const cleanTarget = targetText.trim();
  if (cleanTarget.length >= 2) {
    const idx = lowerQuote.indexOf(cleanTarget.toLowerCase());
    if (idx >= 0) positions.add(idx);
  }
  for (const code of extractModelCodes(cleanTarget)) {
    const flex = new RegExp(
      code
        .split('')
        .map(escapeRegExp)
        .join('[-\\s]?'),
      'giu',
    );
    for (const m of quote.matchAll(flex)) {
      if (m.index !== undefined) positions.add(m.index);
    }
  }
  return [...positions].sort((a, b) => a - b);
}

function sentenceBoundsAt(text: string, pos: number): [number, number] {
  let start = 0;
  for (let i = pos - 1; i >= 0; i--) {
    if (/[\n.!?。！？；;]/u.test(text[i]!)) {
      start = i + 1;
      break;
    }
  }
  let end = text.length;
  for (let i = pos; i < text.length; i++) {
    if (/[\n.!?。！？；;]/u.test(text[i]!)) {
      end = i;
      break;
    }
  }
  return [start, end];
}

function hasLocalFirstPartyOwnership(
  quote: string,
  pos: number,
  actors: readonly ThirdPartyActor[],
): boolean {
  const [sentStart] = sentenceBoundsAt(quote, pos);
  const beforeInSentence = quote.slice(sentStart, pos);
  const subClauseStart = Math.max(
    beforeInSentence.lastIndexOf(','),
    beforeInSentence.lastIndexOf('，'),
  );
  const localPrefix =
    subClauseStart >= 0 ? beforeInSentence.slice(subClauseStart + 1) : beforeInSentence;

  if (FIRST_PARTY_LOCAL_POSSESSIVE_RE.test(localPrefix)) return true;

  // First-party production/supply verb must not cross an intervening third-party actor possessive/product.
  const verbPrefix = localPrefix.length >= 4 ? localPrefix : beforeInSentence;
  if (FIRST_PARTY_LOCAL_VERB_RE.test(verbPrefix)) {
    const verbMatch = FIRST_PARTY_LOCAL_VERB_RE.exec(verbPrefix);
    const tailAfterVerb = verbMatch ? verbPrefix.slice(verbMatch.index) : verbPrefix;
    const crossesActorOwnership = actors.some((actor) => {
      const part = actorRegexPart(actor);
      return new RegExp(
        `(?:${part})(?:['’]s|s['’]|的|旗下|推出的|发布的|生产的|制造的|研发的)`,
        'iu',
      ).test(tailAfterVerb);
    });
    if (!crossesActorOwnership) return true;
  }
  return false;
}

function isPositionGovernedByActor(
  quote: string,
  pos: number,
  actor: ThirdPartyActor,
): boolean {
  const [sentStart, sentEnd] = sentenceBoundsAt(quote, pos);
  const before = quote.slice(sentStart, pos);
  const after = quote.slice(pos, sentEnd);
  const part = actorRegexPart(actor);

  // 1. Direct possessive immediately governing target ("Apex's AR-500", "德玛精密的DM-300", "德玛精密推出的DM-300")
  const possessiveRe = new RegExp(
    `(?:${part})(?:['’]s|s['’])\\s+[^.!?;,]{0,40}$|(?:${part})(?:的|旗下|(?:正式|新)?(?:发布|推出|生产|制造|研发|研制)的)[^，。！？；]{0,24}$`,
    'iu',
  );
  if (possessiveRe.test(before)) return true;

  // 2. Actor as subject with launch/make/offer verb before target (including "its"/"their"/"其")
  const actorMentionRe = new RegExp(`(?:${part})`, 'iu');
  const actorMatch = actorMentionRe.exec(before);
  if (actorMatch) {
    const between = before.slice(actorMatch.index + actorMatch[0].length);
    // Ensure first-party didn't take over as subject between actor and target.
    if (
      !/\b(?:we|our\s+(?:company|factory|plant|team))\s+(?:[\p{L}-]+\s+){0,3}(?:manufactur|produc|build|develop|launch|unveil|releas|offer|suppl|provid)\w*\b/iu.test(
        between,
      ) &&
      !/(?:我司|本公司|本企业|我们)[^，。！？；]{0,16}(?:生产|制造|研发|推出|发布|提供|供应|交付)/u.test(
        between,
      ) &&
      (THIRD_PARTY_ACTION_VERB_RE.test(between) ||
        /\b(?:its|their)\s+(?:new\s+|latest\s+)?[^,.;!?]{0,30}$/iu.test(between) ||
        /(?:其|该(?:子公司|公司|企业|合作方))(?:新发布的|推出的|生产的|旗下|的)[^，。！？；]{0,20}$/u.test(
          between,
        ))
    ) {
      return true;
    }
  }

  // 3. Passive / "product of <Actor>" attribution ("AR-500 launched by Apex Robotics", "SC-600 is a product of SolarCore")
  const passiveAfterRe = new RegExp(
    `^[^.!?;]{0,50}\\b(?:(?:launched|unveiled|released|developed|manufactured|produced|built|made|offered|supplied|designed)\\s+by|is\\s+(?:a|the)\\s+(?:flagship\\s+|new\\s+)?(?:product|solution|system|device|model|series|offering|equipment)\\s+(?:of|from|by))\\s+[^.!?;]{0,40}(?:${part})`,
    'iu',
  );
  if (passiveAfterRe.test(after)) return true;

  // 4. Anaphoric third-party reference in a follow-up sentence ("The subsidiary unveiled its SC-600", "该子公司发布了SC-600")
  if (actor.index < sentStart) {
    const anaphorMatch = THIRD_PARTY_ANAPHOR_RE.exec(before);
    if (anaphorMatch) {
      const betweenAnaphor = before.slice(anaphorMatch.index + anaphorMatch[0].length);
      if (
        THIRD_PARTY_ACTION_VERB_RE.test(betweenAnaphor) ||
        /\b(?:its|their)\s+[^,.;!?]{0,30}$/iu.test(betweenAnaphor) ||
        /(?:其|旗下|的)[^，。！？；]{0,20}$/u.test(betweenAnaphor)
      ) {
        return true;
      }
    }
  }

  return false;
}

function quoteHasThirdPartyLaunchWithoutFirstPartyProduct(
  quote: string,
  actors: readonly ThirdPartyActor[],
): boolean {
  if (ANY_FIRST_PARTY_PRODUCT_CLAUSE_RE.test(quote)) return false;
  return actors.some((actor) => {
    const part = actorRegexPart(actor);
    const re = new RegExp(`(?:${part})`, 'iu');
    const m = re.exec(quote);
    if (!m) return false;
    const afterActor = quote.slice(m.index + m[0].length);
    return THIRD_PARTY_ACTION_VERB_RE.test(afterActor);
  });
}

/**
 * 判断候选产品或能力主张是否错误地把新闻稿中具名第三方子公司/合作方的产品归属为本企业产品。
 * 返回 true 表示应拦截；返回 false 表示未发现第三方归属冲突（或已明确由我方拥有/制造）。
 */
// A dated news index can list a topic without making any claim about a product.
export function isDatedTopic(quote: string, page?: string): boolean {
  if (!page || quote.length > 100 || /[.!?。？！:：\n]/u.test(quote)) return false;
  const lines = page.split('\n');
  const isDate = (v = '') => /^(?:published(?: on)?|publié le|publicado el|veröffentlicht am|pubblicato il|发布于)\s*\d{1,4}[./-]\d{1,2}[./-]\d{1,4}$/iu.test(v.trim());
  return lines.some((line, i) => line.trim() === quote && isDate(lines[i - 1]) && isDate(lines[i + 1]));
}

// Match the named launch subject against its own local spin-off announcement.
// A different brand or a news URL on its own is insufficient.
function isSpinOffLaunch(quote: string, context: WebsiteEvidenceSiteContext, site: Set<string>): boolean {
  const page = context.pageText;
  if (!page) return false;
  const name = /^([\p{Lu}][\p{L}\d-]{2,})\s+(?:mit Sitz in\b.{1,60}?\s+)?(?:bringt\b.*\bauf den Markt|launches\b|introduces\b)/u.exec(quote)?.[1];
  if (!name || entityMatchesSiteSubject(name, site)) return false;
  const pos = page.indexOf(quote);
  if (pos < 0 || pos !== page.lastIndexOf(quote)) return false;
  const lead = page.slice(Math.max(0, pos - 600), pos).trim().split('\n').slice(-2).join('\n');
  return new RegExp(String.raw`\bspin[- ]?off\b[^.!?\n]{0,120}(?<![\p{L}\d])${escapeRegExp(name)}(?![\p{L}\d])`, 'iu').test(lead);
}

export function isThirdPartySubjectAttribution(
  targetText: string,
  quote: string,
  context?: WebsiteEvidenceSiteContext,
  options?: { kind: 'offering' | 'claim'; claimType?: string },
): boolean {
  const cleanQuote = quote.replace(INVISIBLE, '').trim();
  const cleanTarget = targetText.replace(INVISIBLE, '').trim();
  if (!cleanQuote || !cleanTarget) return false;

  const siteTokens = extractSiteSubjectTokens(context);
  if (context && options?.kind === 'offering' && isSpinOffLaunch(cleanQuote, context, siteTokens)) return true;
  const actors = extractThirdPartyActors(cleanQuote, siteTokens);
  if (actors.length === 0) return false;

  // Case claims explicitly naming the third-party collaborator are valid partnership cases.
  if (options?.kind === 'claim' && options.claimType === 'case') {
    const namesActor = actors.some((actor) =>
      actor.aliases.some((alias) => cleanTarget.toLowerCase().includes(alias.toLowerCase())),
    );
    if (namesActor) return false;
  }

  const targetPositions = findTargetPositions(cleanTarget, cleanQuote);
  if (targetPositions.length > 0) {
    // If any anchor of the target has explicit local first-party ownership, preserve it.
    if (targetPositions.some((pos) => hasLocalFirstPartyOwnership(cleanQuote, pos, actors))) {
      return false;
    }
    // Reject if any anchor of the target is governed by a named third-party actor.
    if (
      targetPositions.some((pos) =>
        actors.some((actor) => isPositionGovernedByActor(cleanQuote, pos, actor)),
      )
    ) {
      return true;
    }
  }

  // Cross-language or paraphrased claim/offering on a purely third-party product launch quote.
  if (quoteHasThirdPartyLaunchWithoutFirstPartyProduct(cleanQuote, actors)) {
    if (options?.kind === 'offering') return true;
    const claimType = options?.claimType ?? '';
    if (
      claimType === 'capability' ||
      claimType === 'param' ||
      claimType === 'value_prop' ||
      claimType === 'moq' ||
      claimType === 'lead_time' ||
      claimType === 'certification'
    ) {
      return true;
    }
    if (claimType === 'company_fact' || claimType === 'case') {
      const namesActor = actors.some((actor) =>
        actor.aliases.some((alias) => cleanTarget.toLowerCase().includes(alias.toLowerCase())),
      );
      if (!namesActor) return true;
    }
  }

  return false;
}
