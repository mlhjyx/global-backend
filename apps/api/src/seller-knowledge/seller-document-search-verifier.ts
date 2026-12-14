/**
 * 卖家资料检索轻量校验与重排：
 * 核验结构化标识符、文档生命周期，以及已识别的属性问题是否有正文证据。
 */

import {
  documentEvidenceClauses,
  hasDocumentAttributeValue,
  requestedDocumentAttributes,
  type SellerDocumentAttribute,
} from './seller-document-attribute-evidence';

export interface ModelMention {
  raw: string; compact: string; baseCompact: string; tier: string | null; isSeries: boolean;
}
export interface StandardMention {
  raw: string; compact: string; org: string; baseNum: string; letterSuffix: string; subPart: string | null; yearEdition: string | null;
}
export interface VersionMention {
  raw: string; major: string; minor: string | null;
}
export interface SearchQueryPlan {
  rawQuery: string; models: ModelMention[]; standards: StandardMention[]; standardsDisjunctive: boolean;
  versions: VersionMention[]; years: number[]; queryTerms: string[]; lexicalTsQuery: string | null; identifierPatterns: string[];
  attributes: SellerDocumentAttribute[];
  namedProduct: string | null;
}
export interface SearchCandidateRow {
  id: string; documentId: string; filename: string; parsedMeta: unknown; seq: number; text: string;
  meta: unknown; dist: number; lexRank: number; docHeadText: string | null; docHeadMeta: unknown;
}
export interface VerifiedSearchResult {
  documentId: string; filename: string; seq: number; text: string; score: number;
}

type Span = { start: number; end: number };

const EN_GRAMMAR_STOPWORDS = new Set(
  'a an the is are was were be been being am do does did have has had can could will would shall should may might must what which who whom whose when where why how of in on at to for from with by about as into through after before between under over and or but if than that this these those it its you your we our they their please tell me us any all not no yes'.split(' '),
);
const STANDARD_PREFIXES = new Set(
  'ISO IEC UL EN DIN ASTM ANSI IEEE NFPA GB JIS OHSAS CISPR CSA ETL FDA FCC ATEX ROHS REACH CE TUV IP RS'.split(' '),
);
const NON_MODEL_COMPACT = new Set(
  'UTF8 UTF16 SHA256 SHA512 BASE64 HTML5 HTTP2 IPV4 IPV6 INT32 INT64 FLOAT8 CRC32 X509 CAT5 CAT6 WIFI6 LIFEPO4 CO2 H2O NO2 SO2 SF6 MP3 MP4 B2B B2C I2C'.split(' '),
);
const NON_MODEL_PREFIX = new Set(['V', 'VER', 'VERSION', 'REV', 'REVISION', 'UTF', 'SHA', 'COVID']);

const INVALID_META_STATUS_RE =
  /^(?:expired|revoked|withdrawn|superseded|obsolete|deprecated|invalid|discontinued|void|已过期|已撤回|已作废|已停产|已废止)$/iu;
const FILENAME_INVALID_RE =
  /(?:^|[-_\s()[\]【】])(?:EXPIRED|WITHDRAWN|REVOKED|OBSOLETE|SUPERSEDED|DEPRECATED|VOID)(?:$|[-_\s()[\]【】.])|(?:已过期|已撤回|已作废|已废止)/iu;

const DOC_SCOPED_INVALID_PATTERNS: RegExp[] = [
  /^\s*(?:\[|【|\()\s*(?:WITHDRAWN|REVOKED|EXPIRED|OBSOLETE|VOID|SUPERSEDED|已撤回|已作废|已过期|已废止)\s*(?:\]|】|\))/imu,
  /(?:^|[。！？\n])\s*(?:document\s+status|status|状态|文档状态|文件状态)\s*[:：]\s*(?:withdrawn|revoked|expired|obsolete|superseded|void|invalid|已撤回|已作废|已过期|已废止)(?![A-Za-z])/imu,
  /\bthis\s+(?:document|manual|datasheet|specification|bulletin|certificate|report|policy|price\s+list|edition|version)\s+(?:has\s+been\s+|is\s+)?(?:withdrawn|revoked|expired|obsolete|superseded|void|no\s+longer\s+valid)\b/iu,
  /(?:^|[.!?。！？\n])\s*superseded\s+by\s+(?:rev(?:ision)?|ver(?:sion)?|v\d)/imu,
  /本(?:文件|文档|规格书|手册|说明|通告|报告|证书|报价单|版本)(?:已|已经)(?:撤回|作废|过期|废止|失效)|(?:本(?:文件|文档|规格书|手册|证书)[^。\n]{0,16}?不再有效)/u,
];

