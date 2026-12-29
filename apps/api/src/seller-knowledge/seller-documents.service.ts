import { readChunkHeadingPath } from '../company/claim-evidence-grounding';
import { lockDocumentQuota, readDocumentLimits } from './document-limits.service';
import { confirmLegacyReservations, measureHistoricalDocuments, recordVerifiedSizes, verifiedSizes } from './document-size-verification';
import { claimUpload, finishPendingStep, finishSigning, reserveUpload, resolveSellerDocumentPendingUploadTtlHours } from './seller-document-reservation';
import {
  claimDocumentDispatch,
  finishDocumentStorage,
  INGEST_PENDING,
  PENDING_UPLOAD_EXPIRED_CODE,
  PROMOTING_STORAGE as SELLER_DOCUMENT_PROMOTING_STAGE,
} from './seller-document-finalization';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ModelGateway } from '../model-gateway/model-gateway';
import { evidenceWindow, selectAnswerEvidence } from '../ai-tasks/retrieval-answerability';
import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestContext } from '../auth/request-context';
import { mimeMatchesSniffed, sniffMime } from '../infra-clients/object-mime';
import { EmbeddingsClient } from '../infra-clients/embeddings.client';
import {
  isS3NotFoundError,
  sellerDocumentCanonicalPrefix,
  SELLER_DOCUMENT_MULTIPART_PART_SIZE,
  SellerDocumentPayloadTooLargeError,
  SellerDocumentSizeMismatchError,
  SellerDocumentsStorage,
} from './seller-documents.storage';
import { SellerDocumentCleanupService } from './seller-document-cleanup.service';
import {
  buildSearchQueryPlan,
  selectVerifiedPassages,
  verifyAndRankSearchCandidates,
  type SearchCandidateRow,
} from './seller-document-search-verifier';

/** 允许的资料类型 → kind 与单文件上限（字节）。HTML/SVG/可执行类永不入列。 */
const MIME_KIND: Record<string, { kind: string; maxBytes: number }> = {
  'application/pdf': { kind: 'pdf', maxBytes: 200 * 1024 * 1024 },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    kind: 'docx',
    maxBytes: 50 * 1024 * 1024,
  },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    kind: 'pptx',
    maxBytes: 50 * 1024 * 1024,
  },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    kind: 'other',
    maxBytes: 50 * 1024 * 1024,
  },
  'text/plain': { kind: 'txt', maxBytes: 10 * 1024 * 1024 },
  'text/markdown': { kind: 'md', maxBytes: 10 * 1024 * 1024 },
};

const EXT_FOR_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

export { SELLER_DOCUMENT_QUOTA } from './document-limits.service';

const SIZE_TOLERANCE = 1.05;
const SIZE_SLACK_BYTES = 1024;
export const SELLER_DOCUMENT_MAX_PART_BYTES = 6 * 1024 * 1024;
export const SELLER_DOCUMENT_MAX_PARTS = 100;
/** 单页渲染图写入对象存储的上限（1 MiB），防止异常超大页占满存储。 */
export const SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES = 1024 * 1024;
/** 单份文档所有渲染页图总容量上限（默认 100 MiB，env 可调）。 */
export const DEFAULT_SELLER_DOCUMENT_PAGE_IMAGES_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export function resolveSellerDocumentPageImagesMaxTotalBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SELLER_DOCUMENT_PAGE_IMAGES_MAX_TOTAL_BYTES?.trim();
  if (!raw) return DEFAULT_SELLER_DOCUMENT_PAGE_IMAGES_MAX_TOTAL_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= SELLER_DOCUMENT_PAGE_IMAGE_MAX_BYTES
    ? parsed
    : DEFAULT_SELLER_DOCUMENT_PAGE_IMAGES_MAX_TOTAL_BYTES;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validMultipartUploadId(uploadId: string): string {
  const trimmed = typeof uploadId === 'string' ? uploadId.trim() : '';
  if (!trimmed || trimmed.length > 512 || hasAsciiControlChar(trimmed)) {
    throw new BadRequestException({
      error: { code: 'SELLER_DOCUMENT_UPLOAD_ID_INVALID', message: '分片上传标识不合法' },
    });
  }
  return trimmed;
}

export function sellerDocumentStagingKey(workspaceId: string, documentId: string): string {
  return `ws/${workspaceId}/seller-documents/staging/${documentId}`;
}

export function sellerDocumentCommitSnapshotKey(
  workspaceId: string,
  documentId: string,
  token: string,
): string {
  return `ws/${workspaceId}/seller-documents/staging-commits/${documentId}-${token}`;
}

export { sellerDocumentCanonicalPrefix };
export { SELLER_DOCUMENT_PROMOTING_STAGE };

export function sellerDocumentCanonicalKey(
  workspaceId: string,
  companyId: string,
  documentId: string,
  sha256: string,
  ext: string,
  attemptToken?: string,
): string {
  const safeToken = attemptToken ? `-${attemptToken.toLowerCase()}` : '';
  return `${sellerDocumentCanonicalPrefix(workspaceId, companyId, documentId)}${sha256}${safeToken}.${ext}`;
}

export function sellerDocumentPageImagesPrefix(
  workspaceId: string,
  companyId: string,
  documentId: string,
): string {
  return `ws/${workspaceId}/companies/${companyId}/seller-documents/${documentId}/pages/`;
}

export function sellerDocumentPageImageKey(
  workspaceId: string,
  companyId: string,
  documentId: string,
  pageNumber: number,
): string {
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > 10_000) {
    throw new BadRequestException({
      error: { code: 'INVALID_PAGE_NUMBER', message: '页码须为 1–10000 的正整数' },
    });
  }
  return `${sellerDocumentPageImagesPrefix(workspaceId, companyId, documentId)}p${pageNumber}.jpg`;
}

/** 资料解析工作流按空间和文档标识启动。 */
export const SELLER_DOCUMENTS_INGEST_LAUNCHER = Symbol('SELLER_DOCUMENTS_INGEST_LAUNCHER');
export interface SellerDocumentsIngestLauncher {
  launchIngest(input: {
    resumePage?: number;
    workspaceId: string;
    companyId: string;
    documentId: string;
    failIfAlreadyStarted?: boolean;
  }): Promise<void>;
  launchFailedPagesRecovery?(input: {
    workspaceId: string;
    companyId: string;
    documentId: string;
    preclaimedLeaseToken: string;
    expectedParseRevision?: number;
  }): Promise<void>;
}

type SellerDocumentRow = Prisma.SellerDocumentGetPayload<Record<string, never>>;

function storageUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    error: { code: 'SELLER_DOCUMENTS_STORAGE_UNAVAILABLE', message: '资料存储暂时不可用，请稍后重试' },
  });
}

export function formatContentDisposition(filename: string): string {
  const withoutControls = [...filename]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const safe = withoutControls.replace(/[/\\]/g, '_').trim();
  const rawBase = safe.length > 0 ? safe : 'document';
  const base = rawBase.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '_',
  );
  const asciiFallback = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const utf8Encoded = encodeURIComponent(base).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

@Injectable()
export class SellerDocumentsService {
  private readonly log = new Logger(SellerDocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: SellerDocumentsStorage,
    private readonly embeddings: EmbeddingsClient,
    @Inject(SELLER_DOCUMENTS_INGEST_LAUNCHER)
    private readonly launcher: SellerDocumentsIngestLauncher,
    private readonly gateway: ModelGateway,
  ) {}

