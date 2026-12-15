import { documentFactKey } from '../claim/document-fact-key';
import type { CatalogOutput, CatalogPage } from '../common/catalog-page';
import type { Chunk, ChunkMeta, ChunkSourceKind } from '../common/chunker';
import type { Metrics } from '../common/document-reader';
import {
  MAX_DOCUMENT_CLAIM_QUOTE_CHARS,
  MAX_DOCUMENT_CLAIM_STATEMENT_CHARS,
} from '../claim/document-claim-basis';
import {
  extractModelCodes,
  extractQuantities,
  hasValidQuoteBoundaries,
  isClaimGroundedInQuote,
  quantitiesMatch,
} from '../company/claim-evidence-grounding';
import {
  extractCatalogOrderingCodes,
  locateQuoteByteRange,
} from './seller-document-claim-extractor';

export type CatalogCell = [string, string];

export interface CatalogProductRow {
  model: string;
  rawModel: string;
  orderingCode?: string;
  discriminator?: string;
  siblingDisambiguated?: boolean;
  confidence: number;
  quote: string;
  cells: CatalogCell[];
  page: number;
  sha256: string;
  visual: boolean;
  /** Exact verbatim substring of the page's pdftotext -layout text when line-aligned. */
  verifiedQuote?: string;
  /** Real pdftotext line matching the model or rawQuote (even when unverified/visual). */
  layerExcerpt?: string;
}

export interface CatalogFactRow {
  kind: string;
  fact: string;
  confidence: number;
  quote: string;
  page: number;
  sha256: string;
  visual: boolean;
  /** Exact verbatim substring of the page's pdftotext -layout text when verified. */
  verifiedQuote?: string;
  /** Real pdftotext line matching rawQuote when available. */
  layerExcerpt?: string;
}

export interface CatalogSourcedItem {
  value: string;
  page: number;
  quote?: string;
  model?: string;
}

export interface CatalogPageSummary {
  page: number;
  topic: string;
  visuals?: ('photo' | 'diagram' | 'certificate')[];
  hasTextLayer: boolean;
  sha256: string;
  manualSpotCheck?: boolean;
  failureReason?: string;
}

export interface CatalogManualSpotCheckPage {
  page: number;
  reason: string;
  note: string;
}

export interface CatalogDocumentInfo {
  kind?: string;
  language?: string;
  version?: string;
  published?: string;
  validUntil?: string;
  names: CatalogSourcedItem[];
  contacts: CatalogSourcedItem[];
  quotes: { page: number; quote: string }[];
}

export interface CatalogConflictSummary {
  model: string;
  field: string;
  values: string[];
}

export interface CatalogProductSummary {
  model: string;
  pages: number[];
  attributeCount: number;
  conflictCount: number;
  visual: boolean;
}

export interface CatalogMetaSummary {
  documentInfo: CatalogDocumentInfo;
  buyerClues: {
    buyerTypes: CatalogSourcedItem[];
    industries: CatalogSourcedItem[];
    targetMarkets: CatalogSourcedItem[];
  };
  products: CatalogProductSummary[];
  conflicts: CatalogConflictSummary[];
  staged: {
    contacts: CatalogSourcedItem[];
    names: CatalogSourcedItem[];
    sellingPoints: CatalogSourcedItem[];
    uncertain: { page: number; text: string }[];
    promotions: { page: number; text: string }[];
    visualPages: { page: number; visuals: ('photo' | 'diagram' | 'certificate')[]; sha256: string }[];
    manualSpotCheckPages: CatalogManualSpotCheckPage[];
  };
  pages: CatalogPageSummary[];
}

export interface CatalogDraftSpec {
  key: string;
  type: string;
  statement: string;
  chunkSeq: number;
  quote: string;
  quoteStartByte: number;
  quoteEndByte: number;
  confidence: number;
  extractionSource: 'model_verified' | 'vision_transcribed';
  sourceKind: ChunkSourceKind;
  pageNumber: number;
  pageImageSha256?: string;
  pages: number[];
  conflicts: string[];
}

export interface CatalogCitationChunk extends Chunk {
  meta: ChunkMeta & { catalogRun: string };
}

export interface CatalogPagePreview {
  page: number;
  topic: string;
  summary?: string;
  hasTextLayer: boolean;
  productsCount: number;
  factsCount: number;
  sampleModels: string[];
  sampleFacts: string[];
  hasImage?: boolean;
  status: 'done' | 'failed';
  failureReason?: string;
}

export interface CatalogStageChunk extends Chunk {
  meta: ChunkMeta & {
    catalogStage: string;
    segmentStart: number;
    productRows: CatalogProductRow[];
    factRows?: CatalogFactRow[];
    pageLayers?: Record<string, string>;
  };
}

export interface CatalogPageCacheEntry {
  page: number;
  sha256: string;
  output: CatalogOutput;
}

export interface CatalogPageCacheChunk extends Chunk {
  meta: ChunkMeta & {
    catalogPageCache: true;
    promptVersion: string;
    pages: CatalogPageCacheEntry[];
  };
}

const MAX_QUOTE_CHARS = Math.min(1850, MAX_DOCUMENT_CLAIM_QUOTE_CHARS - 100);
const MAX_QUOTE_BYTES = 7200;
const MAX_STATEMENT_CHARS = Math.min(3900, MAX_DOCUMENT_CLAIM_STATEMENT_CHARS - 100);
const MAX_CITATION_CHUNK_BYTES = 32_000;
const SPARSE_TEXT_LAYER_CHARS = 40;

const clean = (s: string) => s.trim().replace(/\s+/gu, ' ');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
// Preserve exponent boundaries before NFKC turns 10⁶ into 106.
const normalizeNumericText = (s: string) =>
  normalizeFractions(s).replace(/10([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/gu, '10^$1').normalize('NFKC');
const normForMatch = (s: string) =>
  normalizeNumericText(s)
    .replace(/[−–—]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

const UNICODE_FRACTIONS: Record<string, string> = {
  '¼': '1/4',
  '½': '1/2',
  '¾': '3/4',
  '⅛': '1/8',
  '⅜': '3/8',
  '⅝': '5/8',
  '⅞': '7/8',
  '⅓': '1/3',
  '⅔': '2/3',
};

const normalizeFractions = (s: string) =>
  s.replace(/(\p{Nd}?)([¼½¾⅛⅜⅝⅞⅓⅔])/gu, (_, digit: string, fraction: string) =>
    digit ? `${digit} ${UNICODE_FRACTIONS[fraction]}` : UNICODE_FRACTIONS[fraction]!,
  );

// NFKC flattens superscripts. Never use a pool of unrelated digits to prove an exponent.
const exponentRisk = /(?:[×·xX*]\s*10\s*[+−–-]?\d{1,2}(?!\d)|(?<!\d)10\s*(?:\^|[⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]|[−–-]\d{1,2}(?!\d))|\d[eE][+−-]\d+)/u;

const CONDITION_SUFFIX_RE =
  /^(.*?)(?:\s*[(（[]|\s+[-–—/]?\s*)(STC|NOCT|NMOT|BNPI|PTC|BSTC|AM1\.5G|\d+(?:\.\d+)?\s*(?:W\/m²|°C|℃))\s*[)）\]]?(?:\s+\d+(?:\.\d+)?\s*W)?$/iu;

const ORDERING_FIELD_RE =
  /^(?:order(?:ing)?\s*(?:no\.?|code|number)|part\s*(?:number|no\.?)|code\s*(?:no\.?|number)|item\s*(?:no\.?|code|number)|订货(?:号|编号)|料号|货号)$/iu;

const SELLING_POINT_FIELD_RE =
  /^(?:卖点|产品卖点|核心卖点|差异化卖点|产品优势|主要优势|产品特点|核心特点|selling\s*points?|key\s*features?|highlights?|advantages?)$/iu;

const DISCRIMINATOR_FIELD_RE =
  /^(?:dn|nominal\s*diameter(?:\s*,?\s*dn)?|diameter|bore(?:\s*size)?|size|length|stroke|type|variant(?:\s*code)?|option|rod(?:\s*type)?|seal(?:\s*type)?|mounting|series|catalog(?:ue)?\s*page|index\s*page|page|grade|class|voltage|power|rating|style|configuration|construction|model|code|part|通径|公称通径|缸径|行程|长度|规格|型号|变型|类型|结构|目录页)/iu;

const SERIES_OR_GENERIC_MODEL_RE =
  /\b(?:series|family|line|range|types?|models?|bearings?|valves?|cylinders?|sensors?|actuators?|units?)\b|系列|家族|通用|[□▢■⬜*\ue000-\uf8ff]|\b\d{2,5}\s*[-–—~]\s*\d{2,5}/iu;

const LEADING_MODEL_HEADER_RE =
  /^(?:原始)?(?:产品)?(?:型号|系列|型号或系列|系列或型号|型号\/系列|产品型号|原始型号或明确系列名|model|series|model\/series|part\s*(?:no\.?|number))$/iu;
const LEADING_QUOTE_HEADER_RE = /^(?:本页)?(?:逐字)?(?:短)?(?:引文|原文|出处|quote)$/iu;
const LEADING_CONF_HEADER_RE = /^(?:置信度|可信度|confidence|conf)$/iu;

const NON_NUMERIC_STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'for', 'and', 'or', 'with', 'by', 'at', 'on', 'as',
  'is', 'are', 'be', 'per', 'from', 'up', 'all', 'na', 'n/a', 'approx', 'min', 'max', 'typ',
  'nom', 'std', 'etc', 'see', 'refer', 'page', 'pages', 'type', 'types', 'series', 'size', 'sizes',
]);

const PURE_UNIT_WORDS = new Set([
  'mm', 'cm', 'm', 'km', 'um', 'µm', 'μm', 'nm', 'in', 'inch', 'inches', 'ft',
  'kg', 'kgs', 'g', 'mg', 'lb', 'lbs', 'oz', 'ton', 'tons', 'tonne', 'tonnes',
  'w', 'wp', 'kw', 'kwp', 'mw', 'mwp', 'gw', 'gwp', 'wh', 'kwh', 'mwh', 'gwh',
  'v', 'mv', 'kv', 'vac', 'vdc', 'vrms', 'a', 'ma', 'ka', 'ua', 'µa', 'μa', 'ah', 'mah',
  'hz', 'khz', 'mhz', 'ghz', 'pa', 'hpa', 'kpa', 'mpa', 'gpa', 'bar', 'mbar', 'psi', 'psig',
  'n', 'kn', 'mn', 'nm', 'knm', 'rpm', 'r/min', 'l/min', 'l/h', 'l/s', 'm3/h', 'm³/h', 'cfm', 'gpm',
  'c', 'f', 'k', '°c', '℃', '°f', '℉', 'rh', '%rh', 'db', 'dba', 'lm', 'lux', 'lx',
  's', 'sec', 'ms', 'us', 'µs', 'μs', 'hr', 'hrs', 'hour', 'hours', 'day', 'days', 'week', 'weeks',
  'month', 'months', 'yr', 'yrs', 'year', 'years', 'pcs', 'pc', 'unit', 'units', 'set', 'sets',
  'sqm', 'm2', 'm²', 'cm2', 'cm²', 'mm2', 'mm²', 'ml', 'l', 'deg', 'degree', 'degrees',
]);

function resolveParamColumns(rawCols: string[], rows: string[][]): string[] {
  const cols = rawCols.map((c) => clean(String(c ?? '')));
  if (cols.length === 0) return cols;
  const h0 = cols[0] ?? '';
  const h1 = cols[1] ?? '';
  const h2 = cols[2] ?? '';
  const maxRowLen = rows.reduce((max, r) => (Array.isArray(r) ? Math.max(max, r.length) : max), 0);
  if (
    cols.length >= 3 &&
    (LEADING_CONF_HEADER_RE.test(h2) ||
      (LEADING_MODEL_HEADER_RE.test(h0) && LEADING_QUOTE_HEADER_RE.test(h1)))
  ) {
    return cols.slice(3);
  }
  if (
    cols.length >= 3 &&
    maxRowLen === cols.length &&
    (LEADING_MODEL_HEADER_RE.test(h0) || LEADING_QUOTE_HEADER_RE.test(h1))
  ) {
    return cols.slice(3);
  }
  if (
    cols.length >= 2 &&
    maxRowLen === cols.length + 1 &&
    LEADING_MODEL_HEADER_RE.test(h0) &&
    LEADING_QUOTE_HEADER_RE.test(h1)
  ) {
    return cols.slice(2);
  }
  if (cols.length >= 1 && maxRowLen === cols.length + 2 && LEADING_MODEL_HEADER_RE.test(h0)) {
    return cols.slice(1);
  }
  return cols;
}

const FACT_CLAIM_TYPE: Record<string, string> = {
  capacity: 'capability',
  certification: 'certification',
  rd: 'capability',
  oem: 'capability',
  moq: 'moq',
  lead_time: 'lead_time',
  terms: 'company_fact',
  service: 'company_fact',
  exports: 'market',
  customer: 'case',
  partner: 'case',
  distributor: 'market',
  case: 'case',
  fair: 'company_fact',
  company_fact: 'company_fact',
  buyer_type: 'market',
  industry: 'market',
  target_market: 'market',
};

const FACT_LABEL: Record<string, string> = {
  capacity: '产能与设施',
  certification: '体系与认证',
  rd: '研发与专利',
  oem: 'OEM/ODM',
  moq: '起订量',
  lead_time: '交期',
  terms: '付款与贸易条款',
  service: '质保与售后',
  exports: '出口市场',
  customer: '客户',
  partner: '合作方',
  distributor: '经销商',
  case: '项目案例',
  fair: '展会',
  company_fact: '公司事实',
  buyer_type: '目标客户类型',
  industry: '应用行业',
  target_market: '重点市场',
};

const STAGED_ONLY_FACT_KINDS = new Set(['name', 'contact']);

function clipUtf8(text: string, maxChars: number, maxBytes: number): string {
  const chars = [...text];
  let out = chars.length > maxChars ? chars.slice(0, maxChars).join('') : text;
  while (Buffer.byteLength(out, 'utf8') > maxBytes && out.length > 0) {
    out = [...out].slice(0, Math.max(0, [...out].length - 16)).join('');
  }
  return out.trim();
}

function modelMergeKey(model: string): string {
  return normalizeNumericText(model)
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/\s*\/\s*/gu, '/')
    .toLowerCase();
}