const ITEM_SCOPED_INVALID_PATTERNS: RegExp[] = [
  /(?:\[|【|\()\s*(?:已停产|已撤回|已作废|已过期|discontinued|withdrawn|obsolete|end[\s-]of[\s-]life|eol)(?:\s*[/／、|]\s*(?:已停产|已撤回|已作废|已过期|discontinued|withdrawn|obsolete|eol))*\s*(?:\]|】|\))/iu,
  /(?:^|[。！？\n])\s*(?:status|状态)\s*[:：]\s*(?:discontinued|end[\s-]of[\s-]life|已停产)/imu,
  /\bthis\s+(?:model|product|item|series|sku)\s+(?:has\s+been\s+|is\s+)?(?:discontinued|withdrawn|obsolete|no\s+longer\s+available)\b/iu,
  /(?:该|此|本)(?:型号|产品|机型|系列)(?:已|已经|已于[^\n。；]{0,20}?)(?:停产|撤回|下架|淘汰)/u,
];

const SUPERSEDES_CLAUSE_RE =
  /(?:\bsupersedes\b|\breplaces\b|取代|替代)\s*(?:(?:version|ver\.?|v)\s*(\d{1,3})(?:\.\d{1,3})?|rev(?:ision|\.)?\s*([A-Za-z0-9]{1,3})(?![A-Za-z0-9])|第\s*(\d{1,3})\s*版)/giu;
const UNIT_AFTER_YEAR_RE =
  /^\s*(?:W|kW|MW|GW|V|kV|mV|A|mA|Ah|mAh|Wh|kWh|MWh|Hz|kHz|MHz|GHz|Pa|kPa|MPa|bar|mbar|rpm|cycles?|hrs?|hours?|kg|g|mg|mm|cm|m|km|L|mL|units?|pcs|GP|HQ|HC)\b/iu;

const overlaps = (spans: Span[], start: number, end: number): boolean => spans.some((s) => start < s.end && end > s.start);
const stripExtension = (filename: string): string => filename.replace(/\.[A-Za-z0-9]{1,6}$/u, '');
const matchesAny = (text: string, patterns: RegExp[]): boolean => patterns.some((re) => re.test(text));

function extractHeadingText(meta: unknown): string {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return '';
  const hp = (meta as Record<string, unknown>).headingPath;
  return Array.isArray(hp) ? hp.filter((x): x is string => typeof x === 'string').join(' ') : '';
}

