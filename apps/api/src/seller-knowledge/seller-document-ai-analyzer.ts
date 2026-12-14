import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ModelGateway } from '../model-gateway/model-gateway';
import { checkAgainstSchema } from '../model-gateway/schema-validate';
import type { VisionReviewImage } from '../model-gateway/types';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  executeStructuredTaskWithRuntime,
  executeVisionTaskWithRuntime,
} from '../model-runtime/structured-task-runtime-bridge';
import { getTask } from '../ai-tasks/task-registry';
import {
  SELLER_DOCUMENT_VISION_TRANSCRIBE_OUTPUT_SCHEMA,
  SELLER_DOCUMENT_VISION_TRANSCRIBE_SYSTEM,
} from '../ai-tasks/seller-document-analyze-schema';
import { formatDocPageMarker } from '../common/chunker';
import { isNavigationNoiseOffering } from '../discovery/offering-noise-filter';
import type { ModelClaimSuggestion } from './seller-document-claim-extractor';
import type { DoclingPageImage } from '../infra-clients/docling.client';

const TASK_ID = 'seller_document.analyze' as const;
const MAX_PROMPT_CHARS = 12_000;
const MAX_PRODUCTS_PER_DOC = 60;
const MAX_ATTRIBUTE_ARRAY_ITEMS = 32;
const MAX_VISION_PAGES = 6;
const MAX_VISION_BATCH_IMAGES = 1;
const MAX_VISION_IMAGE_BYTES = 1_500_000;
export const TEXT_BATCH_CONCURRENCY = 3;
export const VISION_PAGE_CONCURRENCY = 3;
export const MAX_TEXT_BATCH_CHARS = 3_600;
const DENSE_PAGE_SINGLE_BATCH_CHARS = 1_800;
const TINY_PAGE_MERGE_MAX_CHARS = 600;
const MAX_TEXT_BATCH_PAGES = 2;
const MAX_TEXT_BATCH_CHUNKS = 4;
export const MAX_TEXT_BATCHES_PER_STAGE = 16;
const MAX_SINGLE_BATCH_PROMPT_CHARS = 8_000;
const MAX_SCHEMA_REPAIR_RETRIES = 1;
// 识图质量尚未评测，恢复积压画册时用真实画册评测后再定。
const DEFAULT_VISION_MODEL = 'gpt-6.2-sol';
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
  readonly confidence: number;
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
  readonly succeededBatches: number;
  readonly failedBatches: number;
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

export interface AnalyzeSellerDocumentChunksArgs {
  readonly gateway?: ModelGateway;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly workspaceId: string;
  readonly documentId: string;
  readonly filename: string;
  readonly chunks: readonly SellerDocumentChunkInput[];
  readonly correlationSuffix?: string;
  readonly concurrency?: number;
  readonly maxBatches?: number;
  readonly signal?: AbortSignal;
}

export interface AnalyzeSellerDocumentVisionArgs {
  readonly gateway?: ModelGateway;
  readonly workspaceId: string;
  readonly documentId: string;
  readonly filename: string;
  readonly pageImages: readonly DoclingPageImage[];
  readonly resizePng?: (pngBytes: Buffer) => Promise<Buffer>;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
}

const log = new Logger('SellerDocumentAiAnalyzer');

function resolveVisionModel(): string {
  return process.env.SELLER_DOCUMENTS_VISION_MODEL?.trim() || DEFAULT_VISION_MODEL;
}

function readChunkPageNo(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const obj = meta as { pageNumber?: unknown; page_number?: unknown };
  const raw = obj.pageNumber ?? obj.page_number;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
  return undefined;
}

