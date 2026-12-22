import { Logger } from '@nestjs/common';
import { recordModelUsage } from '../common/catalog-page';
import type { ModelUsage } from '../model-gateway/types';
import type {Metrics} from "../common/document-reader";
import type { ModelGateway } from '../model-gateway/model-gateway';
import { checkAgainstSchema } from '../model-gateway/schema-validate';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  executeStructuredTaskWithRuntime,
} from '../model-runtime/structured-task-runtime-bridge';
import { getTask } from '../ai-tasks/task-registry';
import { type ChunkSourceKind } from '../common/chunker';
import { isNavigationNoiseOffering } from '../discovery/offering-noise-filter';
import {
  extractProductIdentifiers,
  readChunkProvenance,
  type ModelClaimSuggestion,
} from './seller-document-claim-extractor';

const TASK_ID = 'seller_document.analyze' as const;
export const TEXT_BATCH_CONCURRENCY = 3;
export const MAX_TEXT_BATCH_CHARS = 3_600;
const DENSE_PAGE_SINGLE_BATCH_CHARS = 1_800;
const TINY_PAGE_MERGE_MAX_CHARS = 600;
const MAX_TEXT_BATCH_PAGES = 2;
const MAX_SINGLE_BATCH_PROMPT_CHARS = 8_000;
const MAX_SCHEMA_REPAIR_RETRIES = 1;
const VALID_CLAIM_TYPES = new Set([
  'capability',
  'certification',
  'case',
  'param',
  'moq',
  'lead_time',
  'market',
  'company_fact',
  'value_prop',
]);

export interface SellerDocumentChunkInput {
  readonly seq: number;
  readonly text: string;
  readonly meta?: unknown;
}

export interface SellerDocumentTextBatch {
  readonly index: number;
  readonly chunks: readonly SellerDocumentChunkInput[];
  readonly pageNumbers: readonly number[];
  readonly totalChars: number;
}

export interface SellerDocumentAiProduct {
  readonly name: string;
  readonly description?: string;
  readonly attributes?: Record<string, unknown>;
  readonly evidence?: string;
  readonly evidences?: readonly string[];
  readonly confidence: number;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
  readonly sourceChunkSeqs?: readonly number[];
}

export interface SellerDocumentAiClaim {
  readonly chunkSeq: number;
  readonly type: string;
  readonly statement: string;
  readonly quote: string;
  readonly confidence: number;
}

export interface SellerDocumentAiOutput {
  readonly industry?: string;
  readonly summary?: string;
  readonly transcribedMarkdown?: string;
  readonly products: readonly SellerDocumentAiProduct[];
  readonly claims: readonly SellerDocumentAiClaim[];
}

export interface SellerDocumentAiBatchStats {
  readonly totalBatches: number;
  readonly candidateBatches: number;
  readonly skippedBatches: number;
  readonly succeededBatches: number;
  readonly partialBatches: number;
  readonly failedBatches: number;
  readonly inputChunks: number;
  readonly coveredChunkSeqs: readonly number[];
  readonly skippedChunkSeqs: readonly number[];
  readonly failedChunkSeqs: readonly number[];
  readonly inputPages: readonly number[];
  readonly coveredPages: readonly number[];
  readonly skippedPages: readonly number[];
  readonly failedPages: readonly number[];
  readonly truncatedByBatchCap: boolean;
  readonly truncatedChars: number;
  readonly truncatedProductsCount: number;
  readonly extractionComplete: boolean;
  readonly repairRetries: number;
  readonly splitFallbacks: number;
  readonly totalCalls: number;
}

export interface SellerDocumentAiAnalysisResult {
  readonly skipped: boolean;
  readonly visionUsed: boolean;
  readonly industry?: string;
  readonly summary?: string;
  readonly transcribedMarkdown?: string;
  readonly products: SellerDocumentAiProduct[];
  readonly modelSuggestionsByChunk: Map<number, ModelClaimSuggestion[]>;
  readonly batchStats?: SellerDocumentAiBatchStats;
}

interface ConcurrencyLimiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

