import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lockDocumentQuota } from './document-limits.service';
import { PENDING_UPLOAD_EXPIRED_CODE, resolveSellerDocumentPendingUploadTtlHours } from './seller-document-reservation';
import { Prisma, type SellerDocument } from '@prisma/client';
import { resolveCustomerTaskQueue } from '../temporal/tenant-task-queues';
import { claimDocumentDispatch, finishDocumentStorage, INGEST_PENDING, PROMOTING_STORAGE } from './seller-document-finalization';
import type { PrismaService } from '../prisma/prisma.service';
import {
  sellerDocumentCanonicalPrefix,
  sellerDocumentStagingKey,
} from './seller-documents.service';
import {
  isS3NotFoundError,
  type SellerDocumentsStorage,
} from './seller-documents.storage';

export {
  PENDING_UPLOAD_EXPIRED_CODE,
  DEFAULT_SELLER_DOCUMENT_PENDING_UPLOAD_TTL_HOURS,
  resolveSellerDocumentPendingUploadTtlHours,
} from './seller-document-reservation';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export interface SellerDocumentPendingCleanupActivityDeps {
  readonly prisma: PrismaService;
  readonly storage: Pick<SellerDocumentsStorage, 'delete' | 'head' | 'abortMultipartUpload' | 'clearStagingTag' | 'confirmMissing'> &
    Partial<Pick<SellerDocumentsStorage, 'deletePrefix' | 'deleteOtherObjectsUnderPrefix'>>;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ListStalePendingWorkspacesInput {
  readonly olderThanHours?: number;
  readonly limit?: number;
  readonly afterWorkspaceId?: string;
}

export interface CleanupStalePendingDocumentsInput {
  readonly workspaceId: string;
  readonly olderThanHours?: number;
  readonly batchLimit?: number;
  readonly maxBatches?: number;
  readonly afterDocumentId?: string;
}

export interface CleanupStalePendingDocumentsResult {
  readonly deletedCount: number;
  readonly s3NotFoundCount: number;
  readonly skippedMismatchCount: number;
  readonly hasMore: boolean;
  readonly nextDocumentId?: string;
  readonly failedCount?: number;
  readonly ingests?: Array<{ companyId: string; documentId: string }>;
  readonly ingestTaskQueue?: string;
}

export interface SellerDocumentPendingCleanupActivities {
  listStalePendingSellerDocumentWorkspaces(
    input?: ListStalePendingWorkspacesInput,
  ): Promise<{ workspaceIds: string[] }>;
  cleanupStalePendingSellerDocuments(
    input: CleanupStalePendingDocumentsInput,
  ): Promise<CleanupStalePendingDocumentsResult>;
}

export function createSellerDocumentPendingCleanupActivities(
  deps: SellerDocumentPendingCleanupActivityDeps,
): SellerDocumentPendingCleanupActivities {
  const logger = new Logger('SellerDocumentPendingCleanupActivities');

  return {
    async listStalePendingSellerDocumentWorkspaces(
      input: ListStalePendingWorkspacesInput = {},
    ): Promise<{ workspaceIds: string[] }> {
      const olderThanHours = clampInt(
        input.olderThanHours ?? resolveSellerDocumentPendingUploadTtlHours(deps.env),
        1,
        720,
      );
      const limit = clampInt(input.limit ?? 50, 1, 500);
      let afterWorkspaceId: string | null = null;
      if (input.afterWorkspaceId !== undefined) {
        if (!UUID_PATTERN.test(input.afterWorkspaceId)) {
          throw new Error('SELLER_DOCUMENT_PENDING_CLEANUP_INVALID_CURSOR');
        }
        afterWorkspaceId = input.afterWorkspaceId;
      }

      const rows = await deps.prisma.$queryRaw<Array<{ workspace_id: string }>>(
        Prisma.sql`
          SELECT workspace_id::text AS workspace_id
          FROM public.list_stale_pending_seller_document_workspaces_v1(
            ${olderThanHours}::integer,
            ${limit}::integer,
            ${afterWorkspaceId}::uuid
          )
        `,
      );
      return { workspaceIds: rows.map((row) => row.workspace_id) };
    },

    async cleanupStalePendingSellerDocuments(
      input: CleanupStalePendingDocumentsInput,
    ): Promise<CleanupStalePendingDocumentsResult> {
      if (!UUID_PATTERN.test(input.workspaceId)) {
        throw new Error('SELLER_DOCUMENT_PENDING_CLEANUP_INVALID_WORKSPACE');
      }
      const olderThanHours = clampInt(
        input.olderThanHours ?? resolveSellerDocumentPendingUploadTtlHours(deps.env),
        1,
        720,
      );
      const batchLimit = clampInt(input.batchLimit ?? 100, 1, 500);
      const maxBatches = clampInt(input.maxBatches ?? 5, 1, 20);

      let deletedCount = 0;
      let s3NotFoundCount = 0;
      let skippedMismatchCount = 0;
      let failedRows = 0;
      let hasMore = false;

      const workspaceId = input.workspaceId.toLowerCase();

      if (input.afterDocumentId !== undefined && !UUID_PATTERN.test(input.afterDocumentId)) {
        throw new Error('SELLER_DOCUMENT_PENDING_CLEANUP_INVALID_CURSOR');
      }
      let cursor: string | null = input.afterDocumentId ?? null;
      const ingests: Array<{ companyId: string; documentId: string }> = [];
      type Candidate = Pick<SellerDocument, 'id' | 'workspaceId' | 'companyId' | 'objectKey' | 'sizeBytes' | 'status' | 'processingStage'>;
      const stale = Prisma.sql`
        "workspace_id" = ${workspaceId}::uuid
        AND "status" IN ('pending_upload', 'committing')
        AND "processing_stage" IS DISTINCT FROM 'promoting_storage'
        AND "deleted_at" IS NULL
        AND ("lease_until" IS NULL OR "lease_until" <= statement_timestamp())
        AND COALESCE("upload_activity_at", "created_at" AT TIME ZONE 'UTC')
          <= statement_timestamp() - make_interval(hours => ${olderThanHours}::integer)
      `;
      // One keyset covers abandoned uploads, storage finalization and undelivered starts.
      // Advance past every attempted row, even when the object store fails for an entire page.
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const after: string | null = cursor;
        const candidates: Candidate[] = await deps.prisma.withWorkspace(workspaceId, (tx) =>
          tx.$queryRaw<Candidate[]>(Prisma.sql`
            SELECT "id", "workspace_id" AS "workspaceId", "company_id" AS "companyId",
                   "object_key" AS "objectKey", "status", "size_bytes" AS "sizeBytes",
                   "processing_stage" AS "processingStage"
            FROM "seller_document"
            WHERE "workspace_id" = ${workspaceId}::uuid AND "deleted_at" IS NULL
              AND (${after}::uuid IS NULL OR "id" > ${after}::uuid)
              AND ((${stale}) OR
                ("status" IN ('committing', 'queued') AND "processing_stage" = ${PROMOTING_STORAGE}) OR
                ("status" = 'queued' AND "processing_stage" = ${INGEST_PENDING}
                  AND ("lease_until" IS NULL OR "lease_until" <= statement_timestamp())))
            ORDER BY "id" ASC
            LIMIT ${batchLimit + 1}::integer
          `),
        );
        hasMore = candidates.length > batchLimit;
        for (const candidate of candidates.slice(0, batchLimit)) {
          cursor = candidate.id;
          if (candidate.processingStage === PROMOTING_STORAGE || candidate.processingStage === INGEST_PENDING) {
            try {
              if (candidate.processingStage === PROMOTING_STORAGE) {
                const outcome = await finishDocumentStorage(deps.prisma, deps.storage, candidate, 1);
                if (outcome === 'superseded') continue;
                await deps.storage.delete(sellerDocumentStagingKey(workspaceId, candidate.id)).catch(() => undefined);
                if (outcome === 'expired') {
                  deletedCount++;
                  s3NotFoundCount++;
                  continue;
                }
                await deps.storage.deleteOtherObjectsUnderPrefix?.(
                  sellerDocumentCanonicalPrefix(workspaceId, candidate.companyId, candidate.id),
                  candidate.objectKey,
                ).catch(() => undefined);
              }
              if (await claimDocumentDispatch(deps.prisma, candidate)) {
                ingests.push({ companyId: candidate.companyId, documentId: candidate.id });
              }
            } catch {
              failedRows++;
              logger.warn(`deferred storage or ingest recovery failed for ${candidate.id}`);
            }
            continue;
          }
          const token = randomUUID();
          try {
            const row = await deps.prisma.withWorkspace(workspaceId, async (tx) => {
              await lockDocumentQuota(tx, workspaceId, candidate.companyId);
              const [locked] = await tx.$queryRaw<Array<{
                id: string; objectKey: string; uploadId: string | null; completed: string | null;
              }>>(Prisma.sql`
                SELECT id, object_key AS "objectKey", multipart_upload_id AS "uploadId",
                       multipart_complete_hash AS "completed"
                FROM seller_document
                WHERE id = ${candidate.id}::uuid AND company_id = ${candidate.companyId}::uuid AND ${stale}
                FOR UPDATE SKIP LOCKED
              `);
              if (!locked) return null;
              if (locked.objectKey !== sellerDocumentStagingKey(workspaceId, locked.id)) {
                skippedMismatchCount += 1;
                return null;
              }
              await tx.sellerDocument.update({
                where: { id: locked.id },
                data: {
                  processingErrorCode: PENDING_UPLOAD_EXPIRED_CODE,
                  leaseToken: token, leaseUntil: new Date(Date.now() + 600_000),
                },
              });
              return locked;
            });
            if (!row) continue;
            // Storage calls happen after the claim commits. A failed or unknown
            // cleanup remains counted, closed to uploads and eligible for retry.
            if (row.uploadId && !row.completed) {
              try {
                await deps.storage.abortMultipartUpload(row.objectKey, row.uploadId);
              } catch (error) {
                if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error;
              }
            }
            if (await deps.storage.head(row.objectKey)) {
              try {
                await deps.storage.delete(row.objectKey);
              } catch (error) {
                if (!isS3NotFoundError(error)) throw error;
                s3NotFoundCount += 1;
              }
            } else {
              s3NotFoundCount += 1;
            }
            // Also sweep any orphaned canonical copy left by an abandoned commit attempt before releasing quota.
            if (typeof deps.storage.deletePrefix === 'function') {
              await deps.storage.deletePrefix(
                sellerDocumentCanonicalPrefix(workspaceId, candidate.companyId, row.id),
              );
            }
            const released = await deps.prisma.withWorkspace(workspaceId, async (tx) => {
              await lockDocumentQuota(tx, workspaceId, candidate.companyId);
              return tx.sellerDocument.updateMany({
                where: { id: row.id, deletedAt: null, leaseToken: token, processingErrorCode: PENDING_UPLOAD_EXPIRED_CODE },
                data: {
                  status: 'deleted', deletedAt: new Date(), leaseToken: null, leaseUntil: null,
                  multipartUploadId: null, multipartCompleteHash: null, unissuedSigners: null,
                },
              });
            });
            if (released.count === 1) {
              deletedCount += 1;
            }
          } catch {
            failedRows += 1;
            logger.warn(`stale pending_upload cleanup failed for ${candidate.id}`);
            await deps.prisma.withWorkspace(workspaceId, (tx) =>
              tx.sellerDocument.updateMany({
                where: { id: candidate.id, deletedAt: null, leaseToken: token, processingErrorCode: PENDING_UPLOAD_EXPIRED_CODE },
                data: { leaseToken: null, leaseUntil: null },
              }),
            );
          }
        }

        if (!hasMore || ingests.length >= 100) break;
      }

      // A failed row must never discard successful handoffs or prevent cursor progress.
      return {
        deletedCount, s3NotFoundCount, skippedMismatchCount, hasMore,
        ...(hasMore && cursor ? { nextDocumentId: cursor } : {}),
        ...(failedRows ? { failedCount: failedRows } : {}),
        ...(ingests.length ? { ingests, ingestTaskQueue: resolveCustomerTaskQueue('interactive', deps.env) } : {}),
      };
    },
  };
}
