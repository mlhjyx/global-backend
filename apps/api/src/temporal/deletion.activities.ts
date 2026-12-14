import { Prisma } from '@prisma/client';
import { ApplicationFailure } from '@temporalio/activity';
import { PrismaService } from '../prisma/prisma.service';
import type {
  DeletionWorkflowInput,
  LocatedDeletionTargets,
} from '../compliance/deletion.types';
import { SellerDocumentsStorage } from '../seller-knowledge/seller-documents.storage';
import { sellerDocumentPageImagesPrefix } from '../seller-knowledge/seller-documents.service';
import {
  buildSellerDocumentCleanupCompletedPayload,
  SELLER_DOCUMENT_CLEANUP_BATCH_SIZE,
  SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
  SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE,
  type LocatedSellerDocumentCleanupTargets,
  type SellerDocumentCleanupCursor,
  type SellerDocumentCleanupPhase,
  type SellerDocumentEraseProgress,
  type SellerDocumentErasureCounts,
  type SellerDocumentCleanupReceiptDetail,
} from '../seller-knowledge/seller-document-cleanup.types';

/**
 * 卖家文档清理 Temporal 活动（沿用 deletionWorkflow 四段活动名以保持历史与路由兼容）。
 * 联系人与公司级擦除已退役，任何非 `seller_document` 的 subjectType 在写入前非重试拒绝。
 */
function rejectUnsupportedDeletionSubject(): never {
  throw ApplicationFailure.create({
    type: 'DELETION_SUBJECT_TYPE_INVALID',
    message: 'DELETION_SUBJECT_TYPE_INVALID',
    nonRetryable: true,
  });
}

export function createDeletionActivities(deps: {
  prisma: PrismaService;
  sellerDocumentsStorage?: Pick<SellerDocumentsStorage, 'delete'> & Partial<Pick<SellerDocumentsStorage, 'deletePrefix'>>;
}) {
  const { prisma } = deps;
  const sellerDocuments = deps.sellerDocumentsStorage ?? new SellerDocumentsStorage();

  return {
    async freezeSubject(input: DeletionWorkflowInput): Promise<LocatedDeletionTargets> {
      if (input.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE) {
        rejectUnsupportedDeletionSubject();
      }
      return prisma.withWorkspace(input.workspaceId, (tx) => locateSellerDocumentCleanup(tx, input));
    },

    async eraseSubject(args: {
      input: DeletionWorkflowInput;
      located: LocatedDeletionTargets;
    }): Promise<SellerDocumentEraseProgress> {
      const { input, located } = args;
      if (
        input.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE ||
        located.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE
      ) {
        rejectUnsupportedDeletionSubject();
      }
      return prisma.withWorkspace(input.workspaceId, (tx) =>
        eraseSellerDocumentCleanup(tx, input, located, sellerDocuments),
      );
    },

    async completeDeletion(args: {
      input: DeletionWorkflowInput;
      located: LocatedDeletionTargets;
    }): Promise<SellerDocumentErasureCounts> {
      const { input, located } = args;
      if (
        input.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE ||
        located.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE
      ) {
        rejectUnsupportedDeletionSubject();
      }
      return prisma.withWorkspace(input.workspaceId, (tx) =>
        completeSellerDocumentCleanup(tx, input, located),
      );
    },

    async failDeletion(args: { workspaceId: string; deletionRequestId: string; error: string }): Promise<void> {
      await prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.deletionRequest.updateMany({
          where: {
            id: args.deletionRequestId,
            status: { notIn: ['COMPLETED', 'FAILED'] },
          },
          data: { status: 'FAILED', error: args.error.slice(0, 500) },
        }),
      );
    },
  };
}