function createConcurrencyLimiter(maxConcurrent: number): ConcurrencyLimiter {
  const limit = Math.max(1, Math.trunc(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  };
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

export interface AnalyzeSellerDocumentChunksArgs {
  readonly metrics?: Metrics;
  readonly gateway?: ModelGateway;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly workspaceId: string;
  readonly documentId: string;
  readonly filename: string;
  readonly chunks: readonly SellerDocumentChunkInput[];
  readonly correlationSuffix?: string;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  /** 内部共享并发限流器（视觉二段复用，确保单次分析全链路并发绝不超过上限）。 */
  readonly _sharedLimiter?: ConcurrencyLimiter;
}

const log = new Logger('SellerDocumentAiAnalyzer');

function readChunkPageNo(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const obj = meta as { pageNumber?: unknown; page_number?: unknown };
  const raw = obj.pageNumber ?? obj.page_number;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  return undefined;
}

function splitOversizedChunk(
  chunk: SellerDocumentChunkInput,
  maxBatchChars: number,
): SellerDocumentChunkInput[] {
  if (chunk.text.length <= maxBatchChars) return [chunk];
  const segments: SellerDocumentChunkInput[] = [];
  const lines = chunk.text.split('\n');
  let cur = '';
  const flush = () => {
    if (cur.trim().length > 0) {
      segments.push({ seq: chunk.seq, text: cur, ...(chunk.meta !== undefined ? { meta: chunk.meta } : {}) });
    }
    cur = '';
  };
  for (const line of lines) {
    if (line.length > maxBatchChars) {
      flush();
      for (let i = 0; i < line.length; i += maxBatchChars) {
        const piece = line.slice(i, i + maxBatchChars);
        if (piece.trim().length > 0) {
          segments.push({ seq: chunk.seq, text: piece, ...(chunk.meta !== undefined ? { meta: chunk.meta } : {}) });
        }
      }
      continue;
    }
    const candidate = cur ? `${cur}\n${line}` : line;
    if (candidate.length > maxBatchChars) {
      flush();
      cur = line;
    } else {
      cur = candidate;
    }
  }
  flush();
  return segments.length > 0 ? segments : [chunk];
}

interface TextAnalysisBatchPlan {
  readonly selectedBatches: SellerDocumentTextBatch[];
  readonly candidateBatches: number;
  readonly skippedBatches: number;
  readonly inputChunks: number;
  readonly inputPages: readonly number[];
  readonly skippedChunkSeqs: readonly number[];
  readonly skippedPages: readonly number[];
  readonly truncatedByBatchCap: boolean;
}

function buildTextAnalysisBatchPlan(
  chunks: readonly SellerDocumentChunkInput[],
  opts?: {
    readonly maxBatchChars?: number;
    readonly maxBatchPages?: number;
  },
): TextAnalysisBatchPlan {
  const emptyPlan: TextAnalysisBatchPlan = {
    selectedBatches: [],
    candidateBatches: 0,
    skippedBatches: 0,
    inputChunks: 0,
    inputPages: [],
    skippedChunkSeqs: [],
    skippedPages: [],
    truncatedByBatchCap: false,
  };
  if (chunks.length === 0) return emptyPlan;
  const maxBatchChars = Math.max(800, opts?.maxBatchChars ?? MAX_TEXT_BATCH_CHARS);
  const maxBatchPages = Math.max(1, opts?.maxBatchPages ?? MAX_TEXT_BATCH_PAGES);
  // Allow many small chunks without losing their headers to the prompt bound.
  const maxBatchChunks = Math.max(1, Math.floor((MAX_SINGLE_BATCH_PROMPT_CHARS - maxBatchChars) / 64));


  const ordered = [...chunks].filter((c) => c.text.trim().length > 0).sort((a, b) => a.seq - b.seq);
  if (ordered.length === 0) return emptyPlan;

  const inputPagesSet = new Set<number>();
  for (const c of ordered) {
    const p = readChunkPageNo(c.meta);
    if (p !== undefined) inputPagesSet.add(p);
  }
  const inputPages = [...inputPagesSet].sort((a, b) => a - b);

  // 先将超长单块（如 8100–19000 字视觉转写页）按换行/上限切成多段，保留原 chunk.seq 与 meta，杜绝 8000 字静默截断
  const expanded: SellerDocumentChunkInput[] = [];
  for (const chunk of ordered) {
    expanded.push(...splitOversizedChunk(chunk, maxBatchChars));
  }

  // 1) 按页码分单元（保留同一页内 chunk 顺序；单页过长时按字符/块数拆子单元）
  interface PageUnit {
    readonly pageKey: string;
    readonly pageNo?: number;
    readonly chunks: SellerDocumentChunkInput[];
    totalChars: number;
  }
  const units: PageUnit[] = [];
  for (const chunk of expanded) {
    const pageNo = readChunkPageNo(chunk.meta);
    const pageKey = pageNo !== undefined ? `p:${pageNo}` : `s:${chunk.seq}`;
    const last = units[units.length - 1];
    const sameSeqAlreadyPresent = last ? last.chunks.some((c) => c.seq === chunk.seq) : false;
    if (
      last &&
      last.pageKey === pageKey &&
      !sameSeqAlreadyPresent &&
      last.chunks.length < maxBatchChunks &&
      last.totalChars + chunk.text.length <= maxBatchChars
    ) {
      last.chunks.push(chunk);
      last.totalChars += chunk.text.length;
    } else {
      units.push({
        pageKey,
        ...(pageNo !== undefined ? { pageNo } : {}),
        chunks: [chunk],
        totalChars: chunk.text.length,
      });
    }
  }

  // 2) 相邻轻页打包为小批，高密度页独立成批（但极短页 ≤600 字允许并入邻批避免空转调用；同 seq 切分片段不并回同批）
  const rawBatches: SellerDocumentTextBatch[] = [];
  let curChunks: SellerDocumentChunkInput[] = [];
  let curPages: number[] = [];
  let curPageKeys = new Set<string>();
  let curSeqs = new Set<number>();
  let curChars = 0;

  const flush = () => {
    if (curChunks.length === 0) return;
    rawBatches.push({
      index: rawBatches.length,
      chunks: curChunks,
      pageNumbers: [...new Set(curPages)].sort((a, b) => a - b),
      totalChars: curChars,
    });
    curChunks = [];
    curPages = [];
    curPageKeys = new Set<string>();
    curSeqs = new Set<number>();
    curChars = 0;
  };

  for (const unit of units) {
    if (curChunks.length === 0) {
      curChunks.push(...unit.chunks);
      for (const c of unit.chunks) curSeqs.add(c.seq);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars += unit.totalChars;
      continue;
    }

    const overlapsSeq = unit.chunks.some((c) => curSeqs.has(c.seq));
    const nextPageCount = curPageKeys.has(unit.pageKey) ? curPageKeys.size : curPageKeys.size + 1;
    const combinedChars = curChars + unit.totalChars;
    const combinedChunkCount = curChunks.length + unit.chunks.length;
    const curIsDense = curChars >= DENSE_PAGE_SINGLE_BATCH_CHARS;
    const nextIsDense = unit.totalChars >= DENSE_PAGE_SINGLE_BATCH_CHARS;
    const eitherTiny = curChars <= TINY_PAGE_MERGE_MAX_CHARS || unit.totalChars <= TINY_PAGE_MERGE_MAX_CHARS;

    const canMerge =
      !overlapsSeq &&
      combinedChars <= maxBatchChars &&
      nextPageCount <= maxBatchPages &&
      combinedChunkCount <= maxBatchChunks &&
      (!(curIsDense || nextIsDense) || eitherTiny);

    if (canMerge) {
      curChunks.push(...unit.chunks);
      for (const c of unit.chunks) curSeqs.add(c.seq);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars = combinedChars;
    } else {
      flush();
      curChunks.push(...unit.chunks);
      for (const c of unit.chunks) curSeqs.add(c.seq);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars = unit.totalChars;
    }
  }
  flush();

  return { ...emptyPlan, selectedBatches:rawBatches, candidateBatches:rawBatches.length, inputChunks:ordered.length, inputPages };
}

/**
 * 按页/小批拆分长画册文本分块（不再一刀切截取前 12k 字符）：
 *  - 先将超长单块按上限切分，再按 `meta.pageNumber`（缺失时按 `chunk.seq`）归组；
 *  - 高密度规格页（≥1800 字）独立成批避免多页打包触发单次超时或输出截断；轻页最多合并 2 页且 ≤3600 字；
 */
export function buildTextAnalysisBatches(
  chunks: readonly SellerDocumentChunkInput[],
  opts?: {
    readonly maxBatchChars?: number;
    readonly maxBatchPages?: number;
  },
): SellerDocumentTextBatch[] {
  return buildTextAnalysisBatchPlan(chunks, opts).selectedBatches;
}

const BROCHURE_SECTION_NOISE = new Set([
  '目录', '总目录', '产品目录', '产品手册', '选型手册', '选型指南', '公司概况', '企业概况',
  '企业文化', '发展历程', '荣誉资质', '资质证书', '质量保证', '品质保证', '规格参数', '技术参数',
  '订购信息', '安装指南', '装箱清单', '保修政策', '售后服务', '应用领域', '工程案例', '关于公司',
  'contents', 'table of contents', 'catalog', 'catalogue', 'product catalog', 'product catalogue',
  'company profile', 'company overview', 'company introduction', 'corporate profile', 'our company',
  'about company', 'certifications', 'certificates', 'quality assurance', 'quality control',
  'technical specifications', 'technical parameters', 'specifications', 'parameters',
  'ordering information', 'order guide', 'selection guide', 'installation guide', 'packing list',
  'warranty', 'applications', 'application areas', 'after-sales service', 'after sales service',
]);

const SECTION_PREFIX_RE =
  /^(?:(?:chapter|section|part)\s+\d+(?:\.\d+)*\s*[:：.\-–—]?\s*|第[一二三四五六七八九十\d]+[章节部分]\s*[:：.\-–—]?\s*|\d{1,2}(?:\.\d{1,2})*\s*[、.:：\-–—]?\s+)/iu;

function isBrochureNoiseProductName(rawName: string): boolean {
  const normalized = rawName
    .normalize('NFKC')
    .trim()
    .replace(/[.!。！:：]+$/u, '')
    .replace(/\s+/gu, ' ');
  if (isNavigationNoiseOffering(normalized)) return true;
  if (BROCHURE_SECTION_NOISE.has(normalized.toLowerCase())) return true;
  const withoutPrefix = normalized.replace(SECTION_PREFIX_RE, '').trim();
  if (withoutPrefix && withoutPrefix !== normalized) {
    if (isNavigationNoiseOffering(withoutPrefix)) return true;
    if (BROCHURE_SECTION_NOISE.has(withoutPrefix.toLowerCase())) return true;
  }
  return false;
}

function normalizeAttrScalars(raw: unknown): Array<string | number | boolean> {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed.slice(0, 1000)] : [];
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return [raw];
  if (typeof raw === 'boolean') return [raw];
  if (Array.isArray(raw)) {
    const out: Array<string | number | boolean> = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim().slice(0, 1000));
      else if (typeof item === 'number' && Number.isFinite(item)) out.push(item);
      else if (typeof item === 'boolean') out.push(item);
    }
    return out;
  }
  return [];
}

