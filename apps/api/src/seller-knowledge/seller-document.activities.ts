import { Context as ActivityContext } from '@temporalio/activity';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  chunkMarkdown,
  formatDocPageMarker,
  formatDocPageUnknownMarker,
  formatDocSourceMarker,
  type ChunkSourceKind,
  type DocPageMarkerOptions,
} from '../common/chunker';
import type { DoclingAsyncOptions, DoclingClient, DoclingPageImage } from '../infra-clients/docling.client';
import type { EmbeddingsClient } from '../infra-clients/embeddings.client';
import { KbIngestError } from '../infra-clients/kb-errors';
import type { SellerDocumentsStorage } from './seller-documents.storage';
import {
  MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS,
  MAX_SELLER_DOCUMENT_RETRY_SECONDS,
  SELLER_DOCUMENT_DOCLING_TASKS_KEY,
} from './seller-document-ingest-policy';
import { createSellerDocumentPendingCleanupActivities } from './seller-document-pending-cleanup.activities';
import type { SellerDocumentClaimsService } from './seller-document-claims.service';
import {
  groundDocumentProductsWithSuggestions,
  locateQuoteByteRange,
  normalizePdfPuaAscii,
  type ModelClaimSuggestion,
} from './seller-document-claim-extractor';
import { computePdfPageBatches, countPdfPages } from './pdf-page-utils';
import {
  analyzeSellerDocumentTextChunks,
  analyzeSellerDocumentVisionPages,
  type SellerDocumentAiBatchStats,
  type SellerDocumentAiProduct,
} from './seller-document-ai-analyzer';

/**
 * 卖家资料解析（模块 02 · Phase 2b + Track 1/3）：
 * 租约认领 → 下载 → PDF 页数探测（大文件/大页数优先解析前 15 页防 Docling OOM）→
 * 稀疏扫描件按需走 OCR + L3 多模态视觉兜底 → 结构感知分块 → BGE-M3 批量嵌入 →
 * 事务写 chunk 并置 ready → L2 轻量 AI 抽取产品/要点 + S2 确定性原句字节核验落 NEEDS_REVIEW →
 * 若存在尾页则由工作流自动后台分批补全。
 */
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024 + 1024 * 1024;
const MAX_CHUNKS = 512;
const DEFAULT_EMBED_BATCH = 8;
const MAX_EMBED_BATCH = 32;
const HEARTBEAT_INTERVAL_MS = 5_000;
const AUTO_ASSISTED_MAX_CHUNKS = 120;
const AUTO_ASSISTED_MAX_CANDIDATES = 60;
/** 单份画册（首阶段 + 尾页合计）自动写入 NEEDS_REVIEW 待审队列上限，防止长画册淹没审批队列。 */
export const AUTO_ASSISTED_MAX_TOTAL_CANDIDATES_PER_DOC = 120;

export const PRIORITY_PDF_PAGES = 15;
export const TAIL_PDF_PAGE_BATCH = 15;
export const MAX_PDF_PAGES = 120;
const LARGE_UNKNOWN_PDF_BYTES = 10 * 1024 * 1024;
const SPARSE_PDF_MIN_TOTAL_CHARS = 300;
const SPARSE_PDF_MIN_CHARS_PER_PAGE = 150;
const VISION_FALLBACK_MAX_PAGES = 6;
const DOCLING_PAGE_BREAK_PLACEHOLDER = '<!-- DOC_PAGE_BREAK -->';

function resolveEmbedBatchSize(): number {
  const raw = process.env.SELLER_DOCUMENTS_EMBED_BATCH;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_EMBED_BATCH) {
    return parsed;
  }
  return DEFAULT_EMBED_BATCH;
}

const TEXT_MIMES = new Set(['text/plain', 'text/markdown']);
const EXT_FOR_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

export interface SellerDocumentIngestInput {
  workspaceId: string;
  companyId: string;
  documentId: string;
}

export interface SellerDocumentTailPagesInput extends SellerDocumentIngestInput {
  startPage: number;
  totalPages?: number;
}

export interface SellerDocumentActivityDeps {
  prisma: PrismaService;
  storage: SellerDocumentsStorage;
  docling: DoclingClient;
  embeddings: EmbeddingsClient;
  /** 可选 S2 自动要点草稿抽取器：文档置 ready 后尽力生成带字节原句证据的 NEEDS_REVIEW 草稿。 */
  claims?: Pick<SellerDocumentClaimsService, 'createAssistedDrafts'>;
  /** 可选模型网关：用于 L2 轻量产品/要点结构化提取与 L3 扫描件多模态视觉兜底。 */
  gateway?: ModelGateway;
  runtimeTelemetry?: RuntimeTelemetry;
  /** 测试可注入的 PNG 压缩函数（生产默认使用 sharp）。 */
  resizeVisionPng?: (pngBytes: Buffer) => Promise<Buffer>;
}

type ClaimedRow = {
  filename?: string | null;
  object_key: string;
  mime: string;
  processing_attempt: number;
  uploaded_by?: string | null;
  docling_tasks?: unknown;
};

/** `pageMap` 中用于存放缺少可信页码归属的正文槽位（输出为 `<!-- doc-page:unknown -->`）。 */
export const UNKNOWN_DOC_PAGE = 0;

type DoclingTasks = Record<string, string>;

const DOCLING_TASK_KEY_RE = /^(?:primary|render|ocr):[a-z0-9-]+$/u;

type ParsedMetaState = {
  chunks: number;
  mode: 'priority_pages' | 'full';
  parsedPages?: number;
  totalPages?: number;
  fullParsePending: boolean;
  tailParsePartial?: boolean;
  aiProductsCount?: number;
  aiClaimsCount?: number;
  visionUsed?: boolean;
  extractionComplete?: boolean;
  extractionPending?: boolean;
  extractedPages?: number[];
  skippedExtractionPages?: number[];
  failedExtractionPages?: number[];
  truncatedProductsCount?: number;
  truncatedCandidatesCount?: number;
  foldedDuplicatesCount?: number;
  coveredClaimPages?: number[];
};

function backoffSeconds(attempt: number): number {
  return Math.min(60 * 2 ** Math.max(attempt - 1, 0), MAX_SELLER_DOCUMENT_RETRY_SECONDS);
}

function readDoclingTasks(value: unknown): DoclingTasks {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const tasks: DoclingTasks = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (DOCLING_TASK_KEY_RE.test(key) && typeof entry === 'string' && entry.length > 0) {
      tasks[key] = entry;
    }
  }
  return tasks;
}

function stripControlChars(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}

/** 为 Docling 构造带合法扩展名的文件名，避免裸 UUID 导致格式识别失败。 */
export function resolveDoclingFilename(
  documentId: string,
  filename: string | null | undefined,
  mime: string,
): string {
  const ext = EXT_FOR_MIME[mime] ?? 'bin';
  const rawBase = filename?.trim().split(/[\\/]/).pop();
  const base = rawBase ? stripControlChars(rawBase).trim() : '';
  if (base && /\.[a-z0-9]{1,8}$/iu.test(base)) return base;
  if (base) return `${base}.${ext}`;
  return `${documentId}.${ext}`;
}

function isTerminalIngestError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { disposition?: unknown }).disposition === 'terminal'
  );
}

function currentActivityContext(): ActivityContext | undefined {
  try {
    return ActivityContext.current();
  } catch {
    // 直接调用（测试/运维脚本）没有 activity 上下文，忽略。
    return undefined;
  }
}

function isSparsePdfText(markdown: string, pageCount: number): boolean {
  const compactLen = markdown.replace(/\s+/g, '').length;
  const pages = Math.max(1, pageCount);
  return compactLen < SPARSE_PDF_MIN_TOTAL_CHARS || compactLen / pages < SPARSE_PDF_MIN_CHARS_PER_PAGE;
}

const DOCLING_IMAGE_PLACEHOLDER_RE = /<!--\s*image\s*-->/gu;

function stripDoclingImagePlaceholders(text: string): string {
  return text.replace(DOCLING_IMAGE_PLACEHOLDER_RE, '').trim();
}

/**
 * 按 Docling 分页占位符拆分每页正文并解码 PDF 私有区字体，返回页码映射。
 * 当多页文档缺少显式分页占位符时，非空正文归入 `UNKNOWN_DOC_PAGE (0)`，绝不凭空归属到第 1 页。
 */
export function splitDoclingPagesToMap(
  rawMarkdown: string,
  startPage: number,
  expectedPageCount?: number,
): Map<number, string> {
  const normalized = normalizePdfPuaAscii(rawMarkdown);
  const map = new Map<number, string>();
  const hasExplicitBreaks = normalized.includes(DOCLING_PAGE_BREAK_PLACEHOLDER);
  if (!hasExplicitBreaks && expectedPageCount !== 1) {
    const stripped = stripDoclingImagePlaceholders(normalized);
    if (stripped.length > 0) {
      map.set(UNKNOWN_DOC_PAGE, stripped);
      return map;
    }
    const emptySlots = Math.max(1, expectedPageCount ?? 1);
    for (let i = 0; i < emptySlots; i += 1) {
      map.set(startPage + i, '');
    }
    return map;
  }
  const parts = normalized.split(DOCLING_PAGE_BREAK_PLACEHOLDER);
  const totalSlots = Math.max(parts.length, expectedPageCount ?? 0);
  for (let i = 0; i < totalSlots; i += 1) {
    const content = stripDoclingImagePlaceholders(parts[i] ?? '');
    map.set(startPage + i, content);
  }
  return map;
}

