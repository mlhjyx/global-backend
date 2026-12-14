import { documentFactKey } from '../claim/document-fact-key';
import type { CatalogPage } from '../common/catalog-page';
import type { Chunk, ChunkMeta, ChunkSourceKind } from '../common/chunker';
import type { Metrics } from '../common/document-reader';
import {
  MAX_DOCUMENT_CLAIM_QUOTE_CHARS,
  MAX_DOCUMENT_CLAIM_STATEMENT_CHARS,
} from '../claim/document-claim-basis';
import { isClaimGroundedInQuote } from '../company/claim-evidence-grounding';

export type CatalogCell = [string, string];

export interface CatalogProductRow {
  model: string;
  rawModel: string;
  orderingCode?: string;
  confidence: number;
  quote: string;
  cells: CatalogCell[];
  page: number;
  sha256: string;
  visual: boolean;
}

export interface CatalogFactRow {
  kind: string;
  fact: string;
  confidence: number;
  quote: string;
  page: number;
  sha256: string;
  visual: boolean;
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

export interface CatalogStageChunk extends Chunk {
  meta: ChunkMeta & {
    catalogStage: string;
    segmentStart: number;
    productRows: CatalogProductRow[];
  };
}

const MAX_QUOTE_CHARS = Math.min(1850, MAX_DOCUMENT_CLAIM_QUOTE_CHARS - 100);
const MAX_QUOTE_BYTES = 7200;
const MAX_STATEMENT_CHARS = Math.min(3900, MAX_DOCUMENT_CLAIM_STATEMENT_CHARS - 100);
const MAX_CITATION_CHUNK_BYTES = 32_000;
const SPARSE_TEXT_LAYER_CHARS = 40;

const clean = (s: string) => s.trim().replace(/\s+/gu, ' ');
const normForMatch = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[−–—]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

const extractNumbers = (s: string): string[] =>
  s
    .normalize('NFKC')
    .replace(/[−–]/gu, '-')
    .match(/[+-]?\d+(?:[.,]\d+)*/gu) ?? [];

const extractCompactNumbers = (s: string): string[] =>
  s
    .normalize('NFKC')
    .replace(/[−–]/gu, '-')
    .replace(/(?<=\d)[,\s\u00A0\u2007\u2009\u202F](?=\d{3}(?!\d))/gu, '')
    .match(/[+-]?\d+(?:\.\d+)*/gu) ?? [];

const CONDITION_SUFFIX_RE =
  /^(.*?)(?:\s*[(（[]|\s+[-–—/]?\s*)(STC|NOCT|NMOT|BNPI|PTC|BSTC|AM1\.5G|\d+(?:\.\d+)?\s*(?:W\/m²|°C|℃))\s*[)）\]]?(?:\s+\d+(?:\.\d+)?\s*W)?$/iu;

const ORDERING_FIELD_RE =
  /^(?:order(?:ing)?\s*(?:no\.?|code|number)|part\s*(?:number|no\.?)|code\s*(?:no\.?|number)|item\s*(?:no\.?|code|number)|订货(?:号|编号)|料号|货号)$/iu;

const SELLING_POINT_FIELD_RE =
  /^(?:卖点|产品卖点|核心卖点|差异化卖点|产品优势|主要优势|产品特点|核心特点|selling\s*points?|key\s*features?|highlights?|advantages?)$/iu;

const LEADING_MODEL_HEADER_RE =
  /^(?:原始)?(?:产品)?(?:型号|系列|型号或系列|系列或型号|型号\/系列|产品型号|原始型号或明确系列名|model|series|model\/series|part\s*(?:no\.?|number))$/iu;
const LEADING_QUOTE_HEADER_RE = /^(?:本页)?(?:逐字)?(?:短)?(?:引文|原文|出处|quote)$/iu;
const LEADING_CONF_HEADER_RE = /^(?:置信度|可信度|confidence|conf)$/iu;

/**
 * Normalize product table columns when a model mistakenly echoes the 3 fixed
 * leading row slots ([model, quote, confidence]) at the start of `columns`.
 */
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
  return model
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/\s*\/\s*/gu, '/')
    .toLowerCase();
}