function extractStandards(text: string): { standards: StandardMention[]; spans: Span[] } {
  const standards: StandardMention[] = [];
  const spans: Span[] = [];
  const seen = new Set<string>();
  const add = (m: StandardMention, start: number, end: number) => {
    spans.push({ start, end });
    if (!seen.has(m.compact)) {
      seen.add(m.compact);
      standards.push(m);
    }
  };
  const addSimple = (re: RegExp, toOrg: (m: RegExpExecArray) => { org: string; baseNum?: string; subPart?: string | null }) => {
    for (const m of text.matchAll(re)) {
      const { org, baseNum = '', subPart = null } = toOrg(m);
      add({ raw: m[0], compact: `${org}${baseNum}${subPart ?? ''}`, org, baseNum, letterSuffix: '', subPart, yearEdition: null }, m.index!, m.index! + m[0].length);
    }
  };
  const numberedRe =
    /(?<![A-Za-z0-9])(ISO\/IEC|GB\/T|ISO|IEC|UL|EN|DIN|ASTM|ANSI|IEEE|NFPA|GB|JIS|OHSAS|CISPR)[-/\s]?(\d{2,6})([A-Za-z]?)(?:-(\d{1,3}))?(?::(\d{4}))?(?![A-Za-z0-9])/giu;
  for (const m of text.matchAll(numberedRe)) {
    const org = m[1].toUpperCase().replace(/\W+/gu, '');
    const [baseNum, letterSuffix, subPart, yearEdition] = [m[2], (m[3] ?? '').toUpperCase(), m[4] ?? null, m[5] ?? null];
    const compact = `${org}${baseNum}${letterSuffix}${subPart ? `-${subPart}` : ''}${yearEdition ? `:${yearEdition}` : ''}`;
    add({ raw: m[0], compact, org, baseNum, letterSuffix, subPart, yearEdition }, m.index!, m.index! + m[0].length);
  }
  addSimple(/(?<![A-Za-z0-9])IP\s?([0-6X][0-9KX])(?![A-Za-z0-9])/giu, (m) => ({ org: 'IP', baseNum: m[1].toUpperCase() }));
  addSimple(/(?<![A-Za-z0-9])(CE|REACH)(?![A-Za-z0-9])/gu, (m) => ({ org: m[1] }));
  addSimple(/(?<![A-Za-z0-9])(ATEX|RoHS|FDA|FCC|CSA|ETL|TÜV|TUV)(?![A-Za-z0-9])/giu, (m) => ({ org: m[1].toUpperCase().replace('Ü', 'U') }));
  addSimple(/(?<![A-Za-z0-9])Modbus(?:[\s-]+(TCP(?:\/IP)?|RTU|ASCII))?(?![A-Za-z0-9])/giu, (m) => ({
    org: 'MODBUS',
    subPart: m[1] ? m[1].toUpperCase().replace('/IP', '') : null,
  }));
  addSimple(/(?<![A-Za-z0-9])(EtherCAT|PROFINET|PROFIBUS|CANopen|BACnet|DeviceNet|OPC[\s-]?UA|RS-?(?:485|232|422))(?![A-Za-z0-9])/giu, (m) => ({
    org: m[1].toUpperCase().replace(/[\s-]+/gu, ''),
  }));
  return { standards, spans };
}

function extractVersions(text: string, stripSupersedes = false): { versions: VersionMention[]; spans: Span[] } {
  const source = stripSupersedes ? text.replace(SUPERSEDES_CLAUSE_RE, ' ') : text;
  const versions: VersionMention[] = [];
  const spans: Span[] = [];
  const seen = new Set<string>();
  const push = (raw: string, major: string, minor: string | null, start: number, end: number) => {
    spans.push({ start, end });
    const normMinor = minor && minor !== '0' ? minor : null;
    const key = `${major}.${normMinor ?? '0'}`;
    if (!seen.has(key)) {
      seen.add(key);
      versions.push({ raw, major, minor: normMinor });
    }
  };
  for (const m of source.matchAll(/(?<![A-Za-z0-9])(?:v|ver\.?|version)\s*(\d{1,3})(?:\.(\d{1,3}))?(?![A-Za-z0-9.])/giu)) {
    push(m[0], m[1], m[2] ?? null, m.index!, m.index! + m[0].length);
  }
  for (const m of source.matchAll(/(?<![A-Za-z0-9])rev(?:ision|\.)?[\s-]*([A-Z0-9]{1,3})(?![A-Za-z0-9])/giu)) {
    push(m[0], `REV:${m[1].toUpperCase()}`, null, m.index!, m.index! + m[0].length);
  }
  for (const m of source.matchAll(/第\s*(\d{1,3})\s*版/gu)) push(m[0], m[1], null, m.index!, m.index! + m[0].length);
  return { versions, spans };
}

