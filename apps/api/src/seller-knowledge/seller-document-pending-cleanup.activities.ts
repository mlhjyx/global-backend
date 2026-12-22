import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lockDocumentQuota } from './document-limits.service';
import { PENDING_UPLOAD_EXPIRED_CODE, resolveSellerDocumentPendingUploadTtlHours } from './seller-document-reservation';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { sellerDocumentStagingKey } from './seller-documents.service';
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
  readonly storage: Pick<SellerDocumentsStorage, 'delete' | 'head' | 'abortMultipartUpload'>;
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
}

export interface CleanupStalePendingDocumentsResult {
  readonly deletedCount: number;
  readonly s3NotFoundCount: number;
  readonly skippedMismatchCount: number;
  readonly hasMore: boolean;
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
      const stale = Prisma.sql`
        "workspace_id" = ${workspaceId}::uuid
        AND "status" IN ('pending_upload', 'committing')
        AND "deleted_at" IS NULL
        AND ("lease_until" IS NULL OR "lease_until" <= statement_timestamp())
        AND COALESCE("upload_activity_at", "created_at" AT TIME ZONE 'UTC')
          <= statement_timestamp() - make_interval(hours => ${olderThanHours}::integer)
      `;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const candidates = await deps.prisma.withWorkspace(workspaceId, (tx) =>
          tx.$queryRaw<Array<{ id: string; companyId: string }>>(Prisma.sql`
            SELECT "id", "company_id" AS "companyId"
            FROM "seller_document" WHERE ${stale}
            ORDER BY "created_at" ASC, "id" ASC
            LIMIT ${batchLimit}::integer
          `),
        );
        if (candidates.length === 0) {
          hasMore = false;
          break;
        }

        let progressedInBatch = false;
        for (const candidate of candidates) {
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
              progressedInBatch = true;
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

        if (candidates.length < batchLimit) {
          hasMore = failedRows > 0;
          break;
        }
        hasMore = true;
        if (!progressedInBatch) break;
      }

      if (failedRows > 0) {
        throw new Error(
          `SELLER_DOCUMENT_PENDING_CLEANUP_STORAGE_FAILED:${failedRows}`,
        );
      }

      return {
        deletedCount,
        s3NotFoundCount,
        skippedMismatchCount,
        hasMore,
      };
    },
  };
}