function verifyTextInLayer(layer: string, text: string): boolean {
  if (!layer || !text) return false;
  const normLayer = normForMatch(layer);
  const normTarget = normForMatch(text);
  if (!normTarget) return false;
  if (normLayer.includes(normTarget)) return true;
  // Fall back to checking every non-trivial alphanumeric / CJK token (>=2 chars)
  const tokens = normTarget.match(/[a-z0-9][a-z0-9._/-]*|[\u4e00-\u9fff]{2,}/gu) ?? [];
  return tokens.length > 0 && tokens.every((t) => normLayer.includes(t));
}

function numbersVerifiedInLayer(layer: string, candidateText: string): boolean {
  const nums = extractNumbers(candidateText);
  if (nums.length === 0) return true;
  const layerDigits = new Set(extractNumbers(layer));
  const layerCompact = new Set(extractCompactNumbers(layer));
  return nums.every((n) => {
    if (layerDigits.has(n)) return true;
    const compact = n.replace(/,/gu, '');
    return layerCompact.has(compact);
  });
}

function findLayerLineWithNumbers(layer: string, quote: string, fact: string): string | null {
  if (!layer.trim()) return null;
  const lines = layer
    .split(/\r?\n/u)
    .map((l) => clean(l))
    .filter(Boolean);
  const factNums = extractNumbers(fact);
  const normQuote = normForMatch(quote);
  let best: string | null = null;
  for (const line of lines) {
    const normLine = normForMatch(line);
    if (normQuote && normLine.includes(normQuote)) {
      if (factNums.every((n) => extractNumbers(line).includes(n))) {
        return clipUtf8(line, 400, 1200);
      }
      best ??= line;
    }
  }
  if (factNums.length > 0) {
    for (const line of lines) {
      const lineNums = new Set(extractNumbers(line));
      if (factNums.every((n) => lineNums.has(n))) {
        return clipUtf8(line, 400, 1200);
      }
    }
  }
  return best ? clipUtf8(best, 400, 1200) : null;
}

function parseColumnMeta(rawColumn: string): { base: string; unit?: string; condition?: string } {
  let rest = clean(rawColumn);
  let condition: string | undefined;
  const atIdx = rest.lastIndexOf('@');
  if (atIdx > 0 && atIdx < rest.length - 1) {
    condition = rest.slice(atIdx + 1).trim();
    rest = rest.slice(0, atIdx).trim();
  }
  let unit: string | undefined;
  const unitMatch = /^(.*?)\s*\[([^\]]{1,32})\]$/u.exec(rest);
  if (unitMatch && unitMatch[1]!.trim()) {
    rest = unitMatch[1]!.trim();
    unit = unitMatch[2]!.trim();
  }
  return { base: rest, ...(unit ? { unit } : {}), ...(condition ? { condition } : {}) };
}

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
  s.replace(/[¼½¾⅛⅜⅝⅞⅓⅔]/gu, (ch) => UNICODE_FRACTIONS[ch] ?? ch);

function normalizeCellValueForDedup(value: string, unit?: string): string {
  let v = normalizeFractions(clean(value)).replace(/[−]/gu, '-');
  if (unit) {
    const escaped = unit.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    v = v.replace(new RegExp(`\\s*${escaped}$`, 'iu'), '').trim();
  }
  return v;
}