const INLINE_DOC_SOURCE_LINE_RE =
  /^<!--\s*doc-source:(?:source=)?(text_layer|vision_ocr|ocr_force)(?:\s+image_sha256=([0-9a-f]{64}))?\s*-->\s*\r?\n?/u;

function stripInlineDocSource(text: string): { readonly body: string; readonly inlineMeta?: DocPageMarkerOptions } {
  const m = INLINE_DOC_SOURCE_LINE_RE.exec(text);
  if (!m) return { body: text };
  return {
    body: text.slice(m[0].length),
    inlineMeta: {
      sourceKind: m[1] as ChunkSourceKind,
      ...(m[2] ? { pageImageSha256: m[2] } : {}),
    },
  };
}

export function assembleAnnotatedPageMarkdown(
  pageMap: ReadonlyMap<number, string>,
  pageMetaMap?: ReadonlyMap<number, DocPageMarkerOptions>,
): string {
  const entries = [...pageMap.entries()]
    .filter(([, text]) => text.trim().length > 0)
    .sort((a, b) => a[0] - b[0]);
  return entries
    .map(([pageNo, rawText]) => {
      const { body, inlineMeta } = stripInlineDocSource(rawText.trim());
      const explicitMeta = pageMetaMap?.get(pageNo);
      const mergedMeta: DocPageMarkerOptions | undefined =
        explicitMeta || inlineMeta
          ? {
              ...(inlineMeta ?? {}),
              ...(explicitMeta ?? {}),
            }
          : undefined;
      const marker =
        pageNo >= 1 ? formatDocPageMarker(pageNo, mergedMeta) : formatDocPageUnknownMarker(mergedMeta);
      return `${marker}\n${body.trim()}`;
    })
    .join('\n\n');
}

/**
 * 逐页稀疏检测（同时覆盖纯扫描件与文字+扫描混排 PDF）：
 * 按页合并 Docling JSON 原始文本层 `pageTextChars` 与显式页映射字符数（缺页回退补齐，避免部分统计漏检缺页或全零元数据误判已提取正文）；
 * 两者均无逐页数据时回退到整文档 `isSparsePdfText`。
 */
export function detectSparsePdfPages(args: {
  readonly pageTextChars?: Readonly<Record<number, number>>;
  readonly pageMap: ReadonlyMap<number, string>;
  readonly rawMarkdown: string;
  readonly parsedPages: number;
  readonly startPage?: number;
}): number[] {
  const startPage = args.startPage ?? 1;
  const pageCount = Math.max(1, args.parsedPages);
  const explicitPageMapKeys = [...args.pageMap.keys()].filter((p) => Number.isSafeInteger(p) && p >= 1);
  const statMap = new Map<number, number>();
  if (args.pageTextChars) {
    for (const [k, count] of Object.entries(args.pageTextChars)) {
      const pageNo = Number(k);
      if (Number.isSafeInteger(pageNo) && pageNo >= 1 && typeof count === 'number' && Number.isFinite(count)) {
        statMap.set(pageNo, count);
      }
    }
  }

  if (statMap.size === 0 && explicitPageMapKeys.length === 0) {
    if (!isSparsePdfText(args.rawMarkdown, pageCount)) return [];
    const pages: number[] = [];
    for (let p = startPage; p < startPage + pageCount; p += 1) {
      pages.push(p);
    }
    return pages;
  }

  const candidatePages = new Set<number>();
  for (let p = startPage; p < startPage + pageCount; p += 1) {
    candidatePages.add(p);
  }
  for (const p of statMap.keys()) candidatePages.add(p);
  for (const p of explicitPageMapKeys) candidatePages.add(p);

  return [...candidatePages]
    .sort((a, b) => a - b)
    .filter((pageNo) => {
      const statChars = statMap.get(pageNo);
      const mapText = args.pageMap.get(pageNo);
      const mapChars = mapText !== undefined ? mapText.replace(/\s+/gu, '').length : undefined;
      const effectiveChars =
        statChars !== undefined && mapChars !== undefined
          ? Math.max(statChars, mapChars)
          : (statChars ?? mapChars ?? 0);
      return effectiveChars < SPARSE_PDF_MIN_CHARS_PER_PAGE;
    });
}

/** 将有序页码列表合并为最小闭区间段，避免混排文档重复渲染非稀疏文本页。 */
export function groupContiguousPageRanges(pages: readonly number[]): Array<readonly [number, number]> {
  const sorted = [...new Set(pages.filter((p) => Number.isSafeInteger(p) && p >= 1))].sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const ranges: Array<readonly [number, number]> = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push([start, prev]);
      start = cur;
      prev = cur;
    }
  }
  ranges.push([start, prev]);
  return ranges;
}

export interface InjectVisionMarkdownResult {
  readonly populatedPages: ReadonlySet<number>;
  readonly hasUnattributedText: boolean;
}

const VISION_PAGE_COMMENT_RE =
  /^<!--\s*doc-page:(\d+)(?:\s+source=(text_layer|vision_ocr|ocr_force))?(?:\s+image_sha256=([0-9a-f]{64}))?\s*-->$/u;