// ── Real pdftotext -layout line-level parsing & verification ──────────────────

interface LayerLine {
  readonly index: number;
  readonly text: string; // Exact verbatim line without trailing \r\n
  readonly startChar: number;
  readonly endChar: number;
  readonly norm: string;
  readonly numValues: readonly ParsedNumToken[];
  readonly modelCodes: ReadonlySet<string>;
  readonly looksLikeDataRow: boolean;
}

interface ParsedNumToken {
  readonly raw: string;
  readonly value: number;
  readonly negative: boolean;
  readonly isFraction: boolean;
}

function parseNumTokens(text: string): ParsedNumToken[] {
  const normalized = normalizeNumericText(text)
    .replace(/[−–]/gu, '-')
    .replace(/(?<=\d)[,\u00A0\u2007\u2009\u202F](?=\d{3}(?!\d))/gu, '');
  const out: ParsedNumToken[] = [];
  // Fractions like 1/2, 3/4, 7/16 first, plus signed decimals / leading-dot decimals like -.0005
  // Note: trailing lookahead rejects `.5` (partial decimal) while allowing sentence-ending period `2024.`
  const re =
    /(?<![A-Za-z0-9.])(?:([-+])?(\d+)\/(\d+)|([-+])?(?:(\d+(?:\.\d+)?)|(\.\d+)))(?![A-Za-z0-9]|\.\d)/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    const start = m.index;
    if (m[2] && m[3]) {
      const den = Number(m[3]);
      if (!den) continue;
      const sign = m[1] === '-' && !(start > 0 && /[A-Za-z0-9]/u.test(normalized[start - 1]!)) ? -1 : 1;
      const val = (sign * Number(m[2])) / den;
      out.push({ raw: `${sign < 0 ? '-' : ''}${m[2]}/${m[3]}`, value: val, negative: sign < 0, isFraction: true });
      continue;
    }
    const rawSign = m[4];
    const digits = m[5] ?? (m[6] ? `0${m[6]}` : '');
    if (!digits) continue;
    // Distinguish a range hyphen `10-45` from a real negative sign `-40`
    const isRangeHyphen =
      rawSign === '-' && start > 0 && /[\d]/u.test(normalized[start - 1]!);
    const negative = rawSign === '-' && !isRangeHyphen;
    const num = Number(digits);
    if (!Number.isFinite(num)) continue;
    const value = negative ? -num : num;
    out.push({ raw: `${negative ? '-' : ''}${digits}`, value, negative, isFraction: false });
  }
  return out;
}

function numTokenMatchedInPool(target: ParsedNumToken, pool: readonly ParsedNumToken[]): boolean {
  for (const cand of pool) {
    if (target.isFraction && cand.isFraction && target.raw === cand.raw) return true;
    if (target.negative !== cand.negative) continue;
    const tol = Math.max(1e-6, Math.abs(target.value) * 1e-4);
    if (Math.abs(cand.value - target.value) <= tol) return true;
  }
  return false;
}

function parseLayerLines(layer: string): LayerLine[] {
  const lines: LayerLine[] = [];
  let cursor = 0;
  let idx = 0;
  while (cursor <= layer.length) {
    const nl = layer.indexOf('\n', cursor);
    const end = nl >= 0 ? nl : layer.length;
    const raw = layer.slice(cursor, end);
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const norm = normForMatch(text);
    const numValues = parseNumTokens(text);
    const codes = new Set<string>([...extractModelCodes(text), ...extractCatalogOrderingCodes(text)]);
    const multiSpaceCols = text.trim().split(/[ \t]{2,}/u).filter(Boolean);
    const pureNumCols = multiSpaceCols.filter((c) => /^[-−+±]?\d+(?:[.,/]\d+)*$/u.test(c)).length;
    const hasTrailingCode =
      multiSpaceCols.length >= 3 &&
      /^(?=.*\d)(?=.*[A-Za-z-])[A-Za-z0-9][A-Za-z0-9._/-]{4,}$/u.test(multiSpaceCols[multiSpaceCols.length - 1] ?? '');
    const looksLikeDataRow =
      (multiSpaceCols.length >= 3 && pureNumCols >= 2) ||
      (multiSpaceCols.length >= 3 && pureNumCols >= 1 && hasTrailingCode) ||
      (multiSpaceCols.length >= 3 && hasTrailingCode && !/^(?:type|model|code|part|description|designation)/iu.test(multiSpaceCols[0] ?? '')) ||
      (codes.size > 0 && numValues.length >= 2 && multiSpaceCols.length >= 2);
    lines.push({
      index: idx,
      text,
      startChar: cursor,
      endChar: cursor + text.length,
      norm,
      numValues,
      modelCodes: codes,
      looksLikeDataRow,
    });
    idx += 1;
    if (nl < 0) break;
    cursor = nl + 1;
  }
  return lines;
}

/**
 * Intact, boundary-checked phrase match on a SINGLE pdftotext line.
 * Never splits "6205 2Z" across lines or skips intervening columns.
 */
function matchIntactOnLine(lineNorm: string, rawTarget: string): boolean {
  const target = normForMatch(rawTarget);
  if (!target || !lineNorm) return false;
  const startsAlnum = /^[a-z0-9]/u.test(target);
  const endsAlnum = /[a-z0-9]$/u.test(target);
  const parts = target.split(/[\s/-]+/u).filter(Boolean);
  if (parts.length === 0) return false;
  const body = parts.map(escapeRe).join('[\\s/-]{0,2}');
  const pattern = `${startsAlnum ? '(?<![a-z0-9])' : ''}${body}${endsAlnum ? '(?![a-z0-9])' : ''}`;
  return new RegExp(pattern, 'iu').test(lineNorm);
}

function stemEnToken(tok: string): string {
  if (tok.length >= 6 && tok.endsWith('ies')) return `${tok.slice(0, -3)}y`;
  if (tok.length >= 6 && tok.endsWith('ing')) return tok.slice(0, -3);
  if (tok.length >= 5 && (tok.endsWith('es') || tok.endsWith('ed'))) return tok.slice(0, -2);
  if (tok.length >= 4 && tok.endsWith('s') && !tok.endsWith('ss')) return tok.slice(0, -1);
  return tok;
}

function extractNonNumericContentTokens(value: string): { ascii: string[]; cjk: string[] } {
  const norm = normForMatch(value);
  const ascii: string[] = [];
  const cjk: string[] = [];
  const rawAscii = norm.match(/[a-z][a-z0-9._/-]*/gu) ?? [];
  for (const raw of rawAscii) {
    const cleaned = raw.replace(/^[._/-]+|[._/-]+$/gu, '');
    if (!cleaned) continue;
    // Split slash/hyphenated compound words like "non-relubricatable" or "oil/water" unless short code
    const pieces = cleaned.length > 5 && /[/-]/u.test(cleaned) ? cleaned.split(/[/-]+/u) : [cleaned];
    for (const piece of pieces) {
      if (!piece) continue;
      if (PURE_UNIT_WORDS.has(piece) || NON_NUMERIC_STOP_WORDS.has(piece)) continue;
      if (/^\d+(?:\.\d+)?$/u.test(piece)) continue;
      ascii.push(piece);
    }
  }
  const rawCjk = norm.match(/[\u4e00-\u9fff]+/gu) ?? [];
  for (const seg of rawCjk) {
    if (seg.length > 0) cjk.push(seg);
  }
  return { ascii, cjk };
}

function verifyNonNumericTokensInText(value: string, allowedText: string): boolean {
  const { ascii, cjk } = extractNonNumericContentTokens(value);
  if (ascii.length === 0 && cjk.length === 0) return true;
  const normAllowed = normForMatch(allowedText);
  if (!normAllowed) return false;
  const compactCjkAllowed = normAllowed.replace(/\s+/gu, '');

  for (const seg of cjk) {
    if (!compactCjkAllowed.includes(seg)) return false;
  }
  for (const tok of ascii) {
    const exactRe = new RegExp(`(?<![a-z0-9])${escapeRe(tok)}(?![a-z0-9])`, 'iu');
    if (exactRe.test(normAllowed)) continue;
    if (tok.length >= 4) {
      const stem = stemEnToken(tok);
      if (stem.length >= 4 && normAllowed.includes(stem)) continue;
    }
    return false;
  }
  return true;
}