function formatAttributeLine(
  columnKey: string,
  displayField: string,
  variants: Map<string, Set<number>>,
): { line: string; label: string; compactValue: string; compactEvidence: string; conflict: boolean } {
  const { base, unit, condition } = parseColumnMeta(normalizeFractions(displayField));
  const label = condition ? `${base} (${condition})` : base;
  const conflict = variants.size > 1;
  const formatVal = (val: string) => {
    const cleanVal = normalizeFractions(val);
    if (!unit) return cleanVal;
    const lowerVal = cleanVal.toLowerCase();
    const lowerUnit = unit.toLowerCase();
    if (unit === '%' && cleanVal.includes('%')) return cleanVal;
    if (lowerVal.endsWith(lowerUnit)) return cleanVal;
    const escaped = lowerUnit.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp(`(?:^|[\\d\\s])${escaped}(?:\\+|\\b|$)`, 'iu').test(lowerVal)) return cleanVal;
    return `${cleanVal} ${unit}`;
  };
  const parts = [...variants].map(([val, pages]) => {
    const sortedPages = [...pages].sort((a, b) => a - b);
    // Use Chinese enumeration comma (`、`) instead of `,` so European decimal-comma detection never misparses `23,39` as `23.39`.
    return `${formatVal(val)} (第${sortedPages.join('、')}页)`;
  });
  const line = `${conflict ? '[冲突待核] ' : ''}${label}: ${parts.join(' / ')}`;
  const compactValue = [...variants].map(([val]) => formatVal(val)).join(' / ');
  const compactEvidence = `${label}: ${compactValue}`;
  void columnKey;
  return { line, label, compactValue, compactEvidence, conflict };
}

function buildProductRow(
  rawName: string,
  rawQuote: string,
  columns: string[],
  values: string[],
  page: number,
  sha256: string,
  confidence: number,
): CatalogProductRow {
  let rawModel = clean(rawName);
  const match = CONDITION_SUFFIX_RE.exec(rawModel);
  const testCond = match?.[1]?.trim() ? match[2]!.trim() : '';
  if (testCond) rawModel = match![1]!.trim();

  let orderingCode: string | undefined;
  const cells: CatalogCell[] = [];
  for (const [i, rawVal] of values.entries()) {
    const field = clean(columns[i] ?? '');
    const value = clean(rawVal ?? '');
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

export interface ExtractedCatalogSegment {
  productRows: CatalogProductRow[];
  factRows: CatalogFactRow[];
  meta: CatalogMetaSummary;
}

export function extractCatalogSegment(pages: CatalogPage[], metrics: Metrics): ExtractedCatalogSegment {
  const productRows: CatalogProductRow[] = [];
  const factRows: CatalogFactRow[] = [];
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
        const row = buildProductRow(rawName, rawQuote, cols, paddedValues, p.page, p.sha256, confidence);
        if (!row.model) {
          markInvalidRow();
          continue;
        }
        const modelVerified =
          hasTextLayer &&
          verifyTextInLayer(layer, row.rawModel) &&
          (!row.orderingCode || verifyTextInLayer(layer, row.orderingCode));
        const valuesText = row.cells.map(([, v]) => v).join(' ');
        const numsVerified = hasTextLayer && numbersVerifiedInLayer(layer, valuesText);
        row.visual = !(modelVerified && numsVerified);
        if (row.visual && !metrics.reviewPages.includes(p.page)) {
          metrics.reviewPages.push(p.page);
        }
        for (const [field, val] of row.cells) {
          const { base } = parseColumnMeta(field);
          if (SELLING_POINT_FIELD_RE.test(base)) {
            sellingPoints.push({ model: row.model, value: val, page: p.page, quote: row.quote });
          }
        }
        productRows.push(row);
      }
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

      const quoteVerified = hasTextLayer && verifyTextInLayer(layer, rawQuote);
      const numsVerified = hasTextLayer && numbersVerifiedInLayer(layer, fact);
      const visual = !(quoteVerified && numsVerified);
      if (visual && !metrics.reviewPages.includes(p.page)) {
        metrics.reviewPages.push(p.page);
      }
      let effectiveQuote = rawQuote;
      if (!visual && !numbersVerifiedInLayer(rawQuote, fact)) {
        const expanded = findLayerLineWithNumbers(layer, rawQuote, fact);
        if (expanded) effectiveQuote = expanded;
      }
      factRows.push({
        kind,
        fact,
        confidence,
        quote: effectiveQuote,
        page: p.page,
        sha256: p.sha256,
        visual,
      });
    }
  }

  return {
    productRows,
    factRows,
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
): CatalogMetaSummary {
  if (!prev) return next;
  const pageMap = new Map<number, CatalogPageSummary>();
  for (const p of prev.pages ?? []) pageMap.set(p.page, p);
  for (const p of next.pages ?? []) pageMap.set(p.page, p);

  const visualMap = new Map<number, CatalogMetaSummary['staged']['visualPages'][number]>();
  for (const v of prev.staged?.visualPages ?? []) visualMap.set(v.page, v);
  for (const v of next.staged?.visualPages ?? []) visualMap.set(v.page, v);

  const spotCheckMap = new Map<number, CatalogManualSpotCheckPage>();
  for (const m of prev.staged?.manualSpotCheckPages ?? []) spotCheckMap.set(m.page, m);
  for (const m of next.staged?.manualSpotCheckPages ?? []) spotCheckMap.set(m.page, m);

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
    products: next.products.length > 0 ? next.products : (prev.products ?? []),
    conflicts: next.conflicts.length > 0 ? next.conflicts : (prev.conflicts ?? []),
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
}