  async presign(
    ctx: RequestContext,
    companyId: string,
    input: { filename: string; mime: string; size: number },
    operationId?: string,
    requestId: string = randomUUID(),
  ): Promise<{
    documentId: string;
    uploadUrl: string;
    expiresAt: Date;
    uploadMode: 'direct' | 'multipart';
    directUploadSupported: boolean;
    partSizeBytes: number;
  }> {
    const spec = MIME_KIND[input.mime];
    if (!spec) {
      throw new BadRequestException({
        error: { code: 'UNSUPPORTED_DOCUMENT_TYPE', message: '仅支持 PDF/Word/PPT/Excel/纯文本/Markdown' },
      });
    }
    if (input.size > spec.maxBytes) {
      throw new BadRequestException({
        error: { code: 'DOCUMENT_TOO_LARGE', message: `该类型单文件上限 ${Math.floor(spec.maxBytes / 1024 / 1024)}MB` },
      });
    }
    const id = randomUUID();
    const document = await reserveUpload(this.prisma, ctx, companyId, input, {
      id, kind: spec.kind, objectKey: sellerDocumentStagingKey(ctx.workspaceId.toLowerCase(), id),
    }, requestId, operationId, this.storage);
    const documentId = document.id;
    let signed: { url: string; expiresAt: Date };
    try {
      signed = await this.storage.presignPut(document.objectKey, input.mime);
    } catch {
      await finishSigning(this.prisma, document, false);
      throw storageUnavailable();
    }
    await finishSigning(this.prisma, document, true);
    const directUploadSupported =
      typeof this.storage.isDirectUploadSupported === 'function'
        ? this.storage.isDirectUploadSupported()
        : false;
    return {
      documentId,
      uploadUrl: signed.url,
      expiresAt: signed.expiresAt,
      uploadMode: directUploadSupported ? 'direct' : 'multipart',
      directUploadSupported,
      partSizeBytes: SELLER_DOCUMENT_MULTIPART_PART_SIZE,
    };
  }

  /** 初始化 S3 Multipart 分片上传（仅 pending_upload 可用，单片 5 MiB 降低峰值内存并支持断点续传）。 */
  async initMultipartUpload(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
  ): Promise<{ documentId: string; uploadId: string; partSizeBytes: number }> {
    const { row, replay } = await claimUpload(this.prisma, ctx, companyId, documentId, { mode: 'init' }, randomUUID());
    if (replay && row.multipartUploadId) {
      return { documentId, uploadId: row.multipartUploadId, partSizeBytes: SELLER_DOCUMENT_MULTIPART_PART_SIZE };
    }
    let uploadId: string;
    try {
      ({ uploadId } = await this.storage.createMultipartUpload(row.objectKey, row.mime));
    } catch {
      await finishPendingStep(this.prisma, row);
      throw storageUnavailable();
    }
    try {
      await finishPendingStep(this.prisma, row, { multipartUploadId: uploadId });
    } catch (error) {
      // Only abort when the transaction positively reported a lost lease.
      // A transport failure can also mean the binding committed.
      if (error instanceof ConflictException) {
        await this.storage.abortMultipartUpload(row.objectKey, uploadId).catch(() => undefined);
      }
      throw error;
    }
    return { documentId, uploadId, partSizeBytes: SELLER_DOCUMENT_MULTIPART_PART_SIZE };
  }