const UNIT_DIMENSION_TOKENS: ReadonlyArray<readonly [string, RegExp]> = [
  ['power', /(?<![A-Za-z])(?:GWp|MWp|kWp|KWp|GW|MW|kW|KW|mW|Wp|Watts?|W)(?![A-Za-z])/u],
  ['energy', /(?<![A-Za-z])(?:GWh|MWh|kWh|KWh|Wh)(?![A-Za-z])/u],
  ['apparent_power', /(?<![A-Za-z])(?:MVA|kVA|KVA|VA)(?![A-Za-z])/u],
  ['voltage', /(?<![A-Za-z])(?:mVp-p|mVpp|VRMS|Vrms|VAC|VDC|Vac|Vdc|kV|KV|mV|Volts?|V)(?![A-Za-z])/u],
  ['current', /(?<![A-Za-z])(?:kA|mA|µA|μA|uA|Amps?|A)(?![A-Za-z])/u],
  ['force', /(?<![A-Za-z])(?:MN|kN)(?![A-Za-z])/u],
  ['torque', /(?<![A-Za-z])(?:kN[·.]?m|kNm|N[·.-]?m|Nm)(?![A-Za-z])/u],
  ['length', /(?<![A-Za-z])(?:mm|cm|µm|μm|um|nm|km|met(?:er|re)s?)(?![A-Za-z])|(?<=[\s([/])m(?=[\s)\]/,]|$)/u],
  ['length_in', /(?<![A-Za-z])(?:inches|inch|in\.?|ft)(?![A-Za-z])|"/u],
  ['mass', /(?<![A-Za-z])(?:tonnes?|tons?|kgs?|Kg|KG|mg)(?![A-Za-z])|(?<=[\s([/])g(?=[\s)\]/,]|$)/u],
  ['mass_lb', /(?<![A-Za-z])(?:lbs?|oz)(?![A-Za-z])/u],
  ['pressure', /(?<![A-Za-z])(?:GPa|MPa|kPa|hPa|Pa|mbar|bar)(?![A-Za-z])/u],
  ['pressure_psi', /(?<![A-Za-z])(?:psig|psi|PSI)(?![A-Za-z])/u],
  ['temperature', /(?:°C|℃|m°C|m℃)/u],
  ['temperature_f', /(?:°F|℉)/u],
  ['flow', /(?:Nm³\/h|Nm3\/h|m³\/h|m3\/h|m³\/hr|m3\/hr|m³\/min|m3\/min|m\s*3\s*\/h)/iu],
  ['flow_lpm', /(?:L\/min|l\/min|L\/h|l\/h|L\/s|l\/s|lit(?:er|re)s?\/(?:min|hr|hour|sec))/iu],
  ['frequency', /(?<![A-Za-z])(?:GHz|MHz|kHz|KHz|Hz)(?![A-Za-z])/u],
  ['speed', /(?:r\/min|1\/min|min⁻¹|RPM|rpm|转\/分)/u],
  ['percent', /[%％]/u],
  ['area', /(?:mm²|mm2|cm²|cm2|m²|m2|㎡|sqm|SQM)/u],
  ['noise', /(?:dB\(A\)|dBA|dB|分贝)/u],
  ['time_sec', /(?<![A-Za-z])(?:hours?|hrs?|hr|mins?|min|sec|ms|µs|μs)(?![A-Za-z])/u],
  ['time_day', /(?<![A-Za-z])(?:weeks?|days?)(?![A-Za-z])|[周天]/u],
  ['time_month', /(?<![A-Za-z])(?:years?|yrs?|yr|months?)(?![A-Za-z])|[年]|个月/u],
];

const DIMENSION_TOKEN_MAP = new Map<string, RegExp>(UNIT_DIMENSION_TOKENS);

/**
 * Strict unit verification: every physical quantity in `formattedCell` must have
 * a matching quantity OR matching exact unit/dimension printed in `rowAndHeaderText`.
 * Prevents fabricated units (e.g. `mm` when absent from header, `MW` vs `containers`, `cm` vs `mm`).
 */
function verifyCellUnitsInContext(
  fieldUnit: string | undefined,
  formattedCellValue: string,
  rowAndHeaderText: string,
): boolean {
  const qs = extractQuantities(formattedCellValue);
  const contextQs = extractQuantities(rowAndHeaderText);
  const normCtx = rowAndHeaderText.normalize('NFKC');

  // If the column explicitly declared a unit (e.g. `d[mm]` or `Cr[kN]`), require that exact unit token
  // (or an equivalent quantity of the same dimension) to appear in the row or table header.
  if (fieldUnit) {
    const cleanU = fieldUnit.trim();
    if (cleanU) {
      const sampleQs = extractQuantities(`1 ${cleanU}`);
      const exactUnitPresent = new RegExp(
        `${/^[A-Za-z]/u.test(cleanU) ? '(?<![A-Za-z])' : ''}${escapeRe(cleanU)}${/[A-Za-z]$/u.test(cleanU) ? '(?![A-Za-z])' : ''}`,
        cleanU.length <= 2 ? 'u' : 'iu',
      ).test(normCtx);
      // Handle superscript variants like m³/h <-> m3/h or °C <-> ℃
      const altUnitPresent =
        exactUnitPresent ||
        (cleanU === 'm³/h' && /m\s*(?:³|3)\s*\/\s*h/iu.test(normCtx)) ||
        (cleanU === '°C' && /℃/u.test(normCtx)) ||
        (cleanU === '℃' && /°C/u.test(normCtx)) ||
        (cleanU === 'in.' && /\bin\.?\b|"/iu.test(normCtx));
      if (!altUnitPresent) {
        // Still allow if rowAndHeaderText explicitly has a matching quantity (e.g. `1000 W` for `1 kW`)
        const satisfiedByQty =
          qs.length > 0 && qs.every((sq) => contextQs.some((cq) => quantitiesMatch(sq, cq)));
        if (!satisfiedByQty && sampleQs.length > 0) return false;
      }
    }
  }

  for (const sq of qs) {
    if (sq.dimension === 'count') continue;
    if (contextQs.some((cq) => quantitiesMatch(sq, cq))) continue;
    const dimRe = DIMENSION_TOKEN_MAP.get(sq.dimension);
    if (!dimRe || !dimRe.test(normCtx)) return false;
    // Also reject factor mismatches when raw unit is explicit (e.g. `cm` when header only has `mm`, `MW` when only `W`)
    const rawUnit = sq.raw.replace(/^[-−–+±\d.,\s/]+/u, '').trim();
    if (rawUnit && rawUnit.length >= 1) {
      const caseSensitive = rawUnit.length <= 3 && /[A-Za-z]/u.test(rawUnit);
      const unitRe = new RegExp(
        `${/^[A-Za-z]/u.test(rawUnit) ? '(?<![A-Za-z])' : ''}${escapeRe(rawUnit)}${/[A-Za-z]$/u.test(rawUnit) ? '(?![A-Za-z])' : ''}`,
        caseSensitive ? 'u' : 'iu',
      );
      const equivMatch =
        unitRe.test(normCtx) ||
        (rawUnit === 'm³/h' && /m\s*(?:³|3)\s*\/\s*h/iu.test(normCtx)) ||
        ((rawUnit === '°C' || rawUnit === '℃') && /[°℃]C?/u.test(normCtx)) ||
        ((rawUnit === 'W' || rawUnit === 'Wp') && /(?<![A-Za-z])W[p]?(?![A-Za-z])/u.test(normCtx));
      if (!equivMatch) return false;
    }
  }
  return true;
}

function collectTableHeaderAbove(lines: readonly LayerLine[], rowIndex: number): LayerLine[] {
  const headers: LayerLine[] = [];
  let blankRun = 0;
  let seenHeader = false;
  for (let i = rowIndex - 1; i >= Math.max(0, rowIndex - 65); i -= 1) {
    const ln = lines[i]!;
    if (!ln.text.trim()) {
      blankRun += 1;
      if (blankRun > 1 && seenHeader) break;
      if (blankRun > 2) break;
      continue;
    }
    blankRun = 0;
    if (ln.looksLikeDataRow) {
      if (seenHeader) break;
      continue;
    }
    headers.push(ln);
    seenHeader = true;
    if (headers.length >= 6) break;
  }
  return headers.reverse();
}

function isRowContinuationLine(anchorLine: LayerLine, candidate: LayerLine, otherRowModels: ReadonlySet<string>): boolean {
  if (!candidate.text.trim()) return false;
  if (candidate.looksLikeDataRow) return false;
  // If candidate introduces a DIFFERENT model code that belongs to another row, stop immediately
  for (const code of candidate.modelCodes) {
    if (!anchorLine.modelCodes.has(code) && otherRowModels.has(code)) return false;
    if (!anchorLine.modelCodes.has(code) && anchorLine.modelCodes.size > 0) return false;
  }
  // If anchor starts near col 0 and candidate also starts at col 0 with a fresh identifier or a full prose sentence, stop
  const anchorIndent = anchorLine.text.search(/\S/u);
  const candIndent = candidate.text.search(/\S/u);
  if (anchorIndent >= 0 && candIndent >= 0 && candIndent <= anchorIndent + 1) {
    const trimmed = candidate.text.trim();
    const firstTok = trimmed.split(/\s+/u)[0] ?? '';
    if (/^[A-Za-z0-9][A-Za-z0-9._/-]{2,}$/u.test(firstTok) && /\d/u.test(firstTok)) {
      return false;
    }
    if (/[.。!?]$/u.test(trimmed) && trimmed.split(/\s+/u).length >= 4) {
      return false;
    }
  }
  return true;
}

interface RowGroundingResult {
  readonly verified: boolean;
  readonly verifiedQuote?: string;
  readonly layerExcerpt?: string;
}

function formatCellWithUnitForCheck(field: string, value: string): { text: string; unit?: string } {
  const { unit } = parseColumnMeta(normalizeFractions(field));
  const cleanVal = normalizeFractions(value);
  if (!unit) return { text: cleanVal };
  const lowerVal = cleanVal.toLowerCase();
  const lowerUnit = unit.toLowerCase();
  if (unit === '%' && cleanVal.includes('%')) return { text: cleanVal, unit };
  if (lowerVal.endsWith(lowerUnit)) return { text: cleanVal, unit };
  const escaped = escapeRe(lowerUnit);
  if (new RegExp(`(?:^|[\\d\\s])${escaped}(?:\\+|\\b|$)`, 'iu').test(lowerVal)) {
    return { text: cleanVal, unit };
  }
  return { text: `${cleanVal} ${unit}`, unit };
}

function findBestRealLineExcerpt(layer: string, lines: readonly LayerLine[], rawModel: string, rawQuote: string, orderingCode?: string): string | undefined {
  // Prefer a real line matching orderingCode or rawModel contiguously, else rawQuote
  for (const target of [orderingCode, rawModel, rawQuote]) {
    if (!target) continue;
    const hit = lines.find((ln) => matchIntactOnLine(ln.norm, target));
    if (hit) {
      return clipUtf8(hit.text.trim(), MAX_QUOTE_CHARS, MAX_QUOTE_BYTES);
    }
  }
  // Try locateQuoteByteRange for verbatim substring match in layer
  if (rawQuote) {
    const loc = locateQuoteByteRange(layer, rawQuote, 0);
    if (loc) return clipUtf8(loc.quote, MAX_QUOTE_CHARS, MAX_QUOTE_BYTES);
  }
  return undefined;
}

/**
 * Grounds a single product row strictly against the page's real `pdftotext -layout` lines.
 * - Multi-model pages: requires intact model/orderingCode AND ALL numeric values on the SAME
 *   table row, ALL units in that row/table header, and ALL non-numeric values in that row or
 *   non-conflicting headings/prose (never borrowing from another model's data row).
 * - Single-product spec pages (rowsOnPage === 1): allows each attribute to align to its own
 *   real pdftotext line containing its label/unit and all its numbers/non-numeric tokens.
 */
function groundProductRowInLayer(args: {
  row: CatalogProductRow;
  layer: string;
  lines: readonly LayerLine[];
  rowsOnPage: number;
  allPageModelCodes: ReadonlySet<string>;
}): RowGroundingResult {
  const { row, layer, lines, rowsOnPage, allPageModelCodes } = args;
  const fallbackExcerpt = findBestRealLineExcerpt(layer, lines, row.rawModel, row.quote, row.orderingCode);
  if (!layer.trim() || lines.length === 0) {
    return { verified: false };
  }

  // 1) Horizontal row alignment (primary path for all tables & multi-model pages)
  const anchorTargets: Array<{ line: LayerLine; score: number }> = [];
  for (const ln of lines) {
    if (!ln.text.trim()) continue;
    if (row.orderingCode) {
      if (!matchIntactOnLine(ln.norm, row.orderingCode)) continue;
      const modelOnLine = matchIntactOnLine(ln.norm, row.rawModel);
      const headerLines = collectTableHeaderAbove(lines, ln.index);
      const headerAndTitle = [...headerLines, ...lines.slice(0, Math.min(8, ln.index))];
      const modelInHeader = modelOnLine || headerAndTitle.some((h) => matchIntactOnLine(h.norm, row.rawModel));
      if (!modelInHeader) continue;
      anchorTargets.push({ line: ln, score: modelOnLine ? 2 : 1 });
    } else {
      if (!matchIntactOnLine(ln.norm, row.rawModel)) continue;
      if (row.discriminator && !matchIntactOnLine(ln.norm, row.discriminator)) {
        // Also allow discriminator on 1 wrapped continuation line right below
        const nextLn = lines[ln.index + 1];
        if (!nextLn || !isRowContinuationLine(ln, nextLn, allPageModelCodes) || !matchIntactOnLine(nextLn.norm, row.discriminator)) {
          continue;
        }
      }
      anchorTargets.push({ line: ln, score: ln.looksLikeDataRow ? 2 : 1 });
    }
  }
  anchorTargets.sort((a, b) => b.score - a.score || a.line.index - b.line.index);

  for (const { line: anchor } of anchorTargets) {
    const headerLines = collectTableHeaderAbove(lines, anchor.index);
    const headerText = headerLines.map((h) => h.text).join('\n');

    // Try single-line anchor FIRST so clean table rows never pull in unrelated following lines;
    // only extend to 1–2 wrapped continuation lines when single-line anchor doesn't cover all cells.
    const maxRowLines: LayerLine[] = [anchor];
    for (let k = 1; k <= 2; k += 1) {
      const next = lines[anchor.index + k];
      if (!next || !isRowContinuationLine(anchor, next, allPageModelCodes)) break;
      maxRowLines.push(next);
    }
    const candidateRowSpans: LayerLine[][] = [
      [anchor],
      ...(maxRowLines.length > 1 ? [maxRowLines.slice(0, 2)] : []),
      ...(maxRowLines.length > 2 ? [maxRowLines] : []),
    ];

    for (const rowLines of candidateRowSpans) {
      const rowText = layer.slice(rowLines[0]!.startChar, rowLines[rowLines.length - 1]!.endChar);
      const rowNumPool = rowLines.flatMap((l) => l.numValues);
      const rowAndHeader = `${headerText}\n${rowText}`;
      const nonNumericAllowed = rowAndHeader;

      let allCellsOk = true;
      for (const [field, val] of row.cells) {
        const cellNums = parseNumTokens(val);
        if (cellNums.length > 0) {
          if (!cellNums.every((n) => numTokenMatchedInPool(n, rowNumPool))) {
            allCellsOk = false;
            break;
          }
        }
        const { text: formattedCell, unit } = formatCellWithUnitForCheck(field, val);
        if (!verifyCellUnitsInContext(unit, formattedCell, rowAndHeader)) {
          allCellsOk = false;
          break;
        }
        if (!verifyNonNumericTokensInText(val, nonNumericAllowed)) {
          allCellsOk = false;
          break;
        }
      }
      if (allCellsOk) {
        const trimmedSlice = rowText.trim();
        if (
          trimmedSlice &&
          trimmedSlice.length <= MAX_QUOTE_CHARS &&
          Buffer.byteLength(trimmedSlice, 'utf8') <= MAX_QUOTE_BYTES
        ) {
          return { verified: true, verifiedQuote: trimmedSlice, layerExcerpt: trimmedSlice };
        }
      }
    }
  }

  // 2) Single-product multi-line datasheet path (ONLY when rowsOnPage === 1!)
  if (rowsOnPage === 1) {
    const modelLine = lines.find((ln) => matchIntactOnLine(ln.norm, row.rawModel));
    if (modelLine) {
      const matchedLineIndices = new Set<number>([modelLine.index]);
      let allCellsOk = true;
      for (const [field, val] of row.cells) {
        const parsedCol = parseColumnMeta(field);
        const colTokens = extractNonNumericContentTokens(parsedCol.base);
        const cellNums = parseNumTokens(val);
        const { text: formattedCell, unit } = formatCellWithUnitForCheck(field, val);
        let foundLineIdx = -1;

        for (let i = 0; i < lines.length; i += 1) {
          const ln = lines[i]!;
          if (!ln.text.trim()) continue;
          const next = lines[i + 1];
          const pairNums = next && next.text.trim() ? [...ln.numValues, ...next.numValues] : ln.numValues;
          const singleNumsOk = cellNums.every((n) => numTokenMatchedInPool(n, ln.numValues));
          const pairNumsOk = singleNumsOk || cellNums.every((n) => numTokenMatchedInPool(n, pairNums));
          if (!pairNumsOk) continue;

          const spanText = singleNumsOk ? ln.text : `${ln.text}\n${next!.text}`;
          const headerAbove = collectTableHeaderAbove(lines, i).map((h) => h.text).join('\n');
          const spanWithHeader = `${headerAbove}\n${spanText}`;
          if (!verifyCellUnitsInContext(unit, formattedCell, spanWithHeader)) continue;
          if (!verifyNonNumericTokensInText(val, spanWithHeader)) continue;

          // When numeric, require either a column label token or column unit on that line/header so stray numbers don't match
          if (cellNums.length > 0 && (colTokens.ascii.length > 0 || colTokens.cjk.length > 0)) {
            const normSpan = normForMatch(spanWithHeader);
            const compactSpan = normSpan.replace(/\s+/gu, '');
            const labelHit =
              colTokens.ascii.some((t) => normSpan.includes(t.length >= 4 ? stemEnToken(t) : t)) ||
              colTokens.cjk.some((t) => compactSpan.includes(t)) ||
              Boolean(unit);
            if (!labelHit) continue;
          }
          foundLineIdx = i;
          matchedLineIndices.add(i);
          if (!singleNumsOk && next) matchedLineIndices.add(i + 1);
          break;
        }
        if (foundLineIdx < 0) {
          allCellsOk = false;
          break;
        }
      }

      if (allCellsOk) {
        const sortedIdx = [...matchedLineIndices].sort((a, b) => a - b);
        const firstLn = lines[sortedIdx[0]!]!;
        const lastLn = lines[sortedIdx[sortedIdx.length - 1]!]!;
        const contiguous = layer.slice(firstLn.startChar, lastLn.endChar).trim();
        if (
          contiguous &&
          contiguous.length <= MAX_QUOTE_CHARS &&
          Buffer.byteLength(contiguous, 'utf8') <= MAX_QUOTE_BYTES
        ) {
          return { verified: true, verifiedQuote: contiguous, layerExcerpt: contiguous };
        }
        // If matched lines span beyond 1850 chars, keep a compact contiguous slice only if it fits, else fall back to visual
      }
    }
  }

  return { verified: false, ...(fallbackExcerpt ? { layerExcerpt: fallbackExcerpt } : {}) };
}

/**
 * Grounds a single company_fact strictly against real `pdftotext -layout` lines.
 * NEVER concatenates the model statement into the quote.
 */
function groundFactRowInLayer(args: {
  kind: string;
  fact: string;
  rawQuote: string;
  layer: string;
  lines: readonly LayerLine[];
}): RowGroundingResult {
  const { kind, fact, rawQuote, layer, lines } = args;
  const fallbackExcerpt = findBestRealLineExcerpt(layer, lines, '', rawQuote);
  if (!layer.trim() || lines.length === 0) {
    return { verified: false };
  }

  const label = FACT_LABEL[kind] ?? kind;
  const statement = clipUtf8(`[${label}] ${fact}`, MAX_STATEMENT_CHARS, 11_000);
  const factNums = parseNumTokens(fact);
  const candidateSpans: Array<{ text: string; startChar: number; endChar: number }> = [];

  // 1) Exact / whitespace-flexible location of rawQuote in layer, plus its full covering line and 2-line window
  const loc = locateQuoteByteRange(layer, rawQuote, 0);
  if (loc) {
    const startChar = Buffer.from(layer, 'utf8').subarray(0, loc.quoteStartByte).toString('utf8').length;
    const endChar = startChar + loc.quote.length;
    candidateSpans.push({ text: loc.quote, startChar, endChar });
    const lineIdx = lines.findIndex((ln) => startChar >= ln.startChar && startChar <= ln.endChar);
    if (lineIdx >= 0) {
      const ln = lines[lineIdx]!;
      const lineTrimmed = ln.text.trim();
      if (lineTrimmed) {
        const ls = ln.startChar + ln.text.indexOf(lineTrimmed);
        candidateSpans.push({ text: lineTrimmed, startChar: ls, endChar: ls + lineTrimmed.length });
      }
      if (lineIdx + 1 < lines.length && lines[lineIdx + 1]!.text.trim()) {
        const two = layer.slice(ln.startChar, lines[lineIdx + 1]!.endChar).trim();
        const ts = layer.indexOf(two, ln.startChar);
        if (two && ts >= 0) candidateSpans.push({ text: two, startChar: ts, endChar: ts + two.length });
      }
    }
  }

  // 2) Any single real line (or 2 adjacent lines) containing all fact numbers (if fact has numbers)
  if (factNums.length > 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i]!;
      if (!ln.text.trim()) continue;
      if (factNums.every((n) => numTokenMatchedInPool(n, ln.numValues))) {
        const t = ln.text.trim();
        const s = ln.startChar + ln.text.indexOf(t);
        candidateSpans.push({ text: t, startChar: s, endChar: s + t.length });
      } else if (i + 1 < lines.length && lines[i + 1]!.text.trim()) {
        const mergedNums = [...ln.numValues, ...lines[i + 1]!.numValues];
        if (factNums.every((n) => numTokenMatchedInPool(n, mergedNums))) {
          const t = layer.slice(ln.startChar, lines[i + 1]!.endChar).trim();
          const s = layer.indexOf(t, ln.startChar);
          if (t && s >= 0) candidateSpans.push({ text: t, startChar: s, endChar: s + t.length });
        }
      }
    }
  }

  // Dedupe candidates and require ALL checks: valid boundaries, numbers, units, non-numeric tokens, AND isClaimGroundedInQuote!
  const seenSpan = new Set<string>();
  for (const cand of candidateSpans) {
    if (!cand.text || cand.text.length > MAX_QUOTE_CHARS || Buffer.byteLength(cand.text, 'utf8') > MAX_QUOTE_BYTES) {
      continue;
    }
    const spanKey = `${cand.startChar}:${cand.endChar}`;
    if (seenSpan.has(spanKey)) continue;
    seenSpan.add(spanKey);

    const spanNums = parseNumTokens(cand.text);
    if (factNums.length > 0 && !factNums.every((n) => numTokenMatchedInPool(n, spanNums))) continue;
    if (!verifyCellUnitsInContext(undefined, fact, cand.text)) continue;
    if (!verifyNonNumericTokensInText(fact, cand.text)) continue;
    if (!hasValidQuoteBoundaries(layer, cand.startChar, cand.endChar)) continue;
    if (
      !isClaimGroundedInQuote({
        statement,
        quote: cand.text,
        contextText: layer,
        quoteStartChar: cand.startChar,
        quoteEndChar: cand.endChar,
      })
    ) {
      continue;
    }
    return { verified: true, verifiedQuote: cand.text, layerExcerpt: cand.text };
  }

  return { verified: false, ...(fallbackExcerpt ? { layerExcerpt: fallbackExcerpt } : {}) };
}