const CLEANUP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function cleanupUuidArray(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && CLEANUP_UUID.test(item)))].sort() : [];
}
function cleanupNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
type CleanupStats = {
  policyVersion?: unknown;
  companyId?: unknown;
  chunkIds?: unknown;
  claimIds?: unknown;
  evidenceIds?: unknown;
  referenceIds?: unknown;
  knowledgeSourceIds?: unknown;
  sellerDocumentCounts?: Partial<SellerDocumentErasureCounts>;
  sellerDocumentCursor?: unknown;
};
function cleanupStats(value: unknown): CleanupStats {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as CleanupStats) : {};
}
function parsedErasureCounts(value: unknown): SellerDocumentErasureCounts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    chunksErased: cleanupNonNegative(row.chunksErased),
    claimsErased: cleanupNonNegative(row.claimsErased),
    evidenceErased: cleanupNonNegative(row.evidenceErased),
    referencesErased: cleanupNonNegative(row.referencesErased),
    knowledgeSourcesErased: cleanupNonNegative(row.knowledgeSourcesErased),
    blobDeleted: row.blobDeleted === true,
    blobFailures: cleanupNonNegative(row.blobFailures),
  };
}
const EMPTY_ERASURE_COUNTS: SellerDocumentErasureCounts = {
  chunksErased: 0,
  claimsErased: 0,
  evidenceErased: 0,
  referencesErased: 0,
  knowledgeSourcesErased: 0,
  blobDeleted: false,
  blobFailures: 0,
};
function parsedCleanupCursor(value: unknown): SellerDocumentCleanupCursor | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.phase !== 'claims' && row.phase !== 'sources' && row.phase !== 'chunks' && row.phase !== 'done') return null;
  if (row.afterId !== null && (typeof row.afterId !== 'string' || !CLEANUP_UUID.test(row.afterId))) return null;
  return { phase: row.phase, afterId: row.afterId as string | null };
}
/**
 * Legacy (pre-resumable) requests stored final erasure counts without a cursor:
 * the old whole-snapshot function had already erased every frozen target when
 * those counts were written, so only the blob obligation may remain. The counts
 * are trusted only when every numeric field is present and the erased totals
 * match the frozen snapshot; anything else fails closed instead of re-erasing.
 */
function parsedLegacyErasureCounts(value: unknown): SellerDocumentErasureCounts | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  for (const key of ['chunksErased', 'claimsErased', 'evidenceErased', 'referencesErased', 'knowledgeSourcesErased']) {
    const count = row[key];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  }
  return {
    chunksErased: row.chunksErased as number,
    claimsErased: row.claimsErased as number,
    evidenceErased: row.evidenceErased as number,
    referencesErased: row.referencesErased as number,
    knowledgeSourcesErased: row.knowledgeSourcesErased as number,
    blobDeleted: row.blobDeleted === true,
    blobFailures: cleanupNonNegative(row.blobFailures),
  };
}
interface CleanupBatchResult extends SellerDocumentErasureCounts {
  readonly nextPhase: SellerDocumentCleanupPhase;
  readonly nextAfter: string | null;
}
function parsedCleanupBatch(value: unknown): CleanupBatchResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('seller document cleanup returned no batch counts');
  }
  const row = value as Record<string, unknown>;
  const nextPhase = row.nextPhase;
  if (nextPhase !== 'claims' && nextPhase !== 'sources' && nextPhase !== 'chunks' && nextPhase !== 'done') {
    throw new Error('seller document cleanup returned an invalid next phase');
  }
  const nextAfter = typeof row.nextAfter === 'string' && CLEANUP_UUID.test(row.nextAfter) ? row.nextAfter : null;
  return {
    nextPhase,
    nextAfter,
    chunksErased: cleanupNonNegative(row.chunksErased),
    claimsErased: cleanupNonNegative(row.claimsErased),
    evidenceErased: cleanupNonNegative(row.evidenceErased),
    referencesErased: cleanupNonNegative(row.referencesErased),
    knowledgeSourcesErased: cleanupNonNegative(row.knowledgeSourcesErased),
    blobDeleted: false,
    blobFailures: 0,
  };
}

