import { Context as ActivityContext } from '@temporalio/activity';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, rmSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import { chunkMarkdown, formatDocPageMarker } from '../common/chunker';
import type { CatalogOutput, CatalogPage } from '../common/catalog-page';
import { getTask } from '../ai-tasks/task-registry';
import {
  isTransientPageFailureReason,
  withDocument,
  newMetrics,
  pdfPages,
  readPages,
  InvalidDocument,
  type Metrics,
} from '../common/document-reader';
import { readOffice } from '../common/office-reader';
import {
  buildCatalogPageCacheChunk,
  buildCatalogPagePreview,
  buildCatalogSegmentArtifacts,
  mergeCatalogMeta,
  readCatalogPageCache,
  readStageCatalogData,
  reconcileIncrementalCatalogDrafts,
  type CatalogDraftSpec,
  type CatalogMetaSummary,
  type CatalogPageCacheEntry,
  type CatalogPagePreview,
} from './catalog-drafts';
import type { EmbeddingsClient } from '../infra-clients/embeddings.client';
import type { SellerDocumentsStorage } from './seller-documents.storage';
import {
  resolveSellerDocumentPageImagesMaxTotalBytes,
  SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES,
  sellerDocumentPageImageKey,
} from './seller-documents.service';
import {
  MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS,
  MAX_SELLER_DOCUMENT_RETRY_SECONDS,
  LEGACY_PARSER_TASKS_KEY,
  MAX_PDF_PAGES_PER_RUN,
} from './seller-document-ingest-policy';
import { createSellerDocumentPendingCleanupActivities } from './seller-document-pending-cleanup.activities';
import {
  formatRetiredDraftNotice,
  retireSupersededModelDraftsInTransaction,
  type RetireSupersededScope,
  type SellerDocumentClaimsService,
} from './seller-document-claims.service';
import {
  archivedSellerDocumentChunkOriginalSeq,
  archivedSellerDocumentChunkParseRevision,
  isArchivedSellerDocumentChunk,
} from '../claim/document-claim-basis';
import { groundSourcePageProducts, type ModelClaimSuggestion } from './seller-document-claim-extractor';
import { analyzeSellerDocumentTextChunks, type SellerDocumentAiProduct } from './seller-document-ai-analyzer';
// The first segment publishes immediately. Subsequent activities append bounded segments.
const MAX_DOCUMENT_BYTES = 200 * 1024 * 1024;
const DEFAULT_EMBED_BATCH = 8;
const MAX_EMBED_BATCH = 32;
const HEARTBEAT_INTERVAL_MS = 5_000;
const WORKER_DOC_CACHE_TTL_MS = 60 * 60_000;
const SPARSE_TEXT_LAYER_CHARS = 40;
export const PRIORITY_PDF_PAGES = 15;
export const DEFAULT_TRANSIENT_RECOVERY_DELAY_SECONDS = 600;
/** 读取过程中逐页落盘的页缓存检查点哨兵序号（不占用 0..N-1 有效分块，不进检索，提交成功后清除）。 */
export const CATALOG_PAGE_CACHE_CHECKPOINT_SEQ = -1_000_000;

export function resolveTransientRecoveryDelaySeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SELLER_DOCUMENT_TRANSIENT_RECOVERY_DELAY_SECONDS?.trim();
  if (!raw) return DEFAULT_TRANSIENT_RECOVERY_DELAY_SECONDS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 3600
    ? parsed
    : DEFAULT_TRANSIENT_RECOVERY_DELAY_SECONDS;
}

interface WorkerCachedDoc {
  dir: string;
  file: string;
  timer: ReturnType<typeof setTimeout>;
}

const workerDocCache = new Map<string, WorkerCachedDoc>();
let workerDocCacheExitHookBound = false;

function ensureWorkerDocCacheExitHook(): void {
  if (workerDocCacheExitHookBound) return;
  workerDocCacheExitHookBound = true;
  process.once('exit', () => {
    for (const entry of workerDocCache.values()) {
      clearTimeout(entry.timer);
      try {
        rmSync(entry.dir, { recursive: true, force: true });
      } catch {
        // ignore best-effort cleanup on process exit
      }
    }
    workerDocCache.clear();
  });
}

function workerDocCacheKey(workspaceId: string, documentId: string, objectKey: string, runKey: string): string {
  return createHash('sha256').update(`${workspaceId}:${documentId}:${objectKey}:${runKey}`).digest('hex');
}