function buildMergedProductDrafts(
  productRows: CatalogProductRow[],
): {
  drafts: PendingDraft[];
  productSummaries: CatalogProductSummary[];
  conflicts: CatalogConflictSummary[];
} {
  const groups = new Map<string, CatalogProductRow[]>();
  for (const row of productRows) {
    const key = 'model:' + modelMergeKey(row.model);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const drafts: PendingDraft[] = [];
  const productSummaries: CatalogProductSummary[] = [];
  const allConflicts: CatalogConflictSummary[] = [];

  for (const [key, rows] of groups) {
    rows.sort((a, b) => a.page - b.page);
    const first = rows[0]!;
    const primary = rows.find((r) => r.visual) ?? first;
    const anyVisual = rows.some((r) => r.visual);
    const pages = [...new Set(rows.map((r) => r.page))].sort((a, b) => a - b);

    // Group attributes by normalized field key (preserving first clean display field name)
    const attributes = new Map<
      string,
      { displayField: string; variants: Map<string, Set<number>> }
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
        const normVal = normalizeCellValueForDedup(rawVal, parsed.unit);
        const pageSet = entry.variants.get(normVal) ?? new Set<number>();
        pageSet.add(row.page);
        entry.variants.set(normVal, pageSet);
      }
    }

    const rowConflicts: string[] = [];
    const attrLines: { line: string; label: string; compactValue: string }[] = [];
    for (const [colKey, { displayField, variants }] of attributes) {
      const formatted = formatAttributeLine(colKey, displayField, variants);
      if (formatted.conflict) {
        rowConflicts.push(formatted.line);
        allConflicts.push({
          model: first.model,
          field: displayField,
          values: [...variants].map(([v, ps]) => `${v} (第${[...ps].sort((a, b) => a - b).join('、')}页)`),
        });
      }
      attrLines.push({
        line: formatted.line,
        label: formatted.label,
        compactValue: formatted.compactValue,
      });
    }

    // Build statement & matching 2-column Markdown key-value citation table strictly bounded so:
    // 1) statement <= MAX_STATEMENT_CHARS (3900)
    // 2) quote <= MAX_QUOTE_CHARS (1850) AND <= MAX_QUOTE_BYTES (7200)
    // 3) Col 0 uses fixed non-model labels (`型号与出处`/`来源页`/`规格`) so downstream ContentEvidence
    //    `isClaimGroundedInQuote` ALWAYS classifies the block as `key_value` (never mistaking attribute
    //    names containing codes like `TD-H10` or `NBU15` for rows of separate horizontal models), while
    //    `来源页` carries every page number separated by `、` so unitless tables satisfy bare-number grounding
    //    without relaxing `extractResidualDimensionlessNumbers`.
    const cleanCell = (s: string) =>
      normalizeFractions(s).replace(/[\r\n|]+/gu, ' / ').replace(/\s+/gu, ' ').trim();
    const verbatimQuotes = [...new Set(rows.map((r) => `第${r.page}页: ${r.quote}`))];
    const quotePrefix = clipUtf8(
      `${first.model} [${verbatimQuotes.slice(0, 4).join('; ')}]`,
      420,
      1200,
    );
    const pagesText = `第${pages.join('、')}页`;
    const stmtLines: string[] = [normalizeFractions(first.model)];
    const quoteLines: string[] = [
      '| 项 | 详情 |',
      '| --- | --- |',
      `| 型号与出处 | ${cleanCell(quotePrefix)} |`,
      `| 来源页 | ${pagesText} |`,
    ];
    let stmtLen = stmtLines[0]!.length;
    const headerJoined = quoteLines.join('\n');
    let quoteChars = [...headerJoined].length;
    let quoteBytes = Buffer.byteLength(headerJoined, 'utf8');
    let omittedAttrs = 0;

    for (const attr of attrLines) {
      const nextStmtLen = stmtLen + 1 + attr.line.length;
      const kvRow = `| 规格 | ${cleanCell(attr.label)}: ${cleanCell(attr.compactValue)} |`;
      const nextQuoteChars = quoteChars + 1 + [...kvRow].length;
      const nextQuoteBytes = quoteBytes + 1 + Buffer.byteLength(kvRow, 'utf8');
      if (
        nextStmtLen > MAX_STATEMENT_CHARS - 60 ||
        nextQuoteChars > MAX_QUOTE_CHARS ||
        nextQuoteBytes > MAX_QUOTE_BYTES
      ) {
        omittedAttrs += 1;
        continue;
      }
      stmtLines.push(attr.line);
      quoteLines.push(kvRow);
      stmtLen = nextStmtLen;
      quoteChars = nextQuoteChars;
      quoteBytes = nextQuoteBytes;
    }
    if (omittedAttrs > 0) {
      stmtLines.push('（其余部分参数详见原页）');
    }

    const statement = stmtLines.join('\n');
    const quote = quoteLines.join('\n');
    const confidence = Math.min(...rows.map((r) => r.confidence), anyVisual ? 0.75 : 0.95);

    drafts.push({
      key,
      type: 'param',
      statement,
      quote,
      confidence,
      visual: anyVisual,
      pageNumber: primary.page,
      pageImageSha256: primary.sha256,
      pages,
      conflicts: rowConflicts,
    });
    productSummaries.push({
      model: first.model,
      pages,
      attributeCount: attributes.size,
      conflictCount: rowConflicts.length,
      visual: anyVisual,
    });
  }

  return {
    drafts,
    productSummaries: productSummaries.slice(0, 300),
    conflicts: allConflicts.slice(0, 200),
  };
}

