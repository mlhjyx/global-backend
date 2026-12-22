/**
 * 卖家资料检索轻量校验与重排：
 * 核验结构化标识符、文档生命周期，以及已识别的属性问题是否有正文证据。
 */

import { readChunkHeadingPath } from '../company/claim-evidence-grounding';
import {
  documentEvidenceClauses,
  hasDocumentAttributeValue,
  mentionsDocumentField,
  requestedDocumentAttributes,
  SHORT_FIELD_MODIFIER,
  type SellerDocumentAttribute,
} from './seller-document-attribute-evidence';

export interface ModelMention {
  raw: string; compact: string; baseCompact: string; tier: string | null; isSeries: boolean; sharedList?: string;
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
  return readChunkHeadingPath(meta)?.join(' ') ?? '';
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
  const source = stripSupersedes ? text.replace(SUPERSEDES_CLAUSE_RE, (match) => ' '.repeat(match.length)) : text;
  const versions: VersionMention[] = [];
  const spans: Span[] = [];
  const seen = new Set<string>();
  const push = (raw: string, major: string, minor: string | null, start: number, end: number) => {
    spans.push({ start, end });
    const key = JSON.stringify([major, minor]);
    if (!seen.has(key)) {
      seen.add(key);
      versions.push({ raw, major, minor });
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
  const seen = new Map<string, ModelMention>();
  const add = (item: ModelMention) => {
    const key = `${item.compact}:${item.isSeries ? 'S' : 'M'}`;
    const prior = seen.get(key);
    if (prior) {
      // A separate mention cannot gain shared attribution from a list elsewhere.
      if (prior.sharedList !== item.sharedList) delete prior.sharedList;
      return;
    }
    seen.set(key, item);
    models.push(item);
  };
  const slashRe =
    /(?<![A-Za-z0-9])([A-Za-z]{1,16})[- ]?(\d{2,6})([A-Za-z]{0,3})((?:\s*\/\s*(?:\d{2,6}[A-Za-z]{0,3}|[A-Za-z]{1,3}))+)(?![A-Za-z0-9])/gu;
  for (const m of text.matchAll(slashRe)) {
    const [start, end, prefix] = [m.index!, m.index! + m[0].length, m[1].toUpperCase()];
    if (overlaps(consumed, start, end) || STANDARD_PREFIXES.has(prefix) || NON_MODEL_PREFIX.has(prefix)) continue;
    consumed.push({ start, end });
    const firstCompact = `${prefix}${m[2]}${(m[3] ?? '').toUpperCase()}`;
    add({ raw: `${prefix}-${m[2]}${m[3] ?? ''}`, compact: firstCompact, baseCompact: firstCompact, tier: null, isSeries: false, sharedList: m[0] });
    for (const part of m[4].split('/').map((s) => s.trim()).filter(Boolean)) {
      const up = part.toUpperCase();
      const compact = /^\d/u.test(up) ? `${prefix}${up}` : `${prefix}${m[2]}${up}`;
      add({ raw: `${prefix}-${up}`, compact, baseCompact: compact, tier: null, isSeries: false, sharedList: m[0] });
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

type Edition = { major?: string; minor?: string; revision?: string };
type Evidence = { subject: string; edition: Edition; attributes: SellerDocumentAttribute[] };
type RankedPassage = VerifiedSearchResult & {
  verifiedSubject?: string;
  tentative: boolean;
  coverage: Map<string, SellerDocumentAttribute[]>;
};

// A revision can qualify a numeric version. Two different revisions cannot
// describe a single edition. A bare major can be refined, explicit .0 cannot.
function editionOf(mentions: VersionMention[]): Edition | null {
  const edition: Edition = {};
  for (const v of mentions) {
    if (v.major.startsWith('REV:')) {
      if (edition.revision && edition.revision !== v.major) return null;
      edition.revision = v.major;
    } else {
      if (edition.major && edition.major !== v.major) return null;
      edition.major = v.major;
      if (v.minor !== null) {
        if (edition.minor !== undefined && edition.minor !== v.minor) return null;
        edition.minor = v.minor;
      }
    }
  }
  return edition;
}

function refineEdition(base: Edition, observed: Edition[]): Edition {
  const result = { ...base };
  const fields = ['major', 'minor', 'revision'] as const;
  const compatible = observed.filter((e) =>
    fields.every((k) => !base[k] || !e[k] || base[k] === e[k]));
  for (const field of fields) {
    const values = new Set(compatible.map((e) => e[field]).filter(Boolean));
    if (values.size > 1) return base;
    if (values.size === 1) result[field] = [...values][0];
  }
  return result;
}

function matchesMinor(required: string | null | undefined, actual: string | null | undefined, allowBare: boolean) {
  return required == null || required === actual || (required === '0' && actual == null && allowBare);
}

// Compare whole phrases after applying identical punctuation and case folding.
function productWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Retain parenthetical qualifications. Only explicit references point
// outside the current fact. Preserve the original text for model review.
function subjectText(text: string): string {
  return text.replace(/[(（]\s*(?:(?:also\s+)?see\b|refer\s+to\b|replaces\b|supersedes\b|参?见|替代|取代)(?:[^()（）]|[(（][^()（）]*[)）])*[)）]/giu, ' ');
}

// A generic product heading or self-reference does not change the named
// product. Only a distinct proper name in the same position is conflicting.
function namedScope(text: string, name: string): true | { prefix: string; offset: number } | undefined {
  const [brand, ...kind] = name.split(' ');
  // Keep punctuation as a boundary. Split only a hyphen within a word
  // the same way as productWords does for a hyphenated query.
  const tokens = [...text.replace(/(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/gu, ' ')
    .matchAll(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)];
  let matched: true | undefined;
  for (let i = 0; i + kind.length < tokens.length; i++) {
    if (!kind.every((word, offset) => tokens[i + 1 + offset][0].toLowerCase() === word)) continue;
    const prefix = tokens[i][0].toLowerCase();
    if (prefix === brand) matched = true;
    else if (/^[A-Z]/u.test(tokens[i][0]) && !EN_GRAMMAR_STOPWORDS.has(prefix) &&
        !SHORT_FIELD_MODIFIER.test(prefix + ' ')) return { prefix, offset: tokens[i].index };
  }
  return matched;
}

function passageEvidence(
  plan: SearchQueryPlan, row: SearchCandidateRow, models: ModelMention[],
  metadata: VersionMention[], head: VersionMention[], known: Set<string>, members: readonly ModelMention[],
  productName: string, inheritedName: boolean,
) {
  const result: Evidence[] = [];
  let tentative = false;
  if (!plan.attributes.length) return { evidence: result, tentative };
  // The first active chunk can be a change log or an older product row.
  // It may supply defaults, but never veto an explicitly labelled clause.
  const resolve = (local: VersionMention[]) => {
    const stated = [...metadata, ...local];
    return editionOf([...stated, ...head]) ?? editionOf(stated);
  };
  const documentEdition = resolve([]);
  let edition = documentEdition;
  let subjects = models.filter((m) => !m.isSeries);
  if (!subjects.length) subjects = models;
  const matches = (m: ModelMention) => plan.models.filter((q) => modelMatches(q, m, known));
  const local = 'document:' + row.documentId;
  const fullName = inheritedName || (productName && [row.text, extractHeadingText(row.meta), row.filename]
    .some((text) => (' ' + productWords(text) + ' ').includes(' ' + productName + ' ')));
  // An explicit product on a row overrides a broader document title.
  const headings = readChunkHeadingPath(row.meta) ?? [];
  let relevant = true;
  if (productName) {
    for (const heading of headings) {
      const title = subjectText(heading);
      const owner = namedScope(title, productName);
      // A field subheading can start with a capitalized modifier. Defer
      // uncertain language to review, retaining the explicit parent.
      if (typeof owner === 'object' && relevant && fullName && mentionsDocumentField(title, plan.attributes)) {
        tentative = true;
        continue;
      }
      if (owner) relevant = owner === true;
    }
  }
  let text = subjectText(row.text);
  if (productName) {
    // Resolve a complete annotation before splitting on its punctuation.
    // Keep the source intact for review. Only a separately attributed fact
    // or a comparison with the same dimension survives a competing name.
    text = text.replace(/[(（](?:[^()（）]|[(（][^()（）]*[)）])*[)）]/gu, (note, index: number) => {
      if (typeof namedScope(note, productName) !== 'object') return note;
      const prefix = documentEvidenceClauses(text.slice(0, index)).at(-1) ?? '';
      const stated = namedScope(prefix, productName) === true;
      const comparison = plan.attributes.some((attr) => hasDocumentAttributeValue(prefix, attr) &&
        (stated || (fullName && hasDocumentAttributeValue(note, attr))));
      return comparison ? ' ' : note;
    });
  }
  let alternative: string | undefined;
  for (let clause of documentEvidenceClauses(text)) {
    if (productName) {
      const owner = namedScope(clause, productName);
      if (typeof owner === 'object') {
        const before = clause.slice(0, owner.offset);
        const priorFact = plan.attributes.some((attr) => hasDocumentAttributeValue(before, attr));
        const sameSubject = alternative === owner.prefix;
        const prose = fullName && (sameSubject || (relevant && !result.some(e => e.attributes.length))) &&
          !/[:：=|()（）]/u.test(clause) && mentionsDocumentField(clause, plan.attributes);
        relevant = false;
        if (priorFact && !/[(（][^()（）]*$/u.test(before) && namedScope(before, productName) === true) {
          clause = before;
        } else if (prose && !priorFact) {
          // Multiple sentences from the same uncertain subject may be
          // reviewed together, but never lend their scope to a bare field.
          alternative = owner.prefix;
          tentative = true;
        } else continue;
      } else if (owner) {
        if (alternative && result.some(e => e.attributes.length)) continue;
        alternative = undefined;
        relevant = true;
        if (!result.some(e => e.attributes.length)) tentative = false;
      } else if (!relevant) continue;
    }
    const version = extractVersions(clause, true);
    const explicit = extractModels(clause, [...extractStandards(clause).spans, ...version.spans]);
    if (explicit.length) {
      const concrete = explicit.filter((m) => !m.isSeries);
      const next = concrete.length ? concrete : explicit;
      if (subjects.length !== next.length || next.some((m, i) =>
        m.compact !== subjects[i].compact || m.isSeries !== subjects[i].isSeries)) edition = documentEdition;
      subjects = next;
    }
    if (version.versions.length) edition = resolve(version.versions);
    if (!edition) continue;
    if (subjects.length > 1 && !subjects.every((m) => m.sharedList && m.sharedList === subjects[0].sharedList)) continue;
    const attributes = plan.attributes.filter((attr) => hasDocumentAttributeValue(clause, attr));
    if (!subjects.length && !plan.models.length) {
      // Short mentions can share context within this document. Only full
      // product names can connect two documents without a model code.
      result.push({ subject: local, edition, attributes });
      if (fullName) result.push({ subject: 'name:' + productName, edition, attributes });
    }
    for (const m of subjects) {
      const requested = matches(m);
      if (plan.models.length && !requested.length) continue;
      if (m.isSeries) {
        const exact = requested.filter((q) => !q.isSeries);
        if (exact.length) {
          for (const q of exact) result.push({ subject: q.compact, edition, attributes });
          continue;
        }
      }
      if (m.isSeries && (!plan.models.length || requested.some((q) => q.isSeries))) {
        // A common series clause supports each member, never the reverse.
        for (const member of members) {
          if (modelMatches(m, member, known)) result.push({ subject: member.compact, edition, attributes });
        }
      }
      const subject = m.isSeries ? 'series:' + m.compact : m.compact;
      result.push({ subject, edition, attributes });
    }
  }
  return { evidence: result, tentative };
}

export function verifyAndRankSearchCandidates(
  plan: SearchQueryPlan,
  rows: SearchCandidateRow[],
  limit: number,
  now: Date = new Date(),
  answerLimit: number = limit,
): RankedPassage[] {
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

      const body = subjectText(row.text);
      const { standards: bodyStds, spans: rawStdSpans } = extractStandards(row.text);
      const bodyStdSpans = body === row.text ? rawStdSpans : extractStandards(body).spans;
      const { standards: metaStds } = extractStandards(`${headingText}\n${filenameStem}`);
      const allStandards = [...bodyStds, ...metaStds.filter((s) => !bodyStds.some((b) => b.compact === s.compact))];

      const { versions: bodyVers, spans: bodyVerSpans } = extractVersions(body, true);
      const sections = [...(readChunkHeadingPath(row.meta) ?? [])].reverse().map(subjectText);
      const sectionVersions = sections.map((title) => extractVersions(title, true).versions)
        .find((versions) => versions.length) ?? [];
      const fileVersions = extractVersions(filenameStem, true).versions;
      const combined = [...sectionVersions, ...fileVersions];
      const metaVers = editionOf(combined) ? combined : sectionVersions.length ? sectionVersions : fileVersions;
      const first = headUsable && row.docHeadText !== row.text ? extractVersions(subjectText(row.docHeadText!), true).versions : [];

      const bodyModels = extractModels(body, [...bodyStdSpans, ...bodyVerSpans]);
      // Section headings are ordered outermost first. A child SKU replaces
      // the parent SKU, while a generic subheading inherits its parent.
      const headingModels = sections
        .map((title) => extractModels(title)).find((models) => models.length) ?? [];
      const filenameModels = extractModels(filenameStem);
      const rawHeadModels = row.seq > 0 && headUsable ? extractModels(subjectText(row.docHeadText!)) : [];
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

      // A first paragraph about a different SKU cannot determine this row's edition.
      const headSubjects = rawHeadModels.filter((m) => !m.isSeries);
      const headKeys = headSubjects.length ? headSubjects : rawHeadModels;
      const sameSubject = !headKeys.length || (headKeys.length === 1 &&
        effectiveModels.every((m) => m.compact === headKeys[0].compact ||
          (headKeys[0].isSeries && modelMatches(headKeys[0], m, new Set()) !== null)));
      const headVers = sameSubject && editionOf(first) ? first : [];
      const localVersions = [...bodyVers, ...metaVers];
      const allVersions = editionOf([...localVersions, ...headVers]) ? [...localVersions, ...headVers] : localVersions;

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
        row, headingText, headUsable, effectiveModels, allStandards, allVersions, metaVers, headVers, docSubjectModels, supersededMajors,
        // A mixed history cannot supply defaults, but it can disprove a bare-version inference.
        versionHistory: first, headKeys,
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
  const members = new Map<string, Map<string, ModelMention>>();
  const selectedSeries = plan.models.filter((m) => m.isSeries);
  const seriesMembers = new Map<string, ModelMention>();
  for (const { row, effectiveModels } of surviving) {
    const local = members.get(row.documentId) ?? new Map<string, ModelMention>();
    for (const m of effectiveModels) {
      if (m.isSeries) continue;
      knownExactModels.add(m.compact);
      local.set(m.compact, m);
      if (selectedSeries.some((series) => modelMatches(series, m, knownExactModels))) {
        seriesMembers.set(m.compact, m);
      }
    }
    members.set(row.documentId, local);
  }

  // Series declarations and their revision histories must cover the same
  // set of members, including members retrieved from another document.
  const selectedMembers = [...seriesMembers.values()];
  const membersFor = (doc: string) => selectedSeries.length
    ? selectedMembers : [...(members.get(doc)?.values() ?? [])];

  // Track the observed editions once per document and subject. Apply
  // series history to its known members, never to unrelated SKUs.
  const history = new Map<string, Set<string>>();
  function recordVersions(doc: string, models: ModelMention[], versions: VersionMention[]) {
    if (!versions.length) return;
    const keys = new Set<string>();
    if (!models.length) keys.add('');
    for (const m of models) {
      keys.add(m.compact);
      if (!m.isSeries) continue;
      for (const member of [...membersFor(doc), ...plan.models]) {
        if (modelMatches(m, member, knownExactModels)) keys.add(member.compact);
      }
    }
    const majors = new Set(versions.filter((v) => !v.major.startsWith('REV:')).map((v) => v.major));
    const revisionKey = majors.size === 1 ? 'REV:' + [...majors][0] : 'REV:';
    for (const v of versions) {
      if (!v.major.startsWith('REV:') && v.minor === null) continue;
      for (const subject of keys) {
        const key = JSON.stringify([doc, subject, v.minor === null ? revisionKey : v.major]);
        const values = history.get(key) ?? new Set<string>();
        values.add(v.minor ?? v.major);
        history.set(key, values);
      }
    }
  }
  function recordHistory(doc: string, text: string, scope: ModelMention[], versions: VersionMention[]) {
    if (!versions.length) return;
    if (scope.length < 2 || scope.every((m) => m.sharedList && m.sharedList === scope[0].sharedList)) {
      recordVersions(doc, scope, versions);
      return;
    }
    // Multi-product rows bind versions to the last explicit subject, not
    // every product in the row.
    let subjects = scope;
    for (const clause of documentEvidenceClauses(subjectText(text))) {
      const local = extractVersions(clause, true);
      const owners = extractModels(clause, [...local.spans, ...extractStandards(clause).spans]);
      if (owners.length) subjects = owners;
      recordVersions(doc, subjects, local.versions);
    }
  }
  for (const { row, effectiveModels, allVersions, versionHistory, headKeys } of surviving) {
    recordHistory(row.documentId, row.text, effectiveModels, allVersions);
    recordHistory(row.documentId, row.docHeadText ?? '', headKeys, versionHistory);
  }
  function conflicting(doc: string, subject: string, major: string | undefined, value = '0') {
    if (!major) return false;
    return ['', subject.replace(/^series:/u, '')].some((key) => {
      const values = history.get(JSON.stringify([doc, key, major]));
      const unscoped = major.startsWith('REV:') ? history.get(JSON.stringify([doc, key, 'REV:'])) : undefined;
      return (unscoped && unscoped.size > 1) || (values && (values.size > 1 || !values.has(value)));
    });
  }
  const nameStart = plan.namedProduct ? plan.rawQuery.lastIndexOf(plan.namedProduct) : -1;
  const productName = nameStart < 0 ? '' : productWords(plan.rawQuery.slice(nameStart));
  const namedProductPattern = plan.namedProduct
    ? new RegExp(`(?<![A-Za-z0-9-])${plan.namedProduct.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![A-Za-z0-9-])`, 'iu')
    : null;
  const verified: Array<Omit<RankedPassage, 'coverage'> & { id: string; evidence: Evidence[] }> = [];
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
      const verOk = plan.versions.every((rv) => cand.allVersions.some((cv) => rv.major === cv.major &&
        matchesMinor(rv.minor, cv.minor, !conflicting(cand.row.documentId, '', rv.major) &&
          !cand.effectiveModels.some((m) => conflicting(cand.row.documentId, m.compact, rv.major)))));
      if (!verOk && !plan.attributes.length) continue;
      if (verOk) verBonus = 0.08;
    }
    if (plan.years.length > 0) {
      if (!plan.years.every((yr) => coversYear(cand.combinedText, yr))) continue;
      verBonus += 0.06;
    }
    // A version annotation is already checked as an edition. It is not
    // part of the product name and must not hide an otherwise exact title.
    let title = productName && cand.headUsable ? cand.row.docHeadText ?? '' : '';
    if (title) {
      const { spans, versions } = extractVersions(title);
      if (editionOf(versions)) {
        for (const { start, end } of spans.sort((a, b) => b.start - a.start)) {
          title = title.slice(0, start) + ' ' + title.slice(end);
        }
      }
      title = productWords(title);
    }
    const inheritedName = !!productName && (title === productName || (title.startsWith(productName + ' ') &&
      /^(?:(?:user|service|product|technical|warranty) )?(?:manual|terms|datasheet|data sheet|specifications?|guide|overview)$/u
        .test(title.slice(productName.length + 1))));
    if (namedProductPattern && !inheritedName &&
        ![cand.row.text, cand.headingText, cand.row.filename].some((value) => namedProductPattern.test(value))) continue;

    const { evidence, tentative } = passageEvidence(
      plan, cand.row, cand.effectiveModels, cand.metaVers, cand.headVers, knownExactModels,
      membersFor(cand.row.documentId),
      productName, inheritedName,
    );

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
    verified.push({
      evidence, tentative, verifiedSubject: matchedSubjects.join(', ') || undefined,
      id: cand.row.id, documentId: cand.row.documentId, filename: cand.row.filename,
      seq: cand.row.seq, text: cand.row.text, score: Number(score.toFixed(6)),
    });
  }
  // Reserve direct evidence before ambiguous alternatives in both windows.
  verified.sort((a, b) => Number(a.tentative) - Number(b.tentative) ||
    b.score - a.score || a.id.localeCompare(b.id));
  const editions = new Map<string, Edition[]>();
  for (const hit of verified) {
    for (const { subject, edition } of hit.evidence) {
      const key = JSON.stringify([hit.documentId, subject]);
      const seen = editions.get(key) ?? [];
      if (!seen.includes(edition)) seen.push(edition);
      editions.set(key, seen);
    }
  }
  const required = plan.attributes.length ? editionOf(plan.versions) : {};
  if (!required) return [];
  const ranked = verified.map(({ id: _id, evidence, ...hit }) => {
    const coverage = new Map<string, SellerDocumentAttribute[]>();
    for (const { subject, edition, attributes } of evidence) {
      const local = editions.get(JSON.stringify([hit.documentId, subject])) ?? [];
      const resolved = refineEdition(edition, local);
      const allowBare = !conflicting(hit.documentId, subject, resolved.major);
      if (!edition.minor && resolved.minor &&
          conflicting(hit.documentId, subject, resolved.major, resolved.minor)) continue;
      if (!edition.revision && resolved.revision &&
          conflicting(hit.documentId, subject, 'REV:' + (resolved.major ?? ''), resolved.revision)) continue;
      if (required.minor === '0' && !edition.minor && !allowBare) continue;
      if ((required.revision && required.revision !== resolved.revision) ||
          (required.major && required.major !== resolved.major) ||
          !matchesMinor(required.minor, resolved.minor, allowBare)) continue;
      const key = subject + '\\0' + JSON.stringify([resolved.major, resolved.minor ?? (resolved.major && allowBare ? '0' : required.minor), resolved.revision]);
      const fields = coverage.get(key) ?? [];
      for (const attr of attributes) if (!fields.includes(attr)) fields.push(attr);
      coverage.set(key, fields);
    }
    return { ...hit, coverage };
  }).filter((hit) => !plan.versions.length || !plan.attributes.length || hit.coverage.size > 0);
  return selectVerifiedPassages(ranked, plan.attributes, limit, true, answerLimit, plan.models.length > 1);
}

// Keep the shortest path for each subset within the current ranked prefix.
// Nine supported attributes give at most 512 states.
function coveringPassages<T extends RankedPassage>(
  group: T[], scope: string | null, attributes: SellerDocumentAttribute[], limit: number,
): T[] {
  const best = new Map<number, T[]>([[0, []]]);
  const full = (1 << attributes.length) - 1;
  for (const hit of group) {
    const fields = scope === null ? [...hit.coverage.values()].flat() : hit.coverage.get(scope) ?? [];
    const mask = attributes.reduce((bits, attr, i) => fields.includes(attr) ? bits | (1 << i) : bits, 0);
    if (!mask) continue;
    for (const [state, path] of best) {
      const next = state | mask;
      if (next === state || path.length >= limit || (best.get(next)?.length ?? Infinity) <= path.length + 1) continue;
      best.set(next, [...path, hit]);
    }
    // The earliest complete prefix keeps a lower-ranked duplicate from
    // displacing a better set of complementary passages that fits the limit.
    const complete = best.get(full);
    if (complete) return complete;
  }
  return [];
}

/** Reserve complete answers in relevance order before filling the remaining window. */
export function selectVerifiedPassages<T extends RankedPassage>(
  hits: T[], attributes: SellerDocumentAttribute[], limit: number, beforeReview = false, answerLimit = limit,
  compareModels = false,
): T[] {
  if (!attributes.length) return hits.slice(0, limit);
  const groups = new Map<string, T[]>();
  for (const hit of hits) {
    for (const [key, fields] of hit.coverage) {
      if (!fields.length) continue;
      const group = groups.get(key) ?? [];
      group.push(hit);
      groups.set(key, group);
    }
  }
  const selected = new Set<T>();
  const supported = new Set<string>();
  for (const [scope, group] of groups) {
    const missing = attributes.filter((attr) =>
      !group.some((hit) => selected.has(hit) && hit.coverage.get(scope)?.includes(attr)));
    if (!missing.length) {
      supported.add(scope);
      continue;
    }
    if (attributes.length === 1 && selected.size && !compareModels) continue;
    const cover = coveringPassages(group, scope, missing, Math.min(answerLimit, limit - selected.size));
    if (!cover.length) continue;
    for (const hit of cover) selected.add(hit);
    supported.add(scope);
    if (selected.size === limit) break;
  }
  // A named product can be supported across documents. Keep same-document
  // context for those very fragments, without using it to certify new answers.
  for (const hit of selected) {
    for (const [key, fields] of hit.coverage) {
      if (fields.length && key.startsWith('document:')) supported.add(key);
    }
  }
  // Keep unverified context available for review, never use a mixed-subject
  // cover to certify an answer after the model has selected its evidence.
  if (!selected.size && beforeReview) {
    for (const hit of coveringPassages(hits, null, attributes, limit)) selected.add(hit);
  }
  if (!selected.size) return [];
  // A single tentative passage can cover every field on paper. Preserve
  // the highest ranked direct evidence for each field before adding context.
  if ([...selected].some(hit => hit.tentative)) {
    for (const scope of supported) {
      const remaining = new Set(attributes);
      for (const hit of groups.get(scope) ?? []) {
        if (selected.size === limit || !remaining.size) break;
        if (hit.tentative) continue;
        const fields = hit.coverage.get(scope) ?? [];
        if (!fields.some(field => remaining.has(field))) continue;
        selected.add(hit);
        for (const field of fields) remaining.delete(field);
      }
    }
  }
  // Preserve the selected subjects' own context first. A second subject
  // cannot use the remaining slots at the expense of the first one's terms.
  for (const hit of hits) {
    if (selected.size === limit) break;
    if (beforeReview || [...hit.coverage.keys()].some((key) => supported.has(key))) selected.add(hit);
  }
  if (attributes.length === 1 && selected.size < limit) {
    for (const [key, facts] of groups) {
      if (selected.size === limit) break;
      if (supported.has(key)) continue;
      selected.add(facts[0]);
      for (const hit of hits) {
        if (selected.size === limit) break;
        if (hit.coverage.has(key)) selected.add(hit);
      }
    }
  }
  return hits.filter((hit) => selected.has(hit));
}