  /** 上传单个分片（≤6 MiB，失败仅重传该分片，不影响已传完分片）。 */
  async uploadMultipartPart(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<{ partNumber: number; etag: string }> {
    const safeUploadId = validMultipartUploadId(uploadId);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > SELLER_DOCUMENT_MAX_PARTS) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_PART_INVALID', message: '分片编号须为 1–100 的整数' },
      });
    }
    const bytes = body instanceof Uint8Array ? body : null;
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > SELLER_DOCUMENT_MAX_PART_BYTES) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_PART_SIZE_INVALID', message: '单个分片字节数须在 1 字节至 6 MiB 之间' },
      });
    }
    const { row } = await claimUpload(
      this.prisma, ctx, companyId, documentId, { mode: 'part', uploadId: safeUploadId }, randomUUID(),
    );
    try {
      return await this.storage.uploadPart(row.objectKey, safeUploadId, partNumber, Buffer.from(bytes));
    } catch {
      throw storageUnavailable();
    }
  }

  /** 合并已上传分片为完整 staging 对象，随后由客户端调用既有 commit 完成魔数/SHA-256 核验与入队。 */
  async completeMultipartUpload(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    input: { uploadId: string; parts: ReadonlyArray<{ partNumber: number; etag: string }> },
  ): Promise<SellerDocumentRow> {
    const safeUploadId = validMultipartUploadId(input.uploadId);
    if (!Array.isArray(input.parts) || input.parts.length === 0 || input.parts.length > SELLER_DOCUMENT_MAX_PARTS) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_PARTS_INVALID', message: '分片列表须包含 1–100 个分片' },
      });
    }
    const seen = new Set<number>();
    const normalizedParts: Array<{ partNumber: number; etag: string }> = [];
    for (const part of input.parts) {
      const etag = typeof part?.etag === 'string' ? part.etag.trim() : '';
      if (
        !Number.isSafeInteger(part?.partNumber) ||
        part.partNumber < 1 ||
        part.partNumber > SELLER_DOCUMENT_MAX_PARTS ||
        seen.has(part.partNumber) ||
        !etag ||
        etag.length > 200
      ) {
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_PARTS_INVALID', message: '分片编号重复或 ETag 格式不合法' },
        });
      }
      seen.add(part.partNumber);
      normalizedParts.push({ partNumber: part.partNumber, etag });
    }
    normalizedParts.sort((a, b) => a.partNumber - b.partNumber);
    const partsHash = createHash('sha256').update(JSON.stringify(normalizedParts)).digest('hex');
    const { row, replay } = await claimUpload(
      this.prisma, ctx, companyId, documentId, { mode: 'complete', uploadId: safeUploadId, partsHash }, randomUUID(),
    );
    if (replay) return row;
    try {
      await this.storage.completeMultipartUpload(row.objectKey, safeUploadId, normalizedParts);
    } catch (error) {
      // A previously completed session may no longer exist after a lost
      // response. Commit still hashes and validates the entire staging object.
      const head = isS3NotFoundError(error) || (error as { name?: string })?.name === 'NoSuchUpload'
        ? await this.storage.head(row.objectKey).catch(() => null) : null;
      if (!head || BigInt(head.size) !== row.sizeBytes) {
        await finishPendingStep(this.prisma, row);
        throw storageUnavailable();
      }
    }
    await finishPendingStep(this.prisma, row, { multipartCompleteHash: partsHash });
    return row;
  }

  /**
   * 浏览器直传中转（流式写入对象存储，不把 200 MiB 文件整段读进 API 内存）：
   * 校验 pending_upload、MIME 与 presign 一致、字节数与申报大小相等（超限立即 413，不静默截断）。
   */
  async uploadContent(
    ctx: RequestContext,
    companyId: string,
    documentId: string,
    bodyOrStream: Buffer | Readable,
    contentType: string,
    contentLengthHeader?: string,
  ): Promise<SellerDocumentRow> {
    const { row } = await claimUpload(this.prisma, ctx, companyId, documentId, { mode: 'direct' }, randomUUID());
    try {
      return await this.writeContent(row, bodyOrStream, contentType, contentLengthHeader);
    } finally {
      await finishPendingStep(this.prisma, row);
    }
  }

  private async writeContent(
    row: SellerDocumentRow,
    bodyOrStream: Buffer | Readable,
    contentType: string,
    contentLengthHeader?: string,
  ): Promise<SellerDocumentRow> {
    if (contentType !== row.mime) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_TYPE_MISMATCH', message: '上传内容类型与申报不一致' },
      });
    }
    const spec = MIME_KIND[row.mime];
    const expectedBytes = Number(row.sizeBytes);
    if (!spec || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > spec.maxBytes) {
      throw new BadRequestException({
        error: { code: 'DOCUMENT_TOO_LARGE', message: '文件超过该类型上限' },
      });
    }

    if (contentLengthHeader !== undefined && contentLengthHeader.trim() !== '') {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > spec.maxBytes) {
        throw new PayloadTooLargeException({
          error: { code: 'PAYLOAD_TOO_LARGE', message: `上传文件不能超过 ${Math.floor(spec.maxBytes / 1024 / 1024)}MB` },
        });
      }
      if (Number.isSafeInteger(declaredLength) && BigInt(declaredLength) !== row.sizeBytes) {
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_SIZE_MISMATCH', message: '上传字节数与申报大小不一致' },
        });
      }
    }

    if (bodyOrStream instanceof Uint8Array) {
      if (bodyOrStream.byteLength === 0 || BigInt(bodyOrStream.byteLength) !== row.sizeBytes) {
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_SIZE_MISMATCH', message: '上传字节数与申报大小不一致' },
        });
      }
      try {
        await this.storage.putObject(row.objectKey, Buffer.from(bodyOrStream), row.mime);
      } catch {
        throw storageUnavailable();
      }
      return row;
    }

    try {
      await this.storage.putObjectStream(row.objectKey, bodyOrStream, row.mime, {
        expectedBytes,
        maxBytes: spec.maxBytes,
      });
    } catch (error) {
      if (error instanceof SellerDocumentPayloadTooLargeError) {
        throw new PayloadTooLargeException({
          error: { code: 'PAYLOAD_TOO_LARGE', message: `上传文件不能超过 ${Math.floor(spec.maxBytes / 1024 / 1024)}MB` },
        });
      }
      if (error instanceof SellerDocumentSizeMismatchError) {
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_SIZE_MISMATCH', message: '上传字节数与申报大小不一致' },
        });
      }
      throw storageUnavailable();
    }
    return row;
  }

  async commit(ctx: RequestContext, requestedCompanyId: string, requestedDocumentId: string): Promise<SellerDocumentRow> {
    const token = randomUUID();
    const { row, replay } = await claimUpload(
      this.prisma, ctx, requestedCompanyId, requestedDocumentId, { mode: 'commit' }, token,
    );
    if (replay) {
      if (row.processingStage === SELLER_DOCUMENT_PROMOTING_STAGE) {
        return this.finishUpload(ctx, row, false);
      }
      await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, row.objectKey);
      if (row.status === 'queued' && row.processingStage === INGEST_PENDING) {
        return this.dispatchIngest(ctx, row);
      }
      return row;
    }
    // UUID lookups accept mixed case. Compare the same stored IDs in memory and under the quota lock.
    const { id: documentId, companyId, objectKey: stagingKey, mime, sizeBytes: declaredSize } = row;
    const commitKey = sellerDocumentCommitSnapshotKey(row.workspaceId, row.id, token);

    const leaseLost = () =>
      new ConflictException({ error: { code: 'SELLER_DOCUMENT_NOT_UPLOADABLE', message: '上传占位已失效' } });

    let hashed: { sha256: string; head: Buffer; size: number };
    let snapshotted = false;
    try {
      try {
        const head = await this.storage.head(stagingKey);
        if (!head) {
          const owned = await this.resetToPendingUpload(ctx, documentId, token);
          if (!owned) throw leaseLost();
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_UPLOAD_INCOMPLETE', message: '尚未检测到上传完成，请重试' },
          });
        }
        // Snapshot staging into an immutable per-commit key before hashing so an in-flight
        // direct upload overwriting stagingKey cannot diverge validated bytes from canonical bytes.
        snapshotted = true;
        await this.storage.copy(stagingKey, commitKey, { staging: true });
        hashed = await this.storage.hashObject(commitKey);
      } catch (error) {
        if (error instanceof HttpException) throw error;
        const owned = await this.resetToPendingUpload(ctx, documentId, token);
        if (!owned) throw leaseLost();
        if (isS3NotFoundError(error)) {
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_UPLOAD_INCOMPLETE', message: '尚未检测到上传完成，请重试' },
          });
        }
        throw storageUnavailable();
      }

      const spec = MIME_KIND[mime];
      const declaredCap = Number(declaredSize) * SIZE_TOLERANCE + SIZE_SLACK_BYTES;
      const preLimits = row.admissionKey === null
        ? await this.prisma.withWorkspace(ctx.workspaceId, (tx) => readDocumentLimits(tx, ctx.workspaceId))
        : null;
      const strictReservedSize = row.admissionKey !== null || (preLimits?.version ?? 0) > 0;
      const reservedSizeChanged = strictReservedSize && hashed.size !== Number(declaredSize);
      if (!spec || hashed.size <= 0 || reservedSizeChanged || hashed.size > spec.maxBytes || hashed.size > declaredCap) {
        const owned = await this.markTerminal(ctx, documentId, token, 'SIZE_OR_TYPE_MISMATCH');
        if (!owned) throw leaseLost();
        await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, null);
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_REJECTED', message: '文件大小或内容与声明不符' },
        });
      }
      const sniffed = sniffMime(hashed.head);
      if (!mimeMatchesSniffed(mime, sniffed)) {
        const owned = await this.markTerminal(ctx, documentId, token, 'CONTENT_TYPE_MISMATCH');
        if (!owned) throw leaseLost();
        await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, null);
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_REJECTED', message: '文件内容与声明的类型不符' },
        });
      }

      if (!(await this.ownsCommitLease(ctx, documentId, token))) {
        throw leaseLost();
      }

      const ext = EXT_FOR_MIME[mime] ?? 'bin';
      // Each attempt owns one private, expiring candidate. Persist the intent before
      // clearing its tag, and do not expose it as queued until storage confirms durability.
      const canonicalKey = sellerDocumentCanonicalKey(
        row.workspaceId,
        row.companyId,
        row.id,
        hashed.sha256,
        ext,
        token,
      );
      try {
        await this.storage.copy(commitKey, canonicalKey, { staging: true });
      } catch {
        // Attempt token is private to this invocation and DB has not committed yet, so cleaning up
        // a possibly-written object on uncertain CopyObject errors is unconditionally safe.
        await this.deleteObjectWithRetry(canonicalKey);
        const owned = await this.resetToPendingUpload(ctx, documentId, token);
        if (!owned) throw leaseLost();
        throw storageUnavailable();
      }

      const actualBytes = BigInt(hashed.size);
      type CommitOutcome =
        | { kind: 'prepared'; row: SellerDocumentRow }
        | { kind: 'rejected'; message: string }
        | { kind: 'lease_lost' }
        | { kind: 'company_deleted' };
      let outcome: CommitOutcome;
      try {
        // A pre-upgrade reservation may have used understated historical bytes.
        // The old writer did not establish the publication guard at admission.
        const historical = row.admissionBytesChecked ? null :
          await measureHistoricalDocuments(this.prisma, this.storage, ctx.workspaceId);
        outcome = await this.prisma.withWorkspace(ctx.workspaceId, async (tx): Promise<CommitOutcome> => {
          await lockDocumentQuota(tx, ctx.workspaceId, companyId);
          const currentDoc = await tx.sellerDocument.findUnique({
            where: { id: documentId },
            select: { status: true, deletedAt: true, leaseToken: true, admissionBytesChecked: true },
          });
          const stillOwned =
            currentDoc !== null &&
            currentDoc.deletedAt === null &&
            currentDoc.status === 'committing' &&
            currentDoc.leaseToken === token;
          if (!stillOwned) {
            return { kind: 'lease_lost' };
          }
          const company = await tx.companyProfile.findFirst({
            where: { id: companyId, workspaceId: ctx.workspaceId, deletedAt: null },
            select: { id: true },
          });
          if (!company) {
            await tx.sellerDocument.updateMany({
              where: { id: documentId, deletedAt: null, status: 'committing', leaseToken: token },
              data: { status: 'pending_upload', leaseToken: null, leaseUntil: null },
            });
            return { kind: 'company_deleted' };
          }
          // The limit transaction can finish checking this reservation while
          // the upload snapshot is being prepared. Use the row under the lock.
          const needsVerification = historical && !currentDoc.admissionBytesChecked;
          if (needsVerification) {
            const correction = await verifiedSizes(tx, ctx.workspaceId, historical);
            await recordVerifiedSizes(tx, ctx.workspaceId, correction.records);
          }
          if (needsVerification || actualBytes !== declaredSize) {
            const activeLimits = await readDocumentLimits(tx, ctx.workspaceId);
            let rejectMessage: string | null = null;
            if (actualBytes !== declaredSize && activeLimits.version > 0) {
              rejectMessage = '文件大小或内容与声明不符';
            } else {
              const agg = await tx.sellerDocument.aggregate({
                where: { workspaceId: ctx.workspaceId, deletedAt: null, id: { not: documentId } },
                _sum: { sizeBytes: true },
              });
              const otherBytes = agg._sum.sizeBytes ?? 0n;
              const retained = needsVerification && await confirmLegacyReservations(
                tx, ctx.workspaceId, otherBytes + declaredSize, activeLimits.maxBytesPerWorkspace, { commit: documentId },
              );
              if (!(retained && actualBytes === declaredSize) && otherBytes + actualBytes > activeLimits.maxBytesPerWorkspace) {
                rejectMessage = '文件大小超过空间总容量上限';
              }
            }
            if (rejectMessage !== null) {
              const marked = await tx.sellerDocument.updateMany({
                where: { id: documentId, deletedAt: null, status: 'committing', leaseToken: token },
                data: {
                  status: 'rejected',
                  processingErrorCode: 'SIZE_OR_TYPE_MISMATCH',
                  leaseToken: null,
                  leaseUntil: null,
                },
              });
              if (marked.count !== 1) {
                throw leaseLost();
              }
              return { kind: 'rejected', message: rejectMessage };
            }
          }
          const prepared = await tx.sellerDocument.update({
            where: { id: documentId, deletedAt: null, status: 'committing', leaseToken: token },
            data: {
              objectKey: canonicalKey,
              contentHash: hashed.sha256,
              admissionBytesChecked: true,
              storageSizeVerified: true,
              ...(actualBytes !== declaredSize ? { sizeBytes: actualBytes } : {}),
              status: 'committing',
              leaseToken: null,
              // Older uploaders must not reclaim the immutable candidate as mutable staging.
              leaseUntil: new Date(Date.now() + resolveSellerDocumentPendingUploadTtlHours() * 3600_000),
              retryAt: null,
              processingErrorCode: null,
              processingStage: SELLER_DOCUMENT_PROMOTING_STAGE,
            },
          });
          return { kind: 'prepared', row: prepared };
        });
      } catch (error) {
        if (error instanceof ConflictException) {
          await this.resetToPendingUpload(ctx, documentId, token).catch(() => undefined);
          await this.deleteObjectWithRetry(canonicalKey);
          throw error;
        }
        // 部分唯一索引（活跃内容）冲突：同一公司下已存在同一份文件（按稳定错误码判定，
        // 不依赖 Prisma 错误类在运行时入口间的 instanceof 一致性）。
        if ((error as { code?: string }).code === 'P2002') {
          const owned = await this.markTerminal(ctx, documentId, token, 'DUPLICATE_CONTENT');
          await this.deleteObjectWithRetry(canonicalKey);
          if (!owned) {
            throw leaseLost();
          }
          await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, null);
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_DUPLICATE', message: '公司已存在相同内容的资料' },
          });
        }
        if ((error as { code?: string }).code === 'P2025') {
          await this.deleteObjectWithRetry(canonicalKey);
          throw leaseLost();
        }
        // Unknown DB transport outcome: never delete canonicalKey unless DB confirms it was not committed.
        await this.resetToPendingUpload(ctx, documentId, token).catch(() => undefined);
        const safeToDelete = await this.canCleanupUnreferencedCanonical(ctx, documentId, canonicalKey).catch(
          () => false,
        );
        if (safeToDelete) {
          await this.deleteObjectWithRetry(canonicalKey);
        }
        throw error;
      }
      if (outcome.kind === 'lease_lost') {
        await this.deleteObjectWithRetry(canonicalKey);
        throw leaseLost();
      }
      if (outcome.kind === 'company_deleted') {
        await this.deleteObjectWithRetry(canonicalKey);
        throw new NotFoundException('company not found');
      }
      if (outcome.kind === 'rejected') {
        await this.deleteObjectWithRetry(canonicalKey);
        await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, null);
        throw new BadRequestException({
          error: { code: 'SELLER_DOCUMENT_REJECTED', message: outcome.message },
        });
      }
      return await this.finishUpload(ctx, outcome.row, false);
    } finally {
      if (snapshotted) {
        await this.storage.delete(commitKey).catch(() => undefined);
      }
    }
  }

  async list(ctx: RequestContext, companyId: string, limit: number, cursor?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const rows = await tx.sellerDocument.findMany({
        where: { companyId, deletedAt: null },
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      return { data, nextCursor: hasMore ? data[data.length - 1].id : null, hasMore };
    });
  }

  async get(ctx: RequestContext, documentId: string): Promise<SellerDocumentRow> {
    const row = await this.findActive(ctx, documentId);
    if (!row) throw new NotFoundException('document not found');
    return row;
  }

  async downloadUrl(ctx: RequestContext, documentId: string): Promise<string> {
    const row = await this.get(ctx, documentId);
    if (
      (row.status !== 'ready' && row.status !== 'queued' && row.status !== 'processing') ||
      row.processingStage === SELLER_DOCUMENT_PROMOTING_STAGE
    ) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_NOT_READY', message: '资料尚未上传完成' },
      });
    }
    try {
      return await this.storage.presignGet(row.objectKey);
    } catch {
      throw storageUnavailable();
    }
  }

  async openContentStream(
    ctx: RequestContext,
    documentId: string,
  ): Promise<{ stream: Readable; mime: string; filename: string; contentLength?: number }> {
    const row = await this.get(ctx, documentId);
    if (
      (row.status !== 'ready' && row.status !== 'queued' && row.status !== 'processing') ||
      row.processingStage === SELLER_DOCUMENT_PROMOTING_STAGE
    ) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_NOT_READY', message: '资料尚未上传完成' },
      });
    }
    try {
      const obj = await this.storage.getObjectStream(row.objectKey);
      return {
        stream: obj.stream,
        mime: row.mime,
        filename: row.filename,
        contentLength: obj.contentLength ?? Number(row.sizeBytes),
      };
    } catch (error) {
      if (isS3NotFoundError(error)) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'document object not found' },
        });
      }
      throw storageUnavailable();
    }
  }

  /**
   * 流式读取已渲染的 PDF 页图（严格按 workspaceId RLS + 未软删校验，跨租户或软删均返回 404）。
   * 绝不接受客户端传入对象键，始终按服务端查出的 (workspaceId, companyId, documentId, pageNumber) 组装键。
   */
  async openPageImageStream(
    ctx: RequestContext,
    documentId: string,
    pageNumber: number,
  ): Promise<{ stream: Readable; mime: 'image/jpeg'; contentLength?: number; etag?: string }> {
    const row = await this.get(ctx, documentId);
    const key = sellerDocumentPageImageKey(ctx.workspaceId, row.companyId, row.id, pageNumber);
    try {
      const obj = await this.storage.getObjectStream(key);
      return {
        stream: obj.stream,
        mime: 'image/jpeg',
        contentLength: obj.contentLength,
        etag: obj.etag,
      };
    } catch (error) {
      if (isS3NotFoundError(error)) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'page image not found' },
        });
      }
      throw storageUnavailable();
    }
  }

  /**
   * 混合检索（0.7×余弦 + 0.3×ts_rank_cd），限定公司、ready、未删；RLS 由 withWorkspace 承担。
   * 只对同一模型版本的分块计算相似度，limit 上限 50。
   */
  async search(
    ctx: RequestContext,
    companyId: string,
    query: string,
    limit: number,
  ): Promise<
    Array<{ documentId: string; filename: string; seq: number; text: string; score: number; answerabilityVerified: boolean }>
  > {
    const trimmed = query.trim();
    if (trimmed.length < 2 || trimmed.length > 500) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_SEARCH_INVALID', message: '检索词长度须为 2–500' },
      });
    }
    const n = Math.min(Math.max(limit, 1), 50);
    let vector: number[];
    try {
      const embedded = await this.embeddings.embedQuery(trimmed, 'seller_document', AbortSignal.timeout(5_000), ctx.workspaceId);
      // halfvec 最小正数为 2^-24，半个单位及以下舍入为零。零向量没有余弦距离。
      if (
        !Array.isArray(embedded) ||
        embedded.length !== 1024 ||
        Array.from(embedded).some((v) => !Number.isFinite(v) || Math.abs(v) > 65504) ||
        !embedded.some((v) => Math.abs(v) > 2 ** -25)
      ) {
        throw new Error('invalid query embedding');
      }
      vector = embedded;
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'SELLER_DOCUMENT_SEARCH_UNAVAILABLE', message: '资料检索暂时不可用，请稍后重试' },
      });
    }
    const literal = `[${vector.join(',')}]`;
    const plan = buildSearchQueryPlan(trimmed);
    const window = evidenceWindow(n);
    const vecLimit = Math.min(Math.max(window * 4, 40), 120);
    const lexLimit = Math.min(Math.max(window * 2, 20), 60);
    const idLimit = Math.min(Math.max(window * 2, 20), 50);
    const outerLimit = Math.min(Math.max(window * 6, 60), 150);
    const embedModel: string = this.embeddings.model;
    const embedVersion: string = this.embeddings.version;

    const lexicalUnionSql = plan.lexicalTsQuery
      ? Prisma.sql`
          UNION ALL
          (
            SELECT vc."id", vc."document_id", vc."filename", vc."seq", vc."text", vc."meta",
                   (vc."embedding"::halfvec(1024) <=> ${literal}::halfvec(1024))::float8 AS dist,
                   ts_rank_cd(vc."text_tsv", to_tsquery('simple', ${plan.lexicalTsQuery}))::float8 AS lex_rank,
                   TRUE AS lex_hit,
                   FALSE AS id_hit
            FROM valid_chunks vc
            WHERE vc."text_tsv" @@ to_tsquery('simple', ${plan.lexicalTsQuery})
            ORDER BY lex_rank DESC, vc."id" ASC
            LIMIT ${lexLimit}
          )`
      : Prisma.empty;

    const identifierUnionSql =
      plan.identifierPatterns.length > 0
        ? Prisma.sql`
            UNION ALL
            (
              SELECT vc."id", vc."document_id", vc."filename", vc."seq", vc."text", vc."meta",
                     (vc."embedding"::halfvec(1024) <=> ${literal}::halfvec(1024))::float8 AS dist,
                     0::float8 AS lex_rank,
                     FALSE AS lex_hit,
                     TRUE AS id_hit
              FROM valid_chunks vc
              CROSS JOIN (SELECT ARRAY[${Prisma.join(plan.identifierPatterns)}]::text[] AS pats) ip
              WHERE (vc."filename" ILIKE ANY(ip.pats) OR vc."text" ILIKE ANY(ip.pats))
              ORDER BY vc."embedding"::halfvec(1024) <=> ${literal}::halfvec(1024) ASC, vc."id" ASC
              LIMIT ${idLimit}
            )`
        : Prisma.empty;

    // Keep chunk eligibility and inherited document metadata on the same revision.
    const candidateRows = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      if (typeof tx.$executeRaw === 'function') {
        await tx.$executeRaw(Prisma.sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      }
      // 第一步：有界候选分块召回（统一事实撤回保护、零 meta::text 全表扫描、外层硬 LIMIT）
      const chunks = await tx.$queryRaw<
        Array<{
          id: string;
          document_id: string;
          filename: string;
          seq: number;
          text: string;
          meta: unknown;
          dist: number;
          lex_rank: number;
        }>
      >(Prisma.sql`
        WITH valid_chunks AS NOT MATERIALIZED (
          SELECT c."id", c."document_id", d."filename", c."seq", c."text", c."meta",
                 c."embedding", c."text_tsv"
          FROM "seller_document_chunk" c
          JOIN "seller_document" d
            ON d."id" = c."document_id" AND d."workspace_id" = c."workspace_id"
          JOIN "company_profile" p
            ON p."id" = d."company_id" AND p."workspace_id" = d."workspace_id"
          WHERE p."deleted_at" IS NULL
            AND c."workspace_id" = ${ctx.workspaceId}::uuid
            AND d."company_id" = ${companyId}::uuid
            AND d."status" = 'ready'
            AND d."deleted_at" IS NULL
            AND d."parse_revision" IS NOT NULL
            AND d."content_hash" IS NOT NULL
            AND c."seq" >= 0 AND c."seq" < d."chunk_count"
            AND COALESCE(c."meta"->>'archived', 'false') <> 'true'
            AND c."text" ~ '[^[:space:]]'
            AND c."embedding" IS NOT NULL
            AND c."embed_model" = ${embedModel}
            AND c."embed_version" = ${embedVersion}
            AND NOT EXISTS (
              SELECT 1
              FROM "claim_document_evidence" e
              JOIN "claim" f
                ON f."id" = e."claim_id" AND f."workspace_id" = e."workspace_id"
               AND f."company_id" = e."company_id"
              WHERE e."workspace_id" = d."workspace_id" AND e."company_id" = d."company_id"
                AND e."document_id" = d."id"
                AND (f."status" IN ('REVOKED', 'EXPIRED') OR f."valid_until" <= now())
                AND NOT (f."status" = 'EXPIRED' AND f."verified_by" IS NULL AND e."parse_revision" < d."parse_revision")
                AND e."chunk_text_sha256" = encode(sha256(convert_to(c."text", 'UTF8')), 'hex')
            )
        ),
        raw_union AS (
          (
            SELECT vc."id", vc."document_id", vc."filename", vc."seq", vc."text", vc."meta",
                   (vc."embedding"::halfvec(1024) <=> ${literal}::halfvec(1024))::float8 AS dist,
                   0::float8 AS lex_rank,
                   FALSE AS lex_hit,
                   FALSE AS id_hit
            FROM valid_chunks vc
            ORDER BY vc."embedding"::halfvec(1024) <=> ${literal}::halfvec(1024) ASC
            LIMIT ${vecLimit}
          )
          ${lexicalUnionSql}
          ${identifierUnionSql}
        ),
        agg_flags AS (
          SELECT "id",
                 MIN("dist") AS dist,
                 MAX("lex_rank") AS lex_rank,
                 BOOL_OR("lex_hit") AS lex_hit,
                 BOOL_OR("id_hit") AS id_hit
          FROM raw_union
          GROUP BY "id"
        ),
        deduped AS (
          SELECT DISTINCT ON (u."id")
                 u."id", u."document_id", u."filename", u."seq", u."text", u."meta",
                 a."dist", a."lex_rank", a."lex_hit", a."id_hit"
          FROM raw_union u
          JOIN agg_flags a ON a."id" = u."id"
          ORDER BY u."id"
        )
        SELECT "id", "document_id", "filename", "seq", "text", "meta", "dist", "lex_rank"
        FROM deduped
        WHERE "dist" BETWEEN 0 AND 2
          AND ("dist" < 1 OR "lex_hit" OR "id_hit")
        ORDER BY "id_hit" DESC, "lex_hit" DESC, "dist" ASC, "id" ASC
        LIMIT ${outerLimit}
      `);

      if (chunks.length === 0) return [] as SearchCandidateRow[];

      // 第二步：按去重后的命中文档 ID 一次性点查 parsed_meta 与通过完整撤回/版本校验的有效 seq=0 头
      const docIds = [...new Set(chunks.map((r) => r.document_id))];
      const docHeads = await tx.$queryRaw<
        Array<{
          document_id: string;
          parsed_meta: unknown;
          doc_head_text: string | null;
          doc_head_meta: unknown;
        }>
      >(Prisma.sql`
        SELECT d."id" AS document_id,
               d."parsed_meta",
               h."text" AS doc_head_text,
               h."meta" AS doc_head_meta
        FROM "seller_document" d
        JOIN "company_profile" p
          ON p."id" = d."company_id" AND p."workspace_id" = d."workspace_id"
        LEFT JOIN LATERAL (
          SELECT h."seq", h."text", h."meta"
          FROM "seller_document_chunk" h
          WHERE h."workspace_id" = d."workspace_id"
            AND h."document_id" = d."id"
            AND h."seq" >= 0
            AND h."seq" < d."chunk_count"
            AND COALESCE(h."meta"->>'archived', 'false') <> 'true'
            AND h."text" ~ '[^[:space:]]'
            AND h."embedding" IS NOT NULL
            AND h."embed_model" = ${embedModel}
            AND h."embed_version" = ${embedVersion}
          ORDER BY h."seq" ASC
          LIMIT 1
        ) h ON NOT EXISTS (
          SELECT 1
          FROM "claim_document_evidence" e
          JOIN "claim" f
            ON f."id" = e."claim_id" AND f."workspace_id" = e."workspace_id"
           AND f."company_id" = e."company_id"
          WHERE e."workspace_id" = d."workspace_id" AND e."company_id" = d."company_id"
            AND e."document_id" = d."id"
            AND (f."status" IN ('REVOKED', 'EXPIRED') OR f."valid_until" <= now())
            AND NOT (f."status" = 'EXPIRED' AND f."verified_by" IS NULL AND e."parse_revision" < d."parse_revision")
            AND e."chunk_text_sha256" = encode(sha256(convert_to(h."text", 'UTF8')), 'hex')
        )
        WHERE p."deleted_at" IS NULL
          AND d."workspace_id" = ${ctx.workspaceId}::uuid
          AND d."company_id" = ${companyId}::uuid
          AND d."id" IN (${Prisma.join(docIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND d."status" = 'ready'
          AND d."deleted_at" IS NULL
          AND d."parse_revision" IS NOT NULL
          AND d."content_hash" IS NOT NULL
      `);

      const headByDocId = new Map(docHeads.map((h) => [h.document_id, h]));
      return chunks.filter(c => headByDocId.has(c.document_id)).map((c): SearchCandidateRow => {
        const head = headByDocId.get(c.document_id);
        return {
          id: c.id,
          documentId: c.document_id,
          filename: c.filename,
          parsedMeta: head?.parsed_meta ?? null,
          seq: Number(c.seq),
          text: c.text,
          meta: c.meta ?? null,
          dist: Number(c.dist),
          lexRank: Number(c.lex_rank ?? 0),
          docHeadText: head?.doc_head_text ?? null,
          docHeadMeta: head?.doc_head_meta ?? null,
        };
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 1_000, timeout: 4_000 });

    const ranked = verifyAndRankSearchCandidates(plan, candidateRows, window, new Date(), n);
    // Keep the same title budget and passage indices. The model can now
    // distinguish two files with the same name without seeing database IDs.
    const documents = new Map<string, number>();
    const titles = new Map<string, string>();
    for (const row of candidateRows) {
      if (!documents.has(row.documentId)) documents.set(row.documentId, documents.size + 1);
      const meta = row.meta as { pageNumber?: number } | null;
      const page = Number.isSafeInteger(meta?.pageNumber) ? ' page ' + meta?.pageNumber : '';
      const position = 'doc ' + documents.get(row.documentId) + ' part ' + row.seq + page;
      const path = readChunkHeadingPath(row.meta)?.join(' > ') ?? '';
      // Keep both the product at the root and the local section at the leaf.
      const section = path.length > 90 ? path.slice(0, 44) + '…' + path.slice(-45) : path;
      const prefix = [position, section].filter(Boolean).join(' · ') + ' · ';
      const room = 200 - prefix.length;
      const filename = row.filename.length > room
        ? row.filename.slice(0, 12) + '…' + row.filename.slice(13 - room) : row.filename;
      titles.set(row.documentId + '/' + row.seq, prefix + filename);
    }
    const hits = await selectAnswerEvidence(
      { text: trimmed, workspaceId: ctx.workspaceId, gateway: this.gateway },
      'seller', ranked, (hit) => ({
        title: titles.get(hit.documentId + '/' + hit.seq) ?? hit.filename,
        verifiedSubject: hit.verifiedSubject,
        text: hit.text,
      }),
    );
    // Manual library search may show eligible originals on a failed check. A verified
    // empty result stays empty, including when the user requested very few results.
    const covered = selectVerifiedPassages(hits ?? ranked, plan.attributes, n, false, n, plan.models.length > 1);
    // On a gateway failure prefer complementary originals. If none form a
    // complete answer, manual search can still expose unverified context.
    const selected = hits === null && !covered.length ? ranked.slice(0, n) : covered;
    return selected.map(({ verifiedSubject: _subject, tentative: _tentative, coverage: _coverage, ...hit }) => ({
      ...hit,
      answerabilityVerified: hits !== null,
    }));
  }

  async retry(
    ctx: RequestContext,
    documentId: string,
    options?: { mode?: 'failed_pages' | 'full_reparse' },
  ): Promise<SellerDocumentRow> {
    if (!ctx.scopes?.includes('claims:review:formal')) {
      throw new ForbiddenException({
        error: { code: 'FORBIDDEN', message: '仅正式审核人员可重试或重新解析资料' },
      });
    }
    const row = await this.get(ctx, documentId);
    if (row.status === 'ready' && row.mime === 'application/pdf') {
      const claimResult = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{
            id: string;
            status: string;
            mime: string;
            company_id: string;
            parse_revision: number | null;
            lease_until: Date | null;
            parsed_meta: unknown;
            updated_at: Date;
          }>
        >(Prisma.sql`
          SELECT "id", "status", "mime", "company_id", "parse_revision", "lease_until", "parsed_meta", "updated_at"
          FROM "seller_document"
          WHERE "id" = ${documentId}::uuid
            AND "workspace_id" = ${ctx.workspaceId}::uuid
            AND "deleted_at" IS NULL
          FOR UPDATE
        `);
        if (locked.length !== 1) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'document not found' } });
        }
        const cur = locked[0]!;
        if (cur.status !== 'ready' || cur.mime !== 'application/pdf') {
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_ALREADY_PROCESSING', message: '该资料正在解析中，请稍后再试' },
          });
        }
        const now = Date.now();
        const meta =
          cur.parsed_meta && typeof cur.parsed_meta === 'object' && !Array.isArray(cur.parsed_meta)
            ? (cur.parsed_meta as Record<string, unknown>)
            : null;
        const activeLease = Boolean(cur.lease_until && cur.lease_until.getTime() > now);
        const activeTailFallback =
          (meta?.fullParsePending === true || meta?.recoveryInProgress === true) &&
          !cur.lease_until &&
          cur.updated_at.getTime() > now - 10 * 60_000;
        if (activeLease || activeTailFallback) {
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_ALREADY_PROCESSING', message: '该资料正在解析中，请稍后再试' },
          });
        }
        const failedPages = meta
          ? [...new Set(
              ['failedPages', 'failedExtractionPages', 'skippedExtractionPages'].flatMap((key) =>
                Array.isArray(meta[key])
                  ? (meta[key] as unknown[]).filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n))
                  : [],
              ),
            )].sort((a, b) => a - b)
          : [];
        const next = meta?.nextUnprocessedPage;
        const resumePage = typeof next === 'number' && Number.isSafeInteger(next) && next > 1 ? next : 1;
        const effectiveMode: 'failed_pages' | 'full_reparse' =
          options?.mode === 'full_reparse'
            ? 'full_reparse'
            : options?.mode === 'failed_pages'
              ? 'failed_pages'
              : failedPages.length > 0 && resumePage === 1
                ? 'failed_pages'
                : 'full_reparse';
        if (effectiveMode === 'failed_pages' && failedPages.length === 0) {
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_NO_FAILED_PAGES', message: '当前资料没有失败页，无需补读' },
          });
        }
        const reparseLeaseToken = randomUUID();
        const leaseUntil = new Date(now + 10 * 60_000);
        const metaPatch =
          effectiveMode === 'failed_pages'
            ? { recoveryInProgress: true, autoRecoveryPending: false, autoRecoveryAt: null }
            : { fullParsePending: true, recoveryInProgress: false, autoRecoveryPending: false, autoRecoveryAt: null };
        await tx.$executeRaw(Prisma.sql`
          UPDATE "seller_document"
          SET "lease_token" = ${reparseLeaseToken},
              "lease_until" = ${leaseUntil},
              "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify(metaPatch)}::jsonb,
              "updated_at" = now()
          WHERE "id" = ${documentId}::uuid
            AND "workspace_id" = ${ctx.workspaceId}::uuid
            AND "status" = 'ready'
            AND "deleted_at" IS NULL
        `);
        const updatedRow = await tx.sellerDocument.findFirstOrThrow({
          where: { id: documentId, workspaceId: ctx.workspaceId, deletedAt: null },
        });
        return {
          updatedRow,
          effectiveMode,
          resumePage: effectiveMode === 'full_reparse' && options?.mode === 'full_reparse' ? 1 : resumePage,
          reparseLeaseToken,
          parseRevision: cur.parse_revision,
          companyId: cur.company_id,
        };
      });
      const rollbackClaim = async () => {
        const rollbackPatch =
          claimResult.effectiveMode === 'failed_pages'
            ? { recoveryInProgress: false }
            : { fullParsePending: false };
        await this.prisma
          .withWorkspace(ctx.workspaceId, (tx) =>
            tx.$executeRaw(Prisma.sql`
              UPDATE "seller_document"
              SET "lease_token" = NULL,
                  "lease_until" = NULL,
                  "parsed_meta" = COALESCE("parsed_meta", '{}'::jsonb) || ${JSON.stringify(rollbackPatch)}::jsonb,
                  "updated_at" = now()
              WHERE "id" = ${documentId}::uuid
                AND "workspace_id" = ${ctx.workspaceId}::uuid
                AND "lease_token" = ${claimResult.reparseLeaseToken}
            `),
          )
          .catch(() => undefined);
      };
      try {
        if (
          claimResult.effectiveMode === 'failed_pages' &&
          typeof this.launcher.launchFailedPagesRecovery === 'function'
        ) {
          await this.launcher.launchFailedPagesRecovery({
            workspaceId: ctx.workspaceId,
            companyId: claimResult.companyId,
            documentId,
            preclaimedLeaseToken: claimResult.reparseLeaseToken,
            ...(typeof claimResult.parseRevision === 'number'
              ? { expectedParseRevision: claimResult.parseRevision }
              : {}),
          });
        } else {
          await this.launcher.launchIngest({
            workspaceId: ctx.workspaceId,
            companyId: claimResult.companyId,
            documentId,
            resumePage: claimResult.resumePage,
            failIfAlreadyStarted: true,
          });
        }
      } catch (error) {
        await rollbackClaim();
        if (error instanceof Error && error.name === 'SellerDocumentWorkflowAlreadyStartedError') {
          throw new ConflictException({
            error: { code: 'SELLER_DOCUMENT_ALREADY_PROCESSING', message: '该资料正在解析中，请稍后再试' },
          });
        }
        throw error;
      }
      return claimResult.updatedRow;
    }
    if (row.processingStage === SELLER_DOCUMENT_PROMOTING_STAGE &&
        (row.status === 'committing' || row.status === 'queued')) {
      // A later retry must never issue a second unconditional reset after this asynchronous step.
      return this.finishUpload(ctx, row, true);
    }
    if (row.status === 'queued' && row.processingStage === INGEST_PENDING) {
      return this.dispatchIngest(ctx, row);
    }
    if (!['failed_terminal', 'queued', 'processing'].includes(row.status)) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_NOT_RETRYABLE', message: '只有失败、排队中或租约过期的资料可以重试' },
      });
    }
    if (row.leaseUntil && row.leaseUntil.getTime() > Date.now()) throw this.concurrentRetry();
    const changed = await this.prisma.withWorkspace(ctx.workspaceId, tx =>
      tx.sellerDocument.updateMany({
        where: {
          id: documentId, workspaceId: ctx.workspaceId, companyId: row.companyId, deletedAt: null,
          status: row.status, objectKey: row.objectKey, processingStage: row.processingStage,
          leaseToken: row.leaseToken, leaseUntil: row.leaseUntil, updatedAt: row.updatedAt,
        },
        data: {
          status: 'queued', retryAt: null, processingErrorCode: null, processingStage: INGEST_PENDING,
          leaseToken: null, leaseUntil: null,
        },
      }),
    );
    if (changed.count !== 1) {
      await this.get(ctx, documentId);
      throw this.concurrentRetry();
    }
    return this.dispatchIngest(ctx, row);
  }

  private concurrentRetry() {
    return new ConflictException({
      error: { code: 'SELLER_DOCUMENT_ALREADY_PROCESSING', message: '资料状态已变化，请刷新后查看' },
    });
  }

  async softDelete(ctx: RequestContext, documentId: string): Promise<SellerDocumentRow> {
    const row = await this.get(ctx, documentId);
    if (row.status === 'deleted') return row;
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockDocumentQuota(tx, ctx.workspaceId, row.companyId);
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "seller_document"
         WHERE "id" = ${documentId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid AND "company_id" = ${row.companyId}::uuid
           AND "deleted_at" IS NULL
         FOR UPDATE`);
      if (locked.length !== 1) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'document not found' } });
      const updated = await tx.sellerDocument.update({
        where: { id: documentId },
        data: { status: 'deleted', deletedAt: new Date(), deletedBy: ctx.userId },
      });
      // Internal cleanup request + transactional outbox; customer response is only the soft-deleted state.
      await SellerDocumentCleanupService.createSellerDocumentCleanupRequestInTransaction(tx, ctx, {
        documentId,
        companyId: row.companyId,
      });
      return updated;
    });
  }

  private async findActive(ctx: RequestContext, documentId: string): Promise<SellerDocumentRow | null> {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.sellerDocument.findFirst({ where: { id: documentId, deletedAt: null } }),
    );
  }

  private async ownsCommitLease(ctx: RequestContext, documentId: string, token: string): Promise<boolean> {
    const row = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.sellerDocument.findFirst({
        where: { id: documentId, deletedAt: null, status: 'committing', leaseToken: token },
        select: { id: true },
      }),
    );
    return row !== null;
  }

  private async deleteObjectWithRetry(key: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.storage.delete(key);
        return true;
      } catch (error) {
        if (isS3NotFoundError(error)) return true;
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
        }
      }
    }
    return false;
  }

  private async finishUpload(
    ctx: RequestContext,
    row: SellerDocumentRow,
    manualRetry: boolean,
  ): Promise<SellerDocumentRow> {
    const outcome = await finishDocumentStorage(this.prisma, this.storage, row, 3).catch(() => {
      throw storageUnavailable();
    });
    if (outcome === 'superseded') {
      const current = await this.prisma.withWorkspace(ctx.workspaceId, tx =>
        tx.sellerDocument.findUnique({ where: { id: row.id } }),
      );
      if (current?.deletedAt && current.processingErrorCode === PENDING_UPLOAD_EXPIRED_CODE) {
        throw new ConflictException({
          error: { code: 'SELLER_DOCUMENT_RESERVATION_EXPIRED', message: '暂存资料已过期，请重新上传' },
        });
      }
      if (!current || current.deletedAt) throw new NotFoundException('document not found');
      if (manualRetry) throw this.concurrentRetry();
      return current;
    }
    await this.storage.delete(sellerDocumentStagingKey(row.workspaceId, row.id)).catch(() => undefined);
    if (outcome === 'expired') {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_RESERVATION_EXPIRED', message: '暂存资料已过期，请重新上传' },
      });
    }
    await this.cleanupSiblingCanonicalObjects(row.workspaceId, row.companyId, row.id, row.objectKey);
    return this.dispatchIngest(ctx, row);
  }

  private async cleanupSiblingCanonicalObjects(
    workspaceId: string,
    companyId: string,
    documentId: string,
    keepKey: string | null,
  ): Promise<void> {
    if (typeof this.storage.deleteOtherObjectsUnderPrefix !== 'function') return;
    const canonicalPrefix = sellerDocumentCanonicalPrefix(workspaceId, companyId, documentId);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.storage.deleteOtherObjectsUnderPrefix(canonicalPrefix, keepKey);
        return;
      } catch {
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
        }
      }
    }
  }

  private async canCleanupUnreferencedCanonical(
    ctx: RequestContext,
    documentId: string,
    canonicalKey: string,
  ): Promise<boolean> {
    const current = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.sellerDocument.findUnique({
        where: { id: documentId },
        select: { objectKey: true, deletedAt: true },
      }),
    );
    return current === null || current.deletedAt !== null || current.objectKey !== canonicalKey;
  }

  private async resetToPendingUpload(ctx: RequestContext, documentId: string, token: string): Promise<boolean> {
    const result = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.sellerDocument.updateMany({
        where: { id: documentId, status: 'committing', leaseToken: token, deletedAt: null },
        data: { status: 'pending_upload', leaseToken: null, leaseUntil: null },
      }),
    );
    return result.count === 1;
  }

  private async markTerminal(ctx: RequestContext, documentId: string, token: string, code: string): Promise<boolean> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockDocumentQuota(tx, ctx.workspaceId);
      const result = await tx.sellerDocument.updateMany({
        where: { id: documentId, status: 'committing', leaseToken: token, deletedAt: null },
        data: { status: 'rejected', processingErrorCode: code, leaseToken: null, leaseUntil: null },
      });
      return result.count === 1;
    });
  }

  private async dispatchIngest(ctx: RequestContext, row: SellerDocumentRow): Promise<SellerDocumentRow> {
    const token = await claimDocumentDispatch(this.prisma, row);
    if (!token) return this.get(ctx, row.id);
    let started = false;
    try {
      await this.launcher.launchIngest({
        workspaceId: ctx.workspaceId, companyId: row.companyId, documentId: row.id,
      });
      started = true;
    } catch {
      this.log.warn(`seller document ingest launch deferred (${row.id})`);
    }
    // The worker may already have acquired a processing lease, or the owner may have deleted
    // the document. An acknowledgement (including a late error) only affects this dispatch.
    await this.prisma.withWorkspace(ctx.workspaceId, tx => tx.sellerDocument.updateMany({
      where: {
        id: row.id, workspaceId: ctx.workspaceId, deletedAt: null, status: 'queued',
        objectKey: row.objectKey, processingStage: INGEST_PENDING, leaseToken: token,
      },
      data: {
        processingStage: started ? null : INGEST_PENDING,
        processingErrorCode: started ? null : 'INGEST_LAUNCH_UNAVAILABLE',
        leaseToken: null, leaseUntil: null,
      },
    }));
    return this.get(ctx, row.id);
  }
}