export function injectVisionMarkdownIntoPages(
  pageMap: Map<number, string>,
  targetPages: readonly number[],
  visionMarkdown: string,
): InjectVisionMarkdownResult {
  const populatedPages = new Set<number>();
  let hasUnattributedText = false;
  const trimmed = visionMarkdown.trim();
  if (!trimmed || targetPages.length === 0) {
    return { populatedPages, hasUnattributedText };
  }
  const appendPage = (pageNo: number, body: string, meta?: DocPageMarkerOptions) => {
    const cleaned = body.trim();
    if (!cleaned) return;
    const prefix = meta && (meta.sourceKind || meta.pageImageSha256) ? `${formatDocSourceMarker(meta)}\n` : '';
    const existing = pageMap.get(pageNo)?.trim() ?? '';
    if (existing) {
      pageMap.set(pageNo, `${existing}\n\n${prefix}${cleaned}`);
    } else {
      pageMap.set(pageNo, `${prefix}${cleaned}`);
    }
    if (pageNo >= 1) populatedPages.add(pageNo);
    else hasUnattributedText = true;
  };
  if (targetPages.length === 1) {
    const onlyPage = targetPages[0]!;
    const firstLineBreak = trimmed.indexOf('\n');
    const firstLine = (firstLineBreak >= 0 ? trimmed.slice(0, firstLineBreak) : trimmed).trim();
    const commentMatch = VISION_PAGE_COMMENT_RE.exec(firstLine);
    if (commentMatch && Number(commentMatch[1]) === onlyPage) {
      const rest = firstLineBreak >= 0 ? trimmed.slice(firstLineBreak + 1) : '';
      const meta: DocPageMarkerOptions | undefined =
        commentMatch[2] || commentMatch[3]
          ? {
              ...(commentMatch[2] ? { sourceKind: commentMatch[2] as ChunkSourceKind } : {}),
              ...(commentMatch[3] ? { pageImageSha256: commentMatch[3] } : {}),
            }
          : undefined;
      appendPage(onlyPage, rest, meta);
      return { populatedPages, hasUnattributedText };
    }
    appendPage(onlyPage, trimmed);
    return { populatedPages, hasUnattributedText };
  }

  const targetSet = new Set(targetPages);
  // 优先识别显式 `<!-- doc-page:N ... -->` 或单页标题（如 `# Page 6`、`## ISM330DHCX — page 10/167`、`## PDF 第 4 页`），跳过 `## Pages 6, 7` 汇总壳标题
  const lines = trimmed.split('\n');
  const markers: Array<{
    readonly lineIdx: number;
    readonly pageNo: number;
    readonly keepLine: boolean;
    readonly meta?: DocPageMarkerOptions;
  }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    const commentMatch = VISION_PAGE_COMMENT_RE.exec(line);
    if (commentMatch) {
      const pageNo = Number(commentMatch[1]);
      if (targetSet.has(pageNo)) {
        const meta: DocPageMarkerOptions | undefined =
          commentMatch[2] || commentMatch[3]
            ? {
                ...(commentMatch[2] ? { sourceKind: commentMatch[2] as ChunkSourceKind } : {}),
                ...(commentMatch[3] ? { pageImageSha256: commentMatch[3] } : {}),
              }
            : undefined;
        markers.push({ lineIdx: i, pageNo, keepLine: false, ...(meta ? { meta } : {}) });
      }
      continue;
    }
    if (!/^#{1,3}\s+/u.test(line)) continue;
    if (/\bpages\s+\d+\s*,/iu.test(line)) continue;
    const headingPageMatch = /(?:\bpage\s+(\d+)\b|第\s*(\d+)\s*页)/iu.exec(line);
    if (!headingPageMatch) continue;
    const pageNo = Number(headingPageMatch[1] ?? headingPageMatch[2]);
    if (targetSet.has(pageNo)) {
      markers.push({ lineIdx: i, pageNo, keepLine: true });
    }
  }

  if (markers.length > 0) {
    // 首个分页标记前的正文不得丢弃：保留到未知页槽位（过滤掉仅起壳作用的 `## Pages 2, 5` 标题）
    const preamble = lines
      .slice(0, markers[0]!.lineIdx)
      .filter((l) => !/^#{1,3}\s+.*\bpages\s+\d+\s*,/iu.test(l.trim()))
      .join('\n')
      .trim();
    if (preamble) {
      appendPage(UNKNOWN_DOC_PAGE, preamble);
    }
    for (let i = 0; i < markers.length; i += 1) {
      const cur = markers[i]!;
      const startLine = cur.keepLine ? cur.lineIdx : cur.lineIdx + 1;
      const endLine = i + 1 < markers.length ? markers[i + 1]!.lineIdx : lines.length;
      const body = lines.slice(startLine, endLine).join('\n').trim();
      appendPage(cur.pageNo, body, cur.meta);
    }
    return { populatedPages, hasUnattributedText };
  }

  // 多页转写缺少明确分页标记时，不凭空归属到首个目标页，改存未知页槽位
  appendPage(UNKNOWN_DOC_PAGE, trimmed);
  return { populatedPages, hasUnattributedText };
}

function readChunkPageNumber(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const raw = (meta as { pageNumber?: unknown; page_number?: unknown }).pageNumber
    ?? (meta as { pageNumber?: unknown; page_number?: unknown }).page_number;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined;
}

/**
 * 将视觉路径按页码产出的结构化事实建议映射到分块后的实际 `chunk.seq`：
 * 优先落到该页内能精确定位 `quote` 的分块；同页分块均未命中时挂到该页首块交由下游原句复核计入丢弃统计。
 */
export function mapPageSuggestionsToChunks(
  claimsByPage: ReadonlyMap<number, readonly ModelClaimSuggestion[]> | undefined,
  chunks: ReadonlyArray<{ seq: number; text: string; meta?: unknown }>,
): Map<number, ModelClaimSuggestion[]> {
  const out = new Map<number, ModelClaimSuggestion[]>();
  if (!claimsByPage || claimsByPage.size === 0 || chunks.length === 0) return out;
  const chunksByPage = new Map<number, Array<{ seq: number; text: string }>>();
  for (const ch of chunks) {
    const pageNo = readChunkPageNumber(ch.meta);
    if (pageNo === undefined) continue;
    const list = chunksByPage.get(pageNo) ?? [];
    list.push(ch);
    chunksByPage.set(pageNo, list);
  }
  for (const [pageNo, suggestions] of claimsByPage.entries()) {
    const pageChunks = chunksByPage.get(pageNo);
    if (!pageChunks || pageChunks.length === 0) continue;
    for (const suggestion of suggestions) {
      let targetSeq = pageChunks[0]!.seq;
      for (const ch of pageChunks) {
        if (locateQuoteByteRange(ch.text, suggestion.quote)) {
          targetSeq = ch.seq;
          break;
        }
      }
      const list = out.get(targetSeq) ?? [];
      list.push(suggestion);
      out.set(targetSeq, list);
    }
  }
  return out;
}

function summarizePrimaryPageCoverage(
  detectedPages: number | null,
  doclingPageCount: number | undefined,
  usePriorityWindow: boolean,
) {
  const totalPages = detectedPages ?? (usePriorityWindow ? undefined : doclingPageCount);
  const parsedPages = usePriorityWindow
    ? Math.min(PRIORITY_PDF_PAGES, totalPages ?? PRIORITY_PDF_PAGES)
    : totalPages;
  const tailPagesPending =
    usePriorityWindow &&
    (totalPages === undefined
      ? (doclingPageCount ?? PRIORITY_PDF_PAGES) >= PRIORITY_PDF_PAGES
      : totalPages > PRIORITY_PDF_PAGES);
  return { totalPages, parsedPages, tailPagesPending };
}

export function createSellerDocumentActivities(deps: SellerDocumentActivityDeps) {
  const log = new Logger('SellerDocumentActivities');

  async function claim(
    input: SellerDocumentIngestInput,
  ): Promise<
    | { claim: ClaimedRow; leaseToken: string }
    | { outcome: 'not_due' | 'gone' }
    | { outcome: 'queued'; retryAfterSeconds: number }
  > {
    const leaseToken = randomUUID();
    return deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      const rows = await tx.$queryRaw<ClaimedRow[]>(Prisma.sql`
        UPDATE "seller_document"
        SET "status" = 'processing',
            "processing_stage" = 'download',
            "processing_attempt" = "processing_attempt" + 1,
            "lease_token" = ${leaseToken},
            "lease_until" = now() + interval '10 minutes',
            "processing_error_code" = NULL,
            "updated_at" = now()
        WHERE "id" = ${input.documentId}::uuid
          AND "workspace_id" = ${input.workspaceId}::uuid
          AND "company_id" = ${input.companyId}::uuid
          AND "deleted_at" IS NULL
          AND (
            ("status" = 'queued' AND ("retry_at" IS NULL OR "retry_at" <= now()))
            OR ("status" = 'processing' AND ("lease_until" IS NULL OR "lease_until" <= now()))
          )
        RETURNING "filename", "object_key", "mime", "processing_attempt", "uploaded_by",
                  "parsed_meta" -> ${SELLER_DOCUMENT_DOCLING_TASKS_KEY}::text AS "docling_tasks"
      `);
      if (rows.length > 0) return { claim: rows[0], leaseToken };
      const current = await tx.sellerDocument.findFirst({
        where: { id: input.documentId, companyId: input.companyId },
        select: { status: true, deletedAt: true, retryAt: true, leaseUntil: true },
      });
      if (!current || current.deletedAt) return { outcome: 'gone' as const };
      const due = current.status === 'queued'
        ? current.retryAt
        : current.status === 'processing'
          ? current.leaseUntil
          : null;
      if (due) {
        return {
          outcome: 'queued' as const,
          retryAfterSeconds: Math.max(0, Math.ceil((due.getTime() - Date.now()) / 1000)),
        };
      }
      return { outcome: 'not_due' as const };
    });
  }

  async function fail(
    input: SellerDocumentIngestInput,
    leaseToken: string,
    attempt: number,
    code: string,
    options: { terminal?: boolean; immediateRetry?: boolean } = {},
  ): Promise<{ outcome: 'queued' | 'failed_terminal'; retryAfterSeconds?: number }> {
    const terminal = options.terminal === true || attempt >= MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS;
    const nextStatus = terminal ? 'failed_terminal' : 'queued';
    const retryAfterSeconds = terminal
      ? undefined
      : options.immediateRetry
        ? 5
        : backoffSeconds(attempt);
    const retryAt = terminal
      ? null
      : options.immediateRetry
        ? new Date()
        : new Date(Date.now() + (retryAfterSeconds ?? 60) * 1000);
    await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "seller_document"
        SET "status" = ${nextStatus},
            "processing_error_code" = ${code},
            "processing_stage" = NULL,
            "lease_token" = NULL,
            "lease_until" = NULL,
            "retry_at" = ${retryAt},
            "parsed_meta" = CASE
              WHEN ${terminal} AND jsonb_typeof("parsed_meta") = 'object'
                THEN "parsed_meta" - ${SELLER_DOCUMENT_DOCLING_TASKS_KEY}::text
              ELSE "parsed_meta"
            END,
            "updated_at" = now()
        WHERE "id" = ${input.documentId}::uuid
          AND "workspace_id" = ${input.workspaceId}::uuid
          AND "lease_token" = ${leaseToken}
          AND "status" = 'processing'
      `);
    });
    return retryAfterSeconds === undefined
      ? { outcome: nextStatus }
      : { outcome: nextStatus, retryAfterSeconds };
  }

  async function saveDoclingTasks(
    input: SellerDocumentIngestInput,
    leaseToken: string,
    tasks: DoclingTasks,
  ): Promise<void> {
    const existingMeta = Prisma.sql`CASE WHEN jsonb_typeof("parsed_meta") = 'object'
      THEN "parsed_meta" ELSE '{}'::jsonb END`;
    const updateMeta = Object.keys(tasks).length > 0
      ? Prisma.sql`(${existingMeta}) || ${JSON.stringify({ [SELLER_DOCUMENT_DOCLING_TASKS_KEY]: tasks })}::jsonb`
      : Prisma.sql`(${existingMeta}) - ${SELLER_DOCUMENT_DOCLING_TASKS_KEY}::text`;
    const changed = await deps.prisma.withWorkspace(input.workspaceId, (tx) => tx.$executeRaw(Prisma.sql`
      UPDATE "seller_document"
      SET "parsed_meta" = ${updateMeta}
      WHERE "id" = ${input.documentId}::uuid
        AND "workspace_id" = ${input.workspaceId}::uuid
        AND "company_id" = ${input.companyId}::uuid
        AND "lease_token" = ${leaseToken}
        AND "status" = 'processing'
        AND "deleted_at" IS NULL
    `));
    if (changed !== 1) {
      throw new KbIngestError('KB_LEASE_SUPERSEDED', 'superseded', 'parse', 'seller PDF parser lost lease');
    }
  }

  async function recordStage(
    input: SellerDocumentIngestInput,
    leaseToken: string,
    nextStage: string,
  ): Promise<void> {
    await deps.prisma
      .withWorkspace(input.workspaceId, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "seller_document"
          SET "processing_stage" = ${nextStage},
              "lease_until" = now() + interval '10 minutes',
              "updated_at" = now()
          WHERE "id" = ${input.documentId}::uuid
            AND "workspace_id" = ${input.workspaceId}::uuid
            AND "lease_token" = ${leaseToken}
            AND "status" = 'processing'
        `);
      })
      .catch(() => undefined);
  }

  async function updateParsedMeta(
    input: SellerDocumentIngestInput,
    patch: Record<string, unknown>,
  ): Promise<void> {
    await deps.prisma
      .withWorkspace(input.workspaceId, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "seller_document"
          SET "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
              "updated_at" = now()
          WHERE "id" = ${input.documentId}::uuid
            AND "workspace_id" = ${input.workspaceId}::uuid
            AND "status" = 'ready'
        `);
      })
      .catch(() => undefined);
  }

  async function parsePrimaryDocument(
    input: SellerDocumentIngestInput,
    row: ClaimedRow,
    content: Buffer,
    leaseToken: string,
    pulse: (stage: string) => void,
    signal?: AbortSignal,
  ): Promise<
    | {
        ok: true;
        markdown: string;
        parsedPages?: number;
        totalPages?: number;
        tailPagesPending: boolean;
        visionUsed: boolean;
        visionProducts: SellerDocumentAiProduct[];
        visionClaimsByPage: Map<number, ModelClaimSuggestion[]>;
        visionStructuredCompletePages: ReadonlySet<number>;
        visionBatchStats?: SellerDocumentAiBatchStats;
      }
    | { ok: false; code: string; terminal: boolean }
  > {
    if (TEXT_MIMES.has(row.mime)) {
      return {
        ok: true,
        markdown: content.toString('utf8'),
        tailPagesPending: false,
        visionUsed: false,
        visionProducts: [],
        visionClaimsByPage: new Map(),
        visionStructuredCompletePages: new Set(),
      };
    }

    const filename = resolveDoclingFilename(input.documentId, row.filename, row.mime);
    const isPdf = row.mime === 'application/pdf';
    let doclingTasks = readDoclingTasks(row.docling_tasks);
    const localAsync = (taskKey: string): DoclingAsyncOptions => ({
      taskId: doclingTasks[taskKey],
      saveTaskId: async (taskId) => {
        const next = { ...doclingTasks };
        if (taskId) next[taskKey] = taskId;
        else delete next[taskKey];
        await saveDoclingTasks(input, leaseToken, next);
        doclingTasks = next;
      },
    });
    const detectedPages = isPdf ? countPdfPages(content) : null;
    const usePriorityWindow =
      isPdf &&
      ((detectedPages !== null && detectedPages > PRIORITY_PDF_PAGES) ||
        (detectedPages === null && content.byteLength > LARGE_UNKNOWN_PDF_BYTES));
    const primaryTaskKey = usePriorityWindow ? `primary:1-${PRIORITY_PDF_PAGES}` : 'primary:all';

    let rawMarkdown: string;
    let doclingPageCount: number | undefined;
    let pageTextChars: Readonly<Record<number, number>> | undefined;
    try {
      const converted = await deps.docling.convertToMarkdown(
        filename,
        content,
        signal,
        input.workspaceId,
        usePriorityWindow
          ? {
              pageRange: [1, PRIORITY_PDF_PAGES],
              doOcr: false,
              returnPageCount: true,
              mdPageBreakPlaceholder: DOCLING_PAGE_BREAK_PLACEHOLDER,
              allowEmptyMarkdown: true,
              localAsync: localAsync(primaryTaskKey),
            }
          : isPdf
            ? {
                doOcr: false,
                returnPageCount: true,
                mdPageBreakPlaceholder: DOCLING_PAGE_BREAK_PLACEHOLDER,
                allowEmptyMarkdown: true,
                localAsync: localAsync(primaryTaskKey),
              }
            : undefined,
      );
      rawMarkdown = converted.markdown;
      doclingPageCount = converted.pageCount;
      pageTextChars = converted.pageTextChars;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isTerminalIngestError(error)) {
        return { ok: false, code: 'DOCUMENT_INVALID', terminal: true };
      }
      return { ok: false, code: 'DOCUMENT_PARSE_UNAVAILABLE', terminal: false };
    }

    const coverage = summarizePrimaryPageCoverage(
      detectedPages,
      doclingPageCount,
      usePriorityWindow,
    );
    const totalPages = coverage.totalPages;
    let parsedPages = coverage.parsedPages;
    let tailPagesPending = coverage.tailPagesPending;

    const pageMap = isPdf
      ? splitDoclingPagesToMap(rawMarkdown, 1, parsedPages ?? doclingPageCount)
      : new Map<number, string>();
    const pageMetaMap = new Map<number, DocPageMarkerOptions>();
    if (isPdf) {
      for (const [pageNo, pageText] of pageMap.entries()) {
        if (pageText.trim().length > 0) {
          pageMetaMap.set(pageNo, { sourceKind: 'text_layer' });
        }
      }
    }
    let markdown = isPdf ? normalizePdfPuaAscii(rawMarkdown) : rawMarkdown;

    let visionUsed = false;
    let visionProducts: SellerDocumentAiProduct[] = [];
    const visionClaimsByPage = new Map<number, ModelClaimSuggestion[]>();
    const visionStructuredCompletePages = new Set<number>();
    let visionBatchStats: SellerDocumentAiBatchStats | undefined;

    // L3 逐页按需兜底：基于 do_ocr=false 的原始文本层密度精准识别纯扫描件及混排扫描页；
    // 6 页上限只用于识图成本控制；其余未覆及或识图未恢复的稀疏页全部走 CPU force_ocr，绝不静默丢页。
    const allSparsePages = isPdf
      ? detectSparsePdfPages({
          pageTextChars,
          pageMap,
          rawMarkdown: markdown,
          parsedPages: parsedPages ?? doclingPageCount ?? 1,
        })
      : [];

    if (isPdf && allSparsePages.length > 0) {
      pulse('parse_ocr_vision');
      const visionTargetPages = allSparsePages.slice(0, VISION_FALLBACK_MAX_PAGES);
      const visionTargetSet = new Set(visionTargetPages);
      const visionRanges = groupContiguousPageRanges(visionTargetPages);
      const visionRecoveredPages = new Set<number>();

      if (deps.gateway && visionTargetPages.length > 0) {
        const renderedImages: DoclingPageImage[] = [];
        let renderFailedRetryable = false;
        for (const range of visionRanges) {
          const renderTaskKey = `render:${range[0]}-${range[1]}`;
          try {
            const renderResult = await deps.docling.convertToMarkdown(
              filename,
              content,
              signal,
              input.workspaceId,
              {
                pageRange: range,
                doOcr: false,
                includePageImages: true,
                imagesScale: 1.5,
                allowEmptyMarkdown: true,
                localAsync: localAsync(renderTaskKey),
              },
            );
            for (const img of renderResult.pageImages ?? []) {
              if (visionTargetSet.has(img.pageNo) && renderedImages.length < VISION_FALLBACK_MAX_PAGES) {
                renderedImages.push(img);
              }
            }
          } catch (renderError) {
            if (signal?.aborted) throw renderError;
            if (renderError instanceof KbIngestError && renderError.disposition === 'retryable') {
              renderFailedRetryable = true;
            }
            log.warn(
              `seller document page image render skipped (${input.documentId}, range=${range[0]}-${range[1]})`,
            );
          }
        }

        if (renderedImages.length > 0) {
          const vision = await analyzeSellerDocumentVisionPages({
            gateway: deps.gateway,
            workspaceId: input.workspaceId,
            documentId: input.documentId,
            filename,
            pageImages: renderedImages,
            resizePng: deps.resizeVisionPng,
            signal,
          });
          if (vision.visionUsed) {
            visionUsed = true;
            visionProducts = vision.products;
            visionBatchStats = vision.batchStats;
            if (vision.fullyStructuredPages) {
              for (const pageNo of vision.fullyStructuredPages) {
                visionStructuredCompletePages.add(pageNo);
              }
            }
            for (const [pageNo, list] of vision.modelSuggestionsByChunk.entries()) {
              if (list.length > 0) {
                visionClaimsByPage.set(pageNo, [...list]);
              }
            }
            // 严禁把模型自述产品摘要当成独立原文落入分块，避免循环自证
            const extraMd = vision.transcribedMarkdown?.trim() ?? '';
            if (extraMd) {
              const targetPageNos = renderedImages.map((img) => img.pageNo);
              const injected = injectVisionMarkdownIntoPages(pageMap, targetPageNos, extraMd);
              if (injected.populatedPages.size > 0) {
                for (const pageNo of injected.populatedPages) {
                  visionRecoveredPages.add(pageNo);
                  const prov = vision.pageProvenance?.get(pageNo);
                  pageMetaMap.set(pageNo, {
                    sourceKind: 'vision_ocr',
                    ...(prov?.pageImageSha256 ? { pageImageSha256: prov.pageImageSha256 } : {}),
                  });
                }
              } else if (injected.hasUnattributedText) {
                for (const pageNo of targetPageNos) {
                  visionRecoveredPages.add(pageNo);
                }
                pageMetaMap.set(UNKNOWN_DOC_PAGE, { sourceKind: 'vision_ocr' });
              }
            }
          }
        } else if (
          renderFailedRetryable &&
          deps.docling.backendMode === 'local' &&
          !assembleAnnotatedPageMarkdown(pageMap)
        ) {
          return { ok: false, code: 'DOCUMENT_PARSE_UNAVAILABLE', terminal: false };
        }
      }

      const ocrFallbackPages = allSparsePages.filter((p) => !visionRecoveredPages.has(p));
      if (ocrFallbackPages.length > 0) {
        const ocrFallbackSet = new Set(ocrFallbackPages);
        const failedOcrPages = new Set<number>();
        for (const range of groupContiguousPageRanges(ocrFallbackPages)) {
          const ocrTaskKey = `ocr:${range[0]}-${range[1]}`;
          try {
            const ocrResult = await deps.docling.convertToMarkdown(
              filename,
              content,
              signal,
              input.workspaceId,
              {
                pageRange: range,
                forceOcr: true,
                mdPageBreakPlaceholder: DOCLING_PAGE_BREAK_PLACEHOLDER,
                allowEmptyMarkdown: true,
                localAsync: localAsync(ocrTaskKey),
              },
            );
            const ocrMd = normalizePdfPuaAscii(ocrResult.markdown);
            const ocrMap = splitDoclingPagesToMap(ocrMd, range[0], range[1] - range[0] + 1);
            for (const [pageNo, pageText] of ocrMap.entries()) {
              if (pageNo === UNKNOWN_DOC_PAGE) {
                if (pageText.trim()) {
                  const existing = pageMap.get(UNKNOWN_DOC_PAGE)?.trim() ?? '';
                  pageMap.set(
                    UNKNOWN_DOC_PAGE,
                    existing ? `${existing}\n\n${pageText.trim()}` : pageText.trim(),
                  );
                }
                continue;
              }
              if (!ocrFallbackSet.has(pageNo)) continue;
              const existing = pageMap.get(pageNo) ?? '';
              if (pageText.replace(/\s+/gu, '').length > existing.replace(/\s+/gu, '').length) {
                pageMap.set(pageNo, pageText);
                pageMetaMap.set(pageNo, { sourceKind: 'ocr_force' });
              }
            }
          } catch (ocrError) {
            if (signal?.aborted) throw ocrError;
            const retryable = ocrError instanceof KbIngestError && ocrError.disposition === 'retryable';
            const hasRecoveredText = assembleAnnotatedPageMarkdown(pageMap).length > 0;
            if (deps.docling.backendMode === 'local' && (doclingTasks[ocrTaskKey] || (!hasRecoveredText && retryable))) {
              return { ok: false, code: 'DOCUMENT_PARSE_UNAVAILABLE', terminal: false };
            }
            for (let p = range[0]; p <= range[1]; p += 1) {
              if (ocrFallbackSet.has(p)) failedOcrPages.add(p);
            }
            log.warn(`seller document force_ocr fallback skipped (${input.documentId}, range=${range[0]}-${range[1]})`);
          }
        }
        // 未恢复的尾部稀疏页必须如实缩减 parsedPages 并标记待续，严禁静默丢页却报完成
        if (failedOcrPages.size > 0) {
          const earliestFailed = Math.min(...failedOcrPages);
          if (earliestFailed > 1) {
            const coveredUntil = earliestFailed - 1;
            parsedPages = parsedPages !== undefined ? Math.min(parsedPages, coveredUntil) : coveredUntil;
            tailPagesPending = true;
            for (const existingPage of [...pageMap.keys()]) {
              if (existingPage >= earliestFailed) pageMap.delete(existingPage);
            }
          }
        }
      }
    }

    if (isPdf) {
      const assembled = assembleAnnotatedPageMarkdown(pageMap, pageMetaMap);
      markdown = assembled;
    }

    return {
      ok: true,
      markdown,
      ...(parsedPages !== undefined ? { parsedPages } : {}),
      ...(totalPages !== undefined ? { totalPages } : {}),
      tailPagesPending,
      visionUsed,
      visionProducts,
      visionClaimsByPage,
      visionStructuredCompletePages,
      ...(visionBatchStats ? { visionBatchStats } : {}),
    };
  }

  async function embedChunks(
    chunks: ReturnType<typeof chunkMarkdown>,
    workspaceId: string,
    onBatch: (stage: string) => void,
    signal?: AbortSignal,
  ): Promise<{ ok: true; vectors: number[][] } | { ok: false; code: string; terminal: boolean }> {
    const batchSize = resolveEmbedBatchSize();
    const vectors: number[][] = [];
    for (let index = 0; index < chunks.length; index += batchSize) {
      signal?.throwIfAborted();
      onBatch(`embed:${index / batchSize}`);
      const batch = chunks.slice(index, index + batchSize);
      try {
        const embedded = await deps.embeddings.embed(
          batch.map((chunk) => chunk.text),
          signal,
          workspaceId,
        );
        if (embedded.length !== batch.length) {
          throw new Error('embedding batch length mismatch');
        }
        vectors.push(...embedded);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (isTerminalIngestError(error)) {
          return { ok: false, code: 'DOCUMENT_EMBEDDING_CONFIGURATION_INVALID', terminal: true };
        }
        return { ok: false, code: 'DOCUMENT_EMBEDDING_UNAVAILABLE', terminal: false };
      }
    }
    return { ok: true, vectors };
  }

  async function runPostPublishEnrichment(args: {
    input: SellerDocumentIngestInput;
    uploadedBy?: string | null;
    filename: string;
    chunks: ReadonlyArray<{ seq: number; text: string; meta?: unknown }>;
    chunkSeqs?: readonly number[];
    visionProducts?: readonly SellerDocumentAiProduct[];
    visionClaimsByPage?: ReadonlyMap<number, readonly ModelClaimSuggestion[]>;
    visionStructuredCompletePages?: ReadonlySet<number>;
    visionBatchStats?: SellerDocumentAiBatchStats;
    existingClaimsCount?: number;
    correlationSuffix?: string;
    pulse: (stage: string) => void;
    signal?: AbortSignal;
  }): Promise<{
    aiProductsCount: number;
    aiClaimsCount: number;
    extractionComplete: boolean;
    extractedPages: number[];
    skippedExtractionPages: number[];
    failedExtractionPages: number[];
    truncatedProductsCount: number;
    truncatedCandidatesCount: number;
    foldedDuplicatesCount: number;
    coveredClaimPages: number[];
  }> {
    let aiClaimsCount = 0;
    let truncatedCandidatesCount = 0;
    let foldedDuplicatesCount = 0;
    let coveredClaimPages: number[] = [];
    const allProducts: SellerDocumentAiProduct[] = [...(args.visionProducts ?? [])];
    const modelSuggestionsByChunk = mapPageSuggestionsToChunks(args.visionClaimsByPage, args.chunks);
    // 仅跳过视觉二段已完整结构化（零失败/零截断）的页，绝不因某页已有 1 条建议就跳过整页文本抽取
    const visionFullyStructuredPages = args.visionStructuredCompletePages ?? new Set<number>();

    const extractedPageSet = new Set<number>(args.visionBatchStats?.coveredPages ?? []);
    const skippedPageSet = new Set<number>(args.visionBatchStats?.skippedPages ?? []);
    const failedPageSet = new Set<number>(args.visionBatchStats?.failedPages ?? []);
    let truncatedProductsCount = args.visionBatchStats?.truncatedProductsCount ?? 0;
    let extractionComplete = args.visionBatchStats ? args.visionBatchStats.extractionComplete : true;

    // L2 文本分批并发 AI 抽取：仅跳过视觉已完整结构化的页，混排文字页及视觉未完整结构化页照常分析；
    // 缺失账户或瞬态失败优雅降级，绝不影响文档 ready 状态，但必须如实记录未覆盖页。
    const textChunksToAnalyze =
      visionFullyStructuredPages.size > 0
        ? args.chunks.filter((ch) => {
            const pageNo = readChunkPageNumber(ch.meta);
            return pageNo === undefined || !visionFullyStructuredPages.has(pageNo);
          })
        : args.chunks;
    if (deps.gateway && textChunksToAnalyze.length > 0) {
      args.pulse('ai_analyze');
      const analyzed = await analyzeSellerDocumentTextChunks({
        gateway: deps.gateway,
        runtimeTelemetry: deps.runtimeTelemetry,
        workspaceId: args.input.workspaceId,
        documentId: args.input.documentId,
        filename: args.filename,
        chunks: textChunksToAnalyze,
        correlationSuffix: args.correlationSuffix,
        signal: args.signal,
      });
      if (analyzed.batchStats) {
        for (const p of analyzed.batchStats.coveredPages) {
          extractedPageSet.add(p);
          skippedPageSet.delete(p);
          failedPageSet.delete(p);
        }
        for (const p of analyzed.batchStats.skippedPages) skippedPageSet.add(p);
        for (const p of analyzed.batchStats.failedPages) failedPageSet.add(p);
        truncatedProductsCount += analyzed.batchStats.truncatedProductsCount;
        if (!analyzed.batchStats.extractionComplete) extractionComplete = false;
      } else if (analyzed.skipped) {
        extractionComplete = false;
        for (const ch of textChunksToAnalyze) {
          const p = readChunkPageNumber(ch.meta);
          if (p !== undefined) skippedPageSet.add(p);
        }
      }
      if (!analyzed.skipped) {
        allProducts.push(...analyzed.products);
        for (const [seq, list] of analyzed.modelSuggestionsByChunk.entries()) {
          const existing = modelSuggestionsByChunk.get(seq) ?? [];
          modelSuggestionsByChunk.set(seq, [...existing, ...list]);
        }
      }
    } else if (!deps.gateway && textChunksToAnalyze.length > 0) {
      extractionComplete = false;
      for (const ch of textChunksToAnalyze) {
        const p = readChunkPageNumber(ch.meta);
        if (p !== undefined && !extractedPageSet.has(p)) skippedPageSet.add(p);
      }
    }

    // 单遍构建分块索引：确定性过滤跨型号错绑/合并列错位/前缀幻觉，并将已核验产品参数转为带出处的待审建议（遵守 #1292，不直接写正式 offering）。
    const { groundedProducts, suggestionsByChunk: productSuggestionsByChunk } =
      groundDocumentProductsWithSuggestions(allProducts, args.chunks, 12);
    const aiProductsCount = new Set(groundedProducts.map(({ name }) => name)).size;
    for (const [seq, list] of productSuggestionsByChunk.entries()) {
      const existing = modelSuggestionsByChunk.get(seq) ?? [];
      modelSuggestionsByChunk.set(seq, [...existing, ...list]);
    }

    // S2 确定性 + 模型原句字节核验要点草稿（严格 NEEDS_REVIEW，零幻觉，受单文档总量上限保护）：
    const alreadyCreated = Math.max(0, args.existingClaimsCount ?? 0);
    const candidateBudget = Math.min(
      AUTO_ASSISTED_MAX_CANDIDATES,
      Math.max(0, AUTO_ASSISTED_MAX_TOTAL_CANDIDATES_PER_DOC - alreadyCreated),
    );
    if (deps.claims && candidateBudget > 0) {
      args.pulse('extract_claims');
      try {
        const res = await deps.claims.createAssistedDrafts(
          {
            workspaceId: args.input.workspaceId,
            userId: args.uploadedBy?.trim() || args.input.workspaceId,
            roles: [],
            scopes: [],
          },
          args.input.companyId,
          args.input.documentId,
          {
            ...(args.chunkSeqs?.length ? { chunkSeqs: args.chunkSeqs } : {}),
            maxChunks: AUTO_ASSISTED_MAX_CHUNKS,
            maxCandidates: candidateBudget,
            ...(modelSuggestionsByChunk.size > 0 ? { modelSuggestionsByChunk } : {}),
          },
        );
        aiClaimsCount = Array.isArray(res?.drafts) ? res.drafts.length : 0;
        if (typeof res?.truncatedCandidatesCount === 'number') {
          truncatedCandidatesCount = res.truncatedCandidatesCount;
        }
        if (typeof res?.foldedDuplicatesCount === 'number') {
          foldedDuplicatesCount = res.foldedDuplicatesCount;
        }
        if (Array.isArray(res?.coveredPages)) {
          coveredClaimPages = res.coveredPages;
        }
      } catch (extractError) {
        log.warn(
          `seller document assisted claim extraction skipped (${args.input.documentId}): ${
            extractError instanceof Error ? extractError.message : String(extractError)
          }`,
        );
      }
    }

    for (const p of failedPageSet) extractedPageSet.delete(p);
    for (const p of skippedPageSet) extractedPageSet.delete(p);
    const skippedExtractionPages = [...skippedPageSet].sort((a, b) => a - b);
    const failedExtractionPages = [...failedPageSet].sort((a, b) => a - b);
    if (skippedExtractionPages.length > 0 || failedExtractionPages.length > 0) {
      extractionComplete = false;
    }

    return {
      aiProductsCount,
      aiClaimsCount,
      extractionComplete,
      extractedPages: [...extractedPageSet].sort((a, b) => a - b),
      skippedExtractionPages,
      failedExtractionPages,
      truncatedProductsCount,
      truncatedCandidatesCount,
      foldedDuplicatesCount,
      coveredClaimPages,
    };
  }

  return {
    ...createSellerDocumentPendingCleanupActivities({
      prisma: deps.prisma,
      storage: deps.storage,
    }),
    /** 单文档解析（首阶段）：大页数 PDF 优先解析前 15 页快速变 ready，随后由工作流自动补全尾页。 */
    async processSellerDocument(
      input: SellerDocumentIngestInput,
    ): Promise<{
      documentId: string;
      outcome: 'ready' | 'queued' | 'failed_terminal' | 'not_due' | 'gone';
      retryAfterSeconds?: number;
      tailPagesPending?: boolean;
      nextStartPage?: number;
      totalPages?: number;
    }> {
      const activity = currentActivityContext();
      const signal = activity?.cancellationSignal;
      let stage = 'claim';
      const pulse = (nextStage: string) => {
        stage = nextStage;
        activity?.heartbeat({ documentId: input.documentId, stage });
      };
      pulse('claim');
      const heartbeatTimer = activity
        ? setInterval(() => activity.heartbeat({ documentId: input.documentId, stage }), HEARTBEAT_INTERVAL_MS)
        : undefined;
      heartbeatTimer?.unref();

      let leaseToken: string | undefined;
      let attempt = 0;
      try {
        const claimed = await claim(input);
        if ('outcome' in claimed) {
          return { documentId: input.documentId, ...claimed };
        }
        const row = claimed.claim;
        leaseToken = claimed.leaseToken;
        attempt = row.processing_attempt;

        pulse('download');
        signal?.throwIfAborted();
        let content: Buffer;
        try {
          content = await deps.storage.getBufferBounded(row.object_key, MAX_DOCUMENT_BYTES);
        } catch {
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_DOWNLOAD_UNAVAILABLE');
          return { documentId: input.documentId, ...failed };
        }

        pulse('parse');
        await recordStage(input, leaseToken, 'parse');
        signal?.throwIfAborted();
        const parsed = await parsePrimaryDocument(input, row, content, leaseToken, pulse, signal);
        if (!parsed.ok) {
          const failed = await fail(input, leaseToken, attempt, parsed.code, {
            terminal: parsed.terminal,
          });
          return { documentId: input.documentId, ...failed };
        }
        if (!parsed.markdown.trim()) {
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_NO_CONTENT', {
            terminal: true,
          });
          return { documentId: input.documentId, ...failed };
        }

        pulse('chunk');
        const chunks = chunkMarkdown(parsed.markdown).slice(0, MAX_CHUNKS);
        if (chunks.length === 0) {
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_NO_CONTENT', {
            terminal: true,
          });
          return { documentId: input.documentId, ...failed };
        }

        pulse('embed');
        await recordStage(input, leaseToken, 'embed');
        const embedded = await embedChunks(chunks, input.workspaceId, pulse, signal);
        if (!embedded.ok) {
          const failed = await fail(input, leaseToken, attempt, embedded.code, {
            terminal: embedded.terminal,
          });
          return { documentId: input.documentId, ...failed };
        }

        pulse('persist');
        await recordStage(input, leaseToken, 'persist');
        signal?.throwIfAborted();
        const parsedMeta: ParsedMetaState = {
          chunks: chunks.length,
          mode: parsed.tailPagesPending ? 'priority_pages' : 'full',
          ...(parsed.parsedPages !== undefined ? { parsedPages: parsed.parsedPages } : {}),
          ...(parsed.totalPages !== undefined ? { totalPages: parsed.totalPages } : {}),
          fullParsePending: parsed.tailPagesPending,
          visionUsed: parsed.visionUsed,
        };
        const published = await deps.prisma.withWorkspace(
          input.workspaceId,
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ parse_revision: number }>>(Prisma.sql`
              UPDATE "seller_document"
              SET "status" = 'ready',
                  "chunk_count" = ${chunks.length},
                  "parsed_meta" = ${JSON.stringify(parsedMeta)}::jsonb,
                  "parse_revision" = COALESCE("parse_revision", 0) + 1,
                  "processing_stage" = NULL,
                  "processing_error_code" = NULL,
                  "lease_token" = NULL,
                  "lease_until" = NULL,
                  "retry_at" = NULL,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "lease_token" = ${leaseToken}
                AND "status" = 'processing'
              RETURNING "parse_revision"
            `);
            if (rows.length !== 1) return null;
            await tx.sellerDocumentChunk.deleteMany({ where: { documentId: input.documentId } });
            for (const [index, chunk] of chunks.entries()) {
              const vector = `[${embedded.vectors[index].join(',')}]`;
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${chunk.seq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   ${deps.embeddings.model}, ${deps.embeddings.version}, ${vector}::vector)
              `);
            }
            return rows[0].parse_revision;
          },
          { maxWait: 10_000, timeout: 15_000 },
        );
        if (published === null) {
          log.warn(`seller document finalize lost lease (${input.documentId})`);
          return { documentId: input.documentId, outcome: 'not_due' };
        }

        const filename = resolveDoclingFilename(input.documentId, row.filename, row.mime);
        const enriched = await runPostPublishEnrichment({
          input,
          uploadedBy: row.uploaded_by,
          filename,
          chunks,
          visionProducts: parsed.visionProducts,
          visionClaimsByPage: parsed.visionClaimsByPage,
          visionStructuredCompletePages: parsed.visionStructuredCompletePages,
          visionBatchStats: parsed.visionBatchStats,
          correlationSuffix: `rev${published}`,
          pulse,
          signal,
        });
        const overallExtractionComplete = !parsed.tailPagesPending && enriched.extractionComplete;
        await updateParsedMeta(input, {
          ...(enriched.aiProductsCount > 0 ? { aiProductsCount: enriched.aiProductsCount } : {}),
          ...(enriched.aiClaimsCount > 0 ? { aiClaimsCount: enriched.aiClaimsCount } : {}),
          extractionComplete: overallExtractionComplete,
          extractionPending: !overallExtractionComplete,
          extractedPages: enriched.extractedPages,
          ...(enriched.skippedExtractionPages.length > 0
            ? { skippedExtractionPages: enriched.skippedExtractionPages }
            : {}),
          ...(enriched.failedExtractionPages.length > 0
            ? { failedExtractionPages: enriched.failedExtractionPages }
            : {}),
          ...(enriched.truncatedProductsCount > 0
            ? { truncatedProductsCount: enriched.truncatedProductsCount }
            : {}),
          ...(enriched.truncatedCandidatesCount > 0
            ? { truncatedCandidatesCount: enriched.truncatedCandidatesCount }
            : {}),
          ...(enriched.foldedDuplicatesCount > 0
            ? { foldedDuplicatesCount: enriched.foldedDuplicatesCount }
            : {}),
          ...(enriched.coveredClaimPages.length > 0 ? { coveredClaimPages: enriched.coveredClaimPages } : {}),
        });

        return {
          documentId: input.documentId,
          outcome: 'ready',
          ...(parsed.tailPagesPending
            ? {
                tailPagesPending: true,
                nextStartPage: (parsed.parsedPages ?? PRIORITY_PDF_PAGES) + 1,
                ...(parsed.totalPages !== undefined ? { totalPages: parsed.totalPages } : {}),
              }
            : {}),
        };
      } catch (error) {
        if (leaseToken) {
          await fail(input, leaseToken, attempt, signal?.aborted ? 'DOCUMENT_INGEST_CANCELLED' : 'DOCUMENT_INGEST_FAILED', {
            immediateRetry: signal?.aborted === true,
          }).catch(() => undefined);
        }
        throw error;
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },

    /** 阶段二（后台尾页补全）：按 15 页安全批次解析剩余页并追加分块与 AI 抽取，失败不回退已就绪的前 15 页。 */
    async processSellerDocumentTailPages(
      input: SellerDocumentTailPagesInput,
    ): Promise<{ documentId: string; appendedChunks: number; parsedPages: number; partial: boolean }> {
      const activity = currentActivityContext();
      const signal = activity?.cancellationSignal;
      let stage = 'tail_load';
      const pulse = (nextStage: string) => {
        stage = nextStage;
        activity?.heartbeat({ documentId: input.documentId, stage });
      };
      const heartbeatTimer = activity
        ? setInterval(() => activity.heartbeat({ documentId: input.documentId, stage }), HEARTBEAT_INTERVAL_MS)
        : undefined;
      heartbeatTimer?.unref();

      try {
        const doc = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
          tx.sellerDocument.findFirst({
            where: {
              id: input.documentId,
              companyId: input.companyId,
              deletedAt: null,
              status: 'ready',
            },
            select: {
              filename: true,
              objectKey: true,
              mime: true,
              uploadedBy: true,
              chunkCount: true,
              parsedMeta: true,
            },
          }),
        );
        if (!doc || doc.mime !== 'application/pdf') {
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: input.startPage - 1, partial: false };
        }

        const existingChunks = doc.chunkCount ?? 0;
        const remainingChunkBudget = Math.max(0, MAX_CHUNKS - existingChunks);
        if (remainingChunkBudget === 0) {
          await updateParsedMeta(input, { mode: 'full', fullParsePending: false });
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: input.startPage - 1, partial: false };
        }

        pulse('tail_download');
        signal?.throwIfAborted();
        const content = await deps.storage.getBufferBounded(doc.objectKey, MAX_DOCUMENT_BYTES);
        const filename = resolveDoclingFilename(input.documentId, doc.filename, doc.mime);
        const targetEndPage = Math.min(input.totalPages ?? MAX_PDF_PAGES, MAX_PDF_PAGES);
        const batches = computePdfPageBatches(input.startPage, targetEndPage, TAIL_PDF_PAGE_BATCH);

        const tailMarkdownParts: string[] = [];
        let lastParsedPage = input.startPage - 1;
        let partial = false;

        for (const [batchStart, batchEnd] of batches) {
          signal?.throwIfAborted();
          pulse(`tail_parse:${batchStart}-${batchEnd}`);
          try {
            const converted = await deps.docling.convertToMarkdown(
              filename,
              content,
              signal,
              input.workspaceId,
              {
                pageRange: [batchStart, batchEnd],
                doOcr: false,
                returnPageCount: true,
                mdPageBreakPlaceholder: DOCLING_PAGE_BREAK_PLACEHOLDER,
                allowEmptyMarkdown: true,
              },
            );
            const batchPageMap = splitDoclingPagesToMap(
              converted.markdown,
              batchStart,
              converted.pageCount ?? batchEnd - batchStart + 1,
            );
            const batchPageMetaMap = new Map<number, DocPageMarkerOptions>();
            for (const [pageNo, pageText] of batchPageMap.entries()) {
              if (pageText.trim().length > 0) {
                batchPageMetaMap.set(pageNo, { sourceKind: 'text_layer' });
              }
            }
            const batchSparsePages = detectSparsePdfPages({
              pageTextChars: converted.pageTextChars,
              pageMap: batchPageMap,
              rawMarkdown: normalizePdfPuaAscii(converted.markdown),
              parsedPages: converted.pageCount ?? batchEnd - batchStart + 1,
              startPage: batchStart,
            });
            const batchFailedOcrPages = new Set<number>();
            if (batchSparsePages.length > 0) {
              const batchSparseSet = new Set(batchSparsePages);
              for (const range of groupContiguousPageRanges(batchSparsePages)) {
                try {
                  const ocrBatch = await deps.docling.convertToMarkdown(
                    filename,
                    content,
                    signal,
                    input.workspaceId,
                    {
                      pageRange: range,
                      forceOcr: true,
                      mdPageBreakPlaceholder: DOCLING_PAGE_BREAK_PLACEHOLDER,
                      allowEmptyMarkdown: true,
                    },
                  );
                  const ocrMap = splitDoclingPagesToMap(
                    ocrBatch.markdown,
                    range[0],
                    range[1] - range[0] + 1,
                  );
                  for (const [pageNo, pageText] of ocrMap.entries()) {
                    if (pageNo === UNKNOWN_DOC_PAGE) {
                      if (pageText.trim()) {
                        const existing = batchPageMap.get(UNKNOWN_DOC_PAGE)?.trim() ?? '';
                        batchPageMap.set(
                          UNKNOWN_DOC_PAGE,
                          existing ? `${existing}\n\n${pageText.trim()}` : pageText.trim(),
                        );
                        batchPageMetaMap.set(UNKNOWN_DOC_PAGE, { sourceKind: 'ocr_force' });
                      }
                      continue;
                    }
                    if (!batchSparseSet.has(pageNo)) continue;
                    const existing = batchPageMap.get(pageNo) ?? '';
                    if (pageText.replace(/\s+/gu, '').length > existing.replace(/\s+/gu, '').length) {
                      batchPageMap.set(pageNo, pageText);
                      batchPageMetaMap.set(pageNo, { sourceKind: 'ocr_force' });
                    }
                  }
                } catch (tailOcrErr) {
                  if (signal?.aborted) throw tailOcrErr;
                  for (let p = range[0]; p <= range[1]; p += 1) {
                    if (batchSparseSet.has(p)) batchFailedOcrPages.add(p);
                  }
                  log.warn(
                    `seller document tail force_ocr fallback skipped (${input.documentId}, range=${range[0]}-${range[1]})`,
                  );
                }
              }
            }
            const annotatedBatch = assembleAnnotatedPageMarkdown(batchPageMap, batchPageMetaMap);
            if (annotatedBatch) {
              tailMarkdownParts.push(annotatedBatch);
            }
            const returnedCount = converted.pageCount;
            if (returnedCount !== undefined && returnedCount === 0) {
              break;
            }
            if (batchFailedOcrPages.size > 0) {
              partial = true;
              const earliestFailed = Math.min(...batchFailedOcrPages);
              if (earliestFailed > batchStart) {
                lastParsedPage = Math.max(lastParsedPage, earliestFailed - 1);
              }
            } else {
              lastParsedPage =
                returnedCount !== undefined
                  ? Math.min(batchEnd, batchStart + returnedCount - 1)
                  : batchEnd;
            }
            if (input.totalPages === undefined && returnedCount !== undefined && returnedCount < batchEnd - batchStart + 1) {
              break;
            }
          } catch (batchErr) {
            if (signal?.aborted) throw batchErr;
            log.warn(
              `seller document tail batch ${batchStart}-${batchEnd} degraded (${input.documentId}): ${
                batchErr instanceof Error ? batchErr.message : String(batchErr)
              }`,
            );
            partial = true;
            break;
          }
        }

        const combinedTailMd = tailMarkdownParts.join('\n\n');
        const rawTailChunks = combinedTailMd ? chunkMarkdown(combinedTailMd).slice(0, remainingChunkBudget) : [];

        if (rawTailChunks.length === 0) {
          await updateParsedMeta(input, {
            mode: 'full',
            parsedPages: lastParsedPage,
            ...(input.totalPages !== undefined ? { totalPages: input.totalPages } : { totalPages: lastParsedPage }),
            fullParsePending: false,
            ...(partial ? { tailParsePartial: true } : {}),
          });
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: lastParsedPage, partial };
        }

        pulse('tail_embed');
        const embedded = await embedChunks(rawTailChunks, input.workspaceId, pulse, signal);
        if (!embedded.ok) {
          await updateParsedMeta(input, {
            mode: 'full',
            parsedPages: lastParsedPage,
            fullParsePending: false,
            tailParsePartial: true,
          });
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: lastParsedPage, partial: true };
        }

        pulse('tail_persist');
        const appendedSeqs: number[] = [];
        const persistedTail = await deps.prisma.withWorkspace(
          input.workspaceId,
          async (tx) => {
            const agg = await tx.sellerDocumentChunk.aggregate({
              where: { documentId: input.documentId },
              _max: { seq: true },
              _count: { _all: true },
            });
            const baseSeq = (agg._max.seq ?? -1) + 1;
            const totalChunks = (agg._count._all ?? 0) + rawTailChunks.length;
            const prevMeta =
              doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
                ? (doc.parsedMeta as Record<string, unknown>)
                : {};
            const nextMeta: Record<string, unknown> = {
              ...prevMeta,
              chunks: totalChunks,
              mode: 'full',
              parsedPages: lastParsedPage,
              totalPages: input.totalPages ?? lastParsedPage,
              fullParsePending: false,
              ...(partial ? { tailParsePartial: true } : {}),
            };
            for (const [index, chunk] of rawTailChunks.entries()) {
              const nextSeq = baseSeq + index;
              appendedSeqs.push(nextSeq);
              const vector = `[${embedded.vectors[index].join(',')}]`;
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${nextSeq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   ${deps.embeddings.model}, ${deps.embeddings.version}, ${vector}::vector)
              `);
            }
            const rows = await tx.$queryRaw<Array<{ parse_revision: number }>>(Prisma.sql`
              UPDATE "seller_document"
              SET "chunk_count" = ${totalChunks},
                  "parsed_meta" = ${JSON.stringify(nextMeta)}::jsonb,
                  "parse_revision" = COALESCE("parse_revision", 0) + 1,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready'
              RETURNING "parse_revision"
            `);
            return { parseRevision: rows[0]?.parse_revision ?? 1, baseSeq };
          },
          { maxWait: 10_000, timeout: 15_000 },
        );

        const tailChunksWithSeq = rawTailChunks.map((chunk, idx) => ({
          seq: persistedTail.baseSeq + idx,
          text: chunk.text,
          meta: chunk.meta,
        }));
        const prevMetaBeforeTail =
          doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
            ? (doc.parsedMeta as Record<string, unknown>)
            : {};
        const prevClaimsBeforeTail =
          typeof prevMetaBeforeTail.aiClaimsCount === 'number' ? prevMetaBeforeTail.aiClaimsCount : 0;
        const enriched = await runPostPublishEnrichment({
          input,
          uploadedBy: doc.uploadedBy,
          filename,
          chunks: tailChunksWithSeq,
          chunkSeqs: appendedSeqs,
          existingClaimsCount: prevClaimsBeforeTail,
          correlationSuffix: `tail-rev${persistedTail.parseRevision}`,
          pulse,
          signal,
        });
        const prevMeta =
          doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
            ? (doc.parsedMeta as Record<string, unknown>)
            : {};
        const prevProducts = typeof prevMeta.aiProductsCount === 'number' ? prevMeta.aiProductsCount : 0;
        const prevClaims = typeof prevMeta.aiClaimsCount === 'number' ? prevMeta.aiClaimsCount : 0;
        const readNumArray = (v: unknown): number[] =>
          Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x)) : [];
        const mergedExtractedPages = [
          ...new Set([...readNumArray(prevMeta.extractedPages), ...enriched.extractedPages]),
        ].sort((a, b) => a - b);
        const mergedSkippedPages = [
          ...new Set([...readNumArray(prevMeta.skippedExtractionPages), ...enriched.skippedExtractionPages]),
        ].sort((a, b) => a - b);
        const mergedFailedPages = [
          ...new Set([...readNumArray(prevMeta.failedExtractionPages), ...enriched.failedExtractionPages]),
        ].sort((a, b) => a - b);
        const mergedCoveredClaimPages = [
          ...new Set([...readNumArray(prevMeta.coveredClaimPages), ...enriched.coveredClaimPages]),
        ].sort((a, b) => a - b);
        const prevTruncProducts = typeof prevMeta.truncatedProductsCount === 'number' ? prevMeta.truncatedProductsCount : 0;
        const prevTruncCands = typeof prevMeta.truncatedCandidatesCount === 'number' ? prevMeta.truncatedCandidatesCount : 0;
        const prevFolded = typeof prevMeta.foldedDuplicatesCount === 'number' ? prevMeta.foldedDuplicatesCount : 0;
        const extractionComplete =
          !partial &&
          enriched.extractionComplete &&
          mergedSkippedPages.length === 0 &&
          mergedFailedPages.length === 0;
        await updateParsedMeta(input, {
          aiProductsCount: prevProducts + enriched.aiProductsCount,
          aiClaimsCount: prevClaims + enriched.aiClaimsCount,
          extractionComplete,
          extractionPending: !extractionComplete,
          extractedPages: mergedExtractedPages,
          skippedExtractionPages: mergedSkippedPages,
          failedExtractionPages: mergedFailedPages,
          truncatedProductsCount: prevTruncProducts + enriched.truncatedProductsCount,
          truncatedCandidatesCount: prevTruncCands + enriched.truncatedCandidatesCount,
          foldedDuplicatesCount: prevFolded + enriched.foldedDuplicatesCount,
          coveredClaimPages: mergedCoveredClaimPages,
        });

        return {
          documentId: input.documentId,
          appendedChunks: rawTailChunks.length,
          parsedPages: lastParsedPage,
          partial,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        log.warn(
          `seller document tail pages failed softly (${input.documentId}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        await updateParsedMeta(input, {
          mode: 'full',
          fullParsePending: false,
          tailParsePartial: true,
        });
        return { documentId: input.documentId, appendedChunks: 0, parsedPages: input.startPage - 1, partial: true };
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },

    /**
     * 工作流重试循环耗尽后仍处于 queued 的文档收口为 failed_terminal，
     * 避免文档永久停在“排队中”转圈（保留原 processing_error_code 供前端展示与一键重试）。
     */
    async finalizeExhaustedSellerDocument(
      input: SellerDocumentIngestInput,
    ): Promise<{ finalized: boolean }> {
      const updated = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
        tx.$executeRaw(Prisma.sql`
          UPDATE "seller_document"
          SET "status" = 'failed_terminal',
              "processing_stage" = NULL,
              "lease_token" = NULL,
              "lease_until" = NULL,
              "retry_at" = NULL,
              "processing_error_code" = COALESCE("processing_error_code", 'DOCUMENT_INGEST_RETRIES_EXHAUSTED'),
              "updated_at" = now()
          WHERE "id" = ${input.documentId}::uuid
            AND "workspace_id" = ${input.workspaceId}::uuid
            AND "company_id" = ${input.companyId}::uuid
            AND "status" = 'queued'
            AND "deleted_at" IS NULL
        `),
      );
      return { finalized: Number(updated) > 0 };
    },
  };
}
