import { randomUUID } from 'node:crypto';
import type { SellerDocument } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { lockDocumentQuota } from './document-limits.service';
import { isS3NotFoundError, type SellerDocumentsStorage } from './seller-documents.storage';

export const PROMOTING_STORAGE = 'promoting_storage';
export const INGEST_PENDING = 'ingest_pending';
export const PENDING_UPLOAD_EXPIRED_CODE = 'PENDING_UPLOAD_EXPIRED';

type Candidate = Pick<SellerDocument, 'id' | 'workspaceId' | 'companyId' | 'objectKey' | 'status' | 'sizeBytes'>;
type Storage = Pick<SellerDocumentsStorage, 'head' | 'clearStagingTag' | 'confirmMissing'>;

// A committing row is a durable intent, not an accepted upload. Only the holder of that exact
// immutable object may publish it. Never wait for object storage under the workspace lock.
export async function finishDocumentStorage(
  prisma: PrismaService,
  storage: Storage,
  row: Candidate,
  attempts: number,
): Promise<'published' | 'expired' | 'superseded'> {
  let missing = false;
  for (let attempt = 1; ; attempt++) {
    try {
      await storage.clearStagingTag(row.objectKey);
      const stat = await storage.head(row.objectKey);
      if (!stat) {
        if (!await storage.confirmMissing(row.objectKey)) throw new Error('DOCUMENT_STORAGE_UNCONFIRMED');
        missing = true;
      } else if (BigInt(stat.size) !== row.sizeBytes) {
        throw new Error('DOCUMENT_STORAGE_SIZE_MISMATCH');
      }
      break;
    } catch (error) {
      // An unclassified 404 (e.g. a missing bucket), access error or timeout cannot release quota.
      if (isS3NotFoundError(error) && await storage.confirmMissing(row.objectKey)) {
        missing = true;
        break;
      }
      if (attempt >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * attempt));
    }
  }
  return prisma.withWorkspace(row.workspaceId, async tx => {
    await lockDocumentQuota(tx, row.workspaceId, row.companyId);
    const result = await tx.sellerDocument.updateMany({
      where: {
        id: row.id, workspaceId: row.workspaceId, companyId: row.companyId, objectKey: row.objectKey,
        status: row.status, processingStage: PROMOTING_STORAGE, deletedAt: null,
      },
      data: {
        leaseToken: null, leaseUntil: null, retryAt: null,
        ...(missing ? {
          status: 'deleted', deletedAt: new Date(), contentHash: null, processingStage: null,
          processingErrorCode: PENDING_UPLOAD_EXPIRED_CODE, multipartUploadId: null, multipartCompleteHash: null,
        } : {
          status: 'queued', processingStage: INGEST_PENDING, processingErrorCode: null,
        }),
      },
    });
    if (result.count !== 1) return 'superseded' as const;
    return missing ? 'expired' as const : 'published' as const;
  });
}

// Keep the durable dispatch marker until Temporal acknowledges the start or its worker claims
// the row. An interrupted dispatcher can be replaced without touching a running parser's lease.
export async function claimDocumentDispatch(prisma: PrismaService, row: Candidate): Promise<string | null> {
  const token = randomUUID();
  const now = new Date();
  const result = await prisma.withWorkspace(row.workspaceId, tx => tx.sellerDocument.updateMany({
    where: {
      id: row.id, workspaceId: row.workspaceId, companyId: row.companyId, objectKey: row.objectKey,
      deletedAt: null, status: 'queued', processingStage: INGEST_PENDING,
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
    },
    data: { leaseToken: token, leaseUntil: new Date(now.getTime() + 120_000) },
  }));
  return result.count === 1 ? token : null;
}