function extractModels(text: string, blockedSpans: Span[] = []): ModelMention[] {
  const models: ModelMention[] = [];
  const consumed: Span[] = [...blockedSpans];
  const seen = new Set<string>();
  const add = (item: ModelMention) => {
    const key = `${item.compact}:${item.isSeries ? 'S' : 'M'}`;
    if (!seen.has(key)) {
      seen.add(key);
      models.push(item);
    }
  };
  const slashRe =
    /(?<![A-Za-z0-9])([A-Za-z]{1,16})[- ]?(\d{2,6})([A-Za-z]{0,3})((?:\s*\/\s*(?:\d{2,6}[A-Za-z]{0,3}|[A-Za-z]{1,3}))+)(?![A-Za-z0-9])/gu;
  for (const m of text.matchAll(slashRe)) {
    const [start, end, prefix] = [m.index!, m.index! + m[0].length, m[1].toUpperCase()];
    if (overlaps(consumed, start, end) || STANDARD_PREFIXES.has(prefix) || NON_MODEL_PREFIX.has(prefix)) continue;
    consumed.push({ start, end });
    const firstCompact = `${prefix}${m[2]}${(m[3] ?? '').toUpperCase()}`;
    add({ raw: `${prefix}-${m[2]}${m[3] ?? ''}`, compact: firstCompact, baseCompact: firstCompact, tier: null, isSeries: false });
    for (const part of m[4].split('/').map((s) => s.trim()).filter(Boolean)) {
      const up = part.toUpperCase();
      const compact = /^\d/u.test(up) ? `${prefix}${up}` : `${prefix}${m[2]}${up}`;
      add({ raw: `${prefix}-${up}`, compact, baseCompact: compact, tier: null, isSeries: false });
    }
  }
  const singleRe =
    /(?<![A-Za-z0-9])([A-Za-z]{1,16})(-)?(\d{1,6}[A-Za-z]{0,4})((?:-[A-Za-z0-9]{1,6})*)(?:[-_\s]+(series|family|line)(?![A-Za-z0-9])|\s*(系列)|[-_\s]+(pro|lite|plus|ultra)(?![A-Za-z0-9]))?(?![A-Za-z0-9])/giu;
  for (const m of text.matchAll(singleRe)) {
    const [start, end, prefix] = [m.index!, m.index! + m[0].length, m[1].toUpperCase()];
    if (overlaps(consumed, start, end) || (text[end] === '.' && /\d/u.test(text[end + 1] ?? ''))) continue;
    if (STANDARD_PREFIXES.has(prefix) || NON_MODEL_PREFIX.has(prefix)) continue;
    let [extra, isSeries, tier] = [m[4] ?? '', Boolean(m[5] || m[6]), m[7] ? m[7].toUpperCase() : null];
    const trailingSeries = extra.match(/-(series|family|line)$/iu);
    if (trailingSeries) {
      isSeries = true;
      extra = extra.slice(0, -trailingSeries[0].length);
    }
    const trailingTier = !isSeries && !tier ? extra.match(/-(pro|lite|plus|ultra|max)$/iu) : null;
    if (trailingTier) {
      tier = trailingTier[1].toUpperCase();
      extra = extra.slice(0, -trailingTier[0].length);
    }
    const mainSeg = m[3].toUpperCase();
    const extraCompact = extra.replace(/-/gu, '').toUpperCase();
    const baseCompact = `${prefix}${mainSeg}${extraCompact}`;
    if (NON_MODEL_COMPACT.has(baseCompact)) continue;
    const digitCount = (mainSeg.match(/\d/gu) ?? []).length;
    if (!m[2] && !extraCompact && !isSeries) {
      if (!((prefix.length >= 2 && digitCount >= 2) || (prefix.length === 1 && m[1] === prefix && digitCount >= 3))) continue;
    } else if (m[2] && !isSeries && prefix.length === 1 && digitCount < 2 && !extraCompact) continue;
    consumed.push({ start, end });
    add({ raw: m[0].trim(), compact: tier ? `${baseCompact}${tier}` : baseCompact, baseCompact, tier, isSeries });
  }
  return models;
}

function extractYears(text: string, blockedSpans: Span[]): number[] {
  const years: number[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9:-])(20[1-3]\d)(?![A-Za-z0-9-])/gu)) {
    const [start, end] = [m.index!, m.index! + m[0].length];
    if (overlaps(blockedSpans, start, end) || UNIT_AFTER_YEAR_RE.test(text.slice(end))) continue;
    const yr = Number(m[1]);
    if (!years.includes(yr)) years.push(yr);
  }
  return years;
}

