import { Context as ActivityContext } from '@temporalio/activity';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import { chunkMarkdown } from '../common/chunker';
import {
  withDocument,
  newMetrics,
  pdfPages,
  readPages,
  InvalidDocument,
  type Metrics,
} from '../common/document-reader';
import { readOffice } from '../common/office-reader';
import type { EmbeddingsClient } from '../infra-clients/embeddings.client';
import type { SellerDocumentsStorage } from './seller-documents.storage';
import {
  MAX_SELLER_DOCUMENT_INGEST_ATTEMPTS,
  MAX_SELLER_DOCUMENT_RETRY_SECONDS,
  LEGACY_PARSER_TASKS_KEY,
  MAX_PDF_PAGES_PER_RUN,
} from './seller-document-ingest-policy';
import { createSellerDocumentPendingCleanupActivities } from './seller-document-pending-cleanup.activities';
import type { SellerDocumentClaimsService } from './seller-document-claims.service';
import { groundDocumentProductsWithSuggestions, type ModelClaimSuggestion } from './seller-document-claim-extractor';
import { analyzeSellerDocumentTextChunks, type SellerDocumentAiProduct } from './seller-document-ai-analyzer';
// The first segment publishes immediately. Subsequent activities append bounded segments.
const MAX_DOCUMENT_BYTES = 200 * 1024 * 1024;
const DEFAULT_EMBED_BATCH = 8;
const MAX_EMBED_BATCH = 32;
const HEARTBEAT_INTERVAL_MS = 5_000;
export const PRIORITY_PDF_PAGES = 15;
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
}
export interface SellerDocumentTailPagesInput extends SellerDocumentIngestInput {
  startPage: number;
  totalPages?: number;
}
export interface SellerDocumentActivityDeps {
  prisma: PrismaService;
  storage: SellerDocumentsStorage;
  embeddings: EmbeddingsClient;
  /** 可选 S2 自动要点草稿抽取器：文档置 ready 后尽力生成带字节原句证据的 NEEDS_REVIEW 草稿。 */
  claims?: Pick<SellerDocumentClaimsService, 'createAssistedDrafts'>;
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
};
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
  async function parseSegment(
    input: SellerDocumentIngestInput,
    key: string,
    mime: string,
    start: number,
    metrics: Metrics,
    signal?: AbortSignal,
    lease?: string,
  ) {
    if (TEXT_MIMES.has(mime)) {
      const content = await deps.storage.getBufferBounded(key, 10 * 1024 * 1024);
      return { markdown: content.toString('utf8'), parsedPages: 1, totalPages: 1, tailPagesPending: false };
    }
    const profile = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
      tx.companyProfile.findFirst({
        where: { id: input.companyId, workspaceId: input.workspaceId },
        select: { name: true },
      }),
    );
    const options = { ...input, metrics, signal, gateway: deps.gateway, names: profile ? [profile.name] : [] };
    const { stream } = await deps.storage.getObjectStream(key);
    return withDocument(
      stream,
      mime === 'application/pdf' ? MAX_DOCUMENT_BYTES : 50 * 1024 * 1024,
      async (file) => {
        if (mime !== 'application/pdf') {
          const office = await readOffice(file, mime, options);
          return { ...office, parsedPages: office.totalPages, tailPagesPending: false };
        }
        const totalPages = await pdfPages(file, signal);
        const parsedPages = Math.min(totalPages, start + PRIORITY_PDF_PAGES - 1);
        let done = 0;
        const markdown = await readPages(file, start, parsedPages, {
          ...options,
          progress: async () => {
            const completed = start - 1 + ++done - metrics.failedPages.length;
            if (!lease) {
              await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
                tx.$executeRaw(Prisma.sql`
            UPDATE seller_document SET parsed_meta = COALESCE(parsed_meta, '{}'::jsonb) ||
              ${JSON.stringify({ totalPages, completedPages: completed, fullParsePending: true })}::jsonb
            WHERE id = ${input.documentId}::uuid AND workspace_id = ${input.workspaceId}::uuid
              AND company_id = ${input.companyId}::uuid AND status = 'ready' AND deleted_at IS NULL
              AND (COALESCE((parsed_meta->>'completedPages')::integer,0) <= ${completed}
                OR ${start} = 1)
          `),
              );
              return;
            }
            await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
              tx.$executeRaw(Prisma.sql`
          UPDATE seller_document SET parsed_meta = ${JSON.stringify({ totalPages, completedPages: completed, ...metrics })}::jsonb
          WHERE id = ${input.documentId}::uuid AND workspace_id = ${input.workspaceId}::uuid
          AND lease_token = ${lease} AND status = 'processing'
          AND COALESCE((parsed_meta->>'completedPages')::integer,0) <= ${completed}
        `),
            );
          },
        });
        return { markdown, totalPages, parsedPages, tailPagesPending: parsedPages < totalPages };
      },
      signal,
    );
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
    // 单遍构建分块索引：确定性过滤跨型号错绑/合并列错位/前缀幻觉，并将已核验产品参数转为带出处的待审建议（遵守 #1292，不直接写正式 offering）。
    const { groundedProducts, suggestionsByChunk: productSuggestionsByChunk } = groundDocumentProductsWithSuggestions(
      allProducts,
      args.chunks,
      Number.MAX_SAFE_INTEGER,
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
        let parsed;
        try {
          parsed = await parseSegment(input, row.object_key, row.mime, 1, metrics, signal, leaseToken);
        } catch (error) {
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
        if (!parsed.markdown.trim() && !parsed.tailPagesPending) {
          const failed = await fail(input, leaseToken, attempt, 'DOCUMENT_NO_CONTENT', {
            terminal: !metrics.failedPages.length,
          });
          return { documentId: input.documentId, ...failed };
        }
        pulse('chunk');
        const chunks = chunkMarkdown(parsed.markdown);
        if (!chunks.length && !parsed.tailPagesPending) {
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
          segmentRunId: activity?.info.workflowExecution?.runId,
          draftFailure: true,
          chunks: chunks.length,
          ...(parsed.tailPagesPending ? { nextUnprocessedPage: parsed.parsedPages + 1 } : {}),
          mode: parsed.tailPagesPending ? 'priority_pages' : 'full',
          ...(parsed.parsedPages !== undefined ? { parsedPages: parsed.parsedPages } : {}),
          ...(parsed.totalPages !== undefined ? { totalPages: parsed.totalPages } : {}),
          fullParsePending: parsed.tailPagesPending,
          ...metrics,
          visionUsed: metrics.visionPages.length > 0,
          completedPages: parsed.parsedPages - metrics.failedPages.length,
          started,
          extractionPending: true,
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
        leaseToken = undefined;
        const filename = resolveDocumentFilename(input.documentId, row.filename, row.mime);
        const enriched = await runPostPublishEnrichment({
          input,
          uploadedBy: row.uploaded_by,
          filename,
          metrics,
          chunks,
          correlationSuffix: `rev${published}`,
          pulse,
          signal,
        });
        const overallExtractionComplete =
          !parsed.tailPagesPending && !metrics.failedPages.length && enriched.extractionComplete;
        await updateParsedMeta(input, {
          ...metrics,
          elapsedMs: Date.now() - started,
          aiProductsCount: enriched.aiProductsCount,
          ...(enriched.aiClaimsCount > 0 ? { aiClaimsCount: enriched.aiClaimsCount } : {}),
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
        };
      } catch (error) {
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
          for (const k of ['modelCalls', 'fallbackCalls', 'costMicrousd', 'unknownCosts'] as const)
            if (typeof previous[k] === 'number') metrics[k] = previous[k];
          for (const k of ['visionPages', 'failedPages', 'reviewPages'] as const)
            if (Array.isArray(previous[k])) metrics[k] = previous[k].filter(Number.isSafeInteger);
        }
        const started = restart || typeof previous.started !== 'number' ? Date.now() : previous.started;
        const segmentStarted = Date.now();
        const filename = resolveDocumentFilename(input.documentId, doc.filename, doc.mime);
        const segment = await parseSegment(input, doc.objectKey, doc.mime, input.startPage, metrics, signal);
        const lastParsedPage = segment.parsedPages;
        const partial = metrics.failedPages.length > 0 || segment.tailPagesPending;
        const rawTailChunks = chunkMarkdown(segment.markdown);

        pulse('tail_embed');
        const embedded = await embedChunks(rawTailChunks, input.workspaceId, pulse, signal);
        if (!embedded.ok) {
          await updateParsedMeta(input, {
            mode: 'full',
            nextUnprocessedPage: input.startPage,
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
              !restart && doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
                ? (doc.parsedMeta as Record<string, unknown>)
                : {};
            const nextMeta: Record<string, unknown> = {
              ...prevMeta,
              ...metrics,
              started,
              segmentRunId: runId,
              draftFailure: true,
              completedPages: lastParsedPage - metrics.failedPages.length,
              extractionComplete: false,
              extractionPending: true,
              visionUsed: metrics.visionPages.length > 0,
              chunks: totalChunks,
              mode: 'full',
              parsedPages: lastParsedPage,
              totalPages: segment.totalPages,
              fullParsePending:
                segment.tailPagesPending && lastParsedPage < (input.resumePage ?? 1) + MAX_PDF_PAGES_PER_RUN - 1,
              nextUnprocessedPage: segment.tailPagesPending ? lastParsedPage + 1 : null,
              tailParsePartial: partial,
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
                  "updated_at" = now()
              WHERE "id" = ${input.documentId}::uuid
                AND "workspace_id" = ${input.workspaceId}::uuid
                AND "status" = 'ready' AND "deleted_at" IS NULL AND "parse_revision" IS NOT DISTINCT FROM ${doc.parseRevision}
                AND "chunk_count" = ${doc.chunkCount}
              RETURNING "parse_revision"
            `);
            if (!rows.length) throw new Error('DOCUMENT_SUPERSEDED');
            return { parseRevision: rows[0].parse_revision, baseSeq };
          },
          { maxWait: 10_000, timeout: 15_000 },
        );
        const tailChunksWithSeq = rawTailChunks.map((chunk, idx) => ({
          seq: persistedTail.baseSeq + idx,
          text: chunk.text,
          meta: chunk.meta,
        }));
        const enriched = await runPostPublishEnrichment({
          input,
          uploadedBy: doc.uploadedBy,
          filename,
          chunks: tailChunksWithSeq,
          chunkSeqs: appendedSeqs,
          metrics,
          correlationSuffix: `tail-rev${persistedTail.parseRevision}-seq${persistedTail.baseSeq}`,
          pulse,
          signal,
        });
        const prevMeta =
          !restart && doc.parsedMeta && typeof doc.parsedMeta === 'object' && !Array.isArray(doc.parsedMeta)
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
        await updateParsedMeta(input, {
          ...metrics,
          elapsedMs: (typeof prevMeta.elapsedMs === 'number' ? prevMeta.elapsedMs : 0) + Date.now() - segmentStarted,
          aiProductsCount: prevProducts + enriched.aiProductsCount,
          aiClaimsCount: prevClaims + enriched.aiClaimsCount,
          extractionComplete,
          extractionPending: segment.tailPagesPending,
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
        return {
          documentId: input.documentId,
          appendedChunks: rawTailChunks.length,
          parsedPages: lastParsedPage,
          totalPages: segment.totalPages,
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
          nextUnprocessedPage: input.startPage,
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