/** Freeze an internal seller_document cleanup request: validate scope, snapshot IDs/counts, RECEIVED→FROZEN. */
async function locateSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
): Promise<LocatedSellerDocumentCleanupTargets> {
  const request = await tx.deletionRequest.findUnique({
    where: { id: input.deletionRequestId },
    select: { id: true, workspaceId: true, subjectType: true, subjectId: true, status: true, stats: true },
  });
  if (
    !request ||
    request.workspaceId !== input.workspaceId ||
    request.subjectType !== SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE ||
    request.subjectId !== input.subjectId
  ) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID', message: 'invalid internal cleanup request', nonRetryable: true });
  }
  const stats = cleanupStats(request.stats);
  const companyId = typeof stats.companyId === 'string' && CLEANUP_UUID.test(stats.companyId) ? stats.companyId : null;
  if (companyId === null || stats.policyVersion !== SELLER_DOCUMENT_CLEANUP_POLICY_VERSION) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID', message: 'cleanup snapshot is missing its scope', nonRetryable: true });
  }
  const document = await tx.sellerDocument.findFirst({
    where: { id: input.subjectId, workspaceId: input.workspaceId, companyId },
    select: { id: true, deletedAt: true },
  });
  if (!document || document.deletedAt === null) {
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_SCOPE_INVALID', message: 'cleanup targets a live or foreign document', nonRetryable: true });
  }
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: 'RECEIVED' },
    data: { status: 'FROZEN' },
  });
  return {
    subjectType: 'seller_document',
    subjectId: input.subjectId,
    documentId: input.subjectId,
    companyId,
    policyVersion: SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
    chunkCount: cleanupUuidArray(stats.chunkIds).length,
    claimCount: cleanupUuidArray(stats.claimIds).length,
    evidenceCount: cleanupUuidArray(stats.evidenceIds).length,
    referenceCount: cleanupUuidArray(stats.referenceIds).length,
    knowledgeSourceCount: cleanupUuidArray(stats.knowledgeSourceIds).length,
  };
}

/**
 * One bounded, resumable cleanup step per invocation: the definer erases at most
 * one batch of one frozen phase, and the batch counts plus the next cursor are
 * committed in this same transaction. The blob is deleted only after every batch
 * finished, in the invocation that closed the last phase.
 */