/** 挑选信息密度最高的分块（保留供兼容调用；长画册分析现使用 `buildTextAnalysisBatches` 按页分批）。 */
export function selectHighSignalChunks(
  chunks: readonly SellerDocumentChunkInput[],
  maxChars = MAX_PROMPT_CHARS,
): SellerDocumentChunkInput[] {
  if (chunks.length === 0) return [];
  const scored = chunks.map((chunk, idx) => {
    const text = chunk.text.trim();
    let score = 0;
    if (idx < 3) score += 25 - idx * 5;
    if (text.includes('|')) score += 18; // Markdown 参数表
    if (/\b(ISO|CE|UL|TUV|TÜV|IEC|RoHS|FDA|REACH|SGS|MOQ|OEM|ODM)\b/i.test(text)) score += 16;
    if (/\d+\s*(W|kW|kWh|V|A|mm|cm|kg|pcs|sets|days|weeks|%|℃)/i.test(text)) score += 14;
    if (/^#{1,3}\s/m.test(text)) score += 10;
    if (text.length < 40) score -= 20;
    return { chunk, score };
  });
  scored.sort((a, b) => b.score - a.score || a.chunk.seq - b.chunk.seq);

  const picked: SellerDocumentChunkInput[] = [];
  let usedChars = 0;
  for (const item of scored) {
    const snippetLen = item.chunk.text.length + 32;
    if (picked.length > 0 && usedChars + snippetLen > maxChars) continue;
    picked.push(item.chunk);
    usedChars += snippetLen;
    if (usedChars >= maxChars) break;
  }
  picked.sort((a, b) => a.seq - b.seq);
  return picked;
}

const SPEC_DENSITY_RE =
  /\d+(?:[.,]\d+)?\s*(?:W|kW|MW|mW|V|VAC|VDC|mV|kV|A|mA|µA|μA|Hz|kHz|MHz|GHz|mm|cm|µm|μm|kg|g|°C|℃|Pa|hPa|kPa|MPa|bar|Nm|N·m|%RH|%)/giu;
const BOILERPLATE_BATCH_RE =
  /\b(?:table\s+of\s+contents|revision\s+history|important\s+notice|legal\s+disclaimer|all\s+rights\s+reserved)\b/iu;

function scoreTextBatch(batch: SellerDocumentTextBatch, batchOrderIndex: number): number {
  const joined = batch.chunks.map((c) => c.text).join('\n');
  let score = 0;
  if (batchOrderIndex === 0) score += 20;
  else if (batchOrderIndex === 1) score += 12;
  if (joined.includes('|')) score += 22;
  const specHits = joined.match(SPEC_DENSITY_RE)?.length ?? 0;
  score += Math.min(30, specHits * 2);
  if (/\b(?:ISO|IEC|CE|UL|TUV|TÜV|RoHS|REACH|CSA|SGS|MOQ|OEM|ODM|lead\s*time|warranty)\b/iu.test(joined)) {
    score += 14;
  }
  if (/\b[A-Z]{2,}[-\s]?\d{2,}[A-Z0-9-]*\b/u.test(joined)) {
    score += 12;
  }
  if (BOILERPLATE_BATCH_RE.test(joined) && specHits < 6) {
    score -= 25;
  }
  if (batch.totalChars < 80) {
    score -= 20;
  }
  return score;
}

/**
 * 按页/小批拆分长画册文本分块（不再一刀切截取前 12k 字符）：
 *  - 先按 `meta.pageNumber`（缺失时按 `chunk.seq`）归组，单页超出上限则自动切分为子批；
 *  - 高密度规格页（≥1800 字）独立成批避免多页打包触发单次超时或输出截断；轻页最多合并 2 页且 ≤3600 字；
 *  - 超长画册单阶段批次超过 `maxBatches`（默认 16 批）时，按规格表/参数/认证密度择优保留并恢复原始页序。
 */
export function buildTextAnalysisBatches(
  chunks: readonly SellerDocumentChunkInput[],
  opts?: {
    readonly maxBatchChars?: number;
    readonly maxBatchPages?: number;
    readonly maxBatchChunks?: number;
    readonly maxBatches?: number;
  },
): SellerDocumentTextBatch[] {
  if (chunks.length === 0) return [];
  const maxBatchChars = Math.max(800, opts?.maxBatchChars ?? MAX_TEXT_BATCH_CHARS);
  const maxBatchPages = Math.max(1, opts?.maxBatchPages ?? MAX_TEXT_BATCH_PAGES);
  const maxBatchChunks = Math.max(1, opts?.maxBatchChunks ?? MAX_TEXT_BATCH_CHUNKS);
  const maxBatches = Math.max(1, opts?.maxBatches ?? MAX_TEXT_BATCHES_PER_STAGE);

  const ordered = [...chunks].filter((c) => c.text.trim().length > 0).sort((a, b) => a.seq - b.seq);
  if (ordered.length === 0) return [];

  // 1) 按页码分单元（保留同一页内 chunk 顺序；单页过长时按字符/块数拆子单元）
  interface PageUnit {
    readonly pageKey: string;
    readonly pageNo?: number;
    readonly chunks: SellerDocumentChunkInput[];
    totalChars: number;
  }
  const units: PageUnit[] = [];
  for (const chunk of ordered) {
    const pageNo = readChunkPageNo(chunk.meta);
    const pageKey = pageNo !== undefined ? `p:${pageNo}` : `s:${chunk.seq}`;
    const last = units[units.length - 1];
    if (
      last &&
      last.pageKey === pageKey &&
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

  // 2) 相邻轻页打包为小批，高密度页独立成批（但极短页 ≤600 字允许并入邻批避免空转调用）
  const rawBatches: SellerDocumentTextBatch[] = [];
  let curChunks: SellerDocumentChunkInput[] = [];
  let curPages: number[] = [];
  let curPageKeys = new Set<string>();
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
    curChars = 0;
  };

  for (const unit of units) {
    if (curChunks.length === 0) {
      curChunks.push(...unit.chunks);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars += unit.totalChars;
      continue;
    }

    const nextPageCount = curPageKeys.has(unit.pageKey) ? curPageKeys.size : curPageKeys.size + 1;
    const combinedChars = curChars + unit.totalChars;
    const combinedChunkCount = curChunks.length + unit.chunks.length;
    const curIsDense = curChars >= DENSE_PAGE_SINGLE_BATCH_CHARS;
    const nextIsDense = unit.totalChars >= DENSE_PAGE_SINGLE_BATCH_CHARS;
    const eitherTiny = curChars <= TINY_PAGE_MERGE_MAX_CHARS || unit.totalChars <= TINY_PAGE_MERGE_MAX_CHARS;

    const canMerge =
      combinedChars <= maxBatchChars &&
      nextPageCount <= maxBatchPages &&
      combinedChunkCount <= maxBatchChunks &&
      (!(curIsDense || nextIsDense) || eitherTiny);

    if (canMerge) {
      curChunks.push(...unit.chunks);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars = combinedChars;
    } else {
      flush();
      curChunks.push(...unit.chunks);
      if (unit.pageNo !== undefined) curPages.push(unit.pageNo);
      curPageKeys.add(unit.pageKey);
      curChars = unit.totalChars;
    }
  }
  flush();

  if (rawBatches.length <= maxBatches) {
    return rawBatches;
  }

  const ranked = rawBatches
    .map((batch, idx) => ({ batch, idx, score: scoreTextBatch(batch, idx) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, maxBatches)
    .sort((a, b) => a.idx - b.idx);

  return ranked.map((entry, idx) => ({
    ...entry.batch,
    index: idx,
  }));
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
    if (deduped.length >= MAX_ATTRIBUTE_ARRAY_ITEMS) break;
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

/** 清洗并跨批次合流同名产品（合并多页抽取的属性，保留较完整简述与最高置信度，上限 60 款）。 */
function cleanProducts(rawProducts: readonly SellerDocumentAiProduct[] | undefined): SellerDocumentAiProduct[] {
  if (!Array.isArray(rawProducts)) return [];
  const byKey = new Map<string, SellerDocumentAiProduct>();
  const order: string[] = [];

  for (const item of rawProducts) {
    if (!item || typeof item.name !== 'string') continue;
    const name = item.name.trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 120 || isBrochureNoiseProductName(name)) continue;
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

    const existing = byKey.get(key);
    if (!existing) {
      if (order.length >= MAX_PRODUCTS_PER_DOC) continue;
      order.push(key);
      byKey.set(key, {
        name,
        ...(description ? { description } : {}),
        ...(attributes ? { attributes: { ...attributes } } : {}),
        ...(evidence ? { evidence } : {}),
        confidence,
      });
      continue;
    }

    const mergedDesc =
      description && (!existing.description || description.length > existing.description.length)
        ? description
        : existing.description;
    const mergedAttrs = mergeAttributes(existing.attributes, attributes);
    const mergedEvidence = existing.evidence ?? evidence;
    byKey.set(key, {
      name: existing.name,
      ...(mergedDesc ? { description: mergedDesc } : {}),
      ...(mergedAttrs ? { attributes: mergedAttrs } : {}),
      ...(mergedEvidence ? { evidence: mergedEvidence } : {}),
      confidence: Math.max(existing.confidence, confidence),
    });
  }

  return order.map((key) => byKey.get(key)!);
}

function groupClaimSuggestions(
  rawClaims: readonly SellerDocumentAiClaim[] | undefined,
  allowedSeqs: ReadonlySet<number>,
  fixedSeq?: number,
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
    const list = map.get(seq) ?? [];
    list.push({ type, statement, quote, confidence });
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

async function defaultResizePagePng(pngBytes: Buffer): Promise<Buffer> {
  try {
    const sharpMod = await import('sharp');
    const sharpFn = (sharpMod.default ?? sharpMod) as unknown as (
      input: Buffer,
    ) => {
      resize: (opts: { width: number; withoutEnlargement: boolean }) => {
        png: (opts: { compressionLevel: number; palette?: boolean }) => { toBuffer: () => Promise<Buffer> };
      };
    };
    const resized = await sharpFn(pngBytes)
      .resize({ width: 1280, withoutEnlargement: true })
      .png({ compressionLevel: 8 })
      .toBuffer();
    if (resized.byteLength <= MAX_VISION_IMAGE_BYTES) return resized;
    return sharpFn(pngBytes)
      .resize({ width: 960, withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: true })
      .toBuffer();
  } catch {
    return pngBytes;
  }
}

/**
 * L2 文本画册分批并发 AI 分析（prompt-v2）：
 * - 按页/小批（≤3600 字、高密度页独立成批，最多 16 批/阶段）以有界并发（默认 3）调用模型，突破 12k 截断与多页打包超时；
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

  const batches = buildTextAnalysisBatches(args.chunks, {
    ...(args.maxBatches !== undefined ? { maxBatches: args.maxBatches } : {}),
  });
  if (batches.length === 0) return empty;

  const concurrency = Math.max(1, Math.min(args.concurrency ?? TEXT_BATCH_CONCURRENCY, 6));
  const correlationBase = `seller-doc:${args.documentId}${args.correlationSuffix ? `:${args.correlationSuffix}` : ''}`;

  let gracefulAborted = false;
  let totalCalls = 0;
  let repairRetries = 0;
  let splitFallbacks = 0;

  const formatTextBatchPrompt = (batchChunks: readonly SellerDocumentChunkInput[], batchIdx: number, batchTotal: number) => {
    const formattedChunks = batchChunks
      .map((chunk) => {
        const pageNo = readChunkPageNo(chunk.meta);
        const header =
          pageNo !== undefined && pageNo !== chunk.seq
            ? `[CHUNK seq=${chunk.seq} page=${pageNo}]`
            : `[CHUNK seq=${chunk.seq}]`;
        return `${header}\n${chunk.text}`;
      })
      .join('\n\n---\n\n')
      .slice(0, MAX_SINGLE_BATCH_PROMPT_CHARS);

    return [
      `文件名称：${args.filename}（文本分批 ${batchIdx + 1}/${batchTotal}）`,
      '请按规格表逐行完整抽取（不要只做简要摘要），严格输出 JSON：',
      '1. products：抽取本批分块中出现的具体产品/型号（排除目录、页眉、联系方式、通用章节标题；每批建议 ≤25 项、严禁超过 40 项，若单页含大量同类订货号则按系列或代表型号归组并保留关键规格）：',
      '   - attributes.params 推荐使用字符串数组，每项写清“参数名: 带符号精确数值 完整单位 (必要条件)”（如 "Supply voltage: 1.71 to 3.6 V"、"Operating temperature: -40 to +85 °C"）；同时抽取明确出现的 certifications/materials/moq/lead_time；',
      '   - 多型号表格必须严格按行/列隔离，绝不把别的型号或相邻列的数值挂到当前型号；',
      '   - 保留负号（-/- /±）、空格千分位完整数字（如 8 192 写 8 192 或 8192，不得截成 8）、德/欧小数逗号原值（如 0,01 mm 写 0.01 mm 或 0,01 mm，不得放大）；',
      '   - evidence 逐字摘抄该产品最直接的一行原文。',
      '2. claims：逐行抽取本批每个分块中规格表与正文的核心参数、认证、产能、MOQ、交期与企业事实（每批建议 10-25 条、严禁超过 40 条，覆盖所有主要参数行且保持简明防截断）：',
      '   - chunkSeq 必须等于对应 [CHUNK seq=N] 中的整数 N；',
      '   - quote 必须逐字连续摘抄该分块原文中的一整行或单条表行（禁止改写、删词、跨行拼接）；',
      '   - statement 写清具体型号（若有）+ 参数名 + 精确数值、正负号与完整单位，与 quote 严格一致；',
      '   - 空白格（— / -）、订货号尾段（如 -200-6-2W）、坐标轴刻度、图例文字不要编造为参数。',
      '3. 若本批清晰体现所属主行业与企业简介，填 industry 与 summary；未出现则省略。',
      '',
      formattedChunks,
    ].join('\n');
  };

  interface BatchOutcome {
    readonly ok: boolean;
    readonly industry?: string;
    readonly summary?: string;
    readonly products: readonly SellerDocumentAiProduct[];
    readonly claims: ReadonlyMap<number, readonly ModelClaimSuggestion[]>;
  }

  const executeSingleBatch = async (
    batchChunks: readonly SellerDocumentChunkInput[],
    batchTag: string,
    batchIdx: number,
    batchTotal: number,
    allowSplit: boolean,
  ): Promise<BatchOutcome> => {
    if (gracefulAborted) {
      return { ok: false, products: [], claims: new Map() };
    }
    args.signal?.throwIfAborted();
    const allowedSeqs = new Set(batchChunks.map((c) => c.seq));
    const basePrompt = formatTextBatchPrompt(batchChunks, batchIdx, batchTotal);

    const invokeOnce = async (promptText: string, corrId: string): Promise<SellerDocumentAiOutput> => {
      totalCalls += 1;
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
          correlationId: corrId,
          durableResultSchema: 'seller-document-analyze/v1',
        },
        { telemetry: args.runtimeTelemetry },
      );
      const validation = checkAgainstSchema(contract.outputSchema, res.data);
      if (!validation.valid) {
        throw new Error(`output invalid: ${(validation.errors ?? []).join('; ')}`);
      }
      return res.data;
    };

    try {
      const out = await invokeOnce(basePrompt, `${correlationBase}:${batchTag}`);
      return {
        ok: true,
        ...(typeof out.industry === 'string' && out.industry.trim() ? { industry: out.industry.trim().slice(0, 200) } : {}),
        ...(typeof out.summary === 'string' && out.summary.trim() ? { summary: out.summary.trim().slice(0, 2000) } : {}),
        products: cleanProducts(out.products),
        claims: groupClaimSuggestions(out.claims, allowedSeqs),
      };
    } catch (firstErr) {
      if (args.signal?.aborted) {
        if (!isTimeoutAbortSignal(args.signal)) throw firstErr;
        log.warn(
          `seller document L2 AI batch timed out (${args.documentId}, batch=${batchTag}, seqs=${batchChunks.map((c) => c.seq).join(',')})`,
        );
        return { ok: false, products: [], claims: new Map() };
      }
      if (isGracefulSkipError(firstErr)) {
        gracefulAborted = true;
        log.warn(
          `seller document L2 AI analysis skipped (gateway/budget unavailable) (${args.documentId}): ${
            firstErr instanceof Error ? firstErr.message : String(firstErr)
          }`,
        );
        return { ok: false, products: [], claims: new Map() };
      }

      let lastErr: unknown = firstErr;
      if (MAX_SCHEMA_REPAIR_RETRIES > 0 && isRecoverableSchemaOrJsonError(firstErr) && !args.signal?.aborted) {
        repairRetries += 1;
        const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
        try {
          const repaired = await invokeOnce(
            buildSchemaRepairPrompt(basePrompt, reason, 'text'),
            `${correlationBase}:${batchTag}:repair`,
          );
          return {
            ok: true,
            ...(typeof repaired.industry === 'string' && repaired.industry.trim()
              ? { industry: repaired.industry.trim().slice(0, 200) }
              : {}),
            ...(typeof repaired.summary === 'string' && repaired.summary.trim()
              ? { summary: repaired.summary.trim().slice(0, 2000) }
              : {}),
            products: cleanProducts(repaired.products),
            claims: groupClaimSuggestions(repaired.claims, allowedSeqs),
          };
        } catch (repairErr) {
          if (args.signal?.aborted) {
            if (!isTimeoutAbortSignal(args.signal)) throw repairErr;
            return { ok: false, products: [], claims: new Map() };
          }
          if (isGracefulSkipError(repairErr)) {
            gracefulAborted = true;
            return { ok: false, products: [], claims: new Map() };
          }
          lastErr = repairErr;
        }
      }

      // 多分块批次失败（超时或结构修复仍未过）时，退回单块粒度重试一次，避免整批丢失
      if (allowSplit && batchChunks.length > 1 && !args.signal?.aborted && !gracefulAborted) {
        splitFallbacks += 1;
        const subOutcomes = await runWithConcurrency(
          batchChunks,
          Math.min(concurrency, batchChunks.length),
          (singleChunk, subIdx) =>
            executeSingleBatch([singleChunk], `${batchTag}s${subIdx}`, batchIdx, batchTotal, false),
        );
        const subProducts: SellerDocumentAiProduct[] = [];
        const subClaims = new Map<number, ModelClaimSuggestion[]>();
        let subIndustry: string | undefined;
        let subSummary: string | undefined;
        let anySubOk = false;
        for (const sub of subOutcomes) {
          if (!sub.ok) continue;
          anySubOk = true;
          if (!subIndustry && sub.industry) subIndustry = sub.industry;
          if (!subSummary && sub.summary) subSummary = sub.summary;
          subProducts.push(...sub.products);
          mergeClaimMaps(subClaims, sub.claims);
        }
        if (anySubOk) {
          return {
            ok: true,
            ...(subIndustry ? { industry: subIndustry } : {}),
            ...(subSummary ? { summary: subSummary } : {}),
            products: cleanProducts(subProducts),
            claims: subClaims,
          };
        }
      }

      log.warn(
        `seller document L2 AI batch degraded (${args.documentId}, batch=${batchTag}, seqs=${batchChunks.map((c) => c.seq).join(',')}): ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`,
      );
      return { ok: false, products: [], claims: new Map() };
    }
  };

  const outcomes = await runWithConcurrency(batches, concurrency, (batch, idx) =>
    executeSingleBatch(batch.chunks, `b${idx}`, idx, batches.length, true),
  );

  const mergedProducts: SellerDocumentAiProduct[] = [];
  const mergedClaims = new Map<number, ModelClaimSuggestion[]>();
  let industry: string | undefined;
  let summary: string | undefined;
  let succeededBatches = 0;

  for (const outcome of outcomes) {
    if (!outcome.ok) continue;
    succeededBatches += 1;
    if (!industry && outcome.industry) industry = outcome.industry;
    if (!summary && outcome.summary) summary = outcome.summary;
    mergedProducts.push(...outcome.products);
    mergeClaimMaps(mergedClaims, outcome.claims);
  }

  if (succeededBatches === 0 && args.signal?.aborted) {
    throw args.signal.reason ?? new Error('The operation was aborted due to timeout');
  }

  const batchStats: SellerDocumentAiBatchStats = {
    totalBatches: batches.length,
    succeededBatches,
    failedBatches: batches.length - succeededBatches,
    repairRetries,
    splitFallbacks,
    totalCalls,
  };

  return {
    skipped: succeededBatches === 0,
    visionUsed: false,
    ...(industry ? { industry } : {}),
    ...(summary ? { summary } : {}),
    products: cleanProducts(mergedProducts),
    modelSuggestionsByChunk: mergedClaims,
    batchStats,
  };
}

/**
 * L3 稀疏页多模态视觉逐页并发兜底（prompt-v2）：
 * - 最多 6 页压缩为 ≤1280px PNG，按单页粒度（每批 1 张、并发 ≤3）调用视觉模型，消除多页打包超时；
 * - 同步输出带显式 `<!-- doc-page:N -->` 标记的完整 Markdown 转写、跨页合并产品清单与按页码索引的结构化 `modelSuggestionsByChunk`；
 * - Schema 失败时做至多 1 次结构化修复重试，单页失败不影响其他已成功页。
 */
export async function analyzeSellerDocumentVisionPages(
  args: AnalyzeSellerDocumentVisionArgs,
): Promise<SellerDocumentAiAnalysisResult> {
  const empty: SellerDocumentAiAnalysisResult = {
    skipped: true,
    visionUsed: false,
    products: [],
    modelSuggestionsByChunk: new Map(),
  };
  if (!args.gateway || args.pageImages.length === 0) return empty;
  args.signal?.throwIfAborted();
  const contract = getTask(TASK_ID);
  if (!contract) return empty;

  const resize = args.resizePng ?? defaultResizePagePng;
  const pages = [...args.pageImages]
    .slice(0, MAX_VISION_PAGES)
    .sort((a, b) => a.pageNo - b.pageNo);
  const visionModel = resolveVisionModel();
  const concurrency = Math.max(1, Math.min(args.concurrency ?? VISION_PAGE_CONCURRENCY, MAX_VISION_PAGES));

  // 逐页压缩并构造 VisionReviewImage（每批固定 MAX_VISION_BATCH_IMAGES=1 张，保证页码 100% 精确归属）
  interface PreparedVisionPage {
    readonly pageNo: number;
    readonly images: readonly VisionReviewImage[];
  }
  const prepared: PreparedVisionPage[] = [];
  for (let i = 0; i < pages.length; i += MAX_VISION_BATCH_IMAGES) {
    args.signal?.throwIfAborted();
    const page = pages[i]!;
    const png = await resize(page.pngBytes);
    if (png.byteLength < 8 || png.byteLength > MAX_VISION_IMAGE_BYTES) continue;
    // 校验 PNG 文件头，避免畸形图触碰网关硬拒绝
    if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) continue;
    const bytes = new Uint8Array(png.byteLength);
    bytes.set(png);
    prepared.push({
      pageNo: page.pageNo,
      images: [
        {
          materialClass: 'workspace_seller_document_page',
          workspaceId: args.workspaceId,
          artifactId: `seller-doc-${args.documentId.slice(0, 8)}-p${page.pageNo}`,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mimeType: 'image/png',
          bytes,
          target: {
            locale: 'und',
            pageId: `page-${page.pageNo}`,
            breakpoint: 1440,
          },
        },
      ],
    });
  }
  if (prepared.length === 0) return empty;

  let gracefulAborted = false;
  let totalCalls = 0;
  let repairRetries = 0;

  interface VisionPageOutcome {
    readonly ok: boolean;
    readonly pageNo: number;
    readonly industry?: string;
    readonly summary?: string;
    readonly transcribedMarkdown?: string;
    readonly products: readonly SellerDocumentAiProduct[];
    readonly claims: ReadonlyMap<number, readonly ModelClaimSuggestion[]>;
  }

  const canRunTextStructuring = typeof args.gateway.generateStructured === 'function';

  const processSinglePage = async (item: PreparedVisionPage): Promise<VisionPageOutcome> => {
    if (gracefulAborted) {
      return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
    }
    args.signal?.throwIfAborted();
    const allowedPageSet = new Set([item.pageNo]);

    // 两段解耦：当网关支持文本结构化抽取时，视觉调用采用紧凑转写 schema（无 claims/attributes 字段），
    // 专注在 20-45s 内 100% 忠实转写纯 Markdown，随后立即由轻量文本模型抽取完整规格与逐字 quote claims。
    const stageSchema = canRunTextStructuring
      ? SELLER_DOCUMENT_VISION_TRANSCRIBE_OUTPUT_SCHEMA
      : contract.outputSchema;
    const stageSystem = canRunTextStructuring
      ? SELLER_DOCUMENT_VISION_TRANSCRIBE_SYSTEM
      : contract.description;
    const basePrompt = canRunTextStructuring
      ? [
          `文件名称：${args.filename}（第 ${item.pageNo} 页扫描/印刷页图像）`,
          '请将本页扫描/印刷图像忠实完整转写为纯 Markdown 并返回紧凑 JSON：',
          '1. transcribedMarkdown（必填）：完整转写本页全部标题、产品型号、规格参数表（标准纯 Markdown 表格，禁止 <sup>/<sub>/<br> 等 HTML 标签，表头用纯文本 Min. / Typ. / Max. / Unit，单元格换行用空格或 / 代替；保留列头单位、全部行、负号 -/±、空位 —、空格千分位如 20 000、德/欧小数逗号如 0,01 mm）、认证与交期；',
          '2. products：仅列出本页出现的具体产品/型号名称与置信度（≤25 项）；',
          '3. 如本页明确包含主行业与企业简介，填 industry / summary；未出现则省略。',
        ].join('\n')
      : [
          `文件名称：${args.filename}（第 ${item.pageNo} 页扫描/印刷页图像）`,
          '请忠实完整阅读本页画册图像并返回严格符合 JSON Schema 的结构化 JSON：',
          '1. transcribedMarkdown（完整忠实转写）：把本页全部标题、产品型号、规格参数表（纯 Markdown 表格，禁止 <sup>/<sub>/<br> HTML 标签，保留列头单位、负号/±/空位 —/空格千分位/德欧小数逗号）、认证与交期完整转写；',
          '2. products：提取本页出现的具体产品型号/名称、简述、attributes（≤25 项），严格按行/列隔离绝不跨型号混绑；',
          `3. claims：输出本页核心规格行与认证事实（≤25 条），chunkSeq 固定填 ${item.pageNo}，quote 逐字摘抄 transcribedMarkdown 单行/表行；`,
          '4. 如本页明确包含所属主行业与企业简介，填 industry / summary；未出现则省略。',
        ].join('\n');

    const invokeOnce = async (promptText: string, corrId: string): Promise<SellerDocumentAiOutput> => {
      totalCalls += 1;
      const res = await executeVisionTaskWithRuntime<SellerDocumentAiOutput>(
        args.gateway!,
        {
          task: TASK_ID,
          prompt: promptText,
          system: stageSystem,
          model: visionModel,
          schema: stageSchema,
          images: [...item.images],
          maxTokens: Math.min(contract.maxOutputTokens ?? 4096, 8192),
          maxCostCents: Math.min(contract.maxCostCents ?? 15, 30),
          signal: args.signal,
        },
        {
          workspaceId: args.workspaceId,
          correlationId: corrId,
        },
      );
      const validation = checkAgainstSchema(stageSchema, res.data);
      if (!validation.valid) {
        throw new Error(`VISION_REVIEW_SCHEMA_INVALID: ${(validation.errors ?? []).join('; ')}`);
      }
      return res.data;
    };

    const toOutcome = (out: SellerDocumentAiOutput): VisionPageOutcome => ({
      ok: true,
      pageNo: item.pageNo,
      ...(typeof out.industry === 'string' && out.industry.trim() ? { industry: out.industry.trim().slice(0, 200) } : {}),
      ...(typeof out.summary === 'string' && out.summary.trim() ? { summary: out.summary.trim().slice(0, 2000) } : {}),
      ...(typeof out.transcribedMarkdown === 'string' && out.transcribedMarkdown.trim()
        ? { transcribedMarkdown: out.transcribedMarkdown.trim() }
        : {}),
      products: cleanProducts(out.products),
      // 单页视觉调用明确归属当前页码 item.pageNo
      claims: groupClaimSuggestions(out.claims, allowedPageSet, item.pageNo),
    });

    try {
      return toOutcome(await invokeOnce(basePrompt, `seller-doc-vision:${args.documentId}:p${item.pageNo}`));
    } catch (firstErr) {
      if (args.signal?.aborted) {
        if (!isTimeoutAbortSignal(args.signal)) throw firstErr;
        log.warn(`seller document L3 vision page timed out (${args.documentId}, page=${item.pageNo})`);
        return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
      }
      if (isGracefulSkipError(firstErr)) {
        gracefulAborted = true;
        log.warn(
          `seller document L3 vision page skipped (gateway/budget unavailable) (${args.documentId}, page=${item.pageNo}): ${
            firstErr instanceof Error ? firstErr.message : String(firstErr)
          }`,
        );
        return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
      }

      let lastErr: unknown = firstErr;
      if (MAX_SCHEMA_REPAIR_RETRIES > 0 && isRecoverableSchemaOrJsonError(firstErr) && !args.signal?.aborted) {
        repairRetries += 1;
        const reason = firstErr instanceof Error ? firstErr.message : String(firstErr);
        try {
          return toOutcome(
            await invokeOnce(
              buildSchemaRepairPrompt(basePrompt, reason, 'vision'),
              `seller-doc-vision:${args.documentId}:p${item.pageNo}:repair`,
            ),
          );
        } catch (repairErr) {
          if (args.signal?.aborted) {
            if (!isTimeoutAbortSignal(args.signal)) throw repairErr;
            return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
          }
          if (isGracefulSkipError(repairErr)) {
            gracefulAborted = true;
            return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
          }
          lastErr = repairErr;
        }
      }

      log.warn(
        `seller document L3 vision page skipped (${args.documentId}, page=${item.pageNo}): ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`,
      );
      return { ok: false, pageNo: item.pageNo, products: [], claims: new Map() };
    }
  };

  const outcomes = await runWithConcurrency(prepared, concurrency, (item) => processSinglePage(item));
  outcomes.sort((a, b) => a.pageNo - b.pageNo);

  const mergedProducts: SellerDocumentAiProduct[] = [];
  const mergedClaims = new Map<number, ModelClaimSuggestion[]>();
  const mdSections: string[] = [];
  const mdChunksForStructuring: SellerDocumentChunkInput[] = [];
  let industry: string | undefined;
  let summary: string | undefined;
  let succeededBatches = 0;

  for (const outcome of outcomes) {
    if (!outcome.ok) continue;
    succeededBatches += 1;
    if (!industry && outcome.industry) industry = outcome.industry;
    if (!summary && outcome.summary) summary = outcome.summary;
    if (outcome.transcribedMarkdown) {
      mdSections.push(`${formatDocPageMarker(outcome.pageNo)}\n${outcome.transcribedMarkdown}`);
      if (canRunTextStructuring && outcome.claims.size === 0) {
        mdChunksForStructuring.push({
          seq: outcome.pageNo,
          text: outcome.transcribedMarkdown,
          meta: { pageNumber: outcome.pageNo },
        });
      }
    }
    mergedProducts.push(...outcome.products);
    mergeClaimMaps(mergedClaims, outcome.claims);
  }

  if (succeededBatches === 0 && args.signal?.aborted) {
    throw args.signal.reason ?? new Error('The operation was aborted due to timeout');
  }

  // 阶段二：基于视觉忠实转写的逐页 Markdown，调用轻量文本模型快速提取完整规格产品与逐字引文 claims（键为精确 pageNo）
  let splitFallbacks = 0;
  if (canRunTextStructuring && mdChunksForStructuring.length > 0 && !args.signal?.aborted) {
    try {
      const structured = await analyzeSellerDocumentTextChunks({
        gateway: args.gateway,
        workspaceId: args.workspaceId,
        documentId: args.documentId,
        filename: args.filename,
        chunks: mdChunksForStructuring,
        correlationSuffix: 'vision-struct',
        concurrency,
        signal: args.signal,
      });
      if (structured.batchStats) {
        totalCalls += structured.batchStats.totalCalls;
        repairRetries += structured.batchStats.repairRetries;
        splitFallbacks += structured.batchStats.splitFallbacks;
      }
      if (!structured.skipped) {
        if (!industry && structured.industry) industry = structured.industry;
        if (!summary && structured.summary) summary = structured.summary;
        mergedProducts.push(...structured.products);
        mergeClaimMaps(mergedClaims, structured.modelSuggestionsByChunk);
      }
    } catch (structErr) {
      if (args.signal?.aborted && !isTimeoutAbortSignal(args.signal)) throw structErr;
      log.warn(
        `seller document L3 vision text-structuring degraded (${args.documentId}): ${
          structErr instanceof Error ? structErr.message : String(structErr)
        }`,
      );
    }
  }

  const batchStats: SellerDocumentAiBatchStats = {
    totalBatches: prepared.length,
    succeededBatches,
    failedBatches: prepared.length - succeededBatches,
    repairRetries,
    splitFallbacks,
    totalCalls,
  };

  return {
    skipped: succeededBatches === 0,
    visionUsed: succeededBatches > 0,
    ...(industry ? { industry } : {}),
    ...(summary ? { summary } : {}),
    ...(mdSections.length > 0 ? { transcribedMarkdown: mdSections.join('\n\n') } : {}),
    products: cleanProducts(mergedProducts),
    modelSuggestionsByChunk: mergedClaims,
    batchStats,
  };
}