function mergeAttributeValues(existing: unknown, incoming: unknown): unknown {
  if (existing === undefined || existing === null) return incoming;
  if (incoming === undefined || incoming === null) return existing;
  const items = [...normalizeAttrScalars(existing), ...normalizeAttrScalars(incoming)];
  const deduped: Array<string | number | boolean> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = typeof item === 'string' ? item.toLowerCase().replace(/\s+/gu, ' ') : String(item);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  if (deduped.length === 0) return existing;
  if (deduped.length === 1 && !Array.isArray(existing) && !Array.isArray(incoming)) {
    return deduped[0];
  }
  return deduped;
}

function mergeAttributes(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!existing && !incoming) return undefined;
  const out: Record<string, unknown> = existing ? { ...existing } : {};
  if (incoming) {
    for (const [key, val] of Object.entries(incoming)) {
      if (val === undefined) continue;
      out[key] = key in out ? mergeAttributeValues(out[key], val) : val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const NON_PRODUCT_STANDARD_CODE_RE =
  /^(?:ISO|IEC|UL|EN|BS|DIN|GB|ASTM|ASME|ANSI|IEEE|IATF|CNS|BIS|IS|KSC|CISPR|CSA|EAC|CE|TS35|NEMA|IP|IK)\d*/iu;

function scopeBatchProductsToChunks(
  rawProducts: readonly SellerDocumentAiProduct[] | undefined,
  batchChunks: readonly SellerDocumentChunkInput[],
): SellerDocumentAiProduct[] {
  if (!Array.isArray(rawProducts) || rawProducts.length === 0) return [];
  const batchSeqs = [...new Set(batchChunks.map((c) => c.seq))].sort((a, b) => a - b);
  const batchIds = new Set<string>();
  const sourceKinds = new Set<ChunkSourceKind>();
  const pageNos = new Set<number>();
  const imageShas = new Set<string>();
  for (const ch of batchChunks) {
    for (const id of extractProductIdentifiers(ch.text)) {
      if (!NON_PRODUCT_STANDARD_CODE_RE.test(id)) batchIds.add(id);
    }
    const prov = readChunkProvenance(ch.meta);
    if (prov.sourceKind) sourceKinds.add(prov.sourceKind);
    if (prov.pageNumber !== undefined) pageNos.add(prov.pageNumber);
    if (prov.pageImageSha256) imageShas.add(prov.pageImageSha256);
  }
  const singleBatchId = batchIds.size === 1 ? [...batchIds][0]! : undefined;
  const uniformSourceKind = sourceKinds.size === 1 ? [...sourceKinds][0]! : undefined;
  const uniformPageNo = pageNos.size === 1 ? [...pageNos][0]! : undefined;
  const uniformImageSha = imageShas.size === 1 ? [...imageShas][0]! : undefined;

  return rawProducts.map((item) => {
    if (!item || typeof item.name !== 'string') return item;
    let name = item.name.trim().replace(/\s+/g, ' ');
    // 通名产品（不含具体型号码，如 "Pump"）在单型号批次中必须绑定本批型号（如 "Pump (ZX100)"），避免跨批把不同型号混入同一通名
    if (singleBatchId && extractProductIdentifiers(name).size === 0) {
      const evText = typeof item.evidence === 'string' ? item.evidence : '';
      const evIds = extractProductIdentifiers(evText);
      if (evIds.size === 0 || evIds.has(singleBatchId)) {
        name = `${name} (${singleBatchId})`;
      }
    }
    return {
      ...item,
      name,
      sourceChunkSeqs: batchSeqs,
      ...(uniformSourceKind && !item.sourceKind ? { sourceKind: uniformSourceKind } : {}),
      ...(uniformPageNo !== undefined && item.pageNumber === undefined ? { pageNumber: uniformPageNo } : {}),
      ...(uniformImageSha && !item.pageImageSha256 ? { pageImageSha256: uniformImageSha } : {}),
    };
  });
}

function mergeStringLists(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const s of list) {
      const trimmed = s.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeNumberLists(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): number[] | undefined {
  const set = new Set<number>();
  if (a) for (const n of a) set.add(n);
  if (b) for (const n of b) set.add(n);
  return set.size > 0 ? [...set].sort((x, y) => x - y) : undefined;
}

/** 同名产品保留全部属性和出处，按首次出现的顺序返回。 */
function cleanProductsWithStats(
  rawProducts: readonly SellerDocumentAiProduct[] | undefined,
): { readonly products: SellerDocumentAiProduct[]; readonly truncatedProductsCount: number } {
  if (!Array.isArray(rawProducts)) return { products: [], truncatedProductsCount: 0 };
  const byKey = new Map<string, { product: SellerDocumentAiProduct }>();

  for (const item of rawProducts) {
    if (!item || typeof item.name !== 'string') continue;
    const name = item.name.trim().replace(/\s+/g, ' ');
    // The batch schema already bounds names. Preserve the distinguishing
    // suffix, including a model identifier added from this batch's evidence.
    if (name.length < 2 || isBrochureNoiseProductName(name)) continue;
    const key = name.toLowerCase();
    const confidence =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.min(Math.max(item.confidence, 0), 1)
        : 0.75;
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? item.description.trim().slice(0, 1000)
        : undefined;
    const attributes =
      item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)
        ? item.attributes
        : undefined;
    const evidence =
      typeof item.evidence === 'string' && item.evidence.trim()
        ? item.evidence.trim().slice(0, 800)
        : undefined;
    const rawEvidences: readonly string[] | undefined = Array.isArray(item.evidences)
      ? item.evidences
          .filter((s: unknown): s is string => typeof s === 'string')
          .map((s: string) => s.slice(0, 800))
      : undefined;
    const incomingEvidences = mergeStringLists(
      evidence ? [evidence] : undefined,
      rawEvidences,
    );

    const existingEntry = byKey.get(key);
    if (!existingEntry) {
      byKey.set(key, {
        product: {
          name,
          ...(description ? { description } : {}),
          ...(attributes ? { attributes: { ...attributes } } : {}),
          ...(evidence ? { evidence } : {}),
          ...(incomingEvidences ? { evidences: incomingEvidences } : {}),
          ...(item.sourceKind ? { sourceKind: item.sourceKind } : {}),
          ...(item.pageNumber !== undefined ? { pageNumber: item.pageNumber } : {}),
          ...(item.pageImageSha256 ? { pageImageSha256: item.pageImageSha256 } : {}),
          ...(item.sourceChunkSeqs?.length ? { sourceChunkSeqs: [...item.sourceChunkSeqs] } : {}),
          confidence,
        },
      });
      continue;
    }

    const existing = existingEntry.product;
    const mergedDesc =
      description && (!existing.description || description.length > existing.description.length)
        ? description
        : existing.description;
    const mergedAttrs = mergeAttributes(existing.attributes, attributes);
    const mergedEvidences = mergeStringLists(
      existing.evidences ?? (existing.evidence ? [existing.evidence] : undefined),
      incomingEvidences,
    );
    const mergedEvidence = existing.evidence ?? evidence ?? mergedEvidences?.[0];
    const mergedSeqs = mergeNumberLists(existing.sourceChunkSeqs, item.sourceChunkSeqs);
    const mergedSourceKind =
      existing.sourceKind === 'text_layer' || item.sourceKind === 'text_layer'
        ? 'text_layer'
        : (existing.sourceKind ?? item.sourceKind);
    existingEntry.product = {
      name: existing.name,
      ...(mergedDesc ? { description: mergedDesc } : {}),
      ...(mergedAttrs ? { attributes: mergedAttrs } : {}),
      ...(mergedEvidence ? { evidence: mergedEvidence } : {}),
      ...(mergedEvidences ? { evidences: mergedEvidences } : {}),
      ...(mergedSourceKind ? { sourceKind: mergedSourceKind } : {}),
      ...(existing.pageNumber !== undefined
        ? { pageNumber: existing.pageNumber }
        : item.pageNumber !== undefined
          ? { pageNumber: item.pageNumber }
          : {}),
      ...(existing.pageImageSha256
        ? { pageImageSha256: existing.pageImageSha256 }
        : item.pageImageSha256
          ? { pageImageSha256: item.pageImageSha256 }
          : {}),
      ...(mergedSeqs ? { sourceChunkSeqs: mergedSeqs } : {}),
      confidence: Math.max(existing.confidence, confidence),
    };
  }

  return { products: Array.from(byKey.values(), entry => entry.product), truncatedProductsCount: 0 };
}

function groupClaimSuggestions(
  rawClaims: readonly SellerDocumentAiClaim[] | undefined,
  allowedSeqs: ReadonlySet<number>,
  fixedSeq?: number,
  provenanceBySeq?: ReadonlyMap<number, { sourceKind?: ChunkSourceKind; pageNumber?: number; pageImageSha256?: string }>,
): Map<number, ModelClaimSuggestion[]> {
  const map = new Map<number, ModelClaimSuggestion[]>();
  if (!Array.isArray(rawClaims)) return map;
  const seen = new Set<string>();
  for (const item of rawClaims) {
    if (!item || typeof item.statement !== 'string' || typeof item.quote !== 'string') continue;
    const seq = fixedSeq !== undefined ? fixedSeq : Math.trunc(Number(item.chunkSeq));
    if (!Number.isSafeInteger(seq) || !allowedSeqs.has(seq)) continue;
    const type = typeof item.type === 'string' && VALID_CLAIM_TYPES.has(item.type) ? item.type : 'company_fact';
    const statement = item.statement.trim();
    const quote = item.quote.trim();
    if (statement.length < 4 || quote.length < 4) continue;
    const dedupKey = `${seq}:${type}:${statement.toLowerCase()}:${quote}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const confidence =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.min(Math.max(item.confidence, 0), 1)
        : 0.8;
    const prov = provenanceBySeq?.get(seq);
    const list = map.get(seq) ?? [];
    list.push({
      type,
      statement,
      quote,
      confidence,
      ...(prov?.sourceKind ? { sourceKind: prov.sourceKind } : {}),
      ...(prov?.pageNumber !== undefined ? { pageNumber: prov.pageNumber } : {}),
      ...(prov?.pageImageSha256 ? { pageImageSha256: prov.pageImageSha256 } : {}),
    });
    map.set(seq, list);
  }
  return map;
}

function mergeClaimMaps(
  target: Map<number, ModelClaimSuggestion[]>,
  incoming: ReadonlyMap<number, readonly ModelClaimSuggestion[]>,
): void {
  for (const [seq, list] of incoming.entries()) {
    const existing = target.get(seq) ?? [];
    const seen = new Set(existing.map((c) => `${c.type}:${c.statement.toLowerCase()}:${c.quote}`));
    for (const item of list) {
      const key = `${item.type}:${item.statement.toLowerCase()}:${item.quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      existing.push(item);
    }
    if (existing.length > 0) target.set(seq, existing);
  }
}

function isTimeoutAbortSignal(signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason as { name?: unknown; message?: unknown } | undefined;
  return (
    reason?.name === 'TimeoutError' ||
    /timeout|timed out/iu.test(String(reason?.message ?? reason ?? ''))
  );
}

function isGracefulSkipError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    name === 'BudgetAccountUnavailableError' ||
    name === 'ExecutionBudgetGrantError' ||
    code === 'BUDGET_ACCOUNT_UNAVAILABLE' ||
    code === 'EXECUTION_BUDGET_GRANT_MISSING' ||
    /no model provider|ACCOUNT_UNAVAILABLE|BUDGET_ACCOUNT/i.test(msg)
  );
}

