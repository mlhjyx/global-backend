import { documentFactKey } from '../claim/document-fact-key';
import { hasValidQuoteBoundaries } from '../company/claim-evidence-grounding';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestContext } from '../auth/request-context';
import {
  documentClaimBindingHash,
  documentClaimOriginKey,
  documentClaimQuoteBytes,
  documentClaimRequestDigest,
  documentClaimStatementDigest,
  DocumentClaimBasisError,
  isArchivedSellerDocumentChunk,
  loadDocumentClaimBindingInTransaction,
  parseDocumentClaimSourceRef,
  validDocumentClaimStatement,
  validDocumentClaimType,
  verifyDocumentClaimReference,
  type DocumentClaimSourceRef,
} from '../claim/document-claim-basis';
import type { ChunkSourceKind } from '../common/chunker';
import {
  computeClaimCandidateSemanticKey,
  extractDeterministicDocumentClaims,
  proposeDocumentClaimCandidates,
  readChunkProvenance,
  type DocumentClaimExtractionSource,
  type ExtractedDocumentClaimCandidate,
  type ModelClaimSuggestion,
} from './seller-document-claim-extractor';
import type { CatalogDraftSpec } from './catalog-drafts';
import { readChunkHeadingPath } from '../company/claim-evidence-grounding';

export interface AdditionalClaimEvidenceRef {
  readonly chunkSeq: number;
  readonly pageNumber?: number;
  readonly quoteDigest: string;
}

export interface SuggestedDocumentClaimItem {
  readonly reference: DocumentClaimSourceRef;
  readonly type: string;
  readonly statement: string;
  readonly quote: string;
  readonly quoteDigest: string;
  readonly statementDigest: string;
  readonly bindingHash: string;
  readonly requestDigest: string;
  readonly confidence: number;
  readonly extractionSource: DocumentClaimExtractionSource;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
  readonly additionalSources?: readonly AdditionalClaimEvidenceRef[];
  readonly context: Record<string, unknown> | null;
}

export interface CreateDocumentClaimDraftProvenance {
  readonly confidence?: number;
  readonly extractionSource?: DocumentClaimExtractionSource;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
  readonly additionalChunkSeqs?: readonly number[];
}

export interface SuggestDocumentClaimsOptions {
  readonly chunkSeqs?: readonly number[];
  readonly automatic?: boolean;
  readonly maxChunks?: number;
  readonly maxCandidates?: number;
  readonly modelSuggestionsByChunk?: ReadonlyMap<number, readonly ModelClaimSuggestion[]>;
}

const MAX_ASSISTED_CHUNKS = 120;
const DEFAULT_ASSISTED_CHUNKS = 20;
const MAX_ASSISTED_CANDIDATES = 80;
const DEFAULT_ASSISTED_CANDIDATES = 20;
const VISION_DRAFT_CONFIDENCE_CAP = 0.75;
const OCR_DRAFT_CONFIDENCE_CAP = 0.72;
const AUTOMATED_TEXT_DRAFT_CONFIDENCE_CAP = 0.95;
const MODEL_GENERATED_PROVENANCE_RE =
  /:via=(?:model_verified|vision_transcribed|ocr_transcribed|rule)(?::|$)/u;

/**
 * B1-12 视觉读图直出结构化待审正式上线时间点（UTC）。
 * 整份重新解析时，早于该时间点、状态为 NEEDS_REVIEW、未人工核验（verified_by 为空）、
 * 证据版本低于新版本且不含 `:via=` 来源标记的旧链路遗留待审，与新版模型待审一并作废为 EXPIRED。
 */
export const B1_12_LEGACY_DRAFT_CUTOFF = new Date('2026-12-15T02:30:00Z');

export interface RetiredSupersededDraftsResult {
  readonly totalRetiredCount: number;
  readonly modelRetiredCount: number;
  readonly legacyRetiredCount: number;
}

/** 区分模型/管线自动生成的文档草稿与用户手写摘录草稿（:via=manual）；重解析只作废前者。 */
export function isModelGeneratedDocumentEvidenceUrl(sourceUrl: string | null | undefined): boolean {
  return typeof sourceUrl === 'string' && MODEL_GENERATED_PROVENANCE_RE.test(sourceUrl);
}

function hasAnyViaProvenanceTag(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.includes(':via=');
}

/**
 * 判定是否为 B1-12 上线前旧链路遗留待审：
 * - 状态为 NEEDS_REVIEW 且 verifiedBy 为空；
 * - originKey、evidence.sourceUrl、knowledge_source.uri 均不含 `:via=`（天然排除 `:via=manual` 与新版模型标签）；
 * - createdAt 严格早于 B1_12_LEGACY_DRAFT_CUTOFF（2026-12-15T02:30:00Z）。
 */
export function isLegacyPreB112DocumentDraft(input: {
  readonly originKey: string | null | undefined;
  readonly evidenceSourceUrl?: string | null | undefined;
  readonly sourceUri?: string | null | undefined;
  readonly createdAt: Date;
  readonly verifiedBy?: string | null | undefined;
  readonly status?: string | null | undefined;
}): boolean {
  if (input.status !== undefined && input.status !== 'NEEDS_REVIEW') return false;
  if (input.verifiedBy !== undefined && input.verifiedBy !== null) return false;
  if (
    hasAnyViaProvenanceTag(input.originKey) ||
    hasAnyViaProvenanceTag(input.evidenceSourceUrl) ||
    hasAnyViaProvenanceTag(input.sourceUri)
  ) {
    return false;
  }
  return input.createdAt.getTime() < B1_12_LEGACY_DRAFT_CUTOFF.getTime();
}

/** 生成重解析作废旧待审的可读提示；含升级前旧版遗留待审时分开注明条数。 */
export function formatRetiredDraftNotice(
  retiredDraftCount: number,
  legacyRetiredDraftCount = 0,
): string | null {
  if (!Number.isSafeInteger(retiredDraftCount) || retiredDraftCount <= 0) return null;
  const legacyCount =
    Number.isSafeInteger(legacyRetiredDraftCount) && legacyRetiredDraftCount > 0
      ? Math.min(legacyRetiredDraftCount, retiredDraftCount)
      : 0;
  if (legacyCount > 0) {
    return `重新解析后 ${retiredDraftCount} 条旧待审已由新结果替换，其中 ${legacyCount} 条为升级前旧版待审`;
  }
  return `重新解析后 ${retiredDraftCount} 条旧待审已由新结果替换`;
}