const NON_UNIT_BRACKET_QUALIFIER_RE = /^(?:min\.?|max\.?|typ\.?|nom\.?|avg\.?|std\.?|opt\.?|optional|fast|standard)$/iu;

function parseColumnMeta(rawColumn: string): { base: string; unit?: string; condition?: string } {
  let rest = clean(rawColumn);
  let condition: string | undefined;
  const atIdx = rest.lastIndexOf('@');
  if (atIdx > 0 && atIdx < rest.length - 1) {
    condition = rest.slice(atIdx + 1).trim();
    rest = rest.slice(0, atIdx).trim();
  }
  const qualifiers: string[] = [];
  let unit: string | undefined;
  while (true) {
    const unitMatch = /^(.*?)\s*\[([^\]]{1,32})\]$/u.exec(rest);
    if (!unitMatch || !unitMatch[1]!.trim()) break;
    const bracketVal = unitMatch[2]!.trim();
    if (NON_UNIT_BRACKET_QUALIFIER_RE.test(bracketVal)) {
      qualifiers.unshift(bracketVal);
      rest = unitMatch[1]!.trim();
      continue;
    }
    unit = bracketVal;
    rest = unitMatch[1]!.trim();
    break;
  }
  if (qualifiers.length > 0) {
    rest = `${rest} (${qualifiers.join(' ')})`;
  }
  return { base: rest, ...(unit ? { unit } : {}), ...(condition ? { condition } : {}) };
}

function normalizeCellValueForDedup(value: string, unit?: string): string {
  let v = normalizeFractions(clean(value)).replace(/[−]/gu, '-');
  if (unit) {
    const escaped = escapeRe(unit);
    v = v.replace(new RegExp(`\\s*${escaped}$`, 'iu'), '').trim();
  }
  return v;
}

/**
 * On pure non-Chinese pages (zero Han characters in pdftotext text layer), keep attribute
 * values strictly in the document's original language (strip parenthetical Chinese translations
 * and drop pure Chinese translations so English catalogs never leak Chinese attribute values).
 */
function enforceOriginalLanguageValue(rawVal: string, layerHasHan: boolean, hasTextLayer: boolean): string | null {
  const val = clean(rawVal);
  if (!val) return null;
  if (!hasTextLayer || layerHasHan || !/\p{Script=Han}/u.test(val)) return val;
  const strippedParens = clean(val.replace(/\s*[（(][^()（）]*\p{Script=Han}[^()（）]*[)）]/gu, ''));
  if (strippedParens && !/\p{Script=Han}/u.test(strippedParens)) {
    return strippedParens;
  }
  return null;
}

function enforceOriginalLanguageModel(rawName: string, layerHasHan: boolean, hasTextLayer: boolean): string {
  const name = clean(rawName);
  if (!hasTextLayer || layerHasHan || !/\p{Script=Han}/u.test(name)) return name;
  const stripped = clean(name.replace(/\s*[（(][^()（）]*\p{Script=Han}[^()（）]*[)）]/gu, ''));
  return stripped || name;
}

function formatAttributeLine(
  displayField: string,
  variants: Map<string, { displayVal: string; pages: Set<number> }>,
) {
  const { base, unit, condition } = parseColumnMeta(normalizeFractions(displayField));
  const label = condition ? `${base} (${condition})` : base;

  // Only flag [冲突待核] when the same concrete model has genuinely conflicting NUMERIC values!
  const entries = [...variants.values()];
  let conflict = false;
  if (entries.length > 1) {
    const numericSigs = new Set<string>();
    let numericVariantCount = 0;
    for (const entry of entries) {
      const nums = parseNumTokens(entry.displayVal);
      if (nums.length > 0) {
        numericVariantCount += 1;
        numericSigs.add(nums.map((n) => `${n.negative ? '-' : ''}${Number(n.value.toFixed(6))}`).join(','));
      }
    }
    conflict = numericVariantCount >= 2 && numericSigs.size > 1;
  }

  const formatVal = (val: string) => {
    const cleanVal = normalizeFractions(val);
    if (!unit) return cleanVal;
    const lowerVal = cleanVal.toLowerCase();
    const lowerUnit = unit.toLowerCase();
    if (unit === '%' && cleanVal.includes('%')) return cleanVal;
    if (lowerVal.endsWith(lowerUnit)) return cleanVal;
    const escaped = escapeRe(lowerUnit);
    if (new RegExp(`(?:^|[\\d\\s])${escaped}(?:\\+|\\b|$)`, 'iu').test(lowerVal)) return cleanVal;
    return `${cleanVal} ${unit}`;
  };
  const prefix = `${conflict ? '[冲突待核] ' : ''}${label}: `;
  const parts = entries.map(({ displayVal, pages }) => {
    const sortedPages = [...pages].sort((a, b) => a - b);
    const value = `${formatVal(displayVal)} (第${sortedPages.join('、')}页)`;
    return { pages: sortedPages, value };
  });
  return { prefix, parts, conflict };
}

function buildProductRow(
  rawName: string,
  rawQuote: string,
  columns: string[],
  values: string[],
  page: number,
  sha256: string,
  confidence: number,
  hasTextLayer: boolean,
  layerHasHan: boolean,
): CatalogProductRow {
  let rawModel = enforceOriginalLanguageModel(rawName, layerHasHan, hasTextLayer);
  const match = CONDITION_SUFFIX_RE.exec(rawModel);
  const testCond = match?.[1]?.trim() ? match[2]!.trim() : '';
  if (testCond) rawModel = match![1]!.trim();

  let orderingCode: string | undefined;
  const cells: CatalogCell[] = [];
  for (const [i, rawVal] of values.entries()) {
    const field = clean(columns[i] ?? '');
    const value = enforceOriginalLanguageValue(rawVal ?? '', layerHasHan, hasTextLayer);
    if (!value || !field) continue;
    if (
      ORDERING_FIELD_RE.test(field) &&
      /\d/u.test(value) &&
      /^[\w./-]+$/u.test(value) &&
      !rawModel.includes(value)
    ) {
      orderingCode = value;
    }
    const effectiveField = testCond && !field.includes('@') ? `${field}@${testCond}` : field;
    cells.push([effectiveField, value]);
  }
  const model = orderingCode ? `${rawModel} [${orderingCode}]` : rawModel;
  return {
    model,
    rawModel,
    ...(orderingCode ? { orderingCode } : {}),
    confidence,
    quote: clipUtf8(clean(rawQuote), 400, 1200),
    cells,
    page,
    sha256,
    visual: false,
  };
}

/**
 * When multiple rows on the SAME page share the same bare model/series label
 * (e.g. 6 rows of `VGU-F` for DN 15..50, or 3 rows of `Light 200 Series` for different seals),
 * attach the best distinguishing column value so distinct sub-models never smash together.
 */
function disambiguatePageSiblingRows(rows: CatalogProductRow[]): void {
  const byKey = new Map<string, CatalogProductRow[]>();
  for (const row of rows) {
    const k = modelMergeKey(row.model);
    const list = byKey.get(k) ?? [];
    list.push(row);
    byKey.set(k, list);
  }

  for (const siblings of byKey.values()) {
    if (siblings.length < 2) continue;

    // Collect candidate discriminator columns across these sibling rows
    const fieldValues = new Map<string, { displayField: string; vals: Map<CatalogProductRow, string> }>();
    for (const row of siblings) {
      for (const [field, val] of row.cells) {
        const parsed = parseColumnMeta(field);
        const fKey = documentFactKey(parsed.base);
        let entry = fieldValues.get(fKey);
        if (!entry) {
          entry = { displayField: parsed.base, vals: new Map() };
          fieldValues.set(fKey, entry);
        }
        if (!entry.vals.has(row)) entry.vals.set(row, val);
      }
    }

    // Rank columns: prefer domain discriminator fields with maximum distinct concise values
    let bestField: { displayField: string; vals: Map<CatalogProductRow, string> } | undefined;
    let bestScore = -1;
    for (const entry of fieldValues.values()) {
      const distinct = new Set([...entry.vals.values()].map((v) => normForMatch(v)));
      if (distinct.size < 2) continue;
      const maxLen = Math.max(...[...entry.vals.values()].map((v) => v.length));
      if (maxLen > 60) continue;
      const domainBonus = DISCRIMINATOR_FIELD_RE.test(entry.displayField) ? 100 : 0;
      const coverage = entry.vals.size / siblings.length;
      const score = domainBonus + distinct.size * 10 + coverage * 20 - maxLen * 0.2;
      if (score > bestScore) {
        bestScore = score;
        bestField = entry;
      }
    }

    if (bestField) {
      const useFieldPrefix = /^(?:dn|pn|bore|diameter|length|stroke|size|page)$/iu.test(bestField.displayField.trim());
      for (const row of siblings) {
        const disc = bestField.vals.get(row);
        if (!disc) continue;
        row.discriminator = disc;
        row.siblingDisambiguated = true;
        const label =
          useFieldPrefix && /^\d/u.test(disc) ? `${bestField.displayField.trim()} ${disc}` : disc;
        row.model = `${row.model} (${label})`;
      }
    } else {
      for (const row of siblings) {
        row.siblingDisambiguated = true;
      }
    }
  }
}

export interface ExtractedCatalogSegment {
  productRows: CatalogProductRow[];
  factRows: CatalogFactRow[];
  meta: CatalogMetaSummary;
  pageLayers: Record<string, string>;
}