export function buildSearchQueryPlan(query: string): SearchQueryPlan {
  const trimmed = query.trim();
  const { standards, spans: stdSpans } = extractStandards(trimmed);
  const { versions, spans: verSpans } = extractVersions(trimmed, false);
  const blocked = [...stdSpans, ...verSpans];
  const models = extractModels(trimmed, blocked);
  const years = extractYears(trimmed, blocked);
  const modelRanges: Span[] = models
    .map((mod) => ({ start: trimmed.indexOf(mod.raw), len: mod.raw.length }))
    .filter((x) => x.start >= 0)
    .map((x) => ({ start: x.start, end: x.start + x.len }));

  const queryTerms: string[] = [];
  for (const m of trimmed.matchAll(/[A-Za-z0-9]+/gu)) {
    if (overlaps(modelRanges, m.index!, m.index! + m[0].length)) continue;
    const low = m[0].toLowerCase();
    if (low.length < 2 || EN_GRAMMAR_STOPWORDS.has(low) || (/^\d+$/u.test(low) && low.length < 4)) continue;
    if (!queryTerms.includes(low)) queryTerms.push(low);
  }
  const tsTokens = queryTerms.slice(0, 8);
  const identifierPatterns: string[] = [];
  const pushPat = (val: string) => {
    const pat = `%${val.replace(/[\\%_]/gu, '\\$&')}%`;
    if (val.length >= 2 && !identifierPatterns.includes(pat) && identifierPatterns.length < 6) identifierPatterns.push(pat);
  };
  for (const mod of models) {
    const split = mod.baseCompact.match(/^([A-Z]{1,16})(\d{1,6}[A-Z0-9]*)$/u);
    if (split) {
      pushPat(`${split[1]}-${split[2]}`);
      pushPat(mod.baseCompact);
      if (split[1].length <= 4 && /^\d{2,6}$/u.test(split[2])) pushPat(`/${split[2]}`);
    } else pushPat(mod.baseCompact);
  }
  for (const std of standards) {
    pushPat(std.baseNum ? `${std.org} ${std.baseNum}${std.letterSuffix}` : std.org);
    if (std.baseNum) pushPat(`${std.org}${std.baseNum}${std.letterSuffix}`);
  }
  const attributes = requestedDocumentAttributes(trimmed, models.map((model) => model.raw));
  // An explicit named product in an English value question needs name evidence even without a SKU.
  const namedProduct = models.length === 0 && attributes.length > 0
    ? trimmed.match(/\b(?:of|for)\s+([A-Z][a-z][A-Za-z0-9-]*)\s+(?:[a-z][a-z-]*\s+){1,3}[a-z][a-z-]*[?？]?$/u)?.[1] ?? null
    : null;
  return {
    rawQuery: trimmed, models, standards, versions, years, queryTerms, identifierPatterns, attributes, namedProduct,
    standardsDisjunctive: standards.length > 1 && /\b(?:or|either)\b|或者|还是/iu.test(trimmed),
    lexicalTsQuery: tsTokens.length > 0 ? tsTokens.map((t) => `'${t}'`).join(' | ') : null,
  };
}

function isMetaInvalid(meta: unknown, nowMs: number): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const rec = meta as Record<string, unknown>;
  for (const key of ['status', 'state', 'lifecycle']) {
    if (typeof rec[key] === 'string' && INVALID_META_STATUS_RE.test((rec[key] as string).trim())) return true;
  }
  if (rec.expired === true || rec.revoked === true || rec.withdrawn === true || rec.superseded === true || rec.isValid === false) return true;
  for (const key of ['validUntil', 'valid_until', 'expiresAt', 'expires_at']) {
    const val = rec[key];
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(val)) {
      const endMs = Date.parse(val.length === 10 ? `${val}T23:59:59.999Z` : val);
      if (!Number.isNaN(endMs) && endMs < nowMs) return true;
    }
  }
  return false;
}

function hasExpiredValidityDate(text: string, nowMs: number): boolean {
  const endDates: number[] = [];
  const enRe =
    /\b(?:valid\s+(?:until|through|to)\s*[:：]?|validity(?:\s+period)?\s*[:：]?\s*(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*(?:to|until|through|[-~–—])\s*)?|expir(?:es|y|ation(?:\s+date)?)\s*[:：])\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/giu;
  for (const m of text.matchAll(enRe)) endDates.push(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999));
  const zhRe =
    /(?:有效期(?:至|到|截止)|截止(?:日期|至)|有效期限\s*[:：]?\s*(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*(?:至|到|[-~–—])\s*)?)\s*[:：]?\s*(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/gu;
  for (const m of text.matchAll(zhRe)) endDates.push(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999));
  const valid = endDates.filter((ms) => !Number.isNaN(ms));
  return valid.length > 0 && valid.every((ms) => ms < nowMs);
}