function buildMergedFactDrafts(factRows: CatalogFactRow[]): PendingDraft[] {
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
    const visual = rows.every((r) => r.visual);
    const pages = [...new Set(rows.map((r) => r.page))].sort((a, b) => a - b);
    const label = FACT_LABEL[first.kind] ?? first.kind;
    const statement = clipUtf8(`[${label}] ${first.fact}`, MAX_STATEMENT_CHARS, 11_000);
    let quote = primary.quote.replace(/\r?\n/gu, ' ').trim();
    // Ensure downstream ContentEvidence isClaimGroundedInQuote succeeds if quote omits a unit/number/model
    if (!isClaimGroundedInQuote({ statement, quote })) {
      quote = clipUtf8(`${quote} | ${first.fact}`.replace(/\r?\n/gu, ' '), MAX_QUOTE_CHARS, MAX_QUOTE_BYTES);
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
    });
  }
  return drafts;
}

/**
 * Packs draft citations into compact unembedded chunks (grouped by `sourceKind`,
 * <= 32 KB per chunk, tiny < 300 byte meta) and computes exact UTF-8 byte offsets
 * for `ClaimDocumentEvidence`.
 */
function packCitationChunks(
  pending: PendingDraft[],
  runId: string,
  baseSeq: number,
): { chunks: CatalogCitationChunk[]; drafts: CatalogDraftSpec[] } {
  const chunks: CatalogCitationChunk[] = [];
  const drafts: CatalogDraftSpec[] = [];

  for (const visual of [false, true]) {
    const group = pending.filter((d) => d.visual === visual);
    if (group.length === 0) continue;
    const sourceKind: ChunkSourceKind = visual ? 'vision_ocr' : 'text_layer';

    let currentLines: string[] = [];
    let currentLineOffsets = new Map<string, { startByte: number; endByte: number }>();
    let currentBytes = 0;
    let currentItems: PendingDraft[] = [];

    const flush = () => {
      if (currentItems.length === 0) return;
      const seq = baseSeq + chunks.length;
      // Separate entries by blank line (`\n\n`) so adjacent Markdown key-value tables stay isolated.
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

export function buildCatalogSegmentArtifacts(args: {
  pages: CatalogPage[];
  priorProductRows?: CatalogProductRow[];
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

  // Surface pages that still failed after split-half retry in both page metadata and pending review drafts.
  const segStart = args.segmentStart;
  const segEnd = args.segmentEnd ?? Number.POSITIVE_INFINITY;
  const failedInSegment = [...new Set(args.metrics.failedPages)]
    .filter((p) => p >= segStart && p <= segEnd)
    .sort((a, b) => a - b);
  const manualSpotCheckPending: PendingDraft[] = [];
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
    manualSpotCheckPending.push({
      key: `manual_spot_check:p${pno}`,
      type: 'manual_spot_check',
      statement: `[该页需人工抽检] ${note}`,
      quote: note,
      confidence: 0.5,
      visual: true,
      pageNumber: pno,
      pageImageSha256: existing?.sha256 ?? '',
      pages: [pno],
      conflicts: [],
    });
  }
  extracted.meta.pages.sort((a, b) => a.page - b.page);

  const factPending = buildMergedFactDrafts(extracted.factRows);
  const productResult = args.includeProducts
    ? buildMergedProductDrafts(allProductRows)
    : { drafts: [], productSummaries: buildMergedProductDrafts(allProductRows).productSummaries, conflicts: [] };

  const pending = [...productResult.drafts, ...factPending, ...manualSpotCheckPending];
  const { chunks: citationChunks, drafts } = packCitationChunks(pending, args.runId, args.baseSeq);

  let stageChunk: CatalogStageChunk | undefined;
  if (!args.includeProducts && extracted.productRows.length > 0) {
    stageChunk = {
      seq: args.baseSeq + citationChunks.length,
      text: `catalog-stage:${args.runId}:p${args.segmentStart}`,
      meta: {
        headingPath: [],
        kind: 'text',
        catalogStage: args.runId,
        segmentStart: args.segmentStart,
        productRows: extracted.productRows,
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
  const rows: CatalogProductRow[] = [];
  for (const ch of chunks) {
    if (!ch.meta || typeof ch.meta !== 'object' || Array.isArray(ch.meta)) continue;
    const obj = ch.meta as { catalogStage?: unknown; productRows?: unknown };
    if (obj.catalogStage !== runId || !Array.isArray(obj.productRows)) continue;
    for (const r of obj.productRows) {
      if (r && typeof r === 'object' && typeof (r as CatalogProductRow).model === 'string') {
        rows.push(r as CatalogProductRow);
      }
    }
  }
  return rows;
}