function removeRepeatedCatalogRows(rows: CatalogProductRow[]): CatalogProductRow[] {
  const byModel = new Map<string, Set<string>[]>();
  const kept = new Set<CatalogProductRow>();
  for (const row of [...rows].sort((a, b) => b.cells.length - a.cells.length)) {
    const cells = row.cells.map(([field, value]) => JSON.stringify([field.replace(/\s+\[/gu, '['), value]));
    const prior = byModel.get(row.model) ?? [];
    if (prior.some((other) => cells.every((cell) => other.has(cell)))) continue;
    prior.push(new Set(cells));
    byModel.set(row.model, prior);
    kept.add(row);
  }
  return rows.filter((row) => kept.has(row));
}

export function extractCatalogSegment(pages: CatalogPage[], metrics: Metrics): ExtractedCatalogSegment {
  const productRows: CatalogProductRow[] = [];
  const factRows: CatalogFactRow[] = [];
  const pageLayers: Record<string, string> = {};
  const documentInfo: CatalogDocumentInfo = { names: [], contacts: [], quotes: [] };
  const buyerClues: CatalogMetaSummary['buyerClues'] = {
    buyerTypes: [],
    industries: [],
    targetMarkets: [],
  };
  const sellingPoints: CatalogSourcedItem[] = [];
  const uncertain: { page: number; text: string }[] = [];
  const promotions: { page: number; text: string }[] = [];
  const visualPages: CatalogMetaSummary['staged']['visualPages'] = [];
  const pageSummaries: CatalogPageSummary[] = [];

  for (const p of [...pages].sort((a, b) => a.page - b.page)) {
    const layer = p.layer ?? '';
    const hasTextLayer = layer.replace(/\s/gu, '').length >= SPARSE_TEXT_LAYER_CHARS;
    const layerHasHan = /\p{Script=Han}/u.test(layer);
    if (hasTextLayer) {
      pageLayers[String(p.page)] = layer;
    }
    const layerLines = hasTextLayer ? parseLayerLines(layer) : [];

    const visuals = Array.isArray(p.visuals) && p.visuals.length > 0 ? [...new Set(p.visuals)] : undefined;
    pageSummaries.push({
      page: p.page,
      topic: clean(p.topic || ''),
      ...(visuals ? { visuals } : {}),
      hasTextLayer,
      sha256: p.sha256,
    });
    if (visuals) {
      visualPages.push({ page: p.page, visuals, sha256: p.sha256 });
    }
    if (p.document) {
      if (!documentInfo.kind && p.document.kind?.trim()) documentInfo.kind = clean(p.document.kind);
      if (!documentInfo.language && p.document.language?.trim()) documentInfo.language = clean(p.document.language);
      if (!documentInfo.version && p.document.version?.trim()) documentInfo.version = clean(p.document.version);
      if (!documentInfo.published && p.document.published?.trim()) documentInfo.published = clean(p.document.published);
      if (!documentInfo.validUntil && p.document.valid_until?.trim()) {
        documentInfo.validUntil = clean(p.document.valid_until);
      }
      if (p.document.quote?.trim()) {
        documentInfo.quotes.push({ page: p.page, quote: clipUtf8(clean(p.document.quote), 200, 600) });
      }
    }
    for (const u of p.uncertain ?? []) {
      const t = clean(u ?? '');
      if (t) uncertain.push({ page: p.page, text: clipUtf8(t, 300, 900) });
    }
    for (const promo of p.promotion ?? []) {
      const t = clean(promo ?? '');
      if (t) promotions.push({ page: p.page, text: clipUtf8(t, 300, 900) });
    }

    const markInvalidRow = () => {
      metrics.pageFailures[p.page] ??= 'invalid_row';
    };

    const extractedRows: CatalogProductRow[] = [];
    for (const table of p.products ?? []) {
      const rows = Array.isArray(table.rows) ? table.rows : [];
      const cols = resolveParamColumns(Array.isArray(table.columns) ? table.columns : [], rows);
      for (const rawRow of rows) {
        if (!Array.isArray(rawRow) || rawRow.length < 3) {
          markInvalidRow();
          continue;
        }
        const [rawName, rawQuote, rawScore, ...rawValues] = rawRow;
        const confidence = Number(rawScore);
        const extraNonEmpty = rawValues.slice(cols.length).some((v) => String(v ?? '').trim().length > 0);
        if (
          !rawName?.trim() ||
          !rawQuote?.trim() ||
          !Number.isFinite(confidence) ||
          confidence < 0 ||
          confidence > 1 ||
          extraNonEmpty
        ) {
          markInvalidRow();
          continue;
        }
        const paddedValues = cols.map((_, idx) => String(rawValues[idx] ?? ''));
        const row = buildProductRow(
          rawName,
          rawQuote,
          cols,
          paddedValues,
          p.page,
          p.sha256,
          confidence,
          hasTextLayer,
          layerHasHan,
        );
        if (!row.model || row.cells.length === 0) {
          if (!row.model) markInvalidRow();
          continue;
        }
        extractedRows.push(row);
      }
    }

    // The overlapping bands can repeat a row with fewer columns. Keep conflicting
    // or complementary rows, including differently cased units and field names.
    const pageProductRows = removeRepeatedCatalogRows(extractedRows);

    // Disambiguate distinct sub-models sharing the same series/model label on this page BEFORE grounding/merging
    disambiguatePageSiblingRows(pageProductRows);

    const allPageModelCodes = new Set<string>();
    for (const r of pageProductRows) {
      for (const c of extractModelCodes(r.rawModel)) allPageModelCodes.add(c);
      if (r.orderingCode) {
        for (const c of extractModelCodes(r.orderingCode)) allPageModelCodes.add(c);
        for (const c of extractCatalogOrderingCodes(r.orderingCode)) allPageModelCodes.add(c);
      }
    }

    let reviewExponent = false;
    for (const row of pageProductRows) {
      if (hasTextLayer) {
        const res = groundProductRowInLayer({
          row,
          layer,
          lines: layerLines,
          rowsOnPage: pageProductRows.length,
          allPageModelCodes,
        });
        const suspect = row.cells.some(([field, value]) => exponentRisk.test(field) || exponentRisk.test(value))
          || exponentRisk.test(res.verifiedQuote ?? row.quote);
        reviewExponent ||= suspect;
        row.visual = suspect || !res.verified;
        if (!row.visual && res.verifiedQuote) row.verifiedQuote = res.verifiedQuote;
        if (res.layerExcerpt) row.layerExcerpt = res.layerExcerpt;
      } else {
        row.visual = true;
      }
      if (row.visual && !metrics.reviewPages.includes(p.page)) {
        metrics.reviewPages.push(p.page);
      }
      for (const [field, val] of row.cells) {
        const { base } = parseColumnMeta(field);
        if (SELLING_POINT_FIELD_RE.test(base)) {
          sellingPoints.push({ model: row.model, value: val, page: p.page, quote: row.verifiedQuote ?? row.quote });
        }
      }
      productRows.push(row);
    }

    for (const rawFact of p.company_facts ?? []) {
      if (!Array.isArray(rawFact) || rawFact.length !== 4) {
        markInvalidRow();
        continue;
      }
      const [kind, factStr, quoteStr, scoreStr] = rawFact;
      const confidence = Number(scoreStr);
      const fact = clean(factStr ?? '');
      const rawQuote = clipUtf8(clean(quoteStr ?? ''), 400, 1200);
      if (
        (!Object.hasOwn(FACT_CLAIM_TYPE, kind) && !STAGED_ONLY_FACT_KINDS.has(kind)) ||
        !fact ||
        !rawQuote ||
        !Number.isFinite(confidence) ||
        confidence < 0 ||
        confidence > 1
      ) {
        markInvalidRow();
        continue;
      }
      if (kind === 'name') {
        documentInfo.names.push({ value: fact, page: p.page, quote: rawQuote });
        continue;
      }
      if (kind === 'contact') {
        documentInfo.contacts.push({ value: fact, page: p.page, quote: rawQuote });
        continue;
      }
      if (kind === 'buyer_type') buyerClues.buyerTypes.push({ value: fact, page: p.page, quote: rawQuote });
      if (kind === 'industry') buyerClues.industries.push({ value: fact, page: p.page, quote: rawQuote });
      if (kind === 'target_market') buyerClues.targetMarkets.push({ value: fact, page: p.page, quote: rawQuote });

      let visual = true;
      let verifiedQuote: string | undefined;
      let layerExcerpt: string | undefined;
      if (hasTextLayer) {
        const res = groundFactRowInLayer({
          kind,
          fact,
          rawQuote,
          layer,
          lines: layerLines,
        });
        const suspect = exponentRisk.test(fact) || exponentRisk.test(res.verifiedQuote ?? rawQuote);
        reviewExponent ||= suspect;
        visual = suspect || !res.verified;
        verifiedQuote = visual ? undefined : res.verifiedQuote;
        layerExcerpt = res.layerExcerpt;
      }
      if (visual && !metrics.reviewPages.includes(p.page)) {
        metrics.reviewPages.push(p.page);
      }
      factRows.push({
        kind,
        fact,
        confidence,
        quote: verifiedQuote ?? layerExcerpt ?? rawQuote,
        page: p.page,
        sha256: p.sha256,
        visual,
        ...(verifiedQuote ? { verifiedQuote } : {}),
        ...(layerExcerpt ? { layerExcerpt } : {}),
      });
    }
    if (reviewExponent) {
      uncertain.push({ page: p.page, text: '文字层可能丢失上标，请对照原图复核指数、正负号和数量级。' });
    }
  }

  return {
    productRows,
    factRows,
    pageLayers,
    meta: {
      documentInfo: dedupeDocumentInfo(documentInfo),
      buyerClues: {
        buyerTypes: dedupeSourcedItems(buyerClues.buyerTypes),
        industries: dedupeSourcedItems(buyerClues.industries),
        targetMarkets: dedupeSourcedItems(buyerClues.targetMarkets),
      },
      products: [],
      conflicts: [],
      staged: {
        contacts: dedupeByQuoteOrValue(documentInfo.contacts),
        names: dedupeByQuoteOrValue(documentInfo.names),
        sellingPoints: dedupeSourcedItems(sellingPoints),
        uncertain: dedupePageTexts(uncertain),
        promotions: dedupePageTexts(promotions),
        visualPages,
        manualSpotCheckPages: [],
      },
      pages: pageSummaries,
    },
  };
}

function dedupeSourcedItems(items: CatalogSourcedItem[]): CatalogSourcedItem[] {
  const out: CatalogSourcedItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.model ?? ''}|${documentFactKey(item.value)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function dedupeByQuoteOrValue(items: CatalogSourcedItem[]): CatalogSourcedItem[] {
  const out: CatalogSourcedItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const raw = (item.quote || item.value).replace(/^[“”"'「」『』]+|[“”"'「」『』]+$/gu, '');
    const key = normForMatch(raw) || documentFactKey(item.value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function dedupePageTexts(items: { page: number; text: string }[]): { page: number; text: string }[] {
  const out: { page: number; text: string }[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = normForMatch(item.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function dedupeDocumentInfo(info: CatalogDocumentInfo): CatalogDocumentInfo {
  const quotes: { page: number; quote: string }[] = [];
  const seenQ = new Set<string>();
  for (const q of info.quotes) {
    const k = normForMatch(q.quote);
    if (!k || seenQ.has(k)) continue;
    seenQ.add(k);
    quotes.push(q);
  }
  return {
    ...(info.kind ? { kind: info.kind } : {}),
    ...(info.language ? { language: info.language } : {}),
    ...(info.version ? { version: info.version } : {}),
    ...(info.published ? { published: info.published } : {}),
    ...(info.validUntil ? { validUntil: info.validUntil } : {}),
    names: dedupeByQuoteOrValue(info.names),
    contacts: dedupeByQuoteOrValue(info.contacts),
    quotes: quotes.slice(0, 10),
  };
}

export function mergeCatalogMeta(
  prev: CatalogMetaSummary | undefined,
  next: CatalogMetaSummary,
  options?: { resolvedPages?: readonly number[]; appendProductsAndConflicts?: boolean },
): CatalogMetaSummary {
  if (!prev) return next;
  const resolvedSet = new Set(options?.resolvedPages ?? []);
  const pageMap = new Map<number, CatalogPageSummary>();
  for (const p of prev.pages ?? []) pageMap.set(p.page, p);
  for (const p of next.pages ?? []) pageMap.set(p.page, p);

  const visualMap = new Map<number, CatalogMetaSummary['staged']['visualPages'][number]>();
  for (const v of prev.staged?.visualPages ?? []) visualMap.set(v.page, v);
  for (const v of next.staged?.visualPages ?? []) visualMap.set(v.page, v);

  const spotCheckMap = new Map<number, CatalogManualSpotCheckPage>();
  for (const m of prev.staged?.manualSpotCheckPages ?? []) {
    if (!resolvedSet.has(m.page)) spotCheckMap.set(m.page, m);
  }
  for (const m of next.staged?.manualSpotCheckPages ?? []) spotCheckMap.set(m.page, m);

  let mergedProducts = next.products.length > 0 ? next.products : (prev.products ?? []);
  let mergedConflicts = next.conflicts.length > 0 ? next.conflicts : (prev.conflicts ?? []);
  if (options?.appendProductsAndConflicts) {
    const prodByKey = new Map<string, CatalogProductSummary>();
    for (const prod of prev.products ?? []) {
      prodByKey.set(modelMergeKey(prod.model) || prod.model.toLowerCase(), prod);
    }
    for (const prod of next.products ?? []) {
      const k = modelMergeKey(prod.model) || prod.model.toLowerCase();
      const existing = prodByKey.get(k);
      if (existing) {
        prodByKey.set(k, {
          ...existing,
          pages: [...new Set([...existing.pages, ...prod.pages])].sort((a, b) => a - b),
          attributeCount: Math.max(existing.attributeCount, prod.attributeCount),
          conflictCount: existing.conflictCount + prod.conflictCount,
          visual: existing.visual || prod.visual,
        });
      } else {
        prodByKey.set(k, prod);
      }
    }
    mergedProducts = [...prodByKey.values()];

    const conflictByKey = new Map<string, CatalogConflictSummary>();
    for (const c of [...(prev.conflicts ?? []), ...(next.conflicts ?? [])]) {
      const k = `${modelMergeKey(c.model) || c.model.toLowerCase()}|${documentFactKey(c.field)}`;
      const existing = conflictByKey.get(k);
      if (existing) {
        conflictByKey.set(k, {
          ...existing,
          values: [...new Set([...existing.values, ...c.values])],
        });
      } else {
        conflictByKey.set(k, c);
      }
    }
    mergedConflicts = [...conflictByKey.values()];
  }

  return {
    documentInfo: dedupeDocumentInfo({
      kind: prev.documentInfo?.kind ?? next.documentInfo.kind,
      language: prev.documentInfo?.language ?? next.documentInfo.language,
      version: prev.documentInfo?.version ?? next.documentInfo.version,
      published: prev.documentInfo?.published ?? next.documentInfo.published,
      validUntil: prev.documentInfo?.validUntil ?? next.documentInfo.validUntil,
      names: [...(prev.documentInfo?.names ?? []), ...next.documentInfo.names],
      contacts: [...(prev.documentInfo?.contacts ?? []), ...next.documentInfo.contacts],
      quotes: [...(prev.documentInfo?.quotes ?? []), ...next.documentInfo.quotes],
    }),
    buyerClues: {
      buyerTypes: dedupeSourcedItems([...(prev.buyerClues?.buyerTypes ?? []), ...next.buyerClues.buyerTypes]),
      industries: dedupeSourcedItems([...(prev.buyerClues?.industries ?? []), ...next.buyerClues.industries]),
      targetMarkets: dedupeSourcedItems([
        ...(prev.buyerClues?.targetMarkets ?? []),
        ...next.buyerClues.targetMarkets,
      ]),
    },
    products: mergedProducts,
    conflicts: mergedConflicts,
    staged: {
      contacts: dedupeByQuoteOrValue([...(prev.staged?.contacts ?? []), ...next.staged.contacts]),
      names: dedupeByQuoteOrValue([...(prev.staged?.names ?? []), ...next.staged.names]),
      sellingPoints: dedupeSourcedItems([...(prev.staged?.sellingPoints ?? []), ...next.staged.sellingPoints]),
      uncertain: dedupePageTexts([...(prev.staged?.uncertain ?? []), ...next.staged.uncertain]),
      promotions: dedupePageTexts([...(prev.staged?.promotions ?? []), ...next.staged.promotions]),
      visualPages: [...visualMap.values()].sort((a, b) => a.page - b.page),
      manualSpotCheckPages: [...spotCheckMap.values()].sort((a, b) => a.page - b.page),
    },
    pages: [...pageMap.values()].sort((a, b) => a.page - b.page),
  };
}

function stripPageRefsForDedup(text: string): string {
  return clean(text.replace(/\s*\(第[0-9、]+页\)/gu, ''));
}

function parseStatementAttributeMap(
  statement: string,
): { modelLine: string; attrs: Map<string, { label: string; rawValues: string[]; numSigs: Set<string> }> } {
  const lines = statement.split('\n').map((l) => l.trim()).filter(Boolean);
  const modelLine = lines[0] ?? '';
  const attrs = new Map<string, { label: string; rawValues: string[]; numSigs: Set<string> }>();
  for (const line of lines.slice(1)) {
    const body = line.replace(/^\[冲突待核\]\s*/u, '');
    const colonIdx = body.indexOf(':');
    if (colonIdx <= 0) continue;
    const label = clean(body.slice(0, colonIdx));
    const valPart = clean(body.slice(colonIdx + 1));
    if (!label || !valPart) continue;
    const labelKey = documentFactKey(label);
    const valNoPages = stripPageRefsForDedup(valPart);
    const nums = parseNumTokens(valNoPages);
    const sig = nums.length > 0 ? nums.map((n) => `${n.negative ? '-' : ''}${Number(n.value.toFixed(6))}`).join(',') : '';
    let entry = attrs.get(labelKey);
    if (!entry) {
      entry = { label, rawValues: [], numSigs: new Set() };
      attrs.set(labelKey, entry);
    }
    entry.rawValues.push(valPart);
    if (sig) entry.numSigs.add(sig);
  }
  return { modelLine, attrs };
}

/**
 * 增量补页时，将新补出的待审与已有 NEEDS_REVIEW / APPROVED 事实去重并检测同型号跨页数值冲突：
 * - 事实语句（忽略页码注记）已存在，或同型号下全部属性均已被已有事实覆盖：跳过不重复生成；
 * - 同型号存在数值冲突的属性行：加上 `[冲突待核]` 前缀并输出到 conflicts 汇总，供人工核对。
 */
export function reconcileIncrementalCatalogDrafts(
  drafts: readonly CatalogDraftSpec[],
  existingClaims: ReadonlyArray<{ type: string; statement: string }>,
): { drafts: CatalogDraftSpec[]; conflicts: CatalogConflictSummary[]; foldedDuplicatesCount: number } {
  const existingFactKeys = new Set<string>();
  const existingProductsByModel = new Map<
    string,
    Map<string, { label: string; rawValues: string[]; numSigs: Set<string> }>
  >();

  for (const claim of existingClaims) {
    existingFactKeys.add(`${claim.type}:${documentFactKey(stripPageRefsForDedup(claim.statement))}`);
    if (claim.type === 'param') {
      const parsed = parseStatementAttributeMap(claim.statement);
      const mKey = modelMergeKey(parsed.modelLine);
      if (!mKey) continue;
      let modelAttrs = existingProductsByModel.get(mKey);
      if (!modelAttrs) {
        modelAttrs = new Map();
        existingProductsByModel.set(mKey, modelAttrs);
      }
      for (const [aKey, aVal] of parsed.attrs) {
        const cur = modelAttrs.get(aKey);
        if (!cur) {
          modelAttrs.set(aKey, {
            label: aVal.label,
            rawValues: [...aVal.rawValues],
            numSigs: new Set(aVal.numSigs),
          });
        } else {
          cur.rawValues.push(...aVal.rawValues);
          for (const s of aVal.numSigs) cur.numSigs.add(s);
        }
      }
    }
  }

  const outDrafts: CatalogDraftSpec[] = [];
  const conflicts: CatalogConflictSummary[] = [];
  let foldedDuplicatesCount = 0;

  for (const spec of drafts) {
    const exactKey = `${spec.type}:${documentFactKey(stripPageRefsForDedup(spec.statement))}`;
    if (existingFactKeys.has(exactKey)) {
      foldedDuplicatesCount += 1;
      continue;
    }

    if (spec.type === 'param') {
      const parsed = parseStatementAttributeMap(spec.statement);
      const mKey = modelMergeKey(parsed.modelLine);
      const priorModelAttrs = mKey ? existingProductsByModel.get(mKey) : undefined;
      if (priorModelAttrs && parsed.attrs.size > 0) {
        let hasNewOrConflicting = false;
        const specConflicts = new Set<string>(spec.conflicts);
        const rawLines = spec.statement.split('\n');
        const nextLines: string[] = [rawLines[0] ?? parsed.modelLine];
        for (const rawLine of rawLines.slice(1)) {
          const trimmed = rawLine.trim();
          const body = trimmed.replace(/^\[冲突待核\]\s*/u, '');
          const colonIdx = body.indexOf(':');
          if (colonIdx <= 0) {
            nextLines.push(rawLine);
            continue;
          }
          const label = clean(body.slice(0, colonIdx));
          const valPart = clean(body.slice(colonIdx + 1));
          const aKey = documentFactKey(label);
          const priorAttr = priorModelAttrs.get(aKey);
          if (!priorAttr) {
            hasNewOrConflicting = true;
            nextLines.push(rawLine);
            continue;
          }
          const valNoPages = stripPageRefsForDedup(valPart);
          const nums = parseNumTokens(valNoPages);
          const sig = nums.length > 0 ? nums.map((n) => `${n.negative ? '-' : ''}${Number(n.value.toFixed(6))}`).join(',') : '';
          const priorMatchesNorm = priorAttr.rawValues.some(
            (pv) => normForMatch(stripPageRefsForDedup(pv)) === normForMatch(valNoPages),
          );
          if (sig && priorAttr.numSigs.size > 0 && !priorAttr.numSigs.has(sig)) {
            hasNewOrConflicting = true;
            const marked = trimmed.startsWith('[冲突待核]') ? trimmed : `[冲突待核] ${trimmed}`;
            nextLines.push(marked);
            specConflicts.add(marked);
            conflicts.push({
              model: parsed.modelLine,
              field: label,
              values: [...new Set([...priorAttr.rawValues, valPart])],
            });
          } else if (!priorMatchesNorm) {
            hasNewOrConflicting = true;
            nextLines.push(rawLine);
          } else {
            nextLines.push(rawLine);
          }
        }
        if (!hasNewOrConflicting) {
          foldedDuplicatesCount += 1;
          continue;
        }
        existingFactKeys.add(exactKey);
        outDrafts.push({
          ...spec,
          statement: nextLines.join('\n'),
          conflicts: [...specConflicts],
        });
        continue;
      }
    }

    existingFactKeys.add(exactKey);
    outDrafts.push(spec);
  }

  return { drafts: outDrafts, conflicts, foldedDuplicatesCount };
}

interface PendingDraft {
  key: string;
  type: string;
  statement: string;
  quote: string;
  confidence: number;
  visual: boolean;
  pageNumber: number;
  pageImageSha256: string;
  pages: number[];
  conflicts: string[];
  /** When verified against a single page's unmodified pdftotext -layout text, reference that exact page. */
  verbatimPageNumber?: number;
  /** Real verbatim pdftotext context text (for verified text_layer drafts). */
  verbatimContextText?: string;
}

/**
 * Determine whether a product row represents a series/family/generic/wildcard label
 * that should NOT be merged across different pages (which typically describe different
 * sub-models, mounting configurations, or size tables).
 */
function isSeriesOrGenericProduct(row: CatalogProductRow): boolean {
  if (row.orderingCode) return false;
  const raw = row.rawModel.trim();
  if (!/\d/u.test(raw)) return true;
  if (SERIES_OR_GENERIC_MODEL_RE.test(raw)) return true;
  // Short bare series prefixes like "CA2W", "CA2-Z", "VGU-F" without specific size/code when sibling-disambiguated or multi-page generic
  if (row.siblingDisambiguated && !row.discriminator) return true;
  return false;
}

function buildProductMergeGroupKey(row: CatalogProductRow, rowIndex: number): string {
  const base = modelMergeKey(row.model);
  if (row.siblingDisambiguated && !row.discriminator) {
    return `model:p${row.page}:${base}#${rowIndex}`;
  }
  if (row.siblingDisambiguated && !row.orderingCode) {
    return `model:p${row.page}:${base}`;
  }
  if (isSeriesOrGenericProduct(row)) {
    return `model:p${row.page}:${base}`;
  }
  return `model:${base}`;
}

function hasIncompatibleSubModelAttributes(a: CatalogProductRow, b: CatalogProductRow): boolean {
  if (a.orderingCode && b.orderingCode && a.orderingCode.toLowerCase() === b.orderingCode.toLowerCase()) {
    return false;
  }
  const mapA = new Map<string, string>();
  for (const [f, v] of a.cells) {
    const parsed = parseColumnMeta(f);
    if (DISCRIMINATOR_FIELD_RE.test(parsed.base)) {
      mapA.set(documentFactKey(parsed.base), normForMatch(v));
    }
  }
  if (mapA.size === 0) return false;
  for (const [f, v] of b.cells) {
    const parsed = parseColumnMeta(f);
    if (!DISCRIMINATOR_FIELD_RE.test(parsed.base)) continue;
    const prev = mapA.get(documentFactKey(parsed.base));
    if (prev && prev !== normForMatch(v)) {
      return true;
    }
  }
  return false;
}

function buildMergedProductDrafts(
  productRows: CatalogProductRow[],
  pageLayers: Readonly<Record<string, string>>,
  metrics: Metrics,
): {
  drafts: PendingDraft[];
  productSummaries: CatalogProductSummary[];
  conflicts: CatalogConflictSummary[];
} {
  // Group rows by merge key, further splitting cross-page rows that carry incompatible sub-model discriminators
  const groups = new Map<string, CatalogProductRow[]>();
  for (const [idx, row] of productRows.entries()) {
    const baseKey = buildProductMergeGroupKey(row, idx);
    let targetKey = baseKey;
    const existing = groups.get(baseKey);
    if (existing && existing.some((other) => other.page === row.page || hasIncompatibleSubModelAttributes(other, row))) {
      targetKey = `${baseKey}@p${row.page}#${idx}`;
    }
    const list = groups.get(targetKey) ?? [];
    list.push(row);
    groups.set(targetKey, list);
  }

  const drafts: PendingDraft[] = [];
  const productSummaries: CatalogProductSummary[] = [];
  const allConflicts: CatalogConflictSummary[] = [];

  for (const [key, rows] of groups) {
    rows.sort((a, b) => a.page - b.page);
    const first = rows[0]!;
    let visual = false;
    const pages = [...new Set(rows.map((r) => r.page))].sort((a, b) => a - b);

    // Group attributes by normalized field key (case-insensitive value dedup so "Double Acting" == "Double acting")
    const attributes = new Map<
      string,
      { displayField: string; variants: Map<string, { displayVal: string; pages: Set<number> }> }
    >();
    for (const row of rows) {
      for (const [rawField, rawVal] of row.cells) {
        const parsed = parseColumnMeta(rawField);
        const normBase = documentFactKey(parsed.base);
        const normKey = `${normBase}|${parsed.unit?.toLowerCase() ?? ''}|${parsed.condition?.toLowerCase() ?? ''}`;
        let entry = attributes.get(normKey);
        if (!entry) {
          entry = { displayField: rawField, variants: new Map() };
          attributes.set(normKey, entry);
        }
        const cleanVal = normalizeCellValueForDedup(rawVal, parsed.unit);
        const dedupKey = normForMatch(cleanVal);
        let variant = entry.variants.get(dedupKey);
        if (!variant) {
          variant = { displayVal: cleanVal, pages: new Set<number>() };
          entry.variants.set(dedupKey, variant);
        }
        variant.pages.add(row.page);
      }
    }

    const rowConflicts: string[] = [];
    // Each stored claim has one page/image reference. Keep model-wide deduplication
    // and conflicts, but cite each distinct value on a page that actually contains it.
    const linesByPage = new Map<number, { line: string; sources: number[] }[]>();
    for (const { displayField, variants } of attributes.values()) {
      const formatted = formatAttributeLine(displayField, variants);
      if (formatted.conflict) {
        rowConflicts.push(formatted.prefix + formatted.parts.map((part) => part.value).join(' / '));
        allConflicts.push({
          model: first.model,
          field: displayField,
          values: [...variants.values()].map(
            ({ displayVal, pages: ps }) => `${displayVal} (第${[...ps].sort((a, b) => a - b).join('、')}页)`,
          ),
        });
      }
      for (const { pages: sources, value } of formatted.parts) {
        const page = sources[0]!;
        const lines = linesByPage.get(page) ?? [];
        lines.push({ line: formatted.prefix + value, sources });
        linesByPage.set(page, lines);
      }
    }

    for (const row of rows) {
      const lines = linesByPage.get(row.page);
      if (!lines) continue;
      const statementLines = [normalizeFractions(row.model)];
      let length = statementLines[0]!.length;
      // Equal values may also cover later pages for incremental draft retirement.
      const coveredPages = new Set([row.page]);
      for (const { line, sources } of lines) {
        if (length + 1 + line.length > MAX_STATEMENT_CHARS - 60) continue;
        for (const page of sources) coveredPages.add(page);
        statementLines.push(line);
        length += 1 + line.length;
      }
      if (statementLines.length <= lines.length) statementLines.push('（其余部分参数详见原页）');
      const statement = statementLines.join('\n');
      const layer = pageLayers[String(row.page)] ?? '';
      const quote = row.verifiedQuote;
      const start = quote ? layer.indexOf(quote) : -1;
      const end = start + (quote?.length ?? 0);
      const verified = !row.visual && quote && start >= 0 &&
        hasValidQuoteBoundaries(layer, start, end) &&
        isClaimGroundedInQuote({
          statement,
          quote,
          contextText: layer,
          quoteStartChar: start,
          quoteEndChar: end,
        });
      if (!verified) {
        visual = true;
        if (!metrics.reviewPages.includes(row.page)) metrics.reviewPages.push(row.page);
      }
      drafts.push({
        key: pages.length > 1 ? `${key}@p${row.page}` : key,
        type: 'param',
        statement,
        quote: clipUtf8(quote || row.layerExcerpt || row.quote || row.model, MAX_QUOTE_CHARS, MAX_QUOTE_BYTES),
        confidence: Math.min(row.confidence, verified ? 0.95 : 0.75),
        visual: !verified,
        pageNumber: row.page,
        pageImageSha256: row.sha256,
        pages: [...coveredPages].sort((a, b) => a - b),
        conflicts: rowConflicts,
        ...(verified ? { verbatimPageNumber: row.page, verbatimContextText: layer } : {}),
      });
    }
    productSummaries.push({
      model: first.model,
      pages,
      attributeCount: attributes.size,
      conflictCount: rowConflicts.length,
      visual,
    });
  }

  return {
    drafts,
    productSummaries: productSummaries.slice(0, 300),
    conflicts: allConflicts.slice(0, 200),
  };
}

function buildMergedFactDrafts(
  factRows: CatalogFactRow[],
  pageLayers: Readonly<Record<string, string>>,
  metrics: Metrics,
): PendingDraft[] {
  const groups = new Map<string, CatalogFactRow[]>();
  for (const row of factRows) {
    const claimType = FACT_CLAIM_TYPE[row.kind];
    if (!claimType) continue;
    const key = `${row.kind}:${documentFactKey(row.fact)}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const drafts: PendingDraft[] = [];
  for (const [key, rows] of groups) {
    rows.sort((a, b) => a.page - b.page);
    const first = rows[0]!;
    // Prefer a text-layer-verified occurrence when the identical fact appears on multiple pages
    const primary = rows.find((r) => !r.visual) ?? first;
    let visual = rows.every((r) => r.visual);
    const pages = [...new Set(rows.map((r) => r.page))].sort((a, b) => a - b);
    const label = FACT_LABEL[first.kind] ?? first.kind;
    const statement = clipUtf8(`[${label}] ${first.fact}`, MAX_STATEMENT_CHARS, 11_000);

    let quote = '';
    let verbatimPageNumber: number | undefined;
    let verbatimContextText: string | undefined;

    if (!visual) {
      const layer = pageLayers[String(primary.page)] ?? '';
      const vq = primary.verifiedQuote;
      if (layer && vq) {
        const startChar = layer.indexOf(vq);
        const endChar = startChar >= 0 ? startChar + vq.length : -1;
        const ok =
          startChar >= 0 &&
          hasValidQuoteBoundaries(layer, startChar, endChar) &&
          isClaimGroundedInQuote({
            statement,
            quote: vq,
            contextText: layer,
            quoteStartChar: startChar,
            quoteEndChar: endChar,
          });
        if (ok) {
          quote = vq;
          verbatimPageNumber = primary.page;
          verbatimContextText = layer;
        } else {
          visual = true;
        }
      } else {
        visual = true;
      }
    }

    if (visual) {
      if (!metrics.reviewPages.includes(primary.page)) metrics.reviewPages.push(primary.page);
      // NEVER append `| first.fact` when grounding fails! Keep only the real pdftotext line (if any) or raw quote.
      quote = clipUtf8((primary.layerExcerpt ?? primary.quote).trim(), MAX_QUOTE_CHARS, MAX_QUOTE_BYTES);
    }

    const confidence = Math.min(...rows.map((r) => r.confidence), visual ? 0.75 : 0.95);
    drafts.push({
      key,
      type: FACT_CLAIM_TYPE[first.kind]!,
      statement,
      quote,
      confidence,
      visual,
      pageNumber: primary.page,
      pageImageSha256: primary.sha256,
      pages,
      conflicts: [],
      ...(verbatimPageNumber !== undefined ? { verbatimPageNumber } : {}),
      ...(verbatimContextText ? { verbatimContextText } : {}),
    });
  }
  return drafts;
}

/**
 * Slice a contiguous UTF-8-safe window around `[startChar, endChar]` within `layer` when a
 * single page's `pdftotext -layout` text exceeds MAX_CITATION_CHUNK_BYTES (32 KB).
 */
function sliceLayerWindow(layer: string, quote: string): { text: string; startByte: number; endByte: number } | null {
  const fullBytes = Buffer.byteLength(layer, 'utf8');
  if (fullBytes <= MAX_CITATION_CHUNK_BYTES) {
    const startChar = layer.indexOf(quote);
    if (startChar < 0) return null;
    const startByte = Buffer.byteLength(layer.slice(0, startChar), 'utf8');
    const endByte = startByte + Buffer.byteLength(quote, 'utf8');
    return { text: layer, startByte, endByte };
  }
  const qStart = layer.indexOf(quote);
  if (qStart < 0) return null;
  const qEnd = qStart + quote.length;
  // Expand up to 8 KB before (preserving table headers) and 4 KB after along line boundaries
  let winStart = Math.max(0, qStart - 4000);
  const nlBefore = layer.lastIndexOf('\n', winStart);
  if (nlBefore >= 0) winStart = nlBefore + 1;
  let winEnd = Math.min(layer.length, qEnd + 2000);
  const nlAfter = layer.indexOf('\n', winEnd);
  if (nlAfter >= 0) winEnd = nlAfter;
  const windowText = layer.slice(winStart, winEnd);
  if (Buffer.byteLength(windowText, 'utf8') > MAX_CITATION_CHUNK_BYTES) return null;
  const relStart = qStart - winStart;
  const startByte = Buffer.byteLength(windowText.slice(0, relStart), 'utf8');
  const endByte = startByte + Buffer.byteLength(quote, 'utf8');
  return { text: windowText, startByte, endByte };
}

/**
 * Packs draft citations into unembedded chunks and computes exact UTF-8 byte offsets:
 * - Single-page verified `text_layer` drafts point directly into the page's REAL verbatim
 *   `pdftotext -layout` chunk (shared across all verified drafts on that page).
 * - Unverified / visual drafts ALWAYS go into `sourceKind: 'vision_ocr'` chunks.
 */
function packCitationChunks(
  pending: PendingDraft[],
  runId: string,
  baseSeq: number,
): { chunks: CatalogCitationChunk[]; drafts: CatalogDraftSpec[] } {
  const chunks: CatalogCitationChunk[] = [];
  const drafts: CatalogDraftSpec[] = [];

  // 1) Verified single-page text_layer drafts -> share ONE real verbatim pdftotext chunk per page
  const singlePageVerified = pending.filter(
    (d) => !d.visual && d.verbatimPageNumber !== undefined && Boolean(d.verbatimContextText),
  );
  const byVerifiedPage = new Map<number, PendingDraft[]>();
  for (const item of singlePageVerified) {
    const pno = item.verbatimPageNumber!;
    const list = byVerifiedPage.get(pno) ?? [];
    list.push(item);
    byVerifiedPage.set(pno, list);
  }
  const fallbackToPack: PendingDraft[] = [];

  for (const [pno, items] of [...byVerifiedPage.entries()].sort((a, b) => a[0] - b[0])) {
    const layer = items[0]!.verbatimContextText!;
    if (Buffer.byteLength(layer, 'utf8') <= MAX_CITATION_CHUNK_BYTES) {
      const seq = baseSeq + chunks.length;
      const uniqueShas = [...new Set(items.map((i) => i.pageImageSha256).filter(Boolean))];
      chunks.push({
        seq,
        text: layer,
        meta: {
          headingPath: [],
          kind: 'text',
          sourceKind: 'text_layer',
          catalogRun: runId,
          pageNumber: pno,
          ...(uniqueShas.length === 1 ? { pageImageSha256: uniqueShas[0] } : {}),
        },
      });
      for (const item of items) {
        const startChar = layer.indexOf(item.quote);
        if (startChar < 0) {
          fallbackToPack.push({ ...item, visual: true, confidence: Math.min(item.confidence, 0.75) });
          continue;
        }
        const startByte = Buffer.byteLength(layer.slice(0, startChar), 'utf8');
        const endByte = startByte + Buffer.byteLength(item.quote, 'utf8');
        drafts.push({
          key: item.key,
          type: item.type,
          statement: item.statement,
          chunkSeq: seq,
          quote: item.quote,
          quoteStartByte: startByte,
          quoteEndByte: endByte,
          confidence: item.confidence,
          extractionSource: 'model_verified',
          sourceKind: 'text_layer',
          pageNumber: item.pageNumber,
          ...(item.pageImageSha256 ? { pageImageSha256: item.pageImageSha256 } : {}),
          pages: item.pages,
          conflicts: item.conflicts,
        });
      }
    } else {
      // Oversized >32KB page: create bounded verbatim windows around each quote
      for (const item of items) {
        const win = sliceLayerWindow(layer, item.quote);
        if (!win) {
          fallbackToPack.push({ ...item, visual: true, confidence: Math.min(item.confidence, 0.75) });
          continue;
        }
        const seq = baseSeq + chunks.length;
        chunks.push({
          seq,
          text: win.text,
          meta: {
            headingPath: [],
            kind: 'text',
            sourceKind: 'text_layer',
            catalogRun: runId,
            pageNumber: pno,
            ...(item.pageImageSha256 ? { pageImageSha256: item.pageImageSha256 } : {}),
          },
        });
        drafts.push({
          key: item.key,
          type: item.type,
          statement: item.statement,
          chunkSeq: seq,
          quote: item.quote,
          quoteStartByte: win.startByte,
          quoteEndByte: win.endByte,
          confidence: item.confidence,
          extractionSource: 'model_verified',
          sourceKind: 'text_layer',
          pageNumber: item.pageNumber,
          ...(item.pageImageSha256 ? { pageImageSha256: item.pageImageSha256 } : {}),
          pages: item.pages,
          conflicts: item.conflicts,
        });
      }
    }
  }

  // 2) Pack visual excerpts and any fallback citations.
  const remaining = [
    ...pending.filter((d) => d.visual || d.verbatimPageNumber === undefined || !d.verbatimContextText),
    ...fallbackToPack,
  ];

  for (const visual of [false, true]) {
    const group = remaining.filter((d) => d.visual === visual);
    if (group.length === 0) continue;
    const sourceKind: ChunkSourceKind = visual ? 'vision_ocr' : 'text_layer';

    let currentLines: string[] = [];
    let currentLineOffsets = new Map<string, { startByte: number; endByte: number }>();
    let currentBytes = 0;
    let currentItems: PendingDraft[] = [];

    const flush = () => {
      if (currentItems.length === 0) return;
      const seq = baseSeq + chunks.length;
      const text = currentLines.join('\n\n');
      const uniquePages = [...new Set(currentItems.map((i) => i.pageNumber))];
      const uniqueShas = [...new Set(currentItems.map((i) => i.pageImageSha256).filter(Boolean))];
      chunks.push({
        seq,
        text,
        meta: {
          headingPath: [],
          kind: 'text',
          sourceKind,
          catalogRun: runId,
          ...(uniquePages.length === 1 ? { pageNumber: uniquePages[0] } : {}),
          ...(uniqueShas.length === 1 ? { pageImageSha256: uniqueShas[0] } : {}),
        },
      });
      for (const item of currentItems) {
        const span = currentLineOffsets.get(item.quote);
        if (!span) throw new Error('MISSING_CATALOG_EVIDENCE');
        drafts.push({
          key: item.key,
          type: item.type,
          statement: item.statement,
          chunkSeq: seq,
          quote: item.quote,
          quoteStartByte: span.startByte,
          quoteEndByte: span.endByte,
          confidence: item.confidence,
          extractionSource: visual ? 'vision_transcribed' : 'model_verified',
          sourceKind,
          pageNumber: item.pageNumber,
          ...(item.pageImageSha256 ? { pageImageSha256: item.pageImageSha256 } : {}),
          pages: item.pages,
          conflicts: item.conflicts,
        });
      }
      currentLines = [];
      currentLineOffsets = new Map();
      currentBytes = 0;
      currentItems = [];
    };

    for (const item of group) {
      const lineBytes = Buffer.byteLength(item.quote, 'utf8');
      const alreadyInChunk = currentLineOffsets.has(item.quote);
      const sepBytes = currentLines.length > 0 ? 2 : 0;
      const addedBytes = alreadyInChunk ? 0 : sepBytes + lineBytes;
      if (currentItems.length > 0 && currentBytes + addedBytes > MAX_CITATION_CHUNK_BYTES) {
        flush();
      }
      if (!currentLineOffsets.has(item.quote)) {
        const startByte = currentLines.length > 0 ? currentBytes + 2 : 0;
        const endByte = startByte + lineBytes;
        currentLines.push(item.quote);
        currentLineOffsets.set(item.quote, { startByte, endByte });
        currentBytes = endByte;
      }
      currentItems.push(item);
    }
    flush();
  }

  return { chunks, drafts };
}

export function buildCatalogPagePreview(
  p: CatalogPage,
  options: { hasImage?: boolean } = {},
): CatalogPagePreview {
  const layer = p.layer ?? '';
  const hasTextLayer = layer.replace(/\s/gu, '').length >= SPARSE_TEXT_LAYER_CHARS;
  const models: string[] = [];
  const seenModels = new Set<string>();
  let productsCount = 0;
  for (const table of p.products ?? []) {
    for (const row of table.rows ?? []) {
      const name = Array.isArray(row) ? clean(String(row[0] ?? '')) : '';
      if (!name) continue;
      productsCount += 1;
      const key = name.toLowerCase();
      if (!seenModels.has(key) && models.length < 6) {
        seenModels.add(key);
        models.push(clipUtf8(name, 80, 200));
      }
    }
  }
  const facts: string[] = [];
  let factsCount = 0;
  for (const rawFact of p.company_facts ?? []) {
    if (!Array.isArray(rawFact) || rawFact.length < 2) continue;
    const kind = String(rawFact[0] ?? '');
    if (kind === 'name' || kind === 'contact') continue;
    const fact = clean(String(rawFact[1] ?? ''));
    if (!fact) continue;
    factsCount += 1;
    if (facts.length < 4) {
      const label = FACT_LABEL[kind] ?? kind;
      facts.push(clipUtf8(`[${label}] ${fact}`, 120, 320));
    }
  }
  const topic = clipUtf8(clean(p.topic || ''), 160, 400);
  const summary = p.summary ? clipUtf8(clean(p.summary), 240, 600) : undefined;
  return {
    page: p.page,
    topic: topic || `第 ${p.page} 页`,
    ...(summary ? { summary } : {}),
    hasTextLayer,
    productsCount,
    factsCount,
    sampleModels: models,
    sampleFacts: facts,
    ...(options.hasImage !== undefined ? { hasImage: options.hasImage } : {}),
    status: 'done',
  };
}

/**
 * Derive a clean grouping series key & display label for a document claim:
 * - For `param` product claims: line 0 stripped of `[orderingCode]` and `(discriminator)`,
 *   grouping variants of the same family (e.g. `VGU [065B0791]` -> `VGU`, `CA2F (50)` -> `CA2F`).
 * - For company / market facts: grouped by human-readable category.
 */
export function extractProductSeriesInfo(
  statement: string | null | undefined,
  type: string,
): { seriesKey: string; seriesLabel: string } {
  const normType = (type || '').trim().toLowerCase();
  if (normType !== 'param') {
    const labelMap: Record<string, string> = {
      market: '目标市场与行业线索',
      certification: '资质与认证',
      capability: '产能、研发与服务能力',
      case: '客户与合作案例',
      moq: '起订量与贸易条款',
      lead_time: '交期与交付条款',
      company_fact: '公司概况与事实',
    };
    const label = labelMap[normType] ?? '公司事实';
    return { seriesKey: `category:${normType || 'company_fact'}`, seriesLabel: label };
  }
  const firstLine = clean((statement ?? '').split('\n', 1)[0] ?? '');
  if (!firstLine) return { seriesKey: 'series:other', seriesLabel: '其他产品' };
  const stripped = clean(
    firstLine
      .replace(/\s*\[[^\]]{1,48}\]\s*$/u, '')
      .replace(/\s*\([^)]{1,48}\)\s*$/u, '')
      .replace(/\s*\[[^\]]{1,48}\]\s*$/u, ''),
  );
  const label = stripped || firstLine;
  const key = modelMergeKey(label) || documentFactKey(label) || label.toLowerCase();
  return {
    seriesKey: `series:${key}`,
    seriesLabel: clipUtf8(label, 80, 200),
  };
}

export function buildCatalogSegmentArtifacts(args: {
  pages: CatalogPage[];
  priorProductRows?: CatalogProductRow[];
  priorFactRows?: CatalogFactRow[];
  priorPageLayers?: Readonly<Record<string, string>>;
  includeProducts: boolean;
  runId: string;
  segmentStart: number;
  segmentEnd?: number;
  baseSeq: number;
  metrics: Metrics;
}): {
  citationChunks: CatalogCitationChunk[];
  stageChunk?: CatalogStageChunk;
  drafts: CatalogDraftSpec[];
  meta: CatalogMetaSummary;
  productCount: number;
} {
  const mergeStarted = Date.now();
  const extracted = extractCatalogSegment(args.pages, args.metrics);
  const allProductRows = [...(args.priorProductRows ?? []), ...extracted.productRows];
  const allFactRows = [...(args.priorFactRows ?? []), ...extracted.factRows];
  const allPageLayers: Record<string, string> = {
    ...(args.priorPageLayers ?? {}),
    ...extracted.pageLayers,
  };

  // Surface failed/manual-spot-check pages ONLY at document level (parsedMeta + failedPages).
  // NEVER create approvable Claim drafts of type `manual_spot_check`!
  const segStart = args.segmentStart;
  const segEnd = args.segmentEnd ?? Number.POSITIVE_INFINITY;
  const failedInSegment = [...new Set(args.metrics.failedPages)]
    .filter((p) => p >= segStart && p <= segEnd)
    .sort((a, b) => a - b);
  const pageSummaryByNo = new Map(extracted.meta.pages.map((p) => [p.page, p]));
  for (const pno of failedInSegment) {
    const reason = args.metrics.pageFailures[pno] ?? 'read_failed';
    const note = `第${pno}页读取未完成（原因：${reason}），该页需人工抽检；本页文字层已保留入知识库检索。`;
    extracted.meta.staged.manualSpotCheckPages.push({ page: pno, reason, note });
    const existing = pageSummaryByNo.get(pno);
    if (existing) {
      existing.manualSpotCheck = true;
      existing.failureReason = reason;
    } else {
      extracted.meta.pages.push({
        page: pno,
        topic: `第${pno}页读取未完成，该页需人工抽检`,
        hasTextLayer: true,
        sha256: '',
        manualSpotCheck: true,
        failureReason: reason,
      });
    }
  }
  extracted.meta.pages.sort((a, b) => a.page - b.page);

  // Formal NEEDS_REVIEW drafts (both products AND company facts) are materialized ONLY after
  // the full read finishes (`includeProducts === true`). Non-final segments stage rows and only
  // publish read-only page previews & catalog metadata.
  const factPending = args.includeProducts
    ? buildMergedFactDrafts(allFactRows, allPageLayers, args.metrics)
    : [];
  const productResult = args.includeProducts
    ? buildMergedProductDrafts(allProductRows, allPageLayers, args.metrics)
    : {
        drafts: [],
        productSummaries: buildMergedProductDrafts(allProductRows, allPageLayers, args.metrics).productSummaries,
        conflicts: [],
      };

  const pending = args.includeProducts ? [...productResult.drafts, ...factPending] : [];
  const { chunks: citationChunks, drafts } = packCitationChunks(pending, args.runId, args.baseSeq);

  let stageChunk: CatalogStageChunk | undefined;
  if (!args.includeProducts && (extracted.productRows.length > 0 || extracted.factRows.length > 0)) {
    const neededPages = new Set([
      ...extracted.productRows.filter((r) => !r.visual).map((r) => String(r.page)),
      ...extracted.factRows.filter((r) => !r.visual).map((r) => String(r.page)),
    ]);
    const stagedLayers: Record<string, string> = {};
    for (const pKey of neededPages) {
      if (extracted.pageLayers[pKey]) stagedLayers[pKey] = extracted.pageLayers[pKey]!;
    }
    stageChunk = {
      seq: args.baseSeq + citationChunks.length,
      text: `catalog-stage:${args.runId}:p${args.segmentStart}`,
      meta: {
        headingPath: [],
        kind: 'text',
        catalogStage: args.runId,
        segmentStart: args.segmentStart,
        productRows: extracted.productRows,
        ...(extracted.factRows.length > 0 ? { factRows: extracted.factRows } : {}),
        ...(Object.keys(stagedLayers).length > 0 ? { pageLayers: stagedLayers } : {}),
      },
    };
  }

  extracted.meta.products = productResult.productSummaries;
  extracted.meta.conflicts = productResult.conflicts;
  args.metrics.timings.mergeMs += Date.now() - mergeStarted;

  return {
    citationChunks,
    ...(stageChunk ? { stageChunk } : {}),
    drafts,
    meta: extracted.meta,
    productCount: productResult.productSummaries.length,
  };
}

export function readStageProductRows(chunks: readonly { meta: unknown }[], runId: string): CatalogProductRow[] {
  return readStageCatalogData(chunks, runId).productRows;
}

export function readStageCatalogData(
  chunks: readonly { meta: unknown }[],
  runId: string,
): { productRows: CatalogProductRow[]; factRows: CatalogFactRow[]; pageLayers: Record<string, string> } {
  const rows: CatalogProductRow[] = [];
  const factRows: CatalogFactRow[] = [];
  const pageLayers: Record<string, string> = {};
  for (const ch of chunks) {
    if (!ch.meta || typeof ch.meta !== 'object' || Array.isArray(ch.meta)) continue;
    const obj = ch.meta as {
      catalogStage?: unknown;
      productRows?: unknown;
      factRows?: unknown;
      pageLayers?: unknown;
    };
    if (obj.catalogStage !== runId) continue;
    if (Array.isArray(obj.productRows)) {
      for (const r of obj.productRows) {
        if (r && typeof r === 'object' && typeof (r as CatalogProductRow).model === 'string') {
          rows.push(r as CatalogProductRow);
        }
      }
    }
    if (Array.isArray(obj.factRows)) {
      for (const f of obj.factRows) {
        if (f && typeof f === 'object' && typeof (f as CatalogFactRow).fact === 'string') {
          factRows.push(f as CatalogFactRow);
        }
      }
    }
    if (obj.pageLayers && typeof obj.pageLayers === 'object' && !Array.isArray(obj.pageLayers)) {
      for (const [k, v] of Object.entries(obj.pageLayers as Record<string, unknown>)) {
        if (typeof v === 'string') pageLayers[k] = v;
      }
    }
  }
  return { productRows: rows, factRows, pageLayers };
}

/**
 * Read persisted per-page vision outputs cached under `(pageImageSha256, promptVersion)`.
 * Only entries matching the exact active `promptVersion` are reused.
 */
export function readCatalogPageCache(
  chunks: readonly { meta: unknown }[],
  promptVersion: string,
): Map<string, CatalogPageCacheEntry> {
  const out = new Map<string, CatalogPageCacheEntry>();
  if (!promptVersion) return out;
  for (const ch of chunks) {
    if (!ch.meta || typeof ch.meta !== 'object' || Array.isArray(ch.meta)) continue;
    const obj = ch.meta as {
      catalogPageCache?: unknown;
      promptVersion?: unknown;
      pages?: unknown;
    };
    if (obj.catalogPageCache !== true || obj.promptVersion !== promptVersion || !Array.isArray(obj.pages)) {
      continue;
    }
    for (const item of obj.pages) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as CatalogPageCacheEntry).sha256 === 'string' &&
        /^[0-9a-f]{64}$/u.test((item as CatalogPageCacheEntry).sha256) &&
        typeof (item as CatalogPageCacheEntry).page === 'number' &&
        (item as CatalogPageCacheEntry).output &&
        typeof (item as CatalogPageCacheEntry).output.topic === 'string'
      ) {
        const entry = item as CatalogPageCacheEntry;
        out.set(entry.sha256, entry);
      }
    }
  }
  return out;
}

/**
 * Build a compact unembedded chunk persisting succeeded per-page structured outputs
 * keyed by `(sha256, promptVersion)` so re-parsing unchanged pages costs $0.
 */
export function buildCatalogPageCacheChunk(args: {
  pages: readonly CatalogPage[];
  failedPages?: readonly number[];
  preservedEntries?: ReadonlyMap<string, CatalogPageCacheEntry>;
  promptVersion: string;
  seq: number;
}): CatalogPageCacheChunk | undefined {
  const failedSet = new Set(args.failedPages ?? []);
  const bySha = new Map<string, CatalogPageCacheEntry>();
  if (args.preservedEntries) {
    for (const [sha, entry] of args.preservedEntries) {
      bySha.set(sha, entry);
    }
  }
  for (const p of args.pages) {
    if (failedSet.has(p.page)) continue;
    if (!p.sha256 || !/^[0-9a-f]{64}$/u.test(p.sha256) || !p.topic?.trim()) continue;
    const { page, sha256, layer: _layer, ...output } = p;
    bySha.set(sha256, { page, sha256, output });
  }
  if (bySha.size === 0) return undefined;
  const entries = [...bySha.values()].sort((a, b) => a.page - b.page);
  return {
    seq: args.seq,
    text: `catalog-page-cache:${args.promptVersion}:${entries.length}`,
    meta: {
      headingPath: [],
      kind: 'text',
      catalogPageCache: true,
      promptVersion: args.promptVersion,
      pages: entries,
    },
  };
}