/**
 * 整份重解析生成新版待审时，在同一事务内（或新草稿全部写入成功后）作废旧版未审草稿：
 * - 作废新版模型生成的 NEEDS_REVIEW 草稿（evidence.sourceUrl 含 :via=model_verified|vision_transcribed|ocr_transcribed|rule）；
 * - 同时作废 B1-12 上线前旧链路遗留的 NEEDS_REVIEW 草稿（无 :via=、verified_by 为空、created_at 早于 B1_12_LEGACY_DRAFT_CUTOFF、parse_revision < newParseRevision）；
 * - 绝不碰已批准事实（APPROVED）、绝不碰用户手写摘录草稿（:via=manual）、绝不碰上线时间点及之后创建且无 :via= 的记录；
 * - 不自动关闭任何未决知识冲突（KnowledgeConflict 保持 OPEN，避免解除已批准事实的冲突暂停）。
 */
export async function retireSupersededModelDraftsInTransaction(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  documentId: string,
  newParseRevision: number,
): Promise<RetiredSupersededDraftsResult> {
  const staleRefs = await tx.claimDocumentEvidence.findMany({
    where: {
      workspaceId,
      companyId,
      documentId,
      parseRevision: { lt: newParseRevision },
      claim: { status: 'NEEDS_REVIEW', verifiedBy: null },
    },
    select: {
      claimId: true,
      evidence: { select: { sourceUrl: true } },
      claim: {
        select: {
          originKey: true,
          createdAt: true,
          status: true,
          verifiedBy: true,
          source: { select: { uri: true } },
        },
      },
    },
  });
  const modelClaimIdSet = new Set<string>();
  const legacyClaimIdSet = new Set<string>();
  for (const ref of staleRefs) {
    if (isModelGeneratedDocumentEvidenceUrl(ref.evidence?.sourceUrl)) {
      modelClaimIdSet.add(ref.claimId);
      continue;
    }
    if (
      ref.claim &&
      isLegacyPreB112DocumentDraft({
        originKey: ref.claim.originKey,
        evidenceSourceUrl: ref.evidence?.sourceUrl,
        sourceUri: ref.claim.source?.uri,
        createdAt: ref.claim.createdAt,
        verifiedBy: ref.claim.verifiedBy,
        status: ref.claim.status,
      })
    ) {
      legacyClaimIdSet.add(ref.claimId);
    }
  }
  const modelClaimIds = [...modelClaimIdSet];
  const legacyClaimIds = [...legacyClaimIdSet].filter((id) => !modelClaimIdSet.has(id));
  if (modelClaimIds.length === 0 && legacyClaimIds.length === 0) {
    return { totalRetiredCount: 0, modelRetiredCount: 0, legacyRetiredCount: 0 };
  }
  let modelRetiredCount = 0;
  if (modelClaimIds.length > 0) {
    const retiredModel = await tx.claim.updateMany({
      where: {
        id: { in: modelClaimIds },
        workspaceId,
        companyId,
        status: 'NEEDS_REVIEW',
        verifiedBy: null,
      },
      data: {
        status: 'EXPIRED',
        version: { increment: 1 },
      },
    });
    modelRetiredCount = retiredModel.count;
  }
  let legacyRetiredCount = 0;
  if (legacyClaimIds.length > 0) {
    const retiredLegacy = await tx.claim.updateMany({
      where: {
        id: { in: legacyClaimIds },
        workspaceId,
        companyId,
        status: 'NEEDS_REVIEW',
        verifiedBy: null,
        createdAt: { lt: B1_12_LEGACY_DRAFT_CUTOFF },
      },
      data: {
        status: 'EXPIRED',
        version: { increment: 1 },
      },
    });
    legacyRetiredCount = retiredLegacy.count;
  }
  return {
    totalRetiredCount: modelRetiredCount + legacyRetiredCount,
    modelRetiredCount,
    legacyRetiredCount,
  };
}

function buildDocumentEvidenceProvenanceUri(args: {
  readonly documentId: string;
  readonly parseRevision: number;
  readonly chunkSeq: number;
  readonly pageNumber?: number;
  readonly sourceKind?: ChunkSourceKind;
  readonly extractionSource?: DocumentClaimExtractionSource | 'manual';
  readonly pageImageSha256?: string;
  readonly additionalChunkSeqs?: readonly number[];
}): string {
  const parts = [`rev${args.parseRevision}`, `chunk${args.chunkSeq}`];
  if (args.pageNumber !== undefined) parts.push(`p${args.pageNumber}`);
  if (args.sourceKind) parts.push(`src=${args.sourceKind}`);
  if (args.extractionSource) parts.push(`via=${args.extractionSource}`);
  if (args.pageImageSha256 && /^[0-9a-f]{64}$/u.test(args.pageImageSha256)) {
    parts.push(`img=${args.pageImageSha256}`);
  }
  if (args.additionalChunkSeqs && args.additionalChunkSeqs.length > 0) {
    const extras = [...new Set(args.additionalChunkSeqs.filter((s) => s !== args.chunkSeq))]
      .sort((a, b) => a - b)
      .slice(0, 8);
    if (extras.length > 0) parts.push(`refs=${extras.join(',')}`);
  }
  return `seller-document:${args.documentId}#${parts.join(':')}`;
}

function resolveDraftProvenanceAndConfidence(
  chunkMeta: unknown,
  hint?: CreateDocumentClaimDraftProvenance,
): {
  readonly sourceKind: ChunkSourceKind;
  readonly extractionSource: DocumentClaimExtractionSource | 'manual';
  readonly confidence: number;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
} {
  const chunkProv = readChunkProvenance(chunkMeta);
  const sourceKind: ChunkSourceKind = chunkProv.sourceKind ?? hint?.sourceKind ?? 'text_layer';
  const pageNumber = chunkProv.pageNumber ?? hint?.pageNumber;
  const pageImageSha256 = chunkProv.pageImageSha256 ?? hint?.pageImageSha256;
  const rawConf =
    typeof hint?.confidence === 'number' && Number.isFinite(hint.confidence)
      ? Math.max(0.1, Math.min(1, hint.confidence))
      : undefined;

  // 识图/OCR 派生分块绝不可标成与文字层同等的 model_verified，也不得把置信度写为 1
  if (sourceKind === 'vision_ocr') {
    return {
      sourceKind,
      extractionSource: hint?.extractionSource ? 'vision_transcribed' : 'manual',
      confidence: Math.min(rawConf ?? 0.7, VISION_DRAFT_CONFIDENCE_CAP),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      ...(pageImageSha256 ? { pageImageSha256 } : {}),
    };
  }
  if (sourceKind === 'ocr_force') {
    return {
      sourceKind,
      extractionSource: hint?.extractionSource ? 'ocr_transcribed' : 'manual',
      confidence: Math.min(rawConf ?? 0.65, OCR_DRAFT_CONFIDENCE_CAP),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      ...(pageImageSha256 ? { pageImageSha256 } : {}),
    };
  }
  if (hint?.extractionSource) {
    return {
      sourceKind,
      extractionSource: hint.extractionSource,
      confidence: Math.min(rawConf ?? 0.85, AUTOMATED_TEXT_DRAFT_CONFIDENCE_CAP),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      ...(pageImageSha256 ? { pageImageSha256 } : {}),
    };
  }
  return {
    sourceKind,
    extractionSource: 'manual',
    confidence: rawConf ?? 1,
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(pageImageSha256 ? { pageImageSha256 } : {}),
  };
}