function isRecoverableSchemaOrJsonError(error: unknown): boolean {
  if (!error) return false;
  if (isGracefulSkipError(error)) return false;
  const code = typeof error === 'object' ? String((error as { code?: unknown; reasonCode?: unknown }).reasonCode ?? (error as { code?: unknown }).code ?? '') : '';
  const msg = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out|abort|rate limit|429|502|503|504|ECONNREFUSED/iu.test(msg)) return false;
  if (
    /STRUCTURED_OUTPUT_(?:NOT_JSON|EMPTY|TRUNCATED|SCHEMA_INVALID)|VISION_REVIEW_SCHEMA_INVALID/u.test(code) ||
    /output invalid|SCHEMA_INVALID|NOT_JSON|STRUCTURED_OUTPUT_EMPTY|STRUCTURED_OUTPUT_TRUNCATED|JSON\.parse|Unexpected end of JSON|Unexpected token|Expected property name|Invalid JSON/iu.test(
      msg,
    )
  ) {
    return true;
  }
  return false;
}

function buildSchemaRepairPrompt(
  basePrompt: string,
  validationErrors: string,
  mode: 'text' | 'vision',
): string {
  const errSnippet = validationErrors.replace(/\s+/gu, ' ').trim().slice(0, 600);
  const isTruncated = /TRUNCATED|Unexpected end of JSON/iu.test(errSnippet);
  const isTooManyItems = /must NOT have more than 40 items/iu.test(errSnippet);
  return [
    basePrompt,
    '',
    '【Schema 修复重试指令】',
    `上一次输出未通过 JSON Schema 校验或 JSON 不完整（原因：${errSnippet}）。`,
    '请重新输出严格符合 JSON Schema 的单一合法 JSON 对象，禁止 markdown 代码块或额外解释文字：',
    '- 必须包含顶层必填数组字段 "products" 与 "claims"，无内容时输出空数组 []；',
    isTruncated || isTooManyItems
      ? '- 严格压缩数量以防超限/截断：products 控制在 ≤18 项（超量订货号按系列或代表型号归组），claims 控制在 ≤18 条，每条 description ≤60 字，严禁超过 40 项；'
      : '- products ≤25 项（绝不超过 40 项），claims ≤25 条（绝不超过 40 条）；',
    '- products 每项必须为对象且含字符串 "name" 与 0~1 数值 "confidence"，attributes 仅允许 moq/lead_time/materials/params/certifications；',
    '- claims 每项必须为对象且含整数 "chunkSeq"、字符串 "type"、"statement"、"quote" 与 0~1 数值 "confidence"；',
    mode === 'vision'
      ? '- 视觉模式请输出纯 Markdown 的 "transcribedMarkdown"（禁止 <sup>/<sub>/<br> 等 HTML 标签），保持紧凑完整避免截断。'
      : '- 保持每条描述与引文精炼完整，确保 JSON 完整闭合，同时保留全部关键规格数值与单位。',
  ].join('\n');
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runner = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

/**
 * L2 文本画册分批并发 AI 分析（prompt-v3）：
 * - 按页/小批（≤3600 字、高密度页独立成批）以有界并发（默认 3）调用模型，突破 12k 截断与多页打包超时；
 * - Schema 校验失败或 JSON 截断时自动做至多 1 次结构化修复重试，多块批次仍失败时自动拆为单块子批兜底；
 * - 跨批次合并同名产品属性、保留所有成功批次的 products 与带 chunkSeq 原句的 claims（下游统一走待审路径）。
 */
export async function analyzeSellerDocumentTextChunks(
  args: AnalyzeSellerDocumentChunksArgs,
): Promise<SellerDocumentAiAnalysisResult> {
  const empty: SellerDocumentAiAnalysisResult = {
    skipped: true,
    visionUsed: false,
    products: [],
    modelSuggestionsByChunk: new Map(),
  };
  if (!args.gateway || args.chunks.length === 0) return empty;
  args.signal?.throwIfAborted();
  const contract = getTask(TASK_ID);
  if (!contract) return empty;

  const plan = buildTextAnalysisBatchPlan(args.chunks);
  const batches = plan.selectedBatches;
  if (batches.length === 0) return empty;

  const concurrency = Math.max(1, Math.min(args.concurrency ?? TEXT_BATCH_CONCURRENCY, 6));
  // 共享并发限流器：初次调用、Schema 修复重试与拆单兜底全部受同一个并发上限约束（默认 ≤3），父任务等待子任务时不占用许可
  const limiter = args._sharedLimiter ?? createConcurrencyLimiter(concurrency);
  const correlationBase = `seller-doc:${args.documentId}${args.correlationSuffix ? `:${args.correlationSuffix}` : ''}`;

  let gracefulAborted = false;
  let totalCalls = 0;
  let repairRetries = 0;
  let splitFallbacks = 0;
  let truncatedChars = 0;

  const formatTextBatchPrompt = (batchChunks: readonly SellerDocumentChunkInput[], batchIdx: number, batchTotal: number) => {
    const rawFormattedChunks = batchChunks
      .map((chunk) => {
        const pageNo = readChunkPageNo(chunk.meta);
        const header =
          pageNo !== undefined && pageNo !== chunk.seq
            ? `[CHUNK seq=${chunk.seq} page=${pageNo}]`
            : `[CHUNK seq=${chunk.seq}]`;
        return `${header}\n${chunk.text}`;
      })
      .join('\n\n---\n\n');
    let formattedChunks = rawFormattedChunks;
    if (rawFormattedChunks.length > MAX_SINGLE_BATCH_PROMPT_CHARS) {
      truncatedChars += rawFormattedChunks.length - MAX_SINGLE_BATCH_PROMPT_CHARS;
      formattedChunks = rawFormattedChunks.slice(0, MAX_SINGLE_BATCH_PROMPT_CHARS);
    }

    return [
      `文件名称：${args.filename}（文本分批 ${batchIdx + 1}/${batchTotal}）`,
      '请按规格表逐行完整抽取（不要只做简要摘要），严格输出 JSON：',
      '1. products：抽取本批分块中出现的具体产品/型号（排除目录、页眉、联系方式、通用章节标题；每批建议 ≤25 项、严禁超过 40 项，若单页含大量同类订货号则按系列或代表型号归组并保留关键规格）：',
      '   - attributes.params 推荐使用字符串数组，每项写清“参数名: 带符号精确数值 完整单位 (必要条件)”（如 "Supply voltage: 1.71 to 3.6 V"、"Operating temperature: -40 to +85 °C"）；同时抽取明确出现的 certifications/materials/moq/lead_time；',
      '   - 多型号表格必须严格按行/列隔离，绝不把别的型号或相邻列的数值挂到当前型号；合并单元格展平后若行内数值个数少于列头数且列归属不确定，严禁猜测或互换 D/E/F 列；',
      '   - 严禁给基础订货号补加原文未出现的材质/配置前缀（如将 -6M0-7-2RP 改成 SS-6M0-7-2RP 或臆断不锈钢）；同型号不同工况（input/output 等）必须写明条件；',
      '   - 保留负号（-/- /±）、空格千分位完整数字（如 8 192 写 8 192 或 8192，不得截成 8）、德/欧小数逗号原值（如 0,01 mm 写 0.01 mm 或 0,01 mm，不得放大）；',
      '   - evidence 逐字摘抄该产品最直接的一行原文（禁止改写或补前缀）。',
      '2. claims：逐行抽取本批每个分块中规格表与正文的核心参数、认证、产能、MOQ、交期与企业事实（每批建议 10-25 条、严禁超过 40 条，覆盖所有主要参数行且保持简明防截断）：',
      '   - chunkSeq 必须等于对应 [CHUNK seq=N] 中的整数 N；',
      '   - quote 必须逐字连续摘抄该分块原文中的一整行或单条表行（禁止改写、删词、跨行拼接）；',
      '   - statement 写清具体型号（若有）+ 参数名 + 精确数值、正负号与完整单位（含工况条件），与 quote 严格一致；',
      '   - 空白格（— / -）、订货号尾段（如 -200-6-2W）、坐标轴刻度、图例文字不要编造为参数。',
      '3. 若本批清晰体现所属主行业与企业简介，填 industry 与 summary；未出现则省略。',
      '',
      formattedChunks,
    ].join('\n');
  };

  interface BatchOutcome {
    readonly status: 'succeeded' | 'partial' | 'failed';
    readonly industry?: string;
    readonly summary?: string;
    readonly products: readonly SellerDocumentAiProduct[];
    readonly claims: ReadonlyMap<number, readonly ModelClaimSuggestion[]>;
    readonly coveredSeqs: readonly number[];
    readonly failedSeqs: readonly number[];
    readonly coveredPages: readonly number[];
    readonly failedPages: readonly number[];
  }

  const chunkPagesOf = (list: readonly SellerDocumentChunkInput[]): number[] => {
    const pages = new Set<number>();
    for (const c of list) {
      const p = readChunkPageNo(c.meta);
      if (p !== undefined) pages.add(p);
    }
    return [...pages].sort((a, b) => a - b);
  };

  const buildProvenanceBySeq = (list: readonly SellerDocumentChunkInput[]) => {
    const map = new Map<number, { sourceKind?: ChunkSourceKind; pageNumber?: number; pageImageSha256?: string }>();
    for (const c of list) {
      const prov = readChunkProvenance(c.meta);
      if (prov.sourceKind || prov.pageNumber !== undefined || prov.pageImageSha256) {
        map.set(c.seq, prov);
      }
    }
    return map;
  };

  const executeSingleBatch = async (
    batchChunks: readonly SellerDocumentChunkInput[],
    batchTag: string,
    batchIdx: number,
    batchTotal: number,
    allowSplit: boolean,
  ): Promise<BatchOutcome> => {
    const batchSeqs = [...new Set(batchChunks.map((c) => c.seq))].sort((a, b) => a - b);
    const batchPages = chunkPagesOf(batchChunks);
    const failOutcome = (): BatchOutcome => ({
      status: 'failed',
      products: [],
      claims: new Map(),
      coveredSeqs: [],
      failedSeqs: batchSeqs,
      coveredPages: [],
      failedPages: batchPages,
    });
    if (gracefulAborted) return failOutcome();
    args.signal?.throwIfAborted();
    const allowedSeqs = new Set(batchSeqs);
    const provBySeq = buildProvenanceBySeq(batchChunks);
    const basePrompt = formatTextBatchPrompt(batchChunks, batchIdx, batchTotal);

    const invokeOnce = async (promptText: string, corrId: string): Promise<SellerDocumentAiOutput> =>
      limiter.run(async () => {
        totalCalls += 1;
        let recorded = false;
        try {
          const res = await executeStructuredTaskWithRuntime<SellerDocumentAiOutput>(
            args.gateway!,
            {
              task: contract.id,
              prompt: promptText,
              system: contract.description,
              model: contract.model,
              schema: contract.outputSchema,
              signal: args.signal,
            },
            {
              workspaceId: args.workspaceId,
              // 调用次数计数按文档隔离，避免同一工作空间跨文档累计触发 model.callsPerTask。
              runId: `seller-document:${args.documentId}`,
              correlationId: corrId,
              durableResultSchema: 'seller-document-analyze/v1',
            },
            { telemetry: args.runtimeTelemetry },
          );
          if (args.metrics) {
            recordModelUsage(args.metrics, res, res.model || contract.model);
            recorded = true;
          }
          const validation = checkAgainstSchema(contract.outputSchema, res.data);
          if (!validation.valid) {
            throw new Error(`output invalid: ${(validation.errors ?? []).join('; ')}`);
          }
          return res.data;
        } catch (err) {
          if (args.metrics && !recorded) {
            const e = (err ?? {}) as { usage?: ModelUsage; callCount?: number; model?: string; status?: number };
            const unbilled =
              !e.usage &&
              (e.callCount === 0 ||
                (typeof e.status === 'number' && e.status !== 504 && e.status !== 524) ||
                isGracefulSkipError(err));
            recordModelUsage(args.metrics, e, e.model || contract.model, { unbilled });
          }
          throw err;
        }
      });

    const toSucceededOutcome = (out: SellerDocumentAiOutput): BatchOutcome => {
      const scoped = scopeBatchProductsToChunks(out.products, batchChunks);
      return {
        status: 'succeeded',
        ...(typeof out.industry === 'string' && out.industry.trim() ? { industry: out.industry.trim().slice(0, 200) } : {}),
        ...(typeof out.summary === 'string' && out.summary.trim() ? { summary: out.summary.trim().slice(0, 2000) } : {}),
        products: cleanProductsWithStats(scoped).products,
        claims: groupClaimSuggestions(out.claims, allowedSeqs, undefined, provBySeq),
        coveredSeqs: batchSeqs,
        failedSeqs: [],
        coveredPages: batchPages,
        failedPages: [],
      };
    };

    try {
      return toSucceededOutcome(await invokeOnce(basePrompt, `${correlationBase}:${batchTag}`));
    } catch (firstErr) {
      if (args.signal?.aborted) {
        if (!isTimeoutAbortSignal(args.signal)) throw firstErr;
        log.warn(
          `seller document L2 AI batch timed out (${args.documentId}, batch=${batchTag}, seqs=${batchSeqs.join(',')})`,
        );
        return failOutcome();
      }
      if (isGracefulSkipError(firstErr)) {
        gracefulAborted = true;
        log.warn(
          `seller document L2 AI analysis skipped (gateway/budget unavailable) (${args.documentId}): ${
            firstErr instanceof Error ? firstErr.message : String(firstErr)
          }`,
        );
        return failOutcome();
      }

      let lastErr: unknown = firstErr;
      if (MAX_SCHEMA_REPAIR_RETRIES > 0 && isRecoverableSchemaOrJsonError(firstErr) && !args.signal?.aborted) {
        repairRetries += 1;
        const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
        try {
          return toSucceededOutcome(
            await invokeOnce(
              buildSchemaRepairPrompt(basePrompt, reason, 'text'),
              `${correlationBase}:${batchTag}:repair`,
            ),
          );
        } catch (repairErr) {
          if (args.signal?.aborted) {
            if (!isTimeoutAbortSignal(args.signal)) throw repairErr;
            return failOutcome();
          }
          if (isGracefulSkipError(repairErr)) {
            gracefulAborted = true;
            return failOutcome();
          }
          lastErr = repairErr;
        }
      }

      // 多分块批次失败（超时或结构修复仍未过）时，退回单块粒度重试一次；子调用共享同一个 limiter（绝不突破全局并发上限）
      if (allowSplit && batchChunks.length > 1 && !args.signal?.aborted && !gracefulAborted) {
        splitFallbacks += 1;
        const subOutcomes = await Promise.all(
          batchChunks.map((singleChunk, subIdx) =>
            executeSingleBatch([singleChunk], `${batchTag}s${subIdx}`, batchIdx, batchTotal, false),
          ),
        );
        const subProducts: SellerDocumentAiProduct[] = [];
        const subClaims = new Map<number, ModelClaimSuggestion[]>();
        const coveredSeqSet = new Set<number>();
        const failedSeqSet = new Set<number>();
        const coveredPageSet = new Set<number>();
        const failedPageSet = new Set<number>();
        let subIndustry: string | undefined;
        let subSummary: string | undefined;
        let okSubs = 0;
        for (const sub of subOutcomes) {
          for (const s of sub.failedSeqs) failedSeqSet.add(s);
          for (const p of sub.failedPages) failedPageSet.add(p);
          if (sub.status === 'failed') continue;
          okSubs += 1;
          for (const s of sub.coveredSeqs) coveredSeqSet.add(s);
          for (const p of sub.coveredPages) coveredPageSet.add(p);
          if (!subIndustry && sub.industry) subIndustry = sub.industry;
          if (!subSummary && sub.summary) subSummary = sub.summary;
          subProducts.push(...sub.products);
          mergeClaimMaps(subClaims, sub.claims);
        }
        // 若同一页/同 seq 内存在任一失败子块，绝不能把它标成 covered
        for (const s of failedSeqSet) coveredSeqSet.delete(s);
        for (const p of failedPageSet) coveredPageSet.delete(p);

        if (okSubs > 0) {
          const allSucceeded = failedSeqSet.size === 0 && okSubs === subOutcomes.length;
          return {
            status: allSucceeded ? 'succeeded' : 'partial',
            ...(subIndustry ? { industry: subIndustry } : {}),
            ...(subSummary ? { summary: subSummary } : {}),
            products: cleanProductsWithStats(subProducts).products,
            claims: subClaims,
            coveredSeqs: [...coveredSeqSet].sort((a, b) => a - b),
            failedSeqs: [...failedSeqSet].sort((a, b) => a - b),
            coveredPages: [...coveredPageSet].sort((a, b) => a - b),
            failedPages: [...failedPageSet].sort((a, b) => a - b),
          };
        }
      }

      log.warn(
        `seller document L2 AI batch degraded (${args.documentId}, batch=${batchTag}, seqs=${batchSeqs.join(',')}): ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`,
      );
      return failOutcome();
    }
  };

  // 外层协程不持有网关许可，仅由 invokeOnce 经共享 limiter 排队获取，严格保证全局并发峰值 ≤ concurrency
  const outcomes = await runWithConcurrency(batches, concurrency, (batch, idx) =>
    executeSingleBatch(batch.chunks, `b${idx}`, idx, batches.length, true),
  );

  const mergedProducts: SellerDocumentAiProduct[] = [];
  const mergedClaims = new Map<number, ModelClaimSuggestion[]>();
  const coveredSeqSet = new Set<number>();
  const failedSeqSet = new Set<number>();
  const skippedSeqSet = new Set<number>(plan.skippedChunkSeqs);
  const coveredPageSet = new Set<number>();
  const failedPageSet = new Set<number>();
  const skippedPageSet = new Set<number>(plan.skippedPages);
  let industry: string | undefined;
  let summary: string | undefined;
  let succeededBatches = 0;
  let partialBatches = 0;
  let failedBatches = 0;

  for (const outcome of outcomes) {
    for (const s of outcome.failedSeqs) failedSeqSet.add(s);
    for (const p of outcome.failedPages) failedPageSet.add(p);
    if (outcome.status === 'failed') {
      failedBatches += 1;
      continue;
    }
    if (outcome.status === 'succeeded') succeededBatches += 1;
    else partialBatches += 1;
    for (const s of outcome.coveredSeqs) coveredSeqSet.add(s);
    for (const p of outcome.coveredPages) coveredPageSet.add(p);
    if (!industry && outcome.industry) industry = outcome.industry;
    if (!summary && outcome.summary) summary = outcome.summary;
    mergedProducts.push(...outcome.products);
    mergeClaimMaps(mergedClaims, outcome.claims);
  }

  for (const s of failedSeqSet) coveredSeqSet.delete(s);
  for (const s of skippedSeqSet) coveredSeqSet.delete(s);
  for (const p of failedPageSet) coveredPageSet.delete(p);
  for (const p of skippedPageSet) coveredPageSet.delete(p);

  const anySucceeded = succeededBatches > 0 || partialBatches > 0;
  if (!anySucceeded && args.signal?.aborted) {
    throw args.signal.reason ?? new Error('The operation was aborted due to timeout');
  }

  const { products: cleanedProducts, truncatedProductsCount } = cleanProductsWithStats(
    mergedProducts,
  );
  const coveredChunkSeqs = [...coveredSeqSet].sort((a, b) => a - b);
  const failedChunkSeqs = [...failedSeqSet].sort((a, b) => a - b);
  const skippedChunkSeqs = [...skippedSeqSet].sort((a, b) => a - b);
  const coveredPages = [...coveredPageSet].sort((a, b) => a - b);
  const failedPages = [...failedPageSet].sort((a, b) => a - b);
  const skippedPages = [...skippedPageSet].sort((a, b) => a - b);
  const extractionComplete =
    plan.skippedBatches === 0 &&
    partialBatches === 0 &&
    failedBatches === 0 &&
    skippedChunkSeqs.length === 0 &&
    failedChunkSeqs.length === 0 &&
    truncatedChars === 0 &&
    !plan.truncatedByBatchCap;

  const batchStats: SellerDocumentAiBatchStats = {
    totalBatches: batches.length,
    candidateBatches: plan.candidateBatches,
    skippedBatches: plan.skippedBatches,
    succeededBatches,
    partialBatches,
    failedBatches,
    inputChunks: plan.inputChunks,
    coveredChunkSeqs,
    skippedChunkSeqs,
    failedChunkSeqs,
    inputPages: plan.inputPages,
    coveredPages,
    skippedPages,
    failedPages,
    truncatedByBatchCap: plan.truncatedByBatchCap,
    truncatedChars,
    truncatedProductsCount,
    extractionComplete,
    repairRetries,
    splitFallbacks,
    totalCalls,
  };

  return {
    skipped: !anySucceeded,
    visionUsed: false,
    ...(industry ? { industry } : {}),
    ...(summary ? { summary } : {}),
    products: cleanedProducts,
    modelSuggestionsByChunk: mergedClaims,
    batchStats,
  };
}