async function eraseSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
  located: LocatedSellerDocumentCleanupTargets,
  storage: Pick<SellerDocumentsStorage, 'delete'> & Partial<Pick<SellerDocumentsStorage, 'deletePrefix'>>,
): Promise<SellerDocumentEraseProgress> {
  if (input.subjectId !== located.subjectId || input.deletionRequestId.length === 0)
    throw ApplicationFailure.create({ type: 'SELLER_DOCUMENT_CLEANUP_SCOPE_INVALID', message: 'cleanup input does not match located targets', nonRetryable: true });
  // Lock the request before reading progress: an overlapping continuation must
  // wait here, then read the cursor/counts committed by the previous batch
  // instead of overwriting them with a stale snapshot.
  const [request] = await tx.$queryRaw<Array<{ status: string; stats: unknown }>>(Prisma.sql`
    SELECT "status", "stats" FROM "deletion_request"
     WHERE "id" = ${input.deletionRequestId}::uuid AND "workspace_id" = ${input.workspaceId}::uuid
     FOR UPDATE
  `);
  if (!request) throw new Error(`deletion_request ${input.deletionRequestId} not found`);
  const stats = cleanupStats(request.stats);
  const persisted = parsedErasureCounts(stats.sellerDocumentCounts);
  if (stats.sellerDocumentCounts !== undefined && !persisted) {
    throw new Error('seller document cleanup counts are invalid');
  }
  if (request.status === 'COMPLETED') {
    if (!persisted) throw new Error('seller document cleanup completed without erasure counts');
    return { ...persisted, done: true };
  }
  if (request.status === 'FROZEN') {
    await tx.deletionRequest.updateMany({
      where: { id: input.deletionRequestId, status: 'FROZEN' },
      data: { status: 'ERASING' },
    });
  } else if (request.status !== 'ERASING' && request.status !== 'FAILED') {
    throw new Error(`seller document cleanup cannot erase from status ${request.status}`);
  }
  let cursor: SellerDocumentCleanupCursor;
  let counts: SellerDocumentErasureCounts;
  if (stats.sellerDocumentCursor !== undefined) {
    const stored = parsedCleanupCursor(stats.sellerDocumentCursor);
    if (!stored) throw new Error('seller document cleanup cursor is invalid');
    cursor = stored;
    counts = persisted ?? EMPTY_ERASURE_COUNTS;
  } else if (persisted) {
    const legacy = parsedLegacyErasureCounts(stats.sellerDocumentCounts);
    if (
      !legacy ||
      legacy.chunksErased !== located.chunkCount ||
      legacy.claimsErased !== located.claimCount ||
      legacy.evidenceErased !== located.evidenceCount ||
      legacy.referencesErased !== located.referenceCount
    ) {
      throw new Error('seller document cleanup counts without a cursor do not match the frozen snapshot');
    }
    cursor = { phase: 'done', afterId: null };
    counts = legacy;
  } else {
    cursor = { phase: 'claims', afterId: null };
    counts = EMPTY_ERASURE_COUNTS;
  }
  let next: SellerDocumentErasureCounts = counts;
  let nextCursor = cursor;
  if (cursor.phase !== 'done') {
    const rows = await tx.$queryRaw<Array<{ batch: unknown }>>(Prisma.sql`
      SELECT erase_seller_document_cleanup_batch_v1(
        ${input.workspaceId}::uuid, ${input.deletionRequestId}::uuid,
        ${cursor.phase}::text, ${cursor.afterId}::uuid, ${SELLER_DOCUMENT_CLEANUP_BATCH_SIZE}::int
      ) AS batch
    `);
    const batch = parsedCleanupBatch(rows[0]?.batch);
    next = {
      chunksErased: counts.chunksErased + batch.chunksErased,
      claimsErased: counts.claimsErased + batch.claimsErased,
      evidenceErased: counts.evidenceErased + batch.evidenceErased,
      referencesErased: counts.referencesErased + batch.referencesErased,
      knowledgeSourcesErased: counts.knowledgeSourcesErased + batch.knowledgeSourcesErased,
      blobDeleted: false,
      blobFailures: 0,
    };
    nextCursor = { phase: batch.nextPhase, afterId: batch.nextAfter };
  }
  const blob =
    nextCursor.phase === 'done' && !next.blobDeleted
      ? await deleteSellerDocumentBlobWithRetry(tx, storage, input.workspaceId, located)
      : { blobDeleted: next.blobDeleted, blobFailures: next.blobFailures };
  const final: SellerDocumentErasureCounts = {
    ...next,
    blobDeleted: blob.blobDeleted,
    blobFailures: blob.blobFailures,
  };
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: { in: ['ERASING', 'FAILED'] } },
    data: { stats: { ...stats, sellerDocumentCounts: final, sellerDocumentCursor: nextCursor } as unknown as Prisma.InputJsonValue },
  });
  return { ...final, done: nextCursor.phase === 'done' };
}

const BLOB_DELETE_MAX_ATTEMPTS = 3;
const BLOB_DELETE_BASE_DELAY_MS = 50;