type Tx = Prisma.TransactionClient;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function contextMeta(meta: unknown): Record<string, unknown> | null {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null;
  try {
    return JSON.stringify(meta).length <= 4096 ? (meta as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
function assertQuoteBoundary(text: string, startByte: number, quote: string): void {
  const start = Buffer.from(text).subarray(0, startByte).toString('utf8').length;
  if (!hasValidQuoteBoundaries(text, start, start + quote.length)) {
    throw new DocumentClaimBasisError('INVALID_DOCUMENT_CLAIM_REF');
  }
}

function basisError(error: unknown): never {
  if (error instanceof DocumentClaimBasisError) {
    const status =
      error.code === 'INVALID_DOCUMENT_CLAIM_REF' || error.code === 'DOCUMENT_CLAIM_QUOTE_TOO_LARGE'
        ? 400
        : 409;
    const payload = { error: { code: error.code, message: 'document claim reference is not usable' } };
    if (status === 400) throw new BadRequestException(payload);
    throw new ConflictException(payload);
  }
  throw error;
}

@Injectable()
export class SellerDocumentClaimsService {
  constructor(private readonly prisma: PrismaService) {}

  async readChunk(ctx: RequestContext, companyId: string, documentId: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new BadRequestException({
      error: { code: 'INVALID_DOCUMENT_CHUNK_SEQ', message: 'chunk seq must be a nonnegative integer' },
    });
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const document = await this.loadDocument(tx, ctx, companyId, documentId, true);
      const chunk = await tx.sellerDocumentChunk.findFirst({
        where: { workspaceId: ctx.workspaceId, documentId, seq },
        select: { seq: true, text: true, meta: true },
      });
      if (!chunk || isArchivedSellerDocumentChunk(chunk.meta))
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'chunk not found' } });
      return {
        documentId,
        documentContentHash: document.contentHash!,
        parseRevision: document.parseRevision!,
        chunkSeq: chunk.seq,
        chunkTextHash: sha256(chunk.text),
        text: chunk.text,
        context: contextMeta(chunk.meta),
      };
    });
  }

  async preview(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    input: { reference: unknown; type: string; statement: string },
  ) {
    const reference = this.parseReference(documentId, input);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) =>
      this.previewInTransaction(tx, ctx, companyId, reference, input.type, input.statement),
    );
  }

  async createDraft(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    input: {
      reference: unknown;
      type: string;
      statement: string;
      requestDigest: string;
      provenance?: CreateDocumentClaimDraftProvenance;
    },
  ) {
    const reference = this.parseReference(documentId, input);
    const requestDigest = documentClaimRequestDigest({
      workspaceId: ctx.workspaceId,
      companyId,
      requesterId: ctx.userId,
      reference,
      type: input.type,
      statement: input.statement,
    });
    if (typeof input.requestDigest !== 'string' || input.requestDigest !== requestDigest) {
      throw new ConflictException({
        error: { code: 'DOCUMENT_CLAIM_REQUEST_MISMATCH', message: 'request digest does not match the current request' },
      });
    }
    try {
      return await this.prisma.withWorkspace(ctx.workspaceId, async (tx) =>
        this.createInTransaction(
          tx,
          ctx,
          companyId,
          reference,
          input.type,
          input.statement,
          requestDigest,
          input.provenance,
        ),
      );
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw basisError(error);
      // Concurrent identical origin: replay the winner under current scope.
      return this.prisma.withWorkspace(ctx.workspaceId, async (tx) =>
        this.replayByOrigin(tx, ctx, companyId, reference, input.type, input.statement),
      );
    }
  }

  /**
   * S2 辅助抽取候选（纯只读）：遍历当前 ready 文档分块，按型号/字段/条件/值跨分块折叠重复并保留多份出处，
   * 按页轮转分配待审配额（防止前几页挤占全册额度），附带完整 S1a reference / bindingHash / requestDigest 与逐条来源溯源，绝不写库或绕过人审。
   */
  async suggestClaimCandidates(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    opts: SuggestDocumentClaimsOptions = {},
  ): Promise<{
    documentId: string;
    parseRevision: number;
    scannedChunks: number;
    droppedModelSuggestions: number;
    foldedDuplicatesCount: number;
    truncatedCandidatesCount: number;
    coveredPages: number[];
    candidates: SuggestedDocumentClaimItem[];
  }> {
    const maxChunks = opts.automatic ? opts.chunkSeqs?.length : Math.max(1, Math.min(opts.maxChunks ?? DEFAULT_ASSISTED_CHUNKS, MAX_ASSISTED_CHUNKS));
    const maxCandidates = opts.automatic ? Number.MAX_SAFE_INTEGER : Math.max(
      1,
      Math.min(opts.maxCandidates ?? DEFAULT_ASSISTED_CANDIDATES, MAX_ASSISTED_CANDIDATES),
    );
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const document = await this.loadDocument(tx, ctx, companyId, documentId, true);
      const allChunks = await tx.sellerDocumentChunk.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          documentId,
          ...(opts.chunkSeqs?.length ? { seq: { in: [...opts.chunkSeqs] } } : { seq: { gte: 0 } }),
        },
        select: { documentId: true, seq: true, text: true, meta: true },
        orderBy: { seq: 'asc' },
      });
      const activeChunks = allChunks.filter((c) => !isArchivedSellerDocumentChunk(c.meta));
      const chunks = maxChunks ? activeChunks.slice(0, maxChunks) : activeChunks;
      return {document,chunks};
    }).then(async ({document,chunks}) => {
      // Release the tenant transaction before CPU-bound work. Every draft write
      // re-reads the current document and verifies its exact quoted bytes.
      let droppedModelSuggestions = 0;
      let foldedDuplicatesCount = 0;
      const chunkHashes = new Map<number, string>();
      const getChunkHash = (seq: number, text: string) => {
        let h = chunkHashes.get(seq);
        if (!h) {
          h = sha256(text);
          chunkHashes.set(seq, h);
        }
        return h;
      };

      type ChunkRow = (typeof chunks)[number];
      interface FoldedEntry {
        readonly semanticKey: string;
        chunk: ChunkRow;
        cand: ExtractedDocumentClaimCandidate;
        readonly pageKey: string;
        readonly pageSort: number;
        readonly additionalSources: AdditionalClaimEvidenceRef[];
      }

      const sourceRank = (src?: ChunkSourceKind): number =>
        src === 'text_layer' || src === undefined ? 2 : src === 'vision_ocr' ? 1 : 0;

      const buildItem = (entry: FoldedEntry): SuggestedDocumentClaimItem => {
        const { chunk, cand, additionalSources } = entry;
        const chunkTextHash = getChunkHash(chunk.seq, chunk.text);
        const reference: DocumentClaimSourceRef = Object.freeze({
          documentId: document.id,
          documentContentHash: document.contentHash!,
          parseRevision: document.parseRevision!,
          chunkSeq: chunk.seq,
          chunkTextHash,
          quoteStartByte: cand.quoteStartByte,
          quoteEndByte: cand.quoteEndByte,
        });
        const verified = verifyDocumentClaimReference({
          document,
          chunk,
          evidenceSnippet: null,
          reference,
          context: { workspaceId: ctx.workspaceId, companyId },
          allowArchivedRevision: false,
        });
        const statementDigest = documentClaimStatementDigest(cand.statement);
        const bindingHash = documentClaimBindingHash({
          documentId: reference.documentId,
          documentContentHash: reference.documentContentHash,
          parseRevision: reference.parseRevision,
          chunkSeq: reference.chunkSeq,
          chunkTextHash: verified.chunkTextHash,
          quoteStartByte: reference.quoteStartByte,
          quoteEndByte: reference.quoteEndByte,
          quoteDigest: verified.quoteDigest,
          type: cand.type,
          statementDigest,
        });
        const requestDigest = documentClaimRequestDigest({
          workspaceId: ctx.workspaceId,
          companyId,
          requesterId: ctx.userId,
          reference,
          type: cand.type,
          statement: cand.statement,
        });
        const chunkProv = readChunkProvenance(chunk.meta);
        const sourceKind = cand.sourceKind ?? chunkProv.sourceKind;
        const pageNumber = cand.pageNumber ?? chunkProv.pageNumber;
        const pageImageSha256 = cand.pageImageSha256 ?? chunkProv.pageImageSha256;
        const baseCtx = contextMeta(chunk.meta);
        const mergedCtx: Record<string, unknown> | null =
          baseCtx || additionalSources.length > 0 || sourceKind || pageImageSha256
            ? {
                ...(baseCtx ?? {}),
                ...(sourceKind ? { sourceKind } : {}),
                ...(pageNumber !== undefined ? { pageNumber } : {}),
                ...(pageImageSha256 ? { pageImageSha256 } : {}),
                ...(additionalSources.length > 0
                  ? {
                      additionalSources,
                      evidenceCount: 1 + additionalSources.length,
                    }
                  : {}),
              }
            : null;
        return {
          reference,
          type: cand.type,
          statement: cand.statement,
          quote: verified.quote,
          quoteDigest: verified.quoteDigest,
          statementDigest,
          bindingHash,
          requestDigest,
          confidence: cand.confidence,
          extractionSource: cand.extractionSource,
          ...(sourceKind ? { sourceKind } : {}),
          ...(pageNumber !== undefined ? { pageNumber } : {}),
          ...(pageImageSha256 ? { pageImageSha256 } : {}),
          ...(additionalSources.length > 0 ? { additionalSources } : {}),
          context: mergedCtx,
        };
      };

      const foldIntoMap = (
        targetMap: Map<string, FoldedEntry>,
        excludeSemanticKeys: ReadonlySet<string>,
        chunk: ChunkRow,
        cand: ExtractedDocumentClaimCandidate,
      ) => {
        const chunkProv = readChunkProvenance(chunk.meta);
        const effectiveSourceKind = cand.sourceKind ?? chunkProv.sourceKind;
        const effectivePage = cand.pageNumber ?? chunkProv.pageNumber;
        const semanticKey = computeClaimCandidateSemanticKey({
          type: cand.type,
          statement: cand.statement,
          sourceKind: effectiveSourceKind,
        });
        if (excludeSemanticKeys.has(semanticKey)) {
          foldedDuplicatesCount += 1;
          return;
        }
        const existing = targetMap.get(semanticKey);
        if (!existing) {
          targetMap.set(semanticKey, {
            semanticKey,
            chunk,
            cand,
            pageKey: effectivePage !== undefined ? `p:${effectivePage}` : `s:${chunk.seq}`,
            pageSort: effectivePage ?? 100_000 + chunk.seq,
            additionalSources: [],
          });
          return;
        }
        foldedDuplicatesCount += 1;
        const existingSrcRank = sourceRank(existing.cand.sourceKind ?? readChunkProvenance(existing.chunk.meta).sourceKind);
        const incomingSrcRank = sourceRank(effectiveSourceKind);
        const preferIncoming =
          incomingSrcRank > existingSrcRank ||
          (incomingSrcRank === existingSrcRank && cand.confidence > existing.cand.confidence);
        if (preferIncoming) {
          const prevPage = existing.cand.pageNumber ?? readChunkProvenance(existing.chunk.meta).pageNumber;
          if (
            !existing.additionalSources.some(
              (r) => r.chunkSeq === existing.chunk.seq && r.quoteDigest === existing.cand.quoteDigest,
            )
          ) {
            existing.additionalSources.push({
              chunkSeq: existing.chunk.seq,
              ...(prevPage !== undefined ? { pageNumber: prevPage } : {}),
              quoteDigest: existing.cand.quoteDigest,
            });
          }
          existing.chunk = chunk;
          existing.cand = cand;
        } else if (
          (existing.chunk.seq !== chunk.seq || existing.cand.quoteDigest !== cand.quoteDigest) &&
          !existing.additionalSources.some(
            (r) => r.chunkSeq === chunk.seq && r.quoteDigest === cand.quoteDigest,
          )
        ) {
          existing.additionalSources.push({
            chunkSeq: chunk.seq,
            ...(effectivePage !== undefined ? { pageNumber: effectivePage } : {}),
            quoteDigest: cand.quoteDigest,
          });
        }
      };

      const selectRoundRobinByPage = (entries: FoldedEntry[], limit: number): FoldedEntry[] => {
        if (limit <= 0 || entries.length === 0) return [];
        if (entries.length <= limit) return entries;
        const byPage = new Map<string, { pageSort: number; list: FoldedEntry[] }>();
        for (const entry of entries) {
          let bucket = byPage.get(entry.pageKey);
          if (!bucket) {
            bucket = { pageSort: entry.pageSort, list: [] };
            byPage.set(entry.pageKey, bucket);
          }
          bucket.list.push(entry);
        }
        const orderedBuckets = [...byPage.values()].sort((a, b) => a.pageSort - b.pageSort);
        const typePriority = (t: string): number =>
          t === 'param' ? 3 : t === 'certification' ? 2 : t === 'moq' || t === 'lead_time' ? 2 : 1;
        for (const bucket of orderedBuckets) {
          bucket.list.sort(
            (a, b) =>
              b.cand.confidence - a.cand.confidence ||
              typePriority(b.cand.type) - typePriority(a.cand.type) ||
              a.chunk.seq - b.chunk.seq,
          );
        }
        const picked: FoldedEntry[] = [];
        let round = 0;
        while (picked.length < limit) {
          let addedInRound = 0;
          for (const bucket of orderedBuckets) {
            if (picked.length >= limit) break;
            if (round < bucket.list.length) {
              picked.push(bucket.list[round]!);
              addedInRound += 1;
            }
          }
          if (addedInRound === 0) break;
          round += 1;
        }
        picked.sort((a, b) => a.pageSort - b.pageSort || a.chunk.seq - b.chunk.seq);
        return picked;
      };

      // 阶段 1：收集并折叠全部模型/识图建议（跨分块去重并保留多份出处），按页轮转分配代表事实配额
      const modelFoldedMap = new Map<string, FoldedEntry>();
      const hasModelSuggestions = Boolean(opts.modelSuggestionsByChunk && opts.modelSuggestionsByChunk.size > 0);
      if (hasModelSuggestions) {
        const emptyExclude = new Set<string>();
        for (const chunk of chunks) {
          if (opts.automatic) await new Promise<void>(resolve => setImmediate(resolve));
          const sugList = opts.modelSuggestionsByChunk?.get(chunk.seq);
          if (!sugList || sugList.length === 0) continue;
          const headingPath = readChunkHeadingPath(chunk.meta);
          const chunkProv = readChunkProvenance(chunk.meta);
          const proposal = proposeDocumentClaimCandidates(chunk.text, sugList, {
            maxCandidates,
            skipDeterministic: true,
            ...(headingPath ? { headingPath } : {}),
            ...(chunkProv.sourceKind ? { sourceKind: chunkProv.sourceKind } : {}),
            ...(chunkProv.pageNumber !== undefined ? { pageNumber: chunkProv.pageNumber } : {}),
            ...(chunkProv.pageImageSha256 ? { pageImageSha256: chunkProv.pageImageSha256 } : {}),
          });
          droppedModelSuggestions += proposal.droppedModelSuggestions;
          for (const cand of proposal.candidates) {
            foldIntoMap(modelFoldedMap, emptyExclude, chunk, cand);
          }
        }
      }

      const modelEntries = [...modelFoldedMap.values()];
      const selectedModelEntries = selectRoundRobinByPage(modelEntries, maxCandidates);
      let truncatedCandidatesCount = Math.max(0, modelEntries.length - selectedModelEntries.length);

      // 阶段 2：若尚有余额，收集确定性候选（排除已入选语义键）并按页轮转补齐
      const remainingBudget = Math.max(0, maxCandidates - selectedModelEntries.length);
      let selectedDetEntries: FoldedEntry[] = [];
      if (remainingBudget > 0) {
        const modelKeys = new Set(modelFoldedMap.keys());
        const detFoldedMap = new Map<string, FoldedEntry>();
        for (const chunk of chunks) {
          if (opts.automatic) await new Promise<void>(resolve => setImmediate(resolve));
          const headingPath = readChunkHeadingPath(chunk.meta);
          const chunkProv = readChunkProvenance(chunk.meta);
          const detList = extractDeterministicDocumentClaims(chunk.text, {
            maxCandidates: opts.automatic ? Number.MAX_SAFE_INTEGER : 12,
            ...(headingPath ? { headingPath } : {}),
            ...(chunkProv.sourceKind ? { sourceKind: chunkProv.sourceKind } : {}),
            ...(chunkProv.pageNumber !== undefined ? { pageNumber: chunkProv.pageNumber } : {}),
            ...(chunkProv.pageImageSha256 ? { pageImageSha256: chunkProv.pageImageSha256 } : {}),
          });
          for (const cand of detList) {
            foldIntoMap(detFoldedMap, modelKeys, chunk, cand);
          }
        }
        const detEntries = [...detFoldedMap.values()];
        selectedDetEntries = selectRoundRobinByPage(detEntries, remainingBudget);
        truncatedCandidatesCount += Math.max(0, detEntries.length - selectedDetEntries.length);
      }

      const candidates = [...selectedModelEntries, ...selectedDetEntries].map(buildItem);
      const coveredPagesSet = new Set<number>();
      for (const c of candidates) {
        if (c.pageNumber !== undefined) coveredPagesSet.add(c.pageNumber);
      }

      return {
        documentId: document.id,
        parseRevision: document.parseRevision!,
        scannedChunks: chunks.length,
        droppedModelSuggestions,
        foldedDuplicatesCount,
        truncatedCandidatesCount,
        coveredPages: [...coveredPagesSet].sort((a, b) => a - b),
        candidates,
      };
    });
  }

  /**
   * S2 辅助批量落库：每条经复核的候选严格走 S1a `createInTransaction` 创建 `NEEDS_REVIEW` 草稿，
   * 完整传递来源（文字层/识图转写）、页码、页图摘要与真实置信度（绝不写死 1），同 origin 并发安全幂等重放，绝不自动批准或绕过 proof v4 人审门。
   */
  async createAssistedDrafts(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    opts: SuggestDocumentClaimsOptions = {},
  ) {
    const suggested = await this.suggestClaimCandidates(ctx, companyId, documentId, opts);
    const created: Array<Awaited<ReturnType<SellerDocumentClaimsService['createDraft']>>> = [];
    const prior = opts.automatic ? await this.prisma.withWorkspace(ctx.workspaceId, tx =>
      tx.claim.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          companyId,
          documentClaimEvidence: { some: {} },
          // 排除因文档重解析自动作废的旧版未审草稿，避免阻断新版重建；已批准事实仍在去重集合内不重复出待审。
          NOT: {
            status: 'EXPIRED',
            verifiedBy: null,
            documentClaimEvidence: {
              some: { documentId, parseRevision: { lt: suggested.parseRevision } },
            },
          },
        },
        select: { type: true, statement: true },
      })) : [];
    const key = (claim: {type:string;statement:string}) => claim.type + ':' + documentFactKey(claim.statement);
    const seen = new Set(prior.map(key));
    let duplicates = 0;
    for (const candidate of suggested.candidates) {
      if (opts.automatic && seen.has(key(candidate))) { duplicates++; continue; }
      seen.add(key(candidate));
      created.push(
        await this.createDraft(ctx, companyId, documentId, {
          reference: candidate.reference,
          type: candidate.type,
          statement: candidate.statement,
          requestDigest: candidate.requestDigest,
          provenance: {
            confidence: candidate.confidence,
            extractionSource: candidate.extractionSource,
            ...(candidate.sourceKind ? { sourceKind: candidate.sourceKind } : {}),
            ...(candidate.pageNumber !== undefined ? { pageNumber: candidate.pageNumber } : {}),
            ...(candidate.pageImageSha256 ? { pageImageSha256: candidate.pageImageSha256 } : {}),
            ...(candidate.additionalSources?.length
              ? { additionalChunkSeqs: candidate.additionalSources.map((s) => s.chunkSeq) }
              : {}),
          },
        }),
      );
    }
    return {
      documentId: suggested.documentId,
      parseRevision: suggested.parseRevision,
      scannedChunks: suggested.scannedChunks,
      droppedModelSuggestions: suggested.droppedModelSuggestions,
      foldedDuplicatesCount: suggested.foldedDuplicatesCount + duplicates,
      truncatedCandidatesCount: suggested.truncatedCandidatesCount,
      coveredPages: suggested.coveredPages,
      drafts: created,
    };
  }

  /**
   * Direct catalog draft persistence: writes merged per-product (with parameter table)
   * and per-company-fact `NEEDS_REVIEW` drafts through the exact S1a `createInTransaction` path
   * inside one ACID transaction; when `retireSupersededBeforeRevision` is given, retires prior
   * model-generated `NEEDS_REVIEW` drafts in the same transaction so a write failure never wipes
   * existing pending claims.
   */
  async createCatalogDrafts(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    draftSpecs: readonly CatalogDraftSpec[],
    options?: { retireSupersededBeforeRevision?: number },
  ) {
    const retireBefore = options?.retireSupersededBeforeRevision;
    if (draftSpecs.length === 0) {
      let retired: RetiredSupersededDraftsResult = {
        totalRetiredCount: 0,
        modelRetiredCount: 0,
        legacyRetiredCount: 0,
      };
      if (typeof retireBefore === 'number' && Number.isSafeInteger(retireBefore) && retireBefore > 1) {
        retired = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
          retireSupersededModelDraftsInTransaction(tx, ctx.workspaceId, companyId, documentId, retireBefore),
        );
      }
      return {
        documentId,
        parseRevision: 0,
        foldedDuplicatesCount: 0,
        coveredPages: [] as number[],
        drafts: [] as Array<Awaited<ReturnType<SellerDocumentClaimsService['createDraft']>>>,
        retiredDraftCount: retired.totalRetiredCount,
        legacyRetiredDraftCount: retired.legacyRetiredCount,
      };
    }
    const seqs = [...new Set(draftSpecs.map((d) => d.chunkSeq).filter((s) => Number.isSafeInteger(s) && s >= 0))];
    return this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
        const document = await this.loadDocument(tx, ctx, companyId, documentId, true);
        const chunks = await tx.sellerDocumentChunk.findMany({
          where: { workspaceId: ctx.workspaceId, documentId, seq: { in: seqs } },
          select: { documentId: true, seq: true, text: true, meta: true },
        });
        const prior = await tx.claim.findMany({
          where: {
            workspaceId: ctx.workspaceId,
            companyId,
            OR: [
              {
                documentClaimEvidence: {
                  some: {
                    OR: [
                      { documentId: { not: documentId } },
                      { parseRevision: document.parseRevision! },
                    ],
                  },
                },
              },
              // 同文档旧版本已批准的事实仍有效（走存档分块核验），重解析不得再次生成重复待审草稿。
              {
                status: 'APPROVED',
                documentClaimEvidence: {
                  some: { documentId },
                },
              },
              // 同文档用户手写摘录草稿（:via=manual）重解析不作废，避免生成重复待审。
              {
                status: 'NEEDS_REVIEW',
                documentClaimEvidence: {
                  some: {
                    documentId,
                    evidence: { sourceUrl: { contains: ':via=manual' } },
                  },
                },
              },
            ],
          },
          select: { type: true, statement: true },
        });

        const chunkBySeq = new Map(
          chunks.filter((c) => c.seq >= 0 && !isArchivedSellerDocumentChunk(c.meta)).map((c) => [c.seq, c]),
        );
        const chunkHashes = new Map<number, string>();
        const dedupKey = (claim: { type: string; statement: string }) =>
          claim.type + ':' + documentFactKey(claim.statement);
        const seen = new Set(prior.map(dedupKey));
        const created: Array<Awaited<ReturnType<SellerDocumentClaimsService['createDraft']>>> = [];
        const coveredPagesSet = new Set<number>();
        let duplicates = 0;

        for (const spec of draftSpecs) {
          if (spec.type === 'manual_spot_check') continue;
          const k = dedupKey(spec);
          if (seen.has(k)) {
            duplicates += 1;
            continue;
          }
          const chunk = chunkBySeq.get(spec.chunkSeq);
          if (!chunk) continue;
          let chunkTextHash = chunkHashes.get(chunk.seq);
          if (!chunkTextHash) {
            chunkTextHash = sha256(chunk.text);
            chunkHashes.set(chunk.seq, chunkTextHash);
          }
          const reference: DocumentClaimSourceRef = Object.freeze({
            documentId: document.id,
            documentContentHash: document.contentHash!,
            parseRevision: document.parseRevision!,
            chunkSeq: chunk.seq,
            chunkTextHash,
            quoteStartByte: spec.quoteStartByte,
            quoteEndByte: spec.quoteEndByte,
          });
          const requestDigest = documentClaimRequestDigest({
            workspaceId: ctx.workspaceId,
            companyId,
            requesterId: ctx.userId,
            reference,
            type: spec.type,
            statement: spec.statement,
          });
          seen.add(k);
          created.push(
            await this.createInTransaction(
              tx,
              ctx,
              companyId,
              reference,
              spec.type,
              spec.statement,
              requestDigest,
              {
                confidence: spec.confidence,
                extractionSource: spec.extractionSource,
                sourceKind: spec.sourceKind,
                pageNumber: spec.pageNumber,
                ...(spec.pageImageSha256 ? { pageImageSha256: spec.pageImageSha256 } : {}),
              },
            ),
          );
          for (const p of spec.pages) coveredPagesSet.add(p);
        }

        let retired: RetiredSupersededDraftsResult = {
          totalRetiredCount: 0,
          modelRetiredCount: 0,
          legacyRetiredCount: 0,
        };
        if (typeof retireBefore === 'number' && Number.isSafeInteger(retireBefore) && retireBefore > 1) {
          retired = await retireSupersededModelDraftsInTransaction(
            tx,
            ctx.workspaceId,
            companyId,
            documentId,
            retireBefore,
          );
        }

        return {
          documentId: document.id,
          parseRevision: document.parseRevision!,
          foldedDuplicatesCount: duplicates,
          coveredPages: [...coveredPagesSet].sort((a, b) => a - b),
          drafts: created,
          retiredDraftCount: retired.totalRetiredCount,
          legacyRetiredDraftCount: retired.legacyRetiredCount,
        };
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  private parseReference(documentId: string, input: { reference: unknown; type: string; statement: string }): DocumentClaimSourceRef {
    if (!validDocumentClaimType(input.type) || input.type === 'manual_spot_check') throw new BadRequestException({
      error: { code: 'INVALID_DOCUMENT_CLAIM_TYPE', message: 'claim type must be 1-50 chars of letters/digits/._:-' },
    });
    if (!validDocumentClaimStatement(input.statement)) throw new BadRequestException({
      error: { code: 'INVALID_DOCUMENT_CLAIM_STATEMENT', message: 'statement must be 1-4000 characters' },
    });
    try {
      const reference = parseDocumentClaimSourceRef(input.reference);
      if (reference.documentId !== documentId) throw new DocumentClaimBasisError('INVALID_DOCUMENT_CLAIM_REF');
      return reference;
    } catch (error) {
      return basisError(error);
    }
  }

  private async loadDocument(
    tx: Tx,
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    requireReady: boolean,
  ) {
    const document = await tx.sellerDocument.findFirst({
      where: { id: documentId, workspaceId: ctx.workspaceId, companyId, deletedAt: null },
      select: { id: true, workspaceId: true, companyId: true, contentHash: true, parseRevision: true, status: true, deletedAt: true, kind: true },
    });
    if (!document) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'document not found' } });
    if (requireReady && (document.status !== 'ready' || document.contentHash === null || document.parseRevision === null))
      throw new ConflictException({ error: { code: 'DOCUMENT_CLAIM_SOURCE_UNAVAILABLE', message: 'document is not ready for exact quoting' } });
    return document;
  }

  private async previewInTransaction(
    tx: Tx,
    ctx: RequestContext,
    companyId: string,
    reference: DocumentClaimSourceRef,
    type: string,
    statement: string,
  ) {
    const document = await this.loadDocument(tx, ctx, companyId, reference.documentId, true);
    const chunk = await tx.sellerDocumentChunk.findFirst({
      where: { workspaceId: ctx.workspaceId, documentId: reference.documentId, seq: reference.chunkSeq },
      select: { documentId: true, seq: true, text: true, meta: true },
    });
    let verified: { quote: string; quoteDigest: string; chunkTextHash: string };
    try {
      verified = verifyDocumentClaimReference({
        document,
        chunk,
        evidenceSnippet: null,
        reference,
        context: { workspaceId: ctx.workspaceId, companyId },
        allowArchivedRevision: false,
      });
      assertQuoteBoundary(chunk!.text, reference.quoteStartByte, verified.quote);
    } catch (error) {
      return basisError(error);
    }
    const statementDigest = documentClaimStatementDigest(statement);
    const bindingHash = documentClaimBindingHash({
      documentId: reference.documentId,
      documentContentHash: reference.documentContentHash,
      parseRevision: reference.parseRevision,
      chunkSeq: reference.chunkSeq,
      chunkTextHash: verified.chunkTextHash,
      quoteStartByte: reference.quoteStartByte,
      quoteEndByte: reference.quoteEndByte,
      quoteDigest: verified.quoteDigest,
      type,
      statementDigest,
    });
    const requestDigest = documentClaimRequestDigest({
      workspaceId: ctx.workspaceId,
      companyId,
      requesterId: ctx.userId,
      reference,
      type,
      statement,
    });
    return {
      documentId: reference.documentId,
      documentContentHash: reference.documentContentHash,
      parseRevision: reference.parseRevision,
      chunkSeq: reference.chunkSeq,
      quote: verified.quote,
      quoteStartByte: reference.quoteStartByte,
      quoteEndByte: reference.quoteEndByte,
      quoteDigest: verified.quoteDigest,
      statementDigest,
      bindingHash,
      requestDigest,
      context: contextMeta(chunk?.meta ?? null),
    };
  }

  private originFor(
    ctx: RequestContext,
    companyId: string,
    reference: DocumentClaimSourceRef,
    type: string,
    statement: string,
  ): string {
    return documentClaimOriginKey({
      workspaceId: ctx.workspaceId,
      companyId,
      documentId: reference.documentId,
      parseRevision: reference.parseRevision,
      chunkSeq: reference.chunkSeq,
      quoteStartByte: reference.quoteStartByte,
      quoteEndByte: reference.quoteEndByte,
      type,
      statementDigest: documentClaimStatementDigest(statement),
    });
  }

  private async createInTransaction(
    tx: Tx,
    ctx: RequestContext,
    companyId: string,
    reference: DocumentClaimSourceRef,
    type: string,
    statement: string,
    requestDigest: string,
    provenanceHint?: CreateDocumentClaimDraftProvenance,
  ) {
    // Lock order: company -> document -> claim/reference.
    const company = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "company_profile"
      WHERE "id" = ${companyId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid AND "deleted_at" IS NULL
      FOR SHARE`);
    if (company.length !== 1) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
    const documentRow = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "seller_document"
      WHERE "id" = ${reference.documentId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid AND "company_id" = ${companyId}::uuid
      FOR UPDATE`);
    if (documentRow.length !== 1) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'document not found' } });
    const originKey = this.originFor(ctx, companyId, reference, type, statement);
    const existing = await tx.claim.findUnique({ where: { companyId_originKey: { companyId, originKey } } });
    if (existing) return this.replayExisting(tx, ctx, companyId, existing, reference, type, statement);
    const document = await this.loadDocument(tx, ctx, companyId, reference.documentId, true);
    const chunk = await tx.sellerDocumentChunk.findFirst({
      where: { workspaceId: ctx.workspaceId, documentId: reference.documentId, seq: reference.chunkSeq },
      select: { documentId: true, seq: true, text: true, meta: true },
    });
    let verified: { quote: string; quoteDigest: string; chunkTextHash: string };
    try {
      verified = verifyDocumentClaimReference({
        document,
        chunk,
        evidenceSnippet: null,
        reference,
        context: { workspaceId: ctx.workspaceId, companyId },
        allowArchivedRevision: false,
      });
      assertQuoteBoundary(chunk!.text, reference.quoteStartByte, verified.quote);
    } catch (error) {
      return basisError(error);
    }
    const statementDigest = documentClaimStatementDigest(statement);
    const bindingHash = documentClaimBindingHash({
      documentId: reference.documentId,
      documentContentHash: reference.documentContentHash,
      parseRevision: reference.parseRevision,
      chunkSeq: reference.chunkSeq,
      chunkTextHash: verified.chunkTextHash,
      quoteStartByte: reference.quoteStartByte,
      quoteEndByte: reference.quoteEndByte,
      quoteDigest: verified.quoteDigest,
      type,
      statementDigest,
    });
    const resolvedProv = resolveDraftProvenanceAndConfidence(chunk?.meta ?? null, provenanceHint);
    const provenanceUri = buildDocumentEvidenceProvenanceUri({
      documentId: document.id,
      parseRevision: reference.parseRevision,
      chunkSeq: reference.chunkSeq,
      pageNumber: resolvedProv.pageNumber,
      sourceKind: resolvedProv.sourceKind,
      extractionSource: resolvedProv.extractionSource,
      pageImageSha256: resolvedProv.pageImageSha256,
      additionalChunkSeqs: provenanceHint?.additionalChunkSeqs,
    });
    const source = await tx.knowledgeSource.create({
      data: {
        workspaceId: ctx.workspaceId,
        companyId,
        type: document.kind,
        uri: provenanceUri,
        status: 'PARSED',
        ingestKey: `document-claim:${originKey}`,
      },
      select: { id: true },
    });
    const claim = await tx.claim.create({
      data: {
        workspaceId: ctx.workspaceId,
        companyId,
        sourceId: source.id,
        originKey,
        factKey: null,
        type,
        statement,
        status: 'NEEDS_REVIEW',
        confidence: resolvedProv.confidence,
      },
      select: { id: true, version: true, status: true },
    });
    // Existing Evidence rows store character offsets; the typed reference keeps exact UTF-8
    // byte offsets. Convert at this boundary so both invariants stay true for multi-byte text.
    const chunkBytes = Buffer.from(chunk!.text, 'utf8');
    const charStart = Array.from(chunkBytes.subarray(0, reference.quoteStartByte).toString('utf8')).length;
    const evidence = await tx.evidence.create({
      data: {
        workspaceId: ctx.workspaceId,
        claimId: claim.id,
        originKey,
        sourceUrl: provenanceUri,
        sourceContentHash: reference.documentContentHash,
        snippet: verified.quote,
        quoteStart: charStart,
        quoteEnd: charStart + Array.from(verified.quote).length,
        confidence: resolvedProv.confidence,
        fetchedAt: new Date(),
      },
      select: { id: true },
    });
    const referenceRow = await tx.claimDocumentEvidence.create({
      data: {
        workspaceId: ctx.workspaceId,
        companyId,
        claimId: claim.id,
        evidenceId: evidence.id,
        documentId: document.id,
        sourceDocumentId: reference.documentId,
        documentContentSha256: reference.documentContentHash,
        parseRevision: reference.parseRevision,
        chunkSeq: reference.chunkSeq,
        chunkTextSha256: verified.chunkTextHash,
        quoteStartByte: reference.quoteStartByte,
        quoteEndByte: reference.quoteEndByte,
        referenceVersion: 1,
        claimStatementDigest: statementDigest,
        claimType: type,
        bindingSha256: bindingHash,
        requesterId: ctx.userId,
        requestDigest,
      },
      select: { id: true },
    });
    return {
      claimId: claim.id,
      evidenceId: evidence.id,
      referenceId: referenceRow.id,
      bindingHash,
      status: claim.status,
      claimVersion: claim.version,
      replayed: false,
      available: true,
    };
  }

  private async replayByOrigin(
    tx: Tx,
    ctx: RequestContext,
    companyId: string,
    reference: DocumentClaimSourceRef,
    type: string,
    statement: string,
  ) {
    const originKey = this.originFor(ctx, companyId, reference, type, statement);
    const existing = await tx.claim.findUnique({ where: { companyId_originKey: { companyId, originKey } } });
    if (!existing) throw new ConflictException({ error: { code: 'DOCUMENT_CLAIM_CONFLICT', message: 'claim changed concurrently' } });
    return this.replayExisting(tx, ctx, companyId, existing, reference, type, statement);
  }

  private async replayExisting(
    tx: Tx,
    ctx: RequestContext,
    companyId: string,
    existing: { id: string; status: string; version: number },
    reference: DocumentClaimSourceRef,
    type: string,
    statement: string,
  ) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "claim" WHERE "id" = ${existing.id}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid FOR UPDATE`);
    if (locked.length !== 1) throw new ConflictException({ error: { code: 'DOCUMENT_CLAIM_CONFLICT', message: 'claim changed concurrently' } });
    const current = await tx.claim.findUniqueOrThrow({ where: { id: existing.id }, select: { id: true, companyId: true, status: true, version: true, statement: true, type: true } });
    const ref = await tx.claimDocumentEvidence.findUnique({ where: { claimId: current.id } });
    const evidence = ref ? await tx.evidence.findFirst({ where: { id: ref.evidenceId, workspaceId: ctx.workspaceId, claimId: current.id } }) : null;
    if (
      !ref ||
      !evidence ||
      current.type !== type ||
      documentClaimStatementDigest(statement) !== ref.claimStatementDigest ||
      ref.documentContentSha256 !== reference.documentContentHash ||
      ref.parseRevision !== reference.parseRevision ||
      ref.chunkSeq !== reference.chunkSeq ||
      ref.chunkTextSha256 !== reference.chunkTextHash ||
      ref.quoteStartByte !== reference.quoteStartByte ||
      ref.quoteEndByte !== reference.quoteEndByte
    )
      throw new ConflictException({ error: { code: 'DOCUMENT_CLAIM_CONFLICT', message: 'same origin differs from the stored draft' } });
    const quote = documentClaimQuoteBytes(evidence.snippet ?? '', 0, Buffer.byteLength(evidence.snippet ?? '', 'utf8'));
    const bindingHash = documentClaimBindingHash({
      documentId: ref.sourceDocumentId,
      documentContentHash: ref.documentContentSha256,
      parseRevision: ref.parseRevision,
      chunkSeq: ref.chunkSeq,
      chunkTextHash: ref.chunkTextSha256,
      quoteStartByte: ref.quoteStartByte,
      quoteEndByte: ref.quoteEndByte,
      quoteDigest: quote.quoteDigest,
      type: ref.claimType,
      statementDigest: ref.claimStatementDigest,
    });
    if (bindingHash !== ref.bindingSha256)
      throw new ConflictException({ error: { code: 'DOCUMENT_CLAIM_CONFLICT', message: 'stored binding is inconsistent' } });
    const binding = await loadDocumentClaimBindingInTransaction(tx, { workspaceId: ctx.workspaceId, companyId }, current);
    return {
      claimId: current.id,
      evidenceId: ref.evidenceId,
      referenceId: ref.id,
      bindingHash,
      status: current.status,
      claimVersion: current.version,
      replayed: true,
      available: binding !== null,
    };
  }
}