const standardMatches = (req: StandardMention, cand: StandardMention): boolean =>
  req.org === cand.org &&
  req.baseNum === cand.baseNum &&
  req.letterSuffix === cand.letterSuffix &&
  (req.subPart === null || req.subPart === cand.subPart) &&
  (req.yearEdition === null || req.yearEdition === cand.yearEdition);

function modelMatches(req: ModelMention, cand: ModelMention, knownExactModels: Set<string>): 'exact' | 'series' | null {
  if (!req.isSeries && !cand.isSeries) return req.compact === cand.compact ? 'exact' : null;
  if (req.isSeries) {
    if (cand.isSeries && cand.compact === req.compact) return 'exact';
    if (!cand.isSeries && cand.baseCompact.startsWith(req.compact)) {
      const rem = cand.baseCompact.slice(req.compact.length);
      if (rem === '' || /^[A-Z]{1,3}$/u.test(rem)) return 'exact';
    }
    return null;
  }
  if (cand.isSeries && knownExactModels.has(req.compact) && req.baseCompact.startsWith(cand.compact)) {
    const rem = req.baseCompact.slice(cand.compact.length);
    if (rem === '' || /^[A-Z]{1,3}$/u.test(rem)) return 'series';
  }
  return null;
}

function coversYear(text: string, targetYear: number): boolean {
  if (text.includes(String(targetYear))) return true;
  for (const m of text.matchAll(/\b(20[1-3]\d)(?:[-/.]\d{1,2}[-/.]\d{1,2})?\s*(?:to|until|through|至|到|[-~–—])\s*(20[1-3]\d)\b/giu)) {
    if (Number(m[1]) <= targetYear && targetYear <= Number(m[2])) return true;
  }
  return false;
}

const normalizeDocStem = (filename: string): string =>
  stripExtension(filename).toLowerCase().replace(/[-_\s]+(?:v\d+(?:\.\d+)?|ver\.?\s*\d+(?:\.\d+)?|rev[-_\s]*[a-z0-9]+|20\d{2})+$/iu, '').trim();

const equalNonEmptySets = (a: Set<string>, b: Set<string>): boolean =>
  a.size > 0 && a.size === b.size && [...a].every((x) => b.has(x));