/** 有界重试对象存储删除（含原文件与同文档下的全部渲染页图），避免瞬时网络/MinIO 抖动导致 blob 残留。 */
async function deleteSellerDocumentBlobWithRetry(
  tx: Prisma.TransactionClient,
  storage: Pick<SellerDocumentsStorage, 'delete'> & Partial<Pick<SellerDocumentsStorage, 'deletePrefix'>>,
  workspaceId: string,
  located: LocatedSellerDocumentCleanupTargets,
): Promise<{ blobDeleted: boolean; blobFailures: number }> {
  const document = await tx.sellerDocument.findFirst({
    where: { id: located.documentId, workspaceId, companyId: located.companyId },
    select: { objectKey: true },
  });
  if (!document) return { blobDeleted: false, blobFailures: 1 };
  const pageImagesPrefix = sellerDocumentPageImagesPrefix(workspaceId, located.companyId, located.documentId);
  for (let attempt = 1; attempt <= BLOB_DELETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await storage.delete(document.objectKey);
      if (typeof storage.deletePrefix === 'function') {
        await storage.deletePrefix(pageImagesPrefix);
      }
      return { blobDeleted: true, blobFailures: 0 };
    } catch {
      if (attempt < BLOB_DELETE_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, BLOB_DELETE_BASE_DELAY_MS * attempt));
      }
    }
  }
  return { blobDeleted: false, blobFailures: 1 };
}

/** Complete only after all targets and the blob are confirmed; otherwise leave ERASING/FAILED with real residue. */
async function completeSellerDocumentCleanup(
  tx: Prisma.TransactionClient,
  input: DeletionWorkflowInput,
  located: LocatedSellerDocumentCleanupTargets,
): Promise<SellerDocumentErasureCounts> {
  const completedAt = new Date();
  const request = await tx.deletionRequest.findUnique({
    where: { id: input.deletionRequestId },
    select: { status: true, stats: true },
  });
  if (!request) throw new Error(`deletion_request ${input.deletionRequestId} not found`);
  const stats = cleanupStats(request.stats);
  const counts = parsedErasureCounts(stats.sellerDocumentCounts);
  if (!counts) throw new Error('completeDeletion: erase not performed — refuse to fabricate receipt');
  if (!counts.blobDeleted || counts.blobFailures > 0)
    throw new Error('completeDeletion: seller document cleanup has blob residue');
  if (request.status === 'COMPLETED') return counts;
  const existing = await tx.deletionReceipt.findUnique({ where: { deletionRequestId: input.deletionRequestId } });
  if (!existing) {
    const detail: SellerDocumentCleanupReceiptDetail = {
      policyVersion: located.policyVersion,
      documentId: located.documentId,
      chunksErased: counts.chunksErased,
      claimsErased: counts.claimsErased,
      evidenceErased: counts.evidenceErased,
      referencesErased: counts.referencesErased,
      knowledgeSourcesErased: counts.knowledgeSourcesErased,
      blobDeleted: counts.blobDeleted,
      blobFailures: counts.blobFailures,
    };
    await tx.deletionReceipt.create({
      data: {
        workspaceId: input.workspaceId,
        deletionRequestId: input.deletionRequestId,
        subjectType: SELLER_DOCUMENT_CLEANUP_SUBJECT_TYPE,
        subjectId: located.documentId,
        ruleVersion: SELLER_DOCUMENT_CLEANUP_POLICY_VERSION,
        sellerDocumentDetail: detail as unknown as Prisma.InputJsonValue,
      },
    });
    const payload = buildSellerDocumentCleanupCompletedPayload({
      deletionRequestId: input.deletionRequestId,
      documentId: located.documentId,
      policyVersion: located.policyVersion,
      counts,
      completedAt: completedAt.toISOString(),
    });
    await tx.outboxEvent.create({
      data: {
        workspaceId: input.workspaceId,
        eventType: 'SellerDocumentCleanupCompleted',
        aggregateType: 'DeletionRequest',
        aggregateId: input.deletionRequestId,
        privacyClassification: 'CONFIDENTIAL',
        payload: payload as unknown as Prisma.InputJsonValue,
      },
    });
  }
  await tx.deletionRequest.updateMany({
    where: { id: input.deletionRequestId, status: { in: ['ERASING', 'FAILED'] } },
    data: { status: 'COMPLETED', completedAt },
  });
  await tx.sellerDocument.updateMany({
    where: { id: located.documentId, workspaceId: input.workspaceId, companyId: located.companyId },
    data: { cleanupCompletedAt: completedAt },
  });
  return counts;
}

export type DeletionActivities = ReturnType<typeof createDeletionActivities>;