async function releaseWorkerCachedDocument(cacheKey: string): Promise<void> {
  const entry = workerDocCache.get(cacheKey);
  if (!entry) return;
  workerDocCache.delete(cacheKey);
  clearTimeout(entry.timer);
  await rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function acquireWorkerCachedDocument(args: {
  cacheKey: string;
  storage: Pick<SellerDocumentsStorage, 'getObjectStream'>;
  objectKey: string;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<{ file: string; downloaded: boolean }> {
  ensureWorkerDocCacheExitHook();
  const existing = workerDocCache.get(args.cacheKey);
  if (existing) {
    try {
      const st = await stat(existing.file);
      if (st.size > 0) {
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => {
          void releaseWorkerCachedDocument(args.cacheKey);
        }, WORKER_DOC_CACHE_TTL_MS);
        existing.timer.unref();
        return { file: existing.file, downloaded: false };
      }
    } catch {
      await releaseWorkerCachedDocument(args.cacheKey);
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'seller-doc-shared-'));
  const file = join(dir, 'source');
  try {
    const { stream } = await args.storage.getObjectStream(args.objectKey);
    let size = 0;
    await pipeline(
      stream,
      async function* (source) {
        for await (const part of source) {
          size += part.length;
          if (size > args.maxBytes) throw new InvalidDocument('DOCUMENT_TOO_LARGE');
          yield part;
        }
      },
      createWriteStream(file, { mode: 0o600 }),
      { signal: args.signal },
    );
    if (!size) throw new InvalidDocument('DOCUMENT_EMPTY');
    const timer = setTimeout(() => {
      void releaseWorkerCachedDocument(args.cacheKey);
    }, WORKER_DOC_CACHE_TTL_MS);
    timer.unref();
    workerDocCache.set(args.cacheKey, { dir, file, timer });
    return { file, downloaded: true };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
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
  resumePage?: number;
  isAutoRecovery?: boolean;
}
export interface SellerDocumentTailPagesInput extends SellerDocumentIngestInput {
  startPage: number;
  totalPages?: number;
}
export interface SellerDocumentRecoveryInput extends SellerDocumentIngestInput {
  delaySeconds?: number;
  expectedRunId?: string;
  expectedParseRevision?: number;
  preclaimedLeaseToken?: string;
}
export interface SellerDocumentActivityDeps {
  prisma: PrismaService;
  storage: SellerDocumentsStorage;
  embeddings: EmbeddingsClient;
  /** 可选 S2 自动要点草稿抽取器：文档置 ready 后尽力生成带字节原句证据的 NEEDS_REVIEW 草稿。 */
  claims?: Pick<SellerDocumentClaimsService, 'createAssistedDrafts'> &
    Partial<Pick<SellerDocumentClaimsService, 'createCatalogDrafts'>>;
  /** 可选模型网关：用于 L2 轻量产品/要点结构化提取与 L3 扫描件多模态视觉兜底。 */
  gateway?: ModelGateway;
  runtimeTelemetry?: RuntimeTelemetry;
}
type ClaimedRow = {
  filename?: string | null;
  object_key: string;
  mime: string;
  processing_attempt: number;
  uploaded_by?: string | null;
};
type ParsedMetaState = {
  started?: number;
  segmentRunId?: string;
  draftFailure?: boolean;
  completedPages?: number;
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
  catalog?: CatalogMetaSummary;
};

function summarizeModelStats(metrics: Metrics) {
  const byModel: Record<
    string,
    {
      calls: number;
      ok: number;
      errors: number;
      inputTokens: number;
      outputTokens: number;
      costMicrousd: number;
      totalMs: number;
    }
  > = {};
  for (const a of metrics.attempts) {
    const entry = (byModel[a.model] ??= {
      calls: 0,
      ok: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicrousd: 0,
      totalMs: 0,
    });
    entry.calls += 1;
    if (a.reason === 'ok') entry.ok += 1;
    else entry.errors += 1;
    entry.inputTokens += a.usage?.inputTokens ?? 0;
    entry.outputTokens += a.usage?.outputTokens ?? 0;
    entry.costMicrousd += a.costMicrousd ?? 0;
    entry.totalMs += a.ms;
  }
  const out: Record<string, Record<string, number>> = {};
  for (const [model, s] of Object.entries(byModel)) {
    out[model] = {
      calls: s.calls,
      ok: s.ok,
      errors: s.errors,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      costMicrousd: s.costMicrousd,
      avgMs: s.calls > 0 ? Math.round(s.totalMs / s.calls) : 0,
    };
  }
  return out;
}

function compactMetricsForMeta(metrics: Metrics) {
  const { attempts: _attempts, ...rest } = metrics;
  const modelStats = summarizeModelStats(metrics);
  return {
    ...rest,
    ...(Object.keys(modelStats).length > 0 ? { modelStats } : {}),
  };
}

function mergePreviousMetrics(metrics: Metrics, previous: Record<string, unknown>) {
  for (const k of [
    'modelCalls',
    'fallbackCalls',
    'costMicrousd',
    'unknownCosts',
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
  ] as const) {
    if (typeof previous[k] === 'number') metrics[k] = previous[k];
  }
  for (const k of [
    'visionPages',
    'cachedVisionPages',
    'failedPages',
    'skippedVisionPages',
    'reviewPages',
    'splitRetryPages',
    'splitRetrySucceededPages',
    'manualSpotCheckPages',
  ] as const) {
    if (Array.isArray(previous[k])) metrics[k] = previous[k].filter(Number.isSafeInteger);
  }
  if (previous.pageFailures && typeof previous.pageFailures === 'object' && !Array.isArray(previous.pageFailures)) {
    for (const [pageKey, reason] of Object.entries(previous.pageFailures as Record<string, unknown>)) {
      const p = Number(pageKey);
      if (Number.isSafeInteger(p) && typeof reason === 'string') metrics.pageFailures[p] = reason;
    }
  }
  if (previous.timings && typeof previous.timings === 'object' && !Array.isArray(previous.timings)) {
    const prevT = previous.timings as Record<string, unknown>;
    for (const k of [
      'renderMs',
      'renderWallMs',
      'visionQueueWaitMs',
      'visionCallMs',
      'visionWallMs',
      'mergeMs',
      'draftWriteMs',
      'embedMs',
      'persistMs',
      'peakVisionConcurrency',
    ] as const) {
      if (typeof prevT[k] === 'number' && Number.isFinite(prevT[k])) metrics.timings[k] = prevT[k];
    }
  }
}
function backoffSeconds(attempt: number): number {
  return Math.min(60 * 2 ** Math.max(attempt - 1, 0), MAX_SELLER_DOCUMENT_RETRY_SECONDS);
}
function stripControlChars(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}
export function resolveDocumentFilename(documentId: string, filename: string | null | undefined, mime: string): string {
  const ext = EXT_FOR_MIME[mime] ?? 'bin';
  const rawBase = filename?.trim().split(/[\\/]/).pop();
  const base = rawBase ? stripControlChars(rawBase).trim() : '';
  if (base && /\.[a-z0-9]{1,8}$/iu.test(base)) return base;
  if (base) return `${base}.${ext}`;
  return `${documentId}.${ext}`;
}
function isTerminalIngestError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { disposition?: unknown }).disposition === 'terminal';
}
function currentActivityContext(): ActivityContext | undefined {
  try {
    return ActivityContext.current();
  } catch {
    // 直接调用（测试/运维脚本）没有 activity 上下文，忽略。
    return undefined;
  }
}
function readChunkPageNumber(meta: unknown): number | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const raw =
    (meta as { pageNumber?: unknown; page_number?: unknown }).pageNumber ??
    (meta as { pageNumber?: unknown; page_number?: unknown }).page_number;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined;
}
export function createSellerDocumentActivities(deps: SellerDocumentActivityDeps) {
  const log = new Logger('SellerDocumentActivities');
  async function claim(
    input: SellerDocumentIngestInput,
  ): Promise<
    | { claim: ClaimedRow; leaseToken: string }
    | { outcome: 'not_due' | 'gone' }
    | { outcome: 'ready'; tailPagesPending: boolean; nextStartPage?: number }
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
          AND "processing_stage" IS DISTINCT FROM 'promoting_storage'
          AND (
            ("status" = 'queued' AND ("retry_at" IS NULL OR "retry_at" <= now()))
            OR ("status" = 'processing' AND ("lease_until" IS NULL OR "lease_until" <= now()))
          )
        RETURNING "filename", "object_key", "mime", "processing_attempt", "uploaded_by"
      `);
      if (rows.length > 0) return { claim: rows[0], leaseToken };
      const current = await tx.sellerDocument.findFirst({
        where: { id: input.documentId, companyId: input.companyId },
        select: { status: true, deletedAt: true, retryAt: true, leaseUntil: true, parsedMeta: true },
      });
      if (!current || current.deletedAt) return { outcome: 'gone' as const };
      const run = currentActivityContext()?.info.workflowExecution?.runId;
      const meta = current.parsedMeta as Record<string, unknown> | null;
      if (current.status === 'ready' && run && meta?.segmentRunId === run) {
        if (meta.draftFailure === true && meta.extractionPending === true) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE seller_document SET parsed_meta = parsed_meta || '{"tailParsePartial":true,"extractionPending":false}'::jsonb
            WHERE id = ${input.documentId}::uuid AND workspace_id = ${input.workspaceId}::uuid
              AND status = 'ready' AND parsed_meta->>'segmentRunId' = ${run}
          `);
        }
        const next = meta.nextUnprocessedPage;
        return {
          outcome: 'ready' as const,
          tailPagesPending: typeof next === 'number',
          ...(typeof next === 'number' ? { nextStartPage: next } : {}),
        };
      }
      const due =
        current.status === 'queued' ? current.retryAt : current.status === 'processing' ? current.leaseUntil : null;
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
    const retryAfterSeconds = terminal ? undefined : options.immediateRetry ? 5 : backoffSeconds(attempt);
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
                THEN "parsed_meta" - ${LEGACY_PARSER_TASKS_KEY}::text
              ELSE "parsed_meta"
            END,
            "updated_at" = now()
        WHERE "id" = ${input.documentId}::uuid
          AND "workspace_id" = ${input.workspaceId}::uuid
          AND "lease_token" = ${leaseToken}
          AND "status" = 'processing'
      `);
    });
    return retryAfterSeconds === undefined ? { outcome: nextStatus } : { outcome: nextStatus, retryAfterSeconds };
  }
  async function recordStage(input: SellerDocumentIngestInput, leaseToken: string, nextStage: string): Promise<void> {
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
  async function updateParsedMeta(input: SellerDocumentIngestInput, patch: Record<string, unknown>): Promise<void> {
    await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      await tx.$executeRaw(Prisma.sql`
          UPDATE "seller_document"
          SET "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
              "updated_at" = now()
          WHERE "id" = ${input.documentId}::uuid
            AND "workspace_id" = ${input.workspaceId}::uuid
            AND "status" = 'ready'
        `);
    });
  }
  async function loadDocumentPageCache(
    workspaceId: string,
    documentId: string,
    promptVersion: string,
  ): Promise<Map<string, CatalogPageCacheEntry>> {
    const existingChunks = await deps.prisma.withWorkspace(workspaceId, (tx) =>
      tx.sellerDocumentChunk.findMany({
        where: {
          workspaceId,
          documentId,
          OR: [{ seq: { gte: 0 } }, { seq: CATALOG_PAGE_CACHE_CHECKPOINT_SEQ }],
        },
        select: { meta: true },
      }),
    );
    return readCatalogPageCache(existingChunks, promptVersion);
  }
  async function isDocumentAlive(workspaceId: string, documentId: string): Promise<boolean> {
    const row = await deps.prisma.withWorkspace(workspaceId, (tx) =>
      tx.sellerDocument.findFirst({
        where: { id: documentId, workspaceId, deletedAt: null },
        select: { id: true },
      }),
    );
    return row !== null;
  }
  async function upsertDocumentPageCacheCheckpoint(
    workspaceId: string,
    documentId: string,
    promptVersion: string,
    entriesBySha: ReadonlyMap<string, CatalogPageCacheEntry>,
  ): Promise<boolean> {
    const chunk = buildCatalogPageCacheChunk({
      pages: [],
      preservedEntries: entriesBySha,
      promptVersion,
      seq: CATALOG_PAGE_CACHE_CHECKPOINT_SEQ,
    });
    if (!chunk) return true;
    return deps.prisma.withWorkspace(workspaceId, async (tx) => {
      const alive = await tx.sellerDocument.findFirst({
        where: { id: documentId, workspaceId, deletedAt: null },
        select: { id: true },
      });
      if (!alive) return false;
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "seller_document_chunk"
          ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
        VALUES
          (${randomUUID()}::uuid, ${workspaceId}::uuid, ${documentId}::uuid,
           ${CATALOG_PAGE_CACHE_CHECKPOINT_SEQ}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
           NULL, NULL, NULL)
        ON CONFLICT ("document_id", "seq")
        DO UPDATE SET "text" = EXCLUDED."text", "meta" = EXCLUDED."meta"
      `);
      return true;
    });
  }
  const MAX_ARCHIVED_CHUNKS_PER_DOC = 500;
  /**
   * 重解析替换分块时，只保留被当前 APPROVED 事实引用的分块为存档，且移入独立负数 seq 空间（-1, -2, ...），
   * 原版本号与原 seq 记录在 meta（archivedParseRevision / archivedOriginalSeq），清掉向量不进检索；
   * 其余旧分块（含已撤回事实不再引用的旧存档）一律删除，新分块始终从 0 开始连续编号，chunk_count 只算有效分块。
   */
  async function archiveAndPruneDocumentChunks(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    documentId: string,
    fallbackPrevRevision: number,
  ): Promise<{ archivedCount: number }> {
    const approvedRefs = await tx.claimDocumentEvidence.findMany({
      where: {
        workspaceId,
        documentId,
        claim: { status: 'APPROVED' },
      },
      select: { chunkSeq: true, parseRevision: true },
      orderBy: [{ parseRevision: 'asc' }, { chunkSeq: 'asc' }],
    });
    const neededPairs = new Map<string, { parseRevision: number; chunkSeq: number }>();
    for (const ref of approvedRefs) {
      if (neededPairs.size >= MAX_ARCHIVED_CHUNKS_PER_DOC) break;
      const key = `${ref.parseRevision}:${ref.chunkSeq}`;
      if (!neededPairs.has(key)) {
        neededPairs.set(key, { parseRevision: ref.parseRevision, chunkSeq: ref.chunkSeq });
      }
    }
    if (neededPairs.size === 0) {
      await tx.sellerDocumentChunk.deleteMany({ where: { workspaceId, documentId } });
      return { archivedCount: 0 };
    }

    const existingRows = await tx.sellerDocumentChunk.findMany({
      where: { workspaceId, documentId },
      select: { id: true, seq: true, meta: true },
      orderBy: { seq: 'asc' },
    });

    const keepIds = new Set<string>();
    const satisfiedKeys = new Set<string>();
    let minNegSeq = 0;

    // 1) 保留仍被 APPROVED 事实引用的既有负数存档块（原样不动，不占用 0..N-1 编号）
    for (const row of existingRows) {
      if (row.seq === CATALOG_PAGE_CACHE_CHECKPOINT_SEQ) continue;
      if (row.seq < 0 && isArchivedSellerDocumentChunk(row.meta)) {
        if (row.seq < minNegSeq) minNegSeq = row.seq;
        const rev = archivedSellerDocumentChunkParseRevision(row.meta);
        const origSeq = archivedSellerDocumentChunkOriginalSeq(row.meta);
        if (rev !== null && origSeq !== null) {
          const key = `${rev}:${origSeq}`;
          if (neededPairs.has(key) && !satisfiedKeys.has(key)) {
            keepIds.add(row.id);
            satisfiedKeys.add(key);
          }
        }
      }
    }

    // 2) 将本次正被替换的当前有效分块中、被 APPROVED 事实引用的行转入负数 seq 存档
    const toArchive: Array<{ id: string; origSeq: number; refRev: number; targetSeq: number }> = [];
    for (const row of existingRows) {
      if (row.seq < 0) continue;
      let matchedRev: number | null = null;
      const preferredKey = `${fallbackPrevRevision}:${row.seq}`;
      if (neededPairs.has(preferredKey) && !satisfiedKeys.has(preferredKey)) {
        matchedRev = fallbackPrevRevision;
      } else {
        for (const [key, pair] of neededPairs.entries()) {
          if (pair.chunkSeq === row.seq && !satisfiedKeys.has(key)) {
            matchedRev = pair.parseRevision;
            break;
          }
        }
      }
      if (matchedRev !== null) {
        const key = `${matchedRev}:${row.seq}`;
        satisfiedKeys.add(key);
        keepIds.add(row.id);
        minNegSeq -= 1;
        toArchive.push({ id: row.id, origSeq: row.seq, refRev: matchedRev, targetSeq: minNegSeq });
      }
    }

    // 3) 先删掉所有无需保留的旧分块与失效存档，再把需保留的当前分块迁到负数 seq，确保 0..N-1 完全空闲
    const keepIdList = [...keepIds];
    if (keepIdList.length > 0) {
      await tx.sellerDocumentChunk.deleteMany({
        where: { workspaceId, documentId, id: { notIn: keepIdList } },
      });
    } else {
      await tx.sellerDocumentChunk.deleteMany({ where: { workspaceId, documentId } });
    }

    for (const item of toArchive) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "seller_document_chunk"
        SET "seq" = ${item.targetSeq},
            "embedding" = NULL,
            "embed_model" = NULL,
            "embed_version" = NULL,
            "meta" = COALESCE("meta", '{}'::jsonb) || jsonb_build_object(
              'archived', true,
              'archivedParseRevision', ${item.refRev}::int,
              'archivedOriginalSeq', ${item.origSeq}::int
            )
        WHERE "workspace_id" = ${workspaceId}::uuid
          AND "document_id" = ${documentId}::uuid
          AND "id" = ${item.id}::uuid
      `);
    }

    return { archivedCount: keepIdList.length };
  }
  async function parseSegment(
    input: SellerDocumentIngestInput,
    key: string,
    mime: string,
    start: number,
    metrics: Metrics,
    signal?: AbortSignal,
    lease?: string,
    pageCache?: ReadonlyMap<string, CatalogOutput>,
    extra?: {
      runKey?: string;
      promptVersion?: string;
      priorCacheEntries?: ReadonlyMap<string, CatalogPageCacheEntry>;
      priorPagePreviews?: readonly CatalogPagePreview[];
      priorStoredPageImages?: readonly number[];
      priorStoredPageImageBytes?: number;
      priorPageImagesTruncated?: boolean;
      onlyPages?: readonly number[];
      keepLocalFileIfTailPending?: boolean;
    },
  ): Promise<{
    markdown: string;
    catalog?: CatalogPage[];
    parsedPages: number;
    totalPages: number;
    tailPagesPending: boolean;
    pagePreviews: CatalogPagePreview[];
    storedPageImages: number[];
    storedPageImageBytes: number;
    pageImagesTruncated: boolean;
    downloadedFromStorage: boolean;
  }> {
    if (TEXT_MIMES.has(mime)) {
      const content = await deps.storage.getBufferBounded(key, 10 * 1024 * 1024);
      return {
        markdown: content.toString('utf8'),
        parsedPages: 1,
        totalPages: 1,
        tailPagesPending: false,
        pagePreviews: [],
        storedPageImages: [],
        storedPageImageBytes: 0,
        pageImagesTruncated: false,
        downloadedFromStorage: true,
      };
    }
    const profile = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
      tx.companyProfile.findFirst({
        where: { id: input.companyId, workspaceId: input.workspaceId },
        select: { name: true },
      }),
    );
    const options = { ...input, metrics, signal, gateway: deps.gateway, names: profile ? [profile.name] : [] };
    if (mime !== 'application/pdf') {
      const { stream } = await deps.storage.getObjectStream(key);
      return withDocument(
        stream,
        50 * 1024 * 1024,
        async (file) => {
          const office = await readOffice(file, mime, options);
          return {
            ...office,
            parsedPages: office.totalPages,
            tailPagesPending: false,
            pagePreviews: [],
            storedPageImages: [],
            storedPageImageBytes: 0,
            pageImagesTruncated: false,
            downloadedFromStorage: true,
          };
        },
        signal,
      );
    }

    const runKey = extra?.runKey || randomUUID();
    const cacheKey = workerDocCacheKey(input.workspaceId, input.documentId, key, runKey);
    const acquired = await acquireWorkerCachedDocument({
      cacheKey,
      storage: deps.storage,
      objectKey: key,
      maxBytes: MAX_DOCUMENT_BYTES,
      signal,
    });

    const maxPageImagesTotalBytes = resolveSellerDocumentPageImagesMaxTotalBytes();
    const storedPageImageSet = new Set<number>(extra?.priorStoredPageImages ?? []);
    let storedPageImageBytes = extra?.priorStoredPageImageBytes ?? 0;
    let pageImagesTruncated = extra?.priorPageImagesTruncated ?? false;
    const pagePreviewMap = new Map<number, CatalogPagePreview>();
    const completedPageSet = new Set<number>();
    for (const prev of extra?.priorPagePreviews ?? []) {
      pagePreviewMap.set(prev.page, prev);
      if (prev.status === 'done') completedPageSet.add(prev.page);
    }

    let keepFile = false;
    try {
      const totalPages = await pdfPages(acquired.file, signal);
      const parsedPages = extra?.onlyPages?.length
        ? Math.min(totalPages, Math.max(...extra.onlyPages))
        : Math.min(totalPages, start + PRIORITY_PDF_PAGES - 1);
      const catalog: CatalogPage[] = [];
      const rangeStart = extra?.onlyPages?.length ? Math.min(...extra.onlyPages) : start;
      const rangeEnd = extra?.onlyPages?.length ? Math.max(...extra.onlyPages) : parsedPages;

      const promptVersion = extra?.promptVersion ?? getTask('seller_document.analyze')?.promptVersion ?? 'prompt-v4';
      const liveCacheEntries = new Map<string, CatalogPageCacheEntry>(extra?.priorCacheEntries ?? []);
      let docDeletedMidRead = false;
      let progressChain = Promise.resolve();

      const persistPageImage = async (info: { page: number; sha256: string; bytes: Buffer }): Promise<void> => {
        if (docDeletedMidRead) return;
        if (typeof deps.storage.putCanonicalObject !== 'function') return;
        if (storedPageImageSet.has(info.page)) return;
        if (pageImagesTruncated || storedPageImageBytes >= maxPageImagesTotalBytes) {
          pageImagesTruncated = true;
          return;
        }
        const aliveBefore = await isDocumentAlive(input.workspaceId, input.documentId).catch(() => false);
        if (!aliveBefore) {
          docDeletedMidRead = true;
          return;
        }
        let uploadBytes = info.bytes;
        if (uploadBytes.byteLength > SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES) {
          try {
            uploadBytes = await sharp(info.bytes, { limitInputPixels: 40_000_000 })
              .jpeg({ quality: 72 })
              .toBuffer();
          } catch {
            return;
          }
          if (uploadBytes.byteLength > SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES) return;
        }
        if (storedPageImageBytes + uploadBytes.byteLength > maxPageImagesTotalBytes) {
          pageImagesTruncated = true;
          return;
        }
        const imgKey = sellerDocumentPageImageKey(input.workspaceId, input.companyId, input.documentId, info.page);
        await deps.storage.putCanonicalObject(imgKey, uploadBytes, 'image/jpeg');
        const aliveAfter = await isDocumentAlive(input.workspaceId, input.documentId).catch(() => false);
        if (!aliveAfter) {
          docDeletedMidRead = true;
          await deps.storage.delete(imgKey).catch(() => undefined);
          return;
        }
        storedPageImageSet.add(info.page);
        storedPageImageBytes += uploadBytes.byteLength;
      };

      const markdown = await readPages(acquired.file, rangeStart, rangeEnd, {
        ...options,
        catalog,
        ...(extra?.onlyPages?.length ? { onlyPages: extra.onlyPages } : {}),
        ...(pageCache && pageCache.size > 0 ? { pageCache } : {}),
        onPageRendered: persistPageImage,
        progress: (pageNo, outcome) => {
          progressChain = progressChain
            .then(async () => {
              if (docDeletedMidRead) return;
              if (outcome?.ok && outcome.catalogPage) {
                completedPageSet.add(pageNo);
                pagePreviewMap.set(
                  pageNo,
                  buildCatalogPagePreview(outcome.catalogPage, { hasImage: storedPageImageSet.has(pageNo) }),
                );
                const cp = outcome.catalogPage;
                if (cp.sha256 && /^[0-9a-f]{64}$/u.test(cp.sha256) && cp.topic?.trim() && !liveCacheEntries.has(cp.sha256)) {
                  const { page: pno, sha256: psha, layer: _l, ...output } = cp;
                  liveCacheEntries.set(psha, { page: pno, sha256: psha, output });
                  const stillAlive = await upsertDocumentPageCacheCheckpoint(
                    input.workspaceId,
                    input.documentId,
                    promptVersion,
                    liveCacheEntries,
                  ).catch(() => true);
                  if (!stillAlive) {
                    docDeletedMidRead = true;
                    return;
                  }
                }
              } else if (outcome?.ok) {
                completedPageSet.add(pageNo);
              } else if (outcome && !outcome.ok) {
                completedPageSet.delete(pageNo);
                pagePreviewMap.set(pageNo, {
                  page: pageNo,
                  topic: `第 ${pageNo} 页读取未完成`,
                  hasTextLayer: true,
                  productsCount: 0,
                  factsCount: 0,
                  sampleModels: [],
                  sampleFacts: [],
                  ...(storedPageImageSet.has(pageNo) ? { hasImage: true } : {}),
                  status: 'failed',
                  failureReason: outcome.failureReason ?? metrics.pageFailures[pageNo] ?? 'read_failed',
                });
              }
              const completed = completedPageSet.size;
              const sortedPreviews = [...pagePreviewMap.values()].sort((a, b) => a.page - b.page);
              const sortedStoredImages = [...storedPageImageSet].sort((a, b) => a - b);
              const progressPatch = {
                totalPages,
                completedPages: completed,
                failedPages: [...new Set(metrics.failedPages)].sort((a, b) => a - b),
                pageFailures: metrics.pageFailures,
                pagePreviews: sortedPreviews,
                storedPageImages: sortedStoredImages,
                storedPageImageBytes,
                pageImagesTruncated,
                fullParsePending: true,
              };
              if (!lease) {
                const updatedCount = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
                  tx.$executeRaw(Prisma.sql`
                    UPDATE seller_document SET
                      lease_until = now() + interval '10 minutes',
                      parsed_meta = COALESCE(parsed_meta, '{}'::jsonb) || ${JSON.stringify(progressPatch)}::jsonb,
                      updated_at = now()
                    WHERE id = ${input.documentId}::uuid AND workspace_id = ${input.workspaceId}::uuid
                      AND company_id = ${input.companyId}::uuid AND status = 'ready' AND deleted_at IS NULL
                  `),
                );
                if (Number(updatedCount) === 0) docDeletedMidRead = true;
                return;
              }
              const updatedCount = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
                tx.$executeRaw(Prisma.sql`
                  UPDATE seller_document SET
                    parsed_meta = COALESCE(parsed_meta, '{}'::jsonb) || ${JSON.stringify({
                      ...progressPatch,
                      ...compactMetricsForMeta(metrics),
                    })}::jsonb,
                    updated_at = now()
                  WHERE id = ${input.documentId}::uuid AND workspace_id = ${input.workspaceId}::uuid
                    AND lease_token = ${lease} AND status = 'processing' AND deleted_at IS NULL
                `),
              );
              if (Number(updatedCount) === 0) docDeletedMidRead = true;
            })
            .catch(() => undefined);
          return progressChain;
        },
      });
      await progressChain;
      const tailPagesPending = extra?.onlyPages?.length ? false : parsedPages < totalPages;
      keepFile = Boolean(extra?.keepLocalFileIfTailPending && tailPagesPending);
      return {
        markdown,
        catalog,
        totalPages,
        parsedPages,
        tailPagesPending,
        pagePreviews: [...pagePreviewMap.values()].sort((a, b) => a.page - b.page),
        storedPageImages: [...storedPageImageSet].sort((a, b) => a - b),
        storedPageImageBytes,
        pageImagesTruncated,
        downloadedFromStorage: acquired.downloaded,
      };
    } finally {
      if (!keepFile) {
        await releaseWorkerCachedDocument(cacheKey);
      }
    }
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
    metrics: Metrics;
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
    const allProducts: SellerDocumentAiProduct[] = [];
    const modelSuggestionsByChunk = new Map<number, ModelClaimSuggestion[]>();
    const extractedPageSet = new Set<number>();
    const skippedPageSet = new Set<number>();
    const failedPageSet = new Set<number>();
    let truncatedProductsCount = 0;
    let extractionComplete = true;
    const textChunksToAnalyze = args.chunks;
    if (deps.gateway && textChunksToAnalyze.length > 0) {
      args.pulse('ai_analyze');
      const analyzed = await analyzeSellerDocumentTextChunks({
        gateway: deps.gateway,
        metrics: args.metrics,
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
    // 按来源页构建分块索引：确定性过滤跨型号错绑/合并列错位/前缀幻觉，并将已核验产品参数转为带出处的待审建议（遵守 #1292，不直接写正式 offering）。
    const { groundedProducts, suggestionsByChunk: productSuggestionsByChunk } = await groundSourcePageProducts(
      allProducts,
      args.chunks,
      args.signal,
    );
    const aiProductsCount = new Set(groundedProducts.map(({ name }) => name)).size;
    for (const [seq, list] of productSuggestionsByChunk.entries()) {
      const existing = modelSuggestionsByChunk.get(seq) ?? [];
      modelSuggestionsByChunk.set(seq, [...existing, ...list]);
    }
    if (deps.claims && args.chunks.length) {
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
            automatic: true,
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
        extractionComplete = false;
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
  async function persistCatalogDrafts(args: {
    input: SellerDocumentIngestInput;
    uploadedBy?: string | null;
    drafts: readonly CatalogDraftSpec[];
    productCount: number;
    extractedPages: readonly number[];
    failedPages: readonly number[];
    metrics: Metrics;
    pulse: (stage: string) => void;
    retireSupersededBeforeRevision?: number;
    retireScope?: RetireSupersededScope;
  }): Promise<
    Awaited<ReturnType<typeof runPostPublishEnrichment>> & {
      retiredDraftCount: number;
      legacyRetiredDraftCount: number;
    }
  > {
    const failedSet = new Set(args.failedPages);
    const extractedPages = [...new Set(args.extractedPages.filter((p) => !failedSet.has(p)))].sort((a, b) => a - b);
    const failedExtractionPages = [...failedSet].sort((a, b) => a - b);
    let aiClaimsCount = 0;
    let foldedDuplicatesCount = 0;
    let coveredClaimPages: number[] = [];
    let extractionComplete = failedExtractionPages.length === 0;
    let retiredDraftCount = 0;
    let legacyRetiredDraftCount = 0;
    const retireBefore = args.retireSupersededBeforeRevision;

    if (deps.claims?.createCatalogDrafts && args.drafts.length > 0) {
      args.pulse('extract_claims');
      const writeStarted = Date.now();
      try {
        const res = await deps.claims.createCatalogDrafts(
          {
            workspaceId: args.input.workspaceId,
            userId: args.uploadedBy?.trim() || args.input.workspaceId,
            roles: [],
            scopes: [],
          },
          args.input.companyId,
          args.input.documentId,
          args.drafts,
          typeof retireBefore === 'number' && retireBefore > 1
            ? {
                retireSupersededBeforeRevision: retireBefore,
                ...(args.retireScope ? { retireScope: args.retireScope } : {}),
              }
            : undefined,
        );
        aiClaimsCount = res.drafts.length;
        foldedDuplicatesCount = res.foldedDuplicatesCount;
        coveredClaimPages = res.coveredPages;
        if (typeof res.retiredDraftCount === 'number') {
          retiredDraftCount = res.retiredDraftCount;
          legacyRetiredDraftCount =
            typeof res.legacyRetiredDraftCount === 'number' ? res.legacyRetiredDraftCount : 0;
        } else if (typeof retireBefore === 'number' && retireBefore > 1 && aiClaimsCount > 0) {
          // 兼容未返回 retiredDraftCount 的外部替身：仅在确有新草稿写入成功后按覆盖范围作废旧版待审。
          const retired = await deps.prisma.withWorkspace(args.input.workspaceId, (tx) =>
            retireSupersededModelDraftsInTransaction(
              tx,
              args.input.workspaceId,
              args.input.companyId,
              args.input.documentId,
              retireBefore,
              args.retireScope ?? { allPagesSucceeded: extractionComplete, coveredPages: coveredClaimPages },
            ),
          );
          retiredDraftCount = retired.totalRetiredCount;
          legacyRetiredDraftCount = retired.legacyRetiredCount;
        }
      } catch (extractError) {
        extractionComplete = false;
        log.warn(
          `seller document catalog draft persistence skipped (${args.input.documentId}): ${
            extractError instanceof Error ? extractError.message : String(extractError)
          }`,
        );
      } finally {
        args.metrics.timings.draftWriteMs += Date.now() - writeStarted;
      }
    }

    return {
      aiProductsCount: args.productCount,
      aiClaimsCount,
      extractionComplete,
      extractedPages,
      skippedExtractionPages: [],
      failedExtractionPages,
      truncatedProductsCount: 0,
      truncatedCandidatesCount: 0,
      foldedDuplicatesCount,
      coveredClaimPages,
      retiredDraftCount,
      legacyRetiredDraftCount,
    };
  }
  return {
    ...createSellerDocumentPendingCleanupActivities({
      prisma: deps.prisma,
      storage: deps.storage,
    }),
    /** 单文档解析（首阶段）：大页数 PDF 优先解析前 15 页快速变 ready，随后由工作流自动补全尾页。 */
    async processSellerDocument(input: SellerDocumentIngestInput): Promise<{
      documentId: string;
      outcome: 'ready' | 'queued' | 'failed_terminal' | 'not_due' | 'gone';
      retryAfterSeconds?: number;
      tailPagesPending?: boolean;
      nextStartPage?: number;
      totalPages?: number;
      hasTransientFailedPages?: boolean;
      transientRecoveryDelaySeconds?: number;
      expectedRunId?: string;
      expectedParseRevision?: number;
    }> {
      const activity = currentActivityContext();
      const signal = activity?.cancellationSignal;
      let stage = 'claim';
      const pulse = (nextStage: string) => {
        stage = nextStage.split(':', 1)[0];
        activity?.heartbeat({ documentId: input.documentId, stage });
      };
      pulse('claim');
      const heartbeatTimer = activity
        ? setInterval(() => activity.heartbeat({ documentId: input.documentId, stage }), HEARTBEAT_INTERVAL_MS)
        : undefined;
      heartbeatTimer?.unref();
      let leaseToken: string | undefined;
      let activeCacheKey: string | undefined;
      const renewal = activity
        ? setInterval(() => {
            if (leaseToken && !signal?.aborted && ['download', 'parse', 'embed'].includes(stage))
              void recordStage(input, leaseToken, stage);
          }, 120_000)
        : undefined;
      renewal?.unref();
      let attempt = 0;
      try {
        if (input.resumePage)
          return {
            documentId: input.documentId,
            outcome: 'ready',
            tailPagesPending: true,
            nextStartPage: input.resumePage,
          };
        const claimed = await claim(input);
        if ('outcome' in claimed) {
          return { documentId: input.documentId, ...claimed };
        }
        const row = claimed.claim;
        leaseToken = claimed.leaseToken;
        attempt = row.processing_attempt;
        pulse('download');
        signal?.throwIfAborted();
        const started = Date.now();
        const metrics = newMetrics();
        pulse('parse');
        await recordStage(input, leaseToken, 'parse');
        const promptVersion = getTask('seller_document.analyze')?.promptVersion ?? 'prompt-v4';
        const priorCacheEntries =
          row.mime === 'application/pdf'
            ? await loadDocumentPageCache(input.workspaceId, input.documentId, promptVersion)
            : new Map<string, CatalogPageCacheEntry>();
        const pageCacheMap = new Map<string, CatalogOutput>(
          [...priorCacheEntries.entries()].map(([sha, entry]) => [sha, entry.output]),
        );
        const runId = activity?.info.workflowExecution?.runId || randomUUID();
        const cacheKey = workerDocCacheKey(input.workspaceId, input.documentId, row.object_key, runId);
        activeCacheKey = cacheKey;
        let parsed;
        try {
          parsed = await parseSegment(
            input,
            row.object_key,
            row.mime,
            1,
            metrics,
            signal,
            leaseToken,
            pageCacheMap,
            {
              runKey: runId,
              promptVersion,
              priorCacheEntries,
              keepLocalFileIfTailPending: true,
            },
          );
        } catch (error) {
          await releaseWorkerCachedDocument(cacheKey);
          signal?.throwIfAborted();
          const invalid = error instanceof InvalidDocument;
          const failed = await fail(
            input,
            leaseToken,
            attempt,
            invalid ? 'DOCUMENT_INVALID' : 'DOCUMENT_PARSE_UNAVAILABLE',
            { terminal: invalid },
          );
          return { documentId: input.documentId, ...failed };
        }
        if (!parsed.markdown.trim() && !parsed.tailPagesPending && !parsed.catalog?.length) {
          await releaseWorkerCachedDocument(cacheKey);
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_NO_CONTENT', {
            terminal: !metrics.failedPages.length,
          });
          return { documentId: input.documentId, ...failed };
        }
        pulse('chunk');
        const chunks = chunkMarkdown(parsed.markdown);
        const isFinalSegment = !parsed.tailPagesPending;
        const catalogArtifacts = parsed.catalog
          ? buildCatalogSegmentArtifacts({
              pages: parsed.catalog,
              includeProducts: isFinalSegment,
              runId,
              segmentStart: 1,
              segmentEnd: parsed.parsedPages,
              baseSeq: chunks.length,
              metrics,
            })
          : undefined;
        const baseUnembedded = catalogArtifacts
          ? [
              ...catalogArtifacts.citationChunks,
              ...(catalogArtifacts.stageChunk ? [catalogArtifacts.stageChunk] : []),
            ]
          : [];
        const pageCacheChunk =
          parsed.catalog
            ? buildCatalogPageCacheChunk({
                pages: parsed.catalog,
                failedPages: metrics.failedPages,
                preservedEntries: priorCacheEntries,
                promptVersion,
                seq: chunks.length + baseUnembedded.length,
              })
            : undefined;
        const unembeddedChunks = [
          ...baseUnembedded,
          ...(pageCacheChunk ? [pageCacheChunk] : []),
        ];
        const totalPersistedChunks = chunks.length + unembeddedChunks.length;
        if (!totalPersistedChunks && !parsed.tailPagesPending) {
          await releaseWorkerCachedDocument(cacheKey);
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_NO_CONTENT', {
            terminal: true,
          });
          return { documentId: input.documentId, ...failed };
        }
        pulse('embed');
        await recordStage(input, leaseToken, 'embed');
        const embedStarted = Date.now();
        const embedded = await embedChunks(chunks, input.workspaceId, pulse, signal);
        metrics.timings.embedMs += Date.now() - embedStarted;
        if (!embedded.ok) {
          await releaseWorkerCachedDocument(cacheKey);
          const failed = await fail(input, leaseToken, attempt, embedded.code, {
            terminal: embedded.terminal,
          });
          return { documentId: input.documentId, ...failed };
        }
        pulse('persist');
        await recordStage(input, leaseToken, 'persist');
        signal?.throwIfAborted();
        const transientFailedPages =
          !parsed.tailPagesPending && !input.isAutoRecovery
            ? [...new Set(metrics.failedPages)].filter((p) => isTransientPageFailureReason(metrics.pageFailures[p]))
            : [];
        const transientRecoveryDelaySeconds =
          transientFailedPages.length > 0 ? resolveTransientRecoveryDelaySeconds() : undefined;
        const autoRecoveryAt =
          transientRecoveryDelaySeconds !== undefined
            ? new Date(Date.now() + transientRecoveryDelaySeconds * 1000).toISOString()
            : null;
        const completedCount = parsed.pagePreviews.length
          ? parsed.pagePreviews.filter((p) => p.status === 'done').length
          : Math.max(0, parsed.parsedPages - metrics.failedPages.length);
        const parsedMeta: ParsedMetaState & Record<string, unknown> = {
          segmentRunId: runId,
          draftFailure: true,
          chunks: totalPersistedChunks,
          ...(parsed.tailPagesPending ? { nextUnprocessedPage: parsed.parsedPages + 1 } : {}),
          mode: parsed.tailPagesPending ? 'priority_pages' : 'full',
          ...(parsed.parsedPages !== undefined ? { parsedPages: parsed.parsedPages } : {}),
          ...(parsed.totalPages !== undefined ? { totalPages: parsed.totalPages } : {}),
          fullParsePending: parsed.tailPagesPending,
          ...compactMetricsForMeta(metrics),
          ...(catalogArtifacts ? { catalog: catalogArtifacts.meta } : {}),
          ...(parsed.pagePreviews.length > 0 ? { pagePreviews: parsed.pagePreviews } : {}),
          ...(parsed.storedPageImages.length > 0 ? { storedPageImages: parsed.storedPageImages } : {}),
          storedPageImageBytes: parsed.storedPageImageBytes,
          pageImagesTruncated: parsed.pageImagesTruncated,
          autoRecoveryPending: transientFailedPages.length > 0,
          autoRecoveryAt,
          recoveryInProgress: false,
          visionUsed: metrics.visionPages.length > 0 || metrics.cachedVisionPages.length > 0,
          completedPages: completedCount,
          started,
          extractionPending: true,
        };
        const persistStarted = Date.now();
        const nextTailLeaseUntil = parsed.tailPagesPending ? new Date(Date.now() + 10 * 60_000) : null;
        const published = await deps.prisma.withWorkspace(
          input.workspaceId,
          async (tx) => {
            const locked = await tx.$queryRaw<Array<{ parse_revision: number | null }>>(Prisma.sql`
              SELECT "parse_revision"
              FROM "seller_document"
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "lease_token" = ${leaseToken}
                AND "status" = 'processing'
              FOR UPDATE
            `);
            if (locked.length !== 1) return null;
            await archiveAndPruneDocumentChunks(
              tx,
              input.workspaceId,
              input.documentId,
              locked[0]!.parse_revision ?? 1,
            );
            const nextChunkCount = totalPersistedChunks;
            const persistedMeta: ParsedMetaState = {
              ...parsedMeta,
              chunks: nextChunkCount,
            };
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
            for (const chunk of unembeddedChunks) {
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${chunk.seq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   NULL, NULL, NULL)
              `);
            }
            await tx.sellerDocumentChunk.deleteMany({
              where: {
                workspaceId: input.workspaceId,
                documentId: input.documentId,
                seq: CATALOG_PAGE_CACHE_CHECKPOINT_SEQ,
              },
            });
            const rows = await tx.$queryRaw<Array<{ parse_revision: number }>>(Prisma.sql`
              UPDATE "seller_document"
              SET "status" = 'ready',
                  "chunk_count" = ${nextChunkCount},
                  "parsed_meta" = ${JSON.stringify(persistedMeta)}::jsonb,
                  "parse_revision" = COALESCE("parse_revision", 0) + 1,
                  "processing_stage" = NULL,
                  "processing_error_code" = NULL,
                  "lease_token" = NULL,
                  "lease_until" = ${nextTailLeaseUntil},
                  "retry_at" = NULL,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "lease_token" = ${leaseToken}
                AND "status" = 'processing'
              RETURNING "parse_revision"
            `);
            if (rows.length !== 1) return null;
            return { parseRevision: rows[0]!.parse_revision };
          },
          { maxWait: 10_000, timeout: 15_000 },
        );
        metrics.timings.persistMs += Date.now() - persistStarted;
        if (published === null) {
          await releaseWorkerCachedDocument(cacheKey);
          log.warn(`seller document finalize lost lease (${input.documentId})`);
          return { documentId: input.documentId, outcome: 'not_due' };
        }
        leaseToken = undefined;
        const filename = resolveDocumentFilename(input.documentId, row.filename, row.mime);
        const retireBefore = isFinalSegment && published.parseRevision > 1 ? published.parseRevision : undefined;
        const firstFailedSet = new Set(metrics.failedPages);
        const firstSucceededPages = (parsed.catalog ?? [])
          .map((p) => p.page)
          .filter((p) => !firstFailedSet.has(p));
        const firstAllPagesSucceeded =
          !parsed.tailPagesPending &&
          firstFailedSet.size === 0 &&
          parsed.parsedPages >= parsed.totalPages;
        let enriched: Awaited<ReturnType<typeof runPostPublishEnrichment>>;
        let retiredDraftCount = 0;
        let legacyRetiredDraftCount = 0;
        if (catalogArtifacts) {
          const catalogEnriched = await persistCatalogDrafts({
            input,
            uploadedBy: row.uploaded_by,
            drafts: catalogArtifacts.drafts,
            productCount: catalogArtifacts.productCount,
            extractedPages: parsed.catalog!.map((p) => p.page),
            failedPages: metrics.failedPages,
            metrics,
            pulse,
            retireSupersededBeforeRevision: retireBefore,
            ...(retireBefore !== undefined
              ? { retireScope: { allPagesSucceeded: firstAllPagesSucceeded, coveredPages: firstSucceededPages } }
              : {}),
          });
          enriched = catalogEnriched;
          retiredDraftCount = catalogEnriched.retiredDraftCount;
          legacyRetiredDraftCount = catalogEnriched.legacyRetiredDraftCount;
        } else {
          enriched = await runPostPublishEnrichment({
            input,
            uploadedBy: row.uploaded_by,
            filename,
            metrics,
            chunks,
            correlationSuffix: `rev${published.parseRevision}`,
            pulse,
            signal,
          });
          if (
            firstAllPagesSucceeded &&
            enriched.extractionComplete &&
            enriched.aiClaimsCount > 0 &&
            retireBefore !== undefined
          ) {
            const retired = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
              retireSupersededModelDraftsInTransaction(
                tx,
                input.workspaceId,
                input.companyId,
                input.documentId,
                retireBefore,
                { allPagesSucceeded: true },
              ),
            );
            retiredDraftCount = retired.totalRetiredCount;
            legacyRetiredDraftCount = retired.legacyRetiredCount;
          }
        }
        const overallExtractionComplete =
          !parsed.tailPagesPending && !metrics.failedPages.length && enriched.extractionComplete;
        const retiredDraftNotice = formatRetiredDraftNotice(retiredDraftCount, legacyRetiredDraftCount);
        await updateParsedMeta(input, {
          ...compactMetricsForMeta(metrics),
          elapsedMs: Date.now() - started,
          aiProductsCount: enriched.aiProductsCount,
          ...(enriched.aiClaimsCount > 0 ? { aiClaimsCount: enriched.aiClaimsCount } : {}),
          ...(retireBefore !== undefined && retiredDraftCount > 0
            ? { retiredDraftCount, legacyRetiredDraftCount, retiredDraftNotice }
            : retireBefore !== undefined && overallExtractionComplete
              ? { retiredDraftCount: 0, legacyRetiredDraftCount: 0, retiredDraftNotice: null }
              : {}),
          extractionComplete: overallExtractionComplete,
          extractionPending: parsed.tailPagesPending,
          tailParsePartial: !overallExtractionComplete,
          draftFailure: !enriched.extractionComplete,
          extractedPages: enriched.extractedPages,
          ...(enriched.skippedExtractionPages.length > 0
            ? { skippedExtractionPages: enriched.skippedExtractionPages }
            : {}),
          ...(enriched.failedExtractionPages.length > 0
            ? { failedExtractionPages: enriched.failedExtractionPages }
            : {}),
          ...(enriched.truncatedProductsCount > 0 ? { truncatedProductsCount: enriched.truncatedProductsCount } : {}),
          ...(enriched.truncatedCandidatesCount > 0
            ? { truncatedCandidatesCount: enriched.truncatedCandidatesCount }
            : {}),
          ...(enriched.foldedDuplicatesCount > 0 ? { foldedDuplicatesCount: enriched.foldedDuplicatesCount } : {}),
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
          ...(transientFailedPages.length > 0
            ? {
                hasTransientFailedPages: true,
                transientRecoveryDelaySeconds,
                expectedRunId: runId,
                expectedParseRevision: published.parseRevision,
              }
            : {}),
        };
      } catch (error) {
        if (activeCacheKey) {
          await releaseWorkerCachedDocument(activeCacheKey).catch(() => undefined);
        }
        if (leaseToken) {
          await fail(
            input,
            leaseToken,
            attempt,
            signal?.aborted ? 'DOCUMENT_INGEST_CANCELLED' : 'DOCUMENT_INGEST_FAILED',
            {
              immediateRetry: signal?.aborted === true,
            },
          ).catch(() => undefined);
        }
        throw error;
      } finally {
        if (renewal) clearInterval(renewal);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },
    /** 阶段二（后台尾页补全）：按 15 页安全批次解析剩余页并追加分块与 AI 抽取，失败不回退已就绪的前 15 页。 */
    async processSellerDocumentTailPages(input: SellerDocumentTailPagesInput): Promise<{
      documentId: string;
      appendedChunks: number;
      parsedPages: number;
      totalPages?: number;
      partial: boolean;
      hasTransientFailedPages?: boolean;
      transientRecoveryDelaySeconds?: number;
      expectedRunId?: string;
      expectedParseRevision?: number;
    }> {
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
      const tailLeaseRenewal = activity
        ? setInterval(() => {
            if (!signal?.aborted) {
              void deps.prisma
                .withWorkspace(input.workspaceId, (tx) =>
                  tx.$executeRaw(Prisma.sql`
                    UPDATE "seller_document"
                    SET "lease_until" = now() + interval '10 minutes', "updated_at" = now()
                    WHERE "id" = ${input.documentId}::uuid
                      AND "workspace_id" = ${input.workspaceId}::uuid
                      AND "status" = 'ready'
                      AND "deleted_at" IS NULL
                  `),
                )
                .catch(() => undefined);
            }
          }, 120_000)
        : undefined;
      tailLeaseRenewal?.unref();
      const releaseTailLease = async () => {
        await deps.prisma
          .withWorkspace(input.workspaceId, (tx) =>
            tx.$executeRaw(Prisma.sql`
              UPDATE "seller_document"
              SET "lease_token" = NULL, "lease_until" = NULL, "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready'
                AND "deleted_at" IS NULL
            `),
          )
          .catch(() => undefined);
      };
      let activeTailCacheKey: string | undefined;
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
              parseRevision: true,
              chunkCount: true,
              parsedMeta: true,
            },
          }),
        );
        if (!doc || doc.mime !== 'application/pdf') {
          await releaseTailLease();
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: input.startPage - 1, partial: false };
        }
        const previous = (doc.parsedMeta ?? {}) as Record<string, unknown>;
        const restart = input.startPage === 1;
        const runId = activity?.info.workflowExecution?.runId;
        if (
          runId &&
          previous.segmentRunId === runId &&
          typeof previous.parsedPages === 'number' &&
          typeof previous.totalPages === 'number' &&
          previous.parsedPages >= input.startPage
        ) {
          if (previous.draftFailure === true && previous.extractionPending === true)
            await updateParsedMeta(input, { tailParsePartial: true, extractionPending: false });
          return {
            documentId: input.documentId,
            appendedChunks: 0,
            parsedPages: previous.parsedPages,
            totalPages: previous.totalPages,
            partial: previous.tailParsePartial === true,
          };
        }
        const metrics = newMetrics();
        if (!restart) {
          mergePreviousMetrics(metrics, previous);
        }
        const effectiveRunId =
          runId || (typeof previous.segmentRunId === 'string' ? previous.segmentRunId : randomUUID());
        const started = restart || typeof previous.started !== 'number' ? Date.now() : previous.started;
        const segmentStarted = Date.now();
        const filename = resolveDocumentFilename(input.documentId, doc.filename, doc.mime);
        const promptVersion = getTask('seller_document.analyze')?.promptVersion ?? 'prompt-v4';
        const priorCacheEntries = await loadDocumentPageCache(input.workspaceId, input.documentId, promptVersion);
        const pageCacheMap = new Map<string, CatalogOutput>(
          [...priorCacheEntries.entries()].map(([sha, entry]) => [sha, entry.output]),
        );
        const priorPagePreviews: CatalogPagePreview[] =
          !restart && Array.isArray(previous.pagePreviews)
            ? (previous.pagePreviews as CatalogPagePreview[])
            : [];
        const priorStoredPageImages: number[] = Array.isArray(previous.storedPageImages)
          ? (previous.storedPageImages as number[]).filter((n) => typeof n === 'number' && Number.isSafeInteger(n))
          : [];
        const priorStoredPageImageBytes =
          typeof previous.storedPageImageBytes === 'number' && Number.isFinite(previous.storedPageImageBytes)
            ? previous.storedPageImageBytes
            : 0;
        const priorPageImagesTruncated = previous.pageImagesTruncated === true;
        const cacheKey = workerDocCacheKey(input.workspaceId, input.documentId, doc.objectKey, effectiveRunId);
        activeTailCacheKey = cacheKey;
        const segment = await parseSegment(
          input,
          doc.objectKey,
          doc.mime,
          input.startPage,
          metrics,
          signal,
          undefined,
          pageCacheMap,
          {
            runKey: effectiveRunId,
            promptVersion,
            priorCacheEntries,
            priorPagePreviews,
            priorStoredPageImages,
            priorStoredPageImageBytes,
            priorPageImagesTruncated,
            keepLocalFileIfTailPending: true,
          },
        );
        const lastParsedPage = segment.parsedPages;
        const isFinalSegment =
          !segment.tailPagesPending || lastParsedPage >= (input.resumePage ?? 1) + MAX_PDF_PAGES_PER_RUN - 1;
        if (isFinalSegment) {
          await releaseWorkerCachedDocument(cacheKey);
        }
        const partial = metrics.failedPages.length > 0 || segment.tailPagesPending;
        const rawTailChunks = chunkMarkdown(segment.markdown);

        pulse('tail_embed');
        const embedStarted = Date.now();
        const embedded = await embedChunks(rawTailChunks, input.workspaceId, pulse, signal);
        metrics.timings.embedMs += Date.now() - embedStarted;
        if (!embedded.ok) {
          await releaseWorkerCachedDocument(cacheKey);
          await updateParsedMeta(input, {
            mode: 'full',
            nextUnprocessedPage: input.startPage,
            fullParsePending: false,
            tailParsePartial: true,
          });
          await releaseTailLease();
          return { documentId: input.documentId, appendedChunks: 0, parsedPages: lastParsedPage, partial: true };
        }
        pulse('tail_merge');
        const { baseSeq, priorStageRows, priorStageFactRows, priorPageLayers } = restart
          ? {
              baseSeq: 0,
              priorStageRows: [] as ReturnType<typeof readStageCatalogData>['productRows'],
              priorStageFactRows: [] as ReturnType<typeof readStageCatalogData>['factRows'],
              priorPageLayers: {} as Record<string, string>,
            }
          : await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
              const agg = await tx.sellerDocumentChunk.aggregate({
                where: { documentId: input.documentId, seq: { gte: 0 } },
                _max: { seq: true },
              });
              const stageChunks =
                segment.catalog && isFinalSegment
                  ? await tx.sellerDocumentChunk.findMany({
                      where: { workspaceId: input.workspaceId, documentId: input.documentId, seq: { gte: 0 } },
                      select: { meta: true },
                    })
                  : [];
              const staged = readStageCatalogData(stageChunks, effectiveRunId);
              return {
                baseSeq: (agg._max.seq ?? -1) + 1,
                priorStageRows: staged.productRows,
                priorStageFactRows: staged.factRows,
                priorPageLayers: staged.pageLayers,
              };
            });

        const catalogArtifacts = segment.catalog
          ? buildCatalogSegmentArtifacts({
              pages: segment.catalog,
              priorProductRows: priorStageRows,
              priorFactRows: priorStageFactRows,
              priorPageLayers,
              includeProducts: isFinalSegment,
              runId: effectiveRunId,
              segmentStart: input.startPage,
              segmentEnd: segment.parsedPages,
              baseSeq: baseSeq + rawTailChunks.length,
              metrics,
            })
          : undefined;
        const baseUnembeddedTail = catalogArtifacts
          ? [
              ...catalogArtifacts.citationChunks,
              ...(catalogArtifacts.stageChunk ? [catalogArtifacts.stageChunk] : []),
            ]
          : [];
        // On restart, carry forward cached entries for all pages (including > parsedPages) so later segments also hit cache.
        // On non-restart tail segments, only persist newly parsed uncached pages to avoid duplicating cache chunks.
        const newUncachedPages = (segment.catalog ?? []).filter((p) => !priorCacheEntries.has(p.sha256));
        const pageCacheChunk = segment.catalog
          ? buildCatalogPageCacheChunk({
              pages: restart ? segment.catalog : newUncachedPages,
              failedPages: metrics.failedPages,
              ...(restart ? { preservedEntries: priorCacheEntries } : {}),
              promptVersion,
              seq: baseSeq + rawTailChunks.length + baseUnembeddedTail.length,
            })
          : undefined;
        const unembeddedTailChunks = [
          ...baseUnembeddedTail,
          ...(pageCacheChunk ? [pageCacheChunk] : []),
        ];

        pulse('tail_persist');
        const persistStarted = Date.now();
        const nextTailLeaseUntil = isFinalSegment ? null : new Date(Date.now() + 10 * 60_000);
        const persistedTail = await deps.prisma.withWorkspace(
          input.workspaceId,
          async (tx) => {
            const locked = await tx.$queryRaw<Array<{ parse_revision: number | null; chunk_count: number }>>(Prisma.sql`
              SELECT "parse_revision", "chunk_count"
              FROM "seller_document"
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready'
                AND "deleted_at" IS NULL
                AND "parse_revision" IS NOT DISTINCT FROM ${doc.parseRevision}
                AND "chunk_count" = ${doc.chunkCount}
              FOR UPDATE
            `);
            if (locked.length !== 1) throw new Error('DOCUMENT_SUPERSEDED');

            // On restart (re-parse from page 1), preserve chunks referenced by APPROVED claims into negative seq
            // archive space so active chunks ALWAYS start cleanly at seq 0..N-1 and chunk_count counts only active chunks.
            if (restart) {
              await archiveAndPruneDocumentChunks(
                tx,
                input.workspaceId,
                input.documentId,
                locked[0]!.parse_revision ?? 1,
              );
            }
            const nextChunkCount = baseSeq + rawTailChunks.length + unembeddedTailChunks.length;
            const prevMeta =
              !restart && doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
                ? (doc.parsedMeta as Record<string, unknown>)
                : {};
            const mergedCatalogMeta = catalogArtifacts
              ? mergeCatalogMeta(prevMeta.catalog as CatalogMetaSummary | undefined, catalogArtifacts.meta)
              : undefined;
            const transientFailedPages =
              isFinalSegment && !input.isAutoRecovery
                ? [...new Set(metrics.failedPages)].filter((p) => isTransientPageFailureReason(metrics.pageFailures[p]))
                : [];
            const transientDelay =
              transientFailedPages.length > 0 ? resolveTransientRecoveryDelaySeconds() : undefined;
            const autoRecoveryAt =
              transientDelay !== undefined ? new Date(Date.now() + transientDelay * 1000).toISOString() : null;
            const completedCount = segment.pagePreviews.length
              ? segment.pagePreviews.filter((p) => p.status === 'done').length
              : Math.max(0, lastParsedPage - metrics.failedPages.length);
            const nextMeta: Record<string, unknown> = {
              ...prevMeta,
              ...compactMetricsForMeta(metrics),
              ...(mergedCatalogMeta ? { catalog: mergedCatalogMeta } : {}),
              ...(segment.pagePreviews.length > 0 ? { pagePreviews: segment.pagePreviews } : {}),
              ...(segment.storedPageImages.length > 0 ? { storedPageImages: segment.storedPageImages } : {}),
              storedPageImageBytes: segment.storedPageImageBytes,
              pageImagesTruncated: segment.pageImagesTruncated,
              autoRecoveryPending: transientFailedPages.length > 0,
              autoRecoveryAt,
              recoveryInProgress: false,
              started,
              segmentRunId: effectiveRunId,
              draftFailure: true,
              completedPages: completedCount,
              extractionComplete: false,
              extractionPending: true,
              visionUsed: metrics.visionPages.length > 0 || metrics.cachedVisionPages.length > 0,
              chunks: nextChunkCount,
              mode: 'full',
              parsedPages: lastParsedPage,
              totalPages: segment.totalPages,
              fullParsePending: !isFinalSegment,
              nextUnprocessedPage: segment.tailPagesPending ? lastParsedPage + 1 : null,
              tailParsePartial: partial,
            };
            const txAppendedSeqs: number[] = [];
            for (const [index, chunk] of rawTailChunks.entries()) {
              const nextSeq = baseSeq + index;
              txAppendedSeqs.push(nextSeq);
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
            for (const chunk of unembeddedTailChunks) {
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${chunk.seq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   NULL, NULL, NULL)
              `);
            }
            await tx.sellerDocumentChunk.deleteMany({
              where: {
                workspaceId: input.workspaceId,
                documentId: input.documentId,
                seq: CATALOG_PAGE_CACHE_CHECKPOINT_SEQ,
              },
            });
            const rows = await tx.$queryRaw<Array<{ parse_revision: number }>>(Prisma.sql`
              UPDATE "seller_document"
              SET "chunk_count" = ${nextChunkCount},
                  "parsed_meta" = ${JSON.stringify(nextMeta)}::jsonb,
                  "parse_revision" = CASE WHEN ${restart} THEN COALESCE("parse_revision", 0) + 1 ELSE "parse_revision" END,
                  "lease_token" = CASE WHEN ${isFinalSegment} THEN NULL ELSE "lease_token" END,
                  "lease_until" = ${nextTailLeaseUntil},
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready' AND "deleted_at" IS NULL
              RETURNING "parse_revision"
            `);
            if (!rows.length) throw new Error('DOCUMENT_SUPERSEDED');
            return { parseRevision: rows[0]!.parse_revision, baseSeq, appendedSeqs: txAppendedSeqs };
          },
          { maxWait: 10_000, timeout: 15_000 },
        );
        metrics.timings.persistMs += Date.now() - persistStarted;
        const tailChunksWithSeq = rawTailChunks.map((chunk, idx) => ({
          seq: persistedTail.baseSeq + idx,
          text: chunk.text,
          meta: chunk.meta,
        }));
        const prevMeta =
          !restart && doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
            ? (doc.parsedMeta as Record<string, unknown>)
            : {};
        const readNumArray = (v: unknown): number[] =>
          Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x)) : [];
        const preDraftFailedSet = new Set<number>([
          ...readNumArray(prevMeta.failedExtractionPages),
          ...readNumArray(prevMeta.skippedExtractionPages),
          ...metrics.failedPages,
        ]);
        const preDraftSucceededPages = [
          ...new Set([
            ...readNumArray(prevMeta.extractedPages),
            ...(segment.catalog ?? []).map((p) => p.page),
          ]),
        ]
          .filter((p) => !preDraftFailedSet.has(p))
          .sort((a, b) => a - b);
        const tailAllPagesSucceeded =
          !partial &&
          preDraftFailedSet.size === 0 &&
          prevMeta.draftFailure !== true &&
          lastParsedPage >= segment.totalPages;
        const retireBefore =
          isFinalSegment && persistedTail.parseRevision > 1 ? persistedTail.parseRevision : undefined;
        let enriched: Awaited<ReturnType<typeof runPostPublishEnrichment>>;
        let retiredDraftCount = 0;
        let legacyRetiredDraftCount = 0;
        if (catalogArtifacts) {
          const catalogEnriched = await persistCatalogDrafts({
            input,
            uploadedBy: doc.uploadedBy,
            drafts: catalogArtifacts.drafts,
            productCount: catalogArtifacts.productCount,
            extractedPages: segment.catalog!.map((p) => p.page),
            failedPages: metrics.failedPages,
            metrics,
            pulse,
            retireSupersededBeforeRevision: retireBefore,
            ...(retireBefore !== undefined
              ? { retireScope: { allPagesSucceeded: tailAllPagesSucceeded, coveredPages: preDraftSucceededPages } }
              : {}),
          });
          enriched = catalogEnriched;
          retiredDraftCount = catalogEnriched.retiredDraftCount;
          legacyRetiredDraftCount = catalogEnriched.legacyRetiredDraftCount;
        } else {
          enriched = await runPostPublishEnrichment({
            input,
            uploadedBy: doc.uploadedBy,
            filename,
            chunks: tailChunksWithSeq,
            chunkSeqs: persistedTail.appendedSeqs,
            metrics,
            correlationSuffix: `tail-rev${persistedTail.parseRevision}-seq${persistedTail.baseSeq}`,
            pulse,
            signal,
          });
          if (
            tailAllPagesSucceeded &&
            enriched.extractionComplete &&
            enriched.aiClaimsCount > 0 &&
            retireBefore !== undefined
          ) {
            const retired = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
              retireSupersededModelDraftsInTransaction(
                tx,
                input.workspaceId,
                input.companyId,
                input.documentId,
                retireBefore,
                { allPagesSucceeded: true },
              ),
            );
            retiredDraftCount = retired.totalRetiredCount;
            legacyRetiredDraftCount = retired.legacyRetiredCount;
          }
        }
        const prevProducts = typeof prevMeta.aiProductsCount === 'number' ? prevMeta.aiProductsCount : 0;
        const prevClaims = typeof prevMeta.aiClaimsCount === 'number' ? prevMeta.aiClaimsCount : 0;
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
        const prevTruncProducts =
          typeof prevMeta.truncatedProductsCount === 'number' ? prevMeta.truncatedProductsCount : 0;
        const prevTruncCands =
          typeof prevMeta.truncatedCandidatesCount === 'number' ? prevMeta.truncatedCandidatesCount : 0;
        const prevFolded = typeof prevMeta.foldedDuplicatesCount === 'number' ? prevMeta.foldedDuplicatesCount : 0;
        const extractionComplete =
          !partial &&
          prevMeta.draftFailure !== true &&
          enriched.extractionComplete &&
          mergedSkippedPages.length === 0 &&
          mergedFailedPages.length === 0;
        const retiredDraftNotice = formatRetiredDraftNotice(retiredDraftCount, legacyRetiredDraftCount);
        await updateParsedMeta(input, {
          ...compactMetricsForMeta(metrics),
          elapsedMs: (typeof prevMeta.elapsedMs === 'number' ? prevMeta.elapsedMs : 0) + Date.now() - segmentStarted,
          aiProductsCount: catalogArtifacts ? enriched.aiProductsCount : prevProducts + enriched.aiProductsCount,
          aiClaimsCount: prevClaims + enriched.aiClaimsCount,
          ...(retireBefore !== undefined && retiredDraftCount > 0
            ? { retiredDraftCount, legacyRetiredDraftCount, retiredDraftNotice }
            : retireBefore !== undefined && extractionComplete
              ? { retiredDraftCount: 0, legacyRetiredDraftCount: 0, retiredDraftNotice: null }
              : {}),
          extractionComplete,
          extractionPending: !isFinalSegment,
          tailParsePartial: !extractionComplete,
          draftFailure: prevMeta.draftFailure === true || !enriched.extractionComplete,
          extractedPages: mergedExtractedPages,
          skippedExtractionPages: mergedSkippedPages,
          failedExtractionPages: mergedFailedPages,
          truncatedProductsCount: prevTruncProducts + enriched.truncatedProductsCount,
          truncatedCandidatesCount: prevTruncCands + enriched.truncatedCandidatesCount,
          foldedDuplicatesCount: prevFolded + enriched.foldedDuplicatesCount,
          coveredClaimPages: mergedCoveredClaimPages,
        });
        const transientFailedPages =
          isFinalSegment && !input.isAutoRecovery
            ? [...new Set(metrics.failedPages)].filter((p) => isTransientPageFailureReason(metrics.pageFailures[p]))
            : [];
        const transientRecoveryDelaySeconds =
          transientFailedPages.length > 0 ? resolveTransientRecoveryDelaySeconds() : undefined;
        return {
          documentId: input.documentId,
          appendedChunks: rawTailChunks.length + unembeddedTailChunks.length,
          parsedPages: lastParsedPage,
          totalPages: segment.totalPages,
          partial,
          ...(transientFailedPages.length > 0
            ? {
                hasTransientFailedPages: true,
                transientRecoveryDelaySeconds,
                expectedRunId: effectiveRunId,
                expectedParseRevision: persistedTail.parseRevision,
              }
            : {}),
        };
      } catch (error) {
        if (activeTailCacheKey) {
          await releaseWorkerCachedDocument(activeTailCacheKey).catch(() => undefined);
        }
        if (signal?.aborted) throw error;
        log.warn(
          `seller document tail pages failed softly (${input.documentId}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        // Best-effort flush of already-staged product rows from earlier succeeded segments of this run.
        try {
          const fallbackRunId = activity?.info.workflowExecution?.runId;
          const docNow = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
            const d = await tx.sellerDocument.findFirst({
              where: { id: input.documentId, companyId: input.companyId, deletedAt: null, status: 'ready' },
              select: { uploadedBy: true, parseRevision: true, chunkCount: true, parsedMeta: true },
            });
            if (!d) return null;
            const meta = (d.parsedMeta ?? {}) as Record<string, unknown>;
            const rid = fallbackRunId || (typeof meta.segmentRunId === 'string' ? meta.segmentRunId : '');
            if (!rid) return null;
            const chunks = await tx.sellerDocumentChunk.findMany({
              where: { workspaceId: input.workspaceId, documentId: input.documentId, seq: { gte: 0 } },
              select: { seq: true, meta: true },
            });
            const maxSeq = chunks.reduce((m, c) => Math.max(m, c.seq), -1);
            const staged = readStageCatalogData(chunks, rid);
            return {
              doc: d,
              runId: rid,
              baseSeq: maxSeq + 1,
              count: chunks.length,
              rows: staged.productRows,
              factRows: staged.factRows,
              pageLayers: staged.pageLayers,
            };
          });
          if (docNow && (docNow.rows.length > 0 || docNow.factRows.length > 0) && deps.claims?.createCatalogDrafts) {
            const flushMetrics = newMetrics();
            const flushed = buildCatalogSegmentArtifacts({
              pages: [],
              priorProductRows: docNow.rows,
              priorFactRows: docNow.factRows,
              priorPageLayers: docNow.pageLayers,
              includeProducts: true,
              runId: docNow.runId,
              segmentStart: input.startPage,
              baseSeq: docNow.baseSeq,
              metrics: flushMetrics,
            });
            if (flushed.citationChunks.length > 0) {
              const total = docNow.baseSeq + flushed.citationChunks.length;
              const ok = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
                for (const chunk of flushed.citationChunks) {
                  await tx.$executeRaw(Prisma.sql`
                    INSERT INTO "seller_document_chunk"
                      ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                    VALUES
                      (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                       ${chunk.seq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                       NULL, NULL, NULL)
                  `);
                }
                const updated = await tx.$queryRaw<Array<{ parse_revision: number }>>(Prisma.sql`
                  UPDATE "seller_document"
                  SET "chunk_count" = ${total}, "updated_at" = now()
                  WHERE "id" = ${input.documentId}::uuid AND "workspace_id" = ${input.workspaceId}::uuid
                    AND "status" = 'ready' AND "deleted_at" IS NULL
                    AND "parse_revision" IS NOT DISTINCT FROM ${docNow.doc.parseRevision}
                    AND "chunk_count" = ${docNow.doc.chunkCount}
                  RETURNING "parse_revision"
                `);
                return updated.length === 1;
              });
              if (ok) {
                await deps.claims.createCatalogDrafts(
                  {
                    workspaceId: input.workspaceId,
                    userId: docNow.doc.uploadedBy?.trim() || input.workspaceId,
                    roles: [],
                    scopes: [],
                  },
                  input.companyId,
                  input.documentId,
                  flushed.drafts,
                );
              }
            }
          }
        } catch {
          // Best-effort flush must never hide the soft tail failure update below.
        }
        await updateParsedMeta(input, {
          mode: 'full',
          nextUnprocessedPage: input.startPage,
          fullParsePending: false,
          extractionPending: false,
          tailParsePartial: true,
        });
        await releaseTailLease();
        return { documentId: input.documentId, appendedChunks: 0, parsedPages: input.startPage - 1, partial: true };
      } finally {
        if (tailLeaseRenewal) clearInterval(tailLeaseRenewal);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },
    /**
     * 失败页增量补读（延时自动恢复与管理员手动「重读失败页」共用）：
     * - 仅重读失败页，追加新分块与新待审，绝不删除已有分块、不升 parse_revision、不碰 #1462 负数存档分块；
     * - 通过行锁原子抢占租约确保「自动重读与手动重读同时触发」至多执行一次、零重复付费；
     * - 每读完一页即写页缓存检查点（Temporal 重试零重复付费），写入页图前/后校验未软删；
     * - 新待审与已有 NEEDS_REVIEW / APPROVED 事实按产品或事实去重，同型号数值冲突照常标注 `[冲突待核]`。
     */
    async recoverTransientFailedPages(input: SellerDocumentRecoveryInput): Promise<{
      documentId: string;
      attemptedPages: number[];
      recoveredPages: number[];
      remainingFailedPages: number[];
      skipped: boolean;
    }> {
      const activity = currentActivityContext();
      const signal = activity?.cancellationSignal;
      let stage = 'recovery_claim';
      const pulse = (nextStage: string) => {
        stage = nextStage;
        activity?.heartbeat({ documentId: input.documentId, stage });
      };
      const heartbeatTimer = activity
        ? setInterval(() => activity.heartbeat({ documentId: input.documentId, stage }), HEARTBEAT_INTERVAL_MS)
        : undefined;
      heartbeatTimer?.unref();
      let activeLeaseToken: string | undefined;
      let recoveryLeaseRenewal: ReturnType<typeof setInterval> | undefined;
      const releaseRecoveryLease = async (clearAutoPending: boolean) => {
        if (!activeLeaseToken) return;
        const token = activeLeaseToken;
        activeLeaseToken = undefined;
        const patch = clearAutoPending
          ? { recoveryInProgress: false, autoRecoveryPending: false, autoRecoveryAt: null }
          : { recoveryInProgress: false };
        await deps.prisma
          .withWorkspace(input.workspaceId, (tx) =>
            tx.$executeRaw(Prisma.sql`
              UPDATE "seller_document"
              SET "lease_token" = NULL,
                  "lease_until" = NULL,
                  "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "lease_token" = ${token}
            `),
          )
          .catch(() => undefined);
      };

      try {
        // 1) 行锁原子抢占租约：保证自动重读与手动重读并发时严格互斥（只执行一次，零重复付费）
        const claimed = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
          const locked = await tx.$queryRaw<
            Array<{
              filename: string;
              object_key: string;
              mime: string;
              uploaded_by: string | null;
              parse_revision: number | null;
              chunk_count: number;
              parsed_meta: unknown;
              lease_token: string | null;
              lease_until: Date | null;
            }>
          >(Prisma.sql`
            SELECT "filename", "object_key", "mime", "uploaded_by", "parse_revision",
                   "chunk_count", "parsed_meta", "lease_token", "lease_until"
            FROM "seller_document"
            WHERE "id" = ${input.documentId}::uuid
              AND "workspace_id" = ${input.workspaceId}::uuid
              AND "company_id" = ${input.companyId}::uuid
              AND "deleted_at" IS NULL
              AND "status" = 'ready'
            FOR UPDATE
          `);
          if (locked.length !== 1) return { skipped: true as const };
          const cur = locked[0]!;
          if (cur.mime !== 'application/pdf') return { skipped: true as const };

          const previous =
            cur.parsed_meta && typeof cur.parsed_meta === 'object' && !Array.isArray(cur.parsed_meta)
              ? (cur.parsed_meta as Record<string, unknown>)
              : {};
          const prevFailures =
            previous.pageFailures && typeof previous.pageFailures === 'object' && !Array.isArray(previous.pageFailures)
              ? (previous.pageFailures as Record<string, string>)
              : {};
          const prevFailedPages = [
            ...new Set(
              ['failedPages', 'failedExtractionPages', 'skippedExtractionPages'].flatMap((key) =>
                Array.isArray(previous[key])
                  ? (previous[key] as unknown[]).filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n))
                  : [],
              ),
            ),
          ].sort((a, b) => a - b);

          if (
            typeof input.expectedParseRevision === 'number' &&
            cur.parse_revision !== input.expectedParseRevision
          ) {
            return { skipped: true as const };
          }

          const now = Date.now();
          let tokenToHold: string;
          let targetPages: number[];

          if (input.preclaimedLeaseToken) {
            const holdsSameToken = cur.lease_token === input.preclaimedLeaseToken;
            const retryAfterExpiry =
              previous.recoveryInProgress === true && (!cur.lease_until || cur.lease_until.getTime() <= now);
            if (!holdsSameToken && !retryAfterExpiry) {
              return { skipped: true as const };
            }
            targetPages = prevFailedPages;
            tokenToHold = input.preclaimedLeaseToken;
            if (targetPages.length === 0) {
              await tx.$executeRaw(Prisma.sql`
                UPDATE "seller_document"
                SET "lease_token" = NULL,
                    "lease_until" = NULL,
                    "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || '{"recoveryInProgress":false,"autoRecoveryPending":false,"autoRecoveryAt":null}'::jsonb,
                    "updated_at" = now()
                WHERE "id" = ${input.documentId}::uuid
                  AND "workspace_id" = ${input.workspaceId}::uuid
              `);
              return { skipped: true as const, remainingFailedPages: [] as number[] };
            }
          } else {
            // 自动重读：若已被手动处理、正在运行或版本/runId 已变更，直接让位退出
            if (previous.autoRecoveryPending !== true) return { skipped: true as const };
            if (previous.recoveryInProgress === true || previous.fullParsePending === true) {
              return { skipped: true as const };
            }
            if (input.expectedRunId && previous.segmentRunId && previous.segmentRunId !== input.expectedRunId) {
              return { skipped: true as const };
            }
            if (cur.lease_until && cur.lease_until.getTime() > now) {
              return { skipped: true as const };
            }
            targetPages = prevFailedPages.filter((p) => isTransientPageFailureReason(prevFailures[String(p)]));
            if (targetPages.length === 0) {
              await tx.$executeRaw(Prisma.sql`
                UPDATE "seller_document"
                SET "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || '{"autoRecoveryPending":false,"autoRecoveryAt":null}'::jsonb,
                    "updated_at" = now()
                WHERE "id" = ${input.documentId}::uuid
                  AND "workspace_id" = ${input.workspaceId}::uuid
              `);
              return { skipped: true as const, remainingFailedPages: prevFailedPages };
            }
            tokenToHold = randomUUID();
          }

          await tx.$executeRaw(Prisma.sql`
            UPDATE "seller_document"
            SET "lease_token" = ${tokenToHold},
                "lease_until" = now() + interval '10 minutes',
                "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || '{"recoveryInProgress":true,"autoRecoveryPending":false,"autoRecoveryAt":null}'::jsonb,
                "updated_at" = now()
            WHERE "id" = ${input.documentId}::uuid
              AND "workspace_id" = ${input.workspaceId}::uuid
              AND "status" = 'ready'
              AND "deleted_at" IS NULL
          `);

          return {
            skipped: false as const,
            leaseToken: tokenToHold,
            targetPages,
            prevFailedPages,
            prevFailures,
            previous,
            doc: {
              filename: cur.filename,
              objectKey: cur.object_key,
              uploadedBy: cur.uploaded_by,
              parseRevision: cur.parse_revision,
              chunkCount: cur.chunk_count,
            },
          };
        });

        if (claimed.skipped) {
          return {
            documentId: input.documentId,
            attemptedPages: [],
            recoveredPages: [],
            remainingFailedPages: claimed.remainingFailedPages ?? [],
            skipped: true,
          };
        }

        activeLeaseToken = claimed.leaseToken;
        recoveryLeaseRenewal = activity
          ? setInterval(() => {
              if (activeLeaseToken && !signal?.aborted) {
                const token = activeLeaseToken;
                void deps.prisma
                  .withWorkspace(input.workspaceId, (tx) =>
                    tx.$executeRaw(Prisma.sql`
                      UPDATE "seller_document"
                      SET "lease_until" = now() + interval '10 minutes', "updated_at" = now()
                      WHERE "id" = ${input.documentId}::uuid
                        AND "workspace_id" = ${input.workspaceId}::uuid
                        AND "lease_token" = ${token}
                        AND "status" = 'ready'
                        AND "deleted_at" IS NULL
                    `),
                  )
                  .catch(() => undefined);
              }
            }, 120_000)
          : undefined;
        recoveryLeaseRenewal?.unref();

        const { targetPages, prevFailedPages, prevFailures, previous, doc } = claimed;
        const promptVersion = getTask('seller_document.analyze')?.promptVersion ?? 'prompt-v4';
        const priorCacheEntries = await loadDocumentPageCache(input.workspaceId, input.documentId, promptVersion);
        const pageCacheMap = new Map<string, CatalogOutput>(
          [...priorCacheEntries.entries()].map(([sha, entry]) => [sha, entry.output]),
        );
        const liveCacheEntries = new Map<string, CatalogPageCacheEntry>(priorCacheEntries);

        const recoveryMetrics = newMetrics();
        const priorPagePreviews: CatalogPagePreview[] = Array.isArray(previous.pagePreviews)
          ? (previous.pagePreviews as CatalogPagePreview[])
          : [];
        const priorStoredPageImages: number[] = Array.isArray(previous.storedPageImages)
          ? (previous.storedPageImages as number[]).filter((n) => typeof n === 'number' && Number.isSafeInteger(n))
          : [];
        const priorStoredPageImageBytes =
          typeof previous.storedPageImageBytes === 'number' && Number.isFinite(previous.storedPageImageBytes)
            ? previous.storedPageImageBytes
            : 0;
        const priorPageImagesTruncated = previous.pageImagesTruncated === true;

        pulse('recovery_read');
        const profile = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
          tx.companyProfile.findFirst({
            where: { id: input.companyId, workspaceId: input.workspaceId },
            select: { name: true },
          }),
        );
        const maxPageImagesTotalBytes = resolveSellerDocumentPageImagesMaxTotalBytes();
        const storedPageImageSet = new Set<number>(priorStoredPageImages);
        let storedPageImageBytes = priorStoredPageImageBytes;
        let pageImagesTruncated = priorPageImagesTruncated;
        const previewByPage = new Map<number, CatalogPagePreview>(priorPagePreviews.map((p) => [p.page, p]));
        let docDeletedMidRead = false;
        let cacheWriteChain = Promise.resolve();

        // 按 <300 页跨度分组，避免超大页码跨度触发 readPages DOCUMENT_RANGE 异常
        const pageSpans: number[][] = [];
        for (const pno of targetPages) {
          const last = pageSpans[pageSpans.length - 1];
          if (!last || pno - last[0]! >= 300) {
            pageSpans.push([pno]);
          } else {
            last.push(pno);
          }
        }

        const { stream } = await deps.storage.getObjectStream(doc.objectKey);
        const runResult = await withDocument(
          stream,
          MAX_DOCUMENT_BYTES,
          async (file) => {
            const totalPages = await pdfPages(file, signal);
            const recoveredCatalog: CatalogPage[] = [];

            for (const spanPages of pageSpans) {
              if (docDeletedMidRead) break;
              const validSpan = spanPages.filter((p) => p >= 1 && p <= totalPages);
              if (validSpan.length === 0) continue;
              const minP = validSpan[0]!;
              const maxP = validSpan[validSpan.length - 1]!;
              await readPages(file, minP, maxP, {
                ...input,
                metrics: recoveryMetrics,
                signal,
                gateway: deps.gateway,
                names: profile ? [profile.name] : [],
                catalog: recoveredCatalog,
                pageCache: pageCacheMap,
                onlyPages: validSpan,
                onPageRendered: async ({ page, bytes }) => {
                  if (docDeletedMidRead) return;
                  if (typeof deps.storage.putCanonicalObject !== 'function') return;
                  if (storedPageImageSet.has(page)) return;
                  if (pageImagesTruncated || storedPageImageBytes >= maxPageImagesTotalBytes) {
                    pageImagesTruncated = true;
                    return;
                  }
                  const aliveBefore = await isDocumentAlive(input.workspaceId, input.documentId).catch(() => false);
                  if (!aliveBefore) {
                    docDeletedMidRead = true;
                    return;
                  }
                  let uploadBytes = bytes;
                  if (uploadBytes.byteLength > SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES) {
                    try {
                      uploadBytes = await sharp(bytes, { limitInputPixels: 40_000_000 })
                        .jpeg({ quality: 72 })
                        .toBuffer();
                    } catch {
                      return;
                    }
                    if (uploadBytes.byteLength > SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES) return;
                  }
                  if (storedPageImageBytes + uploadBytes.byteLength > maxPageImagesTotalBytes) {
                    pageImagesTruncated = true;
                    return;
                  }
                  const imgKey = sellerDocumentPageImageKey(input.workspaceId, input.companyId, input.documentId, page);
                  await deps.storage.putCanonicalObject(imgKey, uploadBytes, 'image/jpeg');
                  const aliveAfter = await isDocumentAlive(input.workspaceId, input.documentId).catch(() => false);
                  if (!aliveAfter) {
                    docDeletedMidRead = true;
                    await deps.storage.delete(imgKey).catch(() => undefined);
                    return;
                  }
                  storedPageImageSet.add(page);
                  storedPageImageBytes += uploadBytes.byteLength;
                },
                progress: (_pageNo, outcome) => {
                  if (outcome?.ok && outcome.catalogPage) {
                    const cp = outcome.catalogPage;
                    if (cp.sha256 && /^[0-9a-f]{64}$/u.test(cp.sha256) && cp.topic?.trim() && !liveCacheEntries.has(cp.sha256)) {
                      const { page: pno, sha256: psha, layer: _l, ...output } = cp;
                      liveCacheEntries.set(psha, { page: pno, sha256: psha, output });
                      cacheWriteChain = cacheWriteChain
                        .then(async () => {
                          if (docDeletedMidRead) return;
                          const stillAlive = await upsertDocumentPageCacheCheckpoint(
                            input.workspaceId,
                            input.documentId,
                            promptVersion,
                            liveCacheEntries,
                          ).catch(() => true);
                          if (!stillAlive) docDeletedMidRead = true;
                        })
                        .catch(() => undefined);
                      return cacheWriteChain;
                    }
                  }
                  return Promise.resolve();
                },
              });
            }
            await cacheWriteChain;

            const failedNow = new Set(recoveryMetrics.failedPages);
            const recoveredPagesList: CatalogPage[] = [];
            for (const p of recoveredCatalog) {
              if (!failedNow.has(p.page)) {
                recoveredPagesList.push(p);
                previewByPage.set(p.page, buildCatalogPagePreview(p, { hasImage: storedPageImageSet.has(p.page) }));
              }
            }
            recoveredPagesList.sort((a, b) => a.page - b.page);
            return {
              totalPages,
              recoveredPagesList,
              newlyRecoveredPages: recoveredPagesList.map((p) => p.page),
            };
          },
          signal,
        );

        if (docDeletedMidRead || !(await isDocumentAlive(input.workspaceId, input.documentId))) {
          activeLeaseToken = undefined;
          return {
            documentId: input.documentId,
            attemptedPages: targetPages,
            recoveredPages: [],
            remainingFailedPages: prevFailedPages,
            skipped: true,
          };
        }

        const recoveredSet = new Set(runResult.newlyRecoveredPages);
        const remainingFailedPages = prevFailedPages.filter((p) => !recoveredSet.has(p));
        const remainingPageFailures: Record<number, string> = {};
        for (const p of remainingFailedPages) {
          remainingPageFailures[p] = recoveryMetrics.pageFailures[p] ?? prevFailures[String(p)] ?? 'read_failed';
        }
        const attemptedAt = new Date().toISOString();

        const combinedMetrics = newMetrics();
        mergePreviousMetrics(combinedMetrics, previous);
        combinedMetrics.modelCalls += recoveryMetrics.modelCalls;
        combinedMetrics.fallbackCalls += recoveryMetrics.fallbackCalls;
        combinedMetrics.costMicrousd += recoveryMetrics.costMicrousd;
        combinedMetrics.unknownCosts += recoveryMetrics.unknownCosts;
        combinedMetrics.inputTokens += recoveryMetrics.inputTokens;
        combinedMetrics.outputTokens += recoveryMetrics.outputTokens;
        combinedMetrics.cachedInputTokens += recoveryMetrics.cachedInputTokens;
        combinedMetrics.failedPages = remainingFailedPages;
        combinedMetrics.manualSpotCheckPages = remainingFailedPages;
        combinedMetrics.pageFailures = remainingPageFailures;
        combinedMetrics.visionPages = [...new Set([...combinedMetrics.visionPages, ...recoveryMetrics.visionPages])].sort(
          (a, b) => a - b,
        );
        combinedMetrics.cachedVisionPages = [
          ...new Set([...combinedMetrics.cachedVisionPages, ...recoveryMetrics.cachedVisionPages]),
        ].sort((a, b) => a - b);

        if (runResult.newlyRecoveredPages.length === 0) {
          const token = activeLeaseToken;
          await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
            tx.$executeRaw(Prisma.sql`
              UPDATE "seller_document"
              SET "lease_token" = NULL,
                  "lease_until" = NULL,
                  "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify({
                    ...compactMetricsForMeta(combinedMetrics),
                    recoveryInProgress: false,
                    autoRecoveryPending: false,
                    autoRecoveryAt: null,
                    autoRecoveryAttemptedAt: attemptedAt,
                    storedPageImages: [...storedPageImageSet].sort((a, b) => a - b),
                    storedPageImageBytes,
                    pageImagesTruncated,
                    pagePreviews: [...previewByPage.values()].sort((a, b) => a.page - b.page),
                  })}::jsonb,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "lease_token" = ${token}
                AND "status" = 'ready'
                AND "deleted_at" IS NULL
            `),
          );
          activeLeaseToken = undefined;
          return {
            documentId: input.documentId,
            attemptedPages: targetPages,
            recoveredPages: [],
            remainingFailedPages,
            skipped: false,
          };
        }

        // 2) 仅对尚未进入检索的补读页（例如无文字层扫描页）生成增量检索分块，不重复索引已有文字层页
        const indexedPages = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
          const rows = await tx.$queryRaw<Array<{ page_no: number }>>(Prisma.sql`
            SELECT DISTINCT (c."meta"->>'pageNumber')::int AS page_no
            FROM "seller_document_chunk" c
            WHERE c."workspace_id" = ${input.workspaceId}::uuid
              AND c."document_id" = ${input.documentId}::uuid
              AND c."seq" >= 0
              AND c."embedding" IS NOT NULL
              AND COALESCE(c."meta"->>'archived', 'false') <> 'true'
              AND (c."meta"->>'pageNumber') ~ '^[0-9]+$'
          `);
          return new Set(rows.map((r) => Number(r.page_no)));
        });
        const newSearchMdParts: string[] = [];
        for (const rec of runResult.recoveredPagesList) {
          if (indexedPages.has(rec.page)) continue;
          const layer = rec.layer ?? '';
          const hasRich = layer.replace(/\s/gu, '').length >= SPARSE_TEXT_LAYER_CHARS;
          const body = hasRich ? layer : (rec.summary ?? rec.topic ?? '').trim();
          if (!body) continue;
          newSearchMdParts.push(
            formatDocPageMarker(
              rec.page,
              hasRich ? { sourceKind: 'text_layer' } : { sourceKind: 'vision_ocr', pageImageSha256: rec.sha256 },
            ) +
              '\n' +
              body,
          );
        }
        const incrementalSearchChunks = newSearchMdParts.length > 0 ? chunkMarkdown(newSearchMdParts.join('\n\n')) : [];
        let embeddedVectors: number[][] = [];
        if (incrementalSearchChunks.length > 0) {
          pulse('recovery_embed');
          const embedded = await embedChunks(incrementalSearchChunks, input.workspaceId, pulse, signal);
          if (!embedded.ok) {
            await releaseRecoveryLease(true);
            return {
              documentId: input.documentId,
              attemptedPages: targetPages,
              recoveredPages: [],
              remainingFailedPages: prevFailedPages,
              skipped: false,
            };
          }
          embeddedVectors = embedded.vectors;
        }

        // 3) 加载当前有效分块尾号与本资料已有 APPROVED/NEEDS_REVIEW 事实，构造增量引文块与去重/冲突标注后的待审
        pulse('recovery_persist');
        const recoveryRunId = activity?.info.workflowExecution?.runId || randomUUID();
        const prevAutoRecovered = Array.isArray(previous.autoRecoveredPages)
          ? (previous.autoRecoveredPages as unknown[]).filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n))
          : [];
        const mergedAutoRecoveredPages = [...new Set([...prevAutoRecovered, ...runResult.newlyRecoveredPages])].sort(
          (a, b) => a - b,
        );
        const sortedPreviews = [...previewByPage.values()].sort((a, b) => a.page - b.page);
        const sortedStoredImages = [...storedPageImageSet].sort((a, b) => a - b);
        const completedCount = sortedPreviews.filter((p) => p.status === 'done').length;

        const commitResult = await deps.prisma.withWorkspace(
          input.workspaceId,
          async (tx) => {
            const locked = await tx.$queryRaw<Array<{ parse_revision: number | null; parsed_meta: unknown }>>(Prisma.sql`
              SELECT "parse_revision", "parsed_meta"
              FROM "seller_document"
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready'
                AND "deleted_at" IS NULL
                AND "lease_token" = ${activeLeaseToken}
                AND "parse_revision" IS NOT DISTINCT FROM ${doc.parseRevision}
              FOR UPDATE
            `);
            if (locked.length !== 1) return { superseded: true as const };

            const agg = await tx.sellerDocumentChunk.aggregate({
              where: { workspaceId: input.workspaceId, documentId: input.documentId, seq: { gte: 0 } },
              _max: { seq: true },
            });
            const baseSeq = (agg._max.seq ?? -1) + 1;

            const existingActiveClaims = await tx.claim.findMany({
              where: {
                workspaceId: input.workspaceId,
                companyId: input.companyId,
                status: { in: ['APPROVED', 'NEEDS_REVIEW'] },
                documentClaimEvidence: { some: { documentId: input.documentId } },
              },
              select: { type: true, statement: true },
            });

            const minRec = runResult.newlyRecoveredPages[0]!;
            const maxRec = runResult.newlyRecoveredPages[runResult.newlyRecoveredPages.length - 1]!;
            const catalogArtifacts = buildCatalogSegmentArtifacts({
              pages: runResult.recoveredPagesList,
              includeProducts: true,
              runId: recoveryRunId,
              segmentStart: minRec,
              segmentEnd: maxRec,
              baseSeq: baseSeq + incrementalSearchChunks.length,
              metrics: combinedMetrics,
            });
            const reconciled = reconcileIncrementalCatalogDrafts(catalogArtifacts.drafts, existingActiveClaims);
            if (reconciled.conflicts.length > 0) {
              catalogArtifacts.meta.conflicts = [...catalogArtifacts.meta.conflicts, ...reconciled.conflicts];
            }

            const pageCacheChunk = buildCatalogPageCacheChunk({
              pages: runResult.recoveredPagesList,
              failedPages: remainingFailedPages,
              promptVersion,
              seq: baseSeq + incrementalSearchChunks.length + catalogArtifacts.citationChunks.length,
            });
            const unembeddedChunks = [
              ...catalogArtifacts.citationChunks,
              ...(pageCacheChunk ? [pageCacheChunk] : []),
            ];

            // 仅追加新分块，绝不删已有分块、绝不改 parse_revision、绝不碰负数存档分块！
            for (const [index, chunk] of incrementalSearchChunks.entries()) {
              const nextSeq = baseSeq + index;
              const vector = `[${embeddedVectors[index]!.join(',')}]`;
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${nextSeq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   ${deps.embeddings.model}, ${deps.embeddings.version}, ${vector}::vector)
              `);
            }
            for (const chunk of unembeddedChunks) {
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "seller_document_chunk"
                  ("id", "workspace_id", "document_id", "seq", "text", "meta", "embed_model", "embed_version", "embedding")
                VALUES
                  (${randomUUID()}::uuid, ${input.workspaceId}::uuid, ${input.documentId}::uuid,
                   ${chunk.seq}, ${chunk.text}, ${JSON.stringify(chunk.meta)}::jsonb,
                   NULL, NULL, NULL)
              `);
            }
            await tx.sellerDocumentChunk.deleteMany({
              where: {
                workspaceId: input.workspaceId,
                documentId: input.documentId,
                seq: CATALOG_PAGE_CACHE_CHECKPOINT_SEQ,
              },
            });

            const nextChunkCount = baseSeq + incrementalSearchChunks.length + unembeddedChunks.length;
            const latestPrevMeta =
              locked[0]!.parsed_meta && typeof locked[0]!.parsed_meta === 'object' && !Array.isArray(locked[0]!.parsed_meta)
                ? (locked[0]!.parsed_meta as Record<string, unknown>)
                : previous;
            const mergedCatalogMeta = mergeCatalogMeta(
              latestPrevMeta.catalog as CatalogMetaSummary | undefined,
              catalogArtifacts.meta,
              { resolvedPages: runResult.newlyRecoveredPages, appendProductsAndConflicts: true },
            );
            const nextMeta: Record<string, unknown> = {
              ...latestPrevMeta,
              ...compactMetricsForMeta(combinedMetrics),
              catalog: mergedCatalogMeta,
              pagePreviews: sortedPreviews,
              storedPageImages: sortedStoredImages,
              storedPageImageBytes,
              pageImagesTruncated,
              completedPages: completedCount,
              parsedPages: Math.max(
                typeof latestPrevMeta.parsedPages === 'number' ? latestPrevMeta.parsedPages : 0,
                runResult.totalPages,
              ),
              totalPages: runResult.totalPages,
              chunks: nextChunkCount,
              fullParsePending: false,
              recoveryInProgress: false,
              tailParsePartial: remainingFailedPages.length > 0,
              extractionPending: true,
              autoRecoveryPending: false,
              autoRecoveryAt: null,
              autoRecoveryAttemptedAt: attemptedAt,
              autoRecoveredPages: mergedAutoRecoveredPages,
            };
            await tx.$executeRaw(Prisma.sql`
              UPDATE "seller_document"
              SET "chunk_count" = ${nextChunkCount},
                  "parsed_meta" = ${JSON.stringify(nextMeta)}::jsonb,
                  "lease_token" = NULL,
                  "lease_until" = NULL,
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready'
                AND "deleted_at" IS NULL
            `);
            return {
              superseded: false as const,
              reconciledDrafts: reconciled.drafts,
              reconciledFolded: reconciled.foldedDuplicatesCount,
              productCount: mergedCatalogMeta.products.length,
              latestPrevMeta,
            };
          },
          { maxWait: 10_000, timeout: 15_000 },
        );

        activeLeaseToken = undefined;
        if (commitResult.superseded) {
          return {
            documentId: input.documentId,
            attemptedPages: targetPages,
            recoveredPages: [],
            remainingFailedPages: prevFailedPages,
            skipped: true,
          };
        }

        const enriched = await persistCatalogDrafts({
          input,
          uploadedBy: doc.uploadedBy,
          drafts: commitResult.reconciledDrafts,
          productCount: commitResult.productCount,
          extractedPages: runResult.newlyRecoveredPages,
          failedPages: remainingFailedPages,
          metrics: combinedMetrics,
          pulse,
        });
        const prevMetaAfter = commitResult.latestPrevMeta;
        const readNumArray = (v: unknown): number[] =>
          Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x)) : [];
        const mergedExtractedPages = [
          ...new Set([...readNumArray(prevMetaAfter.extractedPages), ...enriched.extractedPages]),
        ].sort((a, b) => a - b);
        const mergedCoveredClaimPages = [
          ...new Set([...readNumArray(prevMetaAfter.coveredClaimPages), ...enriched.coveredClaimPages]),
        ].sort((a, b) => a - b);
        const prevClaimsCount = typeof prevMetaAfter.aiClaimsCount === 'number' ? prevMetaAfter.aiClaimsCount : 0;
        const prevFoldedCount = typeof prevMetaAfter.foldedDuplicatesCount === 'number' ? prevMetaAfter.foldedDuplicatesCount : 0;
        const overallComplete = remainingFailedPages.length === 0 && enriched.extractionComplete;

        await updateParsedMeta(input, {
          ...compactMetricsForMeta(combinedMetrics),
          aiProductsCount: commitResult.productCount,
          aiClaimsCount: prevClaimsCount + enriched.aiClaimsCount,
          foldedDuplicatesCount: prevFoldedCount + commitResult.reconciledFolded + enriched.foldedDuplicatesCount,
          extractionComplete: overallComplete,
          extractionPending: false,
          recoveryInProgress: false,
          tailParsePartial: !overallComplete,
          draftFailure: !enriched.extractionComplete,
          extractedPages: mergedExtractedPages,
          failedExtractionPages: remainingFailedPages,
          skippedExtractionPages: [],
          coveredClaimPages: mergedCoveredClaimPages,
        });

        return {
          documentId: input.documentId,
          attemptedPages: targetPages,
          recoveredPages: runResult.newlyRecoveredPages,
          remainingFailedPages,
          skipped: false,
        };
      } catch (error) {
        await releaseRecoveryLease(false);
        if (signal?.aborted) throw error;
        if (error instanceof Error && error.message === 'DOCUMENT_SUPERSEDED') {
          return {
            documentId: input.documentId,
            attemptedPages: [],
            recoveredPages: [],
            remainingFailedPages: [],
            skipped: true,
          };
        }
        log.warn(
          `seller document incremental recovery error (${input.documentId}): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
      } finally {
        if (recoveryLeaseRenewal) clearInterval(recoveryLeaseRenewal);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },
    /**
     * 恢复工作流重试耗尽或遇到不可恢复异常时的兜底清理：释放租约并清除 autoRecoveryPending / recoveryInProgress，
     * 避免文档永久停留在「等待自动补读」或「读取中」。
     */
    async clearDocumentRecoveryState(input: SellerDocumentRecoveryInput): Promise<void> {
      await deps.prisma
        .withWorkspace(input.workspaceId, async (tx) => {
          const doc = await tx.sellerDocument.findFirst({
            where: { id: input.documentId, workspaceId: input.workspaceId, deletedAt: null },
            select: { parseRevision: true, leaseToken: true, parsedMeta: true },
          });
          if (!doc) return;
          if (
            typeof input.expectedParseRevision === 'number' &&
            doc.parseRevision !== input.expectedParseRevision
          ) {
            return;
          }
          const meta =
            doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
              ? (doc.parsedMeta as Record<string, unknown>)
              : {};
          if (input.expectedRunId && meta.segmentRunId && meta.segmentRunId !== input.expectedRunId) {
            return;
          }
          const releaseLease = !input.preclaimedLeaseToken || doc.leaseToken === input.preclaimedLeaseToken;
          await tx.$executeRaw(Prisma.sql`
            UPDATE "seller_document"
            SET "lease_token" = CASE WHEN ${releaseLease} THEN NULL ELSE "lease_token" END,
                "lease_until" = CASE WHEN ${releaseLease} THEN NULL ELSE "lease_until" END,
                "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || '{"recoveryInProgress":false,"autoRecoveryPending":false,"autoRecoveryAt":null}'::jsonb,
                "updated_at" = now()
            WHERE "id" = ${input.documentId}::uuid
              AND "workspace_id" = ${input.workspaceId}::uuid
              AND "deleted_at" IS NULL
          `);
        })
        .catch(() => undefined);
    },
    /**
     * 工作流重试循环耗尽后仍处于 queued 的文档收口为 failed_terminal，
     * 避免文档永久停在“排队中”转圈（保留原 processing_error_code 供前端展示与一键重试）。
     */
    async finalizeExhaustedSellerDocument(input: SellerDocumentIngestInput): Promise<{ finalized: boolean }> {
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