export function verifyAndRankSearchCandidates(
  plan: SearchQueryPlan,
  rows: SearchCandidateRow[],
  limit: number,
  now: Date = new Date(),
): Array<VerifiedSearchResult & { verifiedSubject?: string; attributes: SellerDocumentAttribute[] }> {
  const nowMs = now.getTime();
  const analyzed = rows
    .filter((row) => {
      if (FILENAME_INVALID_RE.test(stripExtension(row.filename))) return false;
      if (isMetaInvalid(row.parsedMeta, nowMs) || isMetaInvalid(row.meta, nowMs) || isMetaInvalid(row.docHeadMeta, nowMs)) return false;
      if (row.docHeadText && (matchesAny(row.docHeadText, DOC_SCOPED_INVALID_PATTERNS) || hasExpiredValidityDate(row.docHeadText, nowMs))) return false;
      return !(matchesAny(row.text, DOC_SCOPED_INVALID_PATTERNS) || matchesAny(row.text, ITEM_SCOPED_INVALID_PATTERNS) || hasExpiredValidityDate(row.text, nowMs));
    })
    .map((row) => {
      const [headingText, filenameStem] = [extractHeadingText(row.meta), stripExtension(row.filename)];
      const headUsable =
        Boolean(row.docHeadText) &&
        !matchesAny(row.docHeadText!, DOC_SCOPED_INVALID_PATTERNS) &&
        !matchesAny(row.docHeadText!, ITEM_SCOPED_INVALID_PATTERNS) &&
        !hasExpiredValidityDate(row.docHeadText!, nowMs);

      const { standards: bodyStds, spans: bodyStdSpans } = extractStandards(row.text);
      const { standards: metaStds } = extractStandards(`${headingText}\n${filenameStem}`);
      const allStandards = [...bodyStds, ...metaStds.filter((s) => !bodyStds.some((b) => b.compact === s.compact))];

      const { versions: bodyVers, spans: bodyVerSpans } = extractVersions(row.text, true);
      const { versions: metaVers } = extractVersions(`${headingText}\n${filenameStem}\n${headUsable ? row.docHeadText! : ''}`, true);
      const allVersions = [...bodyVers, ...metaVers.filter((v) => !bodyVers.some((b) => b.major === v.major && b.minor === v.minor))];

      const bodyModels = extractModels(row.text, [...bodyStdSpans, ...bodyVerSpans]);
      const headingModels = headingText ? extractModels(headingText) : [];
      const filenameModels = extractModels(filenameStem);
      const rawHeadModels = row.seq > 0 && headUsable ? extractModels(row.docHeadText!) : [];
      const inheritedHeadModels = rawHeadModels.filter((m) => !m.isSeries).length <= 1 ? rawHeadModels : [];

      const effectiveModels = bodyModels.some((m) => !m.isSeries)
        ? bodyModels
        : headingModels.length > 0
          ? headingModels
          : filenameModels.length > 0
            ? filenameModels
            : inheritedHeadModels.length > 0
              ? inheritedHeadModels
              : bodyModels;

      const docSubjectModels = new Set<string>(
        [...filenameModels, ...(row.seq === 0 ? bodyModels : inheritedHeadModels)].filter((m) => !m.isSeries).map((m) => m.compact),
      );
      const supersededMajors = new Set<string>();
      for (const src of [row.text, headUsable ? row.docHeadText! : '']) {
        for (const m of src.matchAll(SUPERSEDES_CLAUSE_RE)) {
          if (m[1]) supersededMajors.add(m[1]);
          else if (m[2]) supersededMajors.add(`REV:${m[2].toUpperCase()}`);
          else if (m[3]) supersededMajors.add(m[3]);
        }
      }
      return {
        row, headingText, effectiveModels, allStandards, allVersions, docSubjectModels, supersededMajors,
        combinedText: `${row.text}\n${headingText}\n${filenameStem}\n${headUsable ? row.docHeadText! : ''}`,
      };
    });

  const surviving =
    plan.versions.length > 0
      ? analyzed
      : analyzed.filter((cand) => {
          if (cand.allVersions.length === 0) return true;
          const candStem = normalizeDocStem(cand.row.filename);
          return !analyzed.some((newer) => {
            if (newer.row.documentId === cand.row.documentId || newer.supersededMajors.size === 0) return false;
            const sameSubject =
              cand.docSubjectModels.size > 0 || newer.docSubjectModels.size > 0
                ? equalNonEmptySets(cand.docSubjectModels, newer.docSubjectModels)
                : candStem.length >= 4 && candStem === normalizeDocStem(newer.row.filename);
            return sameSubject && cand.allVersions.some((v) => newer.supersededMajors.has(v.major));
          });
        });

  const knownExactModels = new Set<string>();
  for (const c of surviving) for (const m of c.effectiveModels) if (!m.isSeries) knownExactModels.add(m.compact);

  const namedProductPattern = plan.namedProduct
    ? new RegExp(`(?<![A-Za-z0-9-])${plan.namedProduct.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![A-Za-z0-9-])`, 'iu')
    : null;
  const verified: Array<VerifiedSearchResult & { id: string; verifiedSubject?: string; attributes: SellerDocumentAttribute[] }> = [];
  for (const cand of surviving) {
    let modelBonus = 0;
    const matchedSubjects: string[] = [];
    if (plan.models.length > 0) {
      let best: 'exact' | 'series' | null = null;
      for (const reqM of plan.models) {
        for (const candM of cand.effectiveModels) {
          const res = modelMatches(reqM, candM, knownExactModels);
          if (res && !matchedSubjects.includes(reqM.raw)) matchedSubjects.push(reqM.raw);
          if (res === 'exact') best = 'exact';
          else if (res === 'series' && best === null) best = 'series';
        }
      }
      if (!best) continue;
      const specCnt = cand.effectiveModels.filter((m) => !m.isSeries).length;
      modelBonus = best === 'series' ? 0.12 : specCnt === 1 ? (cand.docSubjectModels.size <= 1 ? 0.34 : 0.28) : plan.models.length > 1 ? 0.26 : 0.16;
    }
    let stdBonus = 0;
    if (plan.standards.length > 0) {
      const matchFn = (reqS: StandardMention) => cand.allStandards.some((cs) => standardMatches(reqS, cs));
      if (!(plan.standardsDisjunctive ? plan.standards.some(matchFn) : plan.standards.every(matchFn))) continue;
      stdBonus = 0.12;
    }
    let verBonus = 0;
    if (plan.versions.length > 0) {
      const verOk = plan.versions.every((rv) => cand.allVersions.some((cv) => rv.major === cv.major && (rv.minor === null || rv.minor === cv.minor)));
      if (!verOk) continue;
      verBonus = 0.08;
    }
    if (plan.years.length > 0) {
      if (!plan.years.every((yr) => coversYear(cand.combinedText, yr))) continue;
      verBonus += 0.06;
    }
    if (namedProductPattern &&
        !namedProductPattern.test(`${cand.row.text}\n${cand.headingText}\n${cand.row.filename}`)) continue;

    let attributes: SellerDocumentAttribute[] = [];
    if (plan.attributes.length > 0) {
      let clauses = documentEvidenceClauses(cand.row.text);
      if (plan.models.length > 0 && cand.effectiveModels.filter((model) => !model.isSeries).length > 1) {
        let modelInScope = false;
        clauses = clauses.filter((clause) => {
          const { spans: standards } = extractStandards(clause);
          const { spans: versions } = extractVersions(clause, true);
          const explicit = extractModels(clause, [...standards, ...versions]).filter((model) => !model.isSeries);
          if (explicit.length > 0) {
            modelInScope = explicit.length === 1 &&
              plan.models.some((requested) => modelMatches(requested, explicit[0], knownExactModels) !== null);
          }
          return modelInScope;
        });
      }
      attributes = plan.attributes.filter((attribute) =>
        clauses.some((clause) => hasDocumentAttributeValue(clause, attribute)),
      );
      // A different chunk can supply the rest of a multipart answer (e.g. packaging).
      // Require the recognized values across the set, not in every individual chunk.
    }

    const bodyForTerms = `${cand.row.text} ${cand.headingText}`;
    const termHits = plan.queryTerms.reduce(
      (acc, term) => acc + (new RegExp(`(?<![A-Za-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'iu').test(bodyForTerms) ? 1 : 0),
      0,
    );
    const termCoverage = plan.queryTerms.length > 0 ? termHits / plan.queryTerms.length : 0;
    const softTermBonus = termHits > 0 ? Math.min(termHits * 0.08 + termCoverage * 0.12, 0.32) : 0;
    const cosine = Math.max(0, Math.min(1, 1 - cand.row.dist));
    const lexScore = Math.min(Math.max(cand.row.lexRank, 0), 1.5) * 0.3;
    const score = 0.7 * cosine + lexScore + modelBonus + stdBonus + verBonus + softTermBonus;
    verified.push({ verifiedSubject: matchedSubjects.join(', ') || undefined, id: cand.row.id, documentId: cand.row.documentId, filename: cand.row.filename, seq: cand.row.seq, text: cand.row.text, score: Number(score.toFixed(6)), attributes });
  }
  verified.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  let hits = verified.slice(0, limit);
  const missing = new Set(plan.attributes);
  for (const hit of hits) for (const attribute of hit.attributes) missing.delete(attribute);

  if (missing.size > 0) {
    // A lower-ranked chunk may be the only evidence for one part of the question.
    const required = new Set(plan.attributes);
    const selected = new Set<(typeof verified)[number]>();
    for (const hit of verified) {
      if (!hit.attributes.some((attribute) => required.has(attribute))) continue;
      selected.add(hit);
      for (const attribute of hit.attributes) required.delete(attribute);
      if (required.size === 0 || selected.size === limit) break;
    }
    if (required.size > 0) return [];
    hits = verified.filter((hit) => {
      if (selected.has(hit)) return true;
      if (selected.size === limit) return false;
      selected.add(hit);
      return true;
    });
  }
  return hits.map(({ id: _id, ...result }) => result);
}
