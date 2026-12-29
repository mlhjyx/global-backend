import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, SellerDocument } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { RequestContext } from '../auth/request-context';
import type { PrismaService } from '../prisma/prisma.service';
import type { SellerDocumentsStorage } from './seller-documents.storage';
import { confirmLegacyReservations, measureHistoricalDocuments, recordVerifiedSizes, verifiedSizes } from './document-size-verification';
import {
  countedDocuments,
  lockDocumentQuota,
  readDocumentLimits,
  uploadRequestHash,
} from './document-limits.service';

import { PENDING_UPLOAD_EXPIRED_CODE, PROMOTING_STORAGE } from './seller-document-finalization';
export { PENDING_UPLOAD_EXPIRED_CODE };
export const DEFAULT_SELLER_DOCUMENT_PENDING_UPLOAD_TTL_HOURS = 24;
const PRESIGN_FAILED_CODE = 'PRESIGN_FAILED';

export function resolveSellerDocumentPendingUploadTtlHours(env: NodeJS.ProcessEnv = process.env) {
  const hours = Number(env.SELLER_DOCUMENT_PENDING_UPLOAD_TTL_HOURS?.trim());
  return Number.isSafeInteger(hours) && hours >= 1 && hours <= 720
    ? hours : DEFAULT_SELLER_DOCUMENT_PENDING_UPLOAD_TTL_HOURS;
}

function assertUploadActive(row: SellerDocument) {
  if (row.deletedAt || row.processingErrorCode === PENDING_UPLOAD_EXPIRED_CODE ||
      (row.uploadActivityAt ?? row.createdAt).getTime() + resolveSellerDocumentPendingUploadTtlHours() * 3600000 <= Date.now()) {
    throw new ConflictException({
      error: { code: 'SELLER_DOCUMENT_RESERVATION_EXPIRED', message: '上传占位已失效，请重新选择文件' },
    });
  }
  if (row.status !== 'pending_upload' || (row.leaseUntil && row.leaseUntil.getTime() > Date.now())) {
    throw new ConflictException({
      error: { code: 'SELLER_DOCUMENT_NOT_PENDING_UPLOAD', message: '资料已上传或正在处理' },
    });
  }
}

export async function lockUploadCompany(tx: Prisma.TransactionClient, workspaceId: string, companyId: string) {
  await lockDocumentQuota(tx, workspaceId, companyId);
  const company = await tx.companyProfile.findFirst({
    where: { id: companyId, workspaceId, deletedAt: null }, select: { id: true },
  });
  if (!company) throw new NotFoundException('company not found');
}

function operationConflict() {
  return new ConflictException({
    error: { code: 'SELLER_DOCUMENT_OPERATION_CONFLICT', message: '该申请号已用于其他上传，请重新选择文件' },
  });
}

export async function reserveUpload(
  prisma: PrismaService,
  ctx: RequestContext,
  companyId: string,
  input: { filename: string; mime: string; size: number },
  candidate: { id: string; objectKey: string; kind: string },
  requestId: string,
  operationId: string | undefined,
  storage: SellerDocumentsStorage,
) {
  const { workspaceId, userId } = ctx;
  if (operationId !== undefined && !isUUID(operationId)) {
    throw new BadRequestException({
      error: { code: 'SELLER_DOCUMENT_OPERATION_INVALID', message: '上传申请号必须为 UUID' },
    });
  }
  const requestHash = uploadRequestHash(workspaceId, companyId, userId, input);
  const measured = await measureHistoricalDocuments(prisma, storage, workspaceId);
  const result = await prisma.withWorkspace(workspaceId, async (tx) => {
    await lockUploadCompany(tx, workspaceId, companyId);
    const limits = await readDocumentLimits(tx, workspaceId);
    if (limits.version > 0 && !operationId) {
      throw new BadRequestException({
        error: { code: 'SELLER_DOCUMENT_OPERATION_REQUIRED', message: '请更新客户端并提供上传申请号' },
      });
    }
    const previous = operationId ? await tx.sellerDocument.findUnique({
      where: { workspaceId_admissionKey: { workspaceId, admissionKey: operationId } },
    }) : null;
    if (previous) {
      if (previous.companyId !== companyId.toLowerCase() || previous.uploadedBy !== userId.toLowerCase() ||
          previous.filename !== input.filename || previous.mime !== input.mime || previous.sizeBytes !== BigInt(input.size)) {
        throw operationConflict();
      }
      // A confirmed signing failure is the only reusable tombstone. Recheck
      // capacity before it can occupy a slot again, including after a downgrade.
      if (!(previous.deletedAt && previous.processingErrorCode === PRESIGN_FAILED_CODE)) {
        if (!previous.deletedAt && ['queued', 'processing', 'ready'].includes(previous.status)) {
          throw new ConflictException({ error: {
            code: 'SELLER_DOCUMENT_ALREADY_COMMITTED', message: '该申请已提交',
            details: { documentId: previous.id },
          } });
        }
        assertUploadActive(previous);
        const document = await tx.sellerDocument.update({
          where: { id: previous.id },
          data: { uploadActivityAt: new Date(), unissuedSigners: { increment: 1 } },
        });
        return { document };
      }
    } else if (operationId) {
      const denied = await tx.sellerDocumentRejection.findFirst({
        where: { workspaceId, operationId }, select: { requestHash: true },
      });
      if (denied && denied.requestHash !== requestHash) throw operationConflict();
    }

    // This can be the first post-upgrade write, even on v0 or a count-only revision.
    // Persist corrected sizes under the same lock before aggregating and auditing.
    const correction = await verifiedSizes(tx, workspaceId, measured);
    await recordVerifiedSizes(tx, workspaceId, correction.records);
    const totals = await tx.sellerDocument.aggregate({
      where: { workspaceId, deletedAt: null }, _sum: { sizeBytes: true },
    });
    if (correction.records.length) {
      await confirmLegacyReservations(tx, workspaceId, totals._sum.sizeBytes ?? 0n, limits.maxBytesPerWorkspace, 'reserve');
    }
    const workspaceCount = await tx.sellerDocument.count({ where: { workspaceId, ...countedDocuments } });
    const companyCount = await tx.sellerDocument.count({ where: { workspaceId, companyId, ...countedDocuments } });
    const workspaceFull = workspaceCount >= limits.maxPerWorkspace;
    const companyFull = companyCount >= limits.maxPerCompany;
    const bytesFull = (totals._sum.sizeBytes ?? 0n) + BigInt(input.size) > limits.maxBytesPerWorkspace;
    if (workspaceFull || companyFull || bytesFull) {
      const dimension = workspaceFull ? (companyFull ? 'both' : 'workspace') : companyFull ? 'company' : 'bytes';
      await tx.sellerDocumentRejection.create({ data: {
        workspaceId, companyId, requestId, requestHash, operationId,
        version: limits.version, maxPerWorkspace: limits.maxPerWorkspace, maxPerCompany: limits.maxPerCompany,
        workspaceBytes: totals._sum.sizeBytes ?? 0n, requestedBytes: BigInt(input.size),
        maxBytesPerWorkspace: limits.maxBytesPerWorkspace,
        workspaceCount, companyCount, dimension, decidedAt: new Date(),
      } });
      return { dimension };
    }

    const document = previous ? await tx.sellerDocument.update({
      where: { id: previous.id },
      data: {
        status: 'pending_upload', deletedAt: null, processingErrorCode: null,
        admissionVersion: limits.version, admissionBytesChecked: true, uploadActivityAt: new Date(), unissuedSigners: 1,
      },
    }) : await tx.sellerDocument.create({ data: {
      ...candidate, workspaceId, companyId, uploadedBy: userId,
      filename: input.filename, mime: input.mime, sizeBytes: BigInt(input.size),
      admissionKey: operationId, admissionVersion: limits.version, admissionBytesChecked: true,
      status: 'pending_upload', unissuedSigners: 1,
    } });
    return { document };
  });
  // Throw outside the transaction so even pre-document refusals are durable.
  if (!result.document) {
    const message = result.dimension === 'bytes' ? '资料存储空间已达上限' :
      result.dimension === 'company' ? '这家公司的资料数量已达上限' :
      result.dimension === 'workspace' ? '工作空间的资料总数已达上限' : '工作空间和公司的资料数量均已达上限';
    throw new ConflictException({
      error: { code: 'SELLER_DOCUMENT_QUOTA_EXCEEDED', message, details: { dimension: result.dimension } },
      meta: { requestId },
    });
  }
  return result.document;
}

// NULL is absorbing: a successful signer owns the slot even if a concurrent
// retry fails later. An interrupted signer with no outcome is left for expiry.
export async function finishSigning(prisma: PrismaService, document: SellerDocument, issued: boolean) {
  if (document.unissuedSigners === null) return;
  await prisma.withWorkspace(document.workspaceId, async (tx) => {
    await lockDocumentQuota(tx, document.workspaceId, document.companyId);
    const row = await tx.sellerDocument.findUnique({ where: { id: document.id } });
    if (!row || row.unissuedSigners === null) return;
    assertUploadActive(row);
    await tx.sellerDocument.update({
      where: { id: row.id },
      data: issued ? { unissuedSigners: null } :
        row.unissuedSigners > 1 ? { unissuedSigners: { decrement: 1 } } : {
          unissuedSigners: null, status: 'deleted', deletedAt: new Date(), processingErrorCode: PRESIGN_FAILED_CODE,
          admissionBytesChecked: false,
        },
    });
  });
}

type UploadStep =
  | { mode: 'init' | 'direct' | 'commit' }
  | { mode: 'part'; uploadId: string }
  | { mode: 'complete'; uploadId: string; partsHash: string };

// Parts may run concurrently. They refresh the inactivity clock. All other
// writes claim the existing document lease before doing any object-store I/O.
export function claimUpload(
  prisma: PrismaService,
  ctx: RequestContext,
  companyId: string,
  documentId: string,
  step: UploadStep,
  token: string,
) {
  return prisma.withWorkspace(ctx.workspaceId, async (tx) => {
    await lockUploadCompany(tx, ctx.workspaceId, companyId);
    const row = await tx.sellerDocument.findFirst({
      where: { id: documentId, workspaceId: ctx.workspaceId, companyId, uploadedBy: ctx.userId },
    });
    if (!row || (row.deletedAt && row.processingErrorCode !== PENDING_UPLOAD_EXPIRED_CODE)) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'document not found' } });
    }
    if (row.unissuedSigners !== null) {
      throw new ConflictException({ error: { code: 'SELLER_DOCUMENT_NOT_UPLOADABLE', message: '上传签发尚未完成' } });
    }
    if (step.mode === 'commit' && (['queued', 'processing', 'ready'].includes(row.status) ||
        (row.status === 'committing' && row.processingStage === PROMOTING_STORAGE))) {
      return { row, replay: true };
    }
    if (step.mode === 'commit' && row.status === 'committing' && (!row.leaseUntil || row.leaseUntil.getTime() <= Date.now())) {
      // An abandoned commit can be reclaimed only within its original upload window.
      row.status = 'pending_upload';
    }
    assertUploadActive(row);
    if (step.mode === 'init' && row.multipartUploadId) return { row, replay: true };
    if ('uploadId' in step && step.uploadId !== row.multipartUploadId) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_UPLOAD_ID_INVALID', message: '分片会话与本次上传不符' },
      });
    }
    if (step.mode === 'complete' && row.multipartCompleteHash === step.partsHash) return { row, replay: true };
    if ((step.mode === 'direct' && row.multipartUploadId) || ('uploadId' in step && row.multipartCompleteHash) ||
        (step.mode === 'commit' && row.multipartUploadId && !row.multipartCompleteHash)) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_UPLOAD_STATE_CONFLICT', message: '分片上传状态与本次请求不符' },
      });
    }
    const updated = await tx.sellerDocument.update({
      where: { id: documentId, deletedAt: null },
      data: {
        uploadActivityAt: new Date(),
        ...(step.mode !== 'part' && { leaseToken: token, leaseUntil: new Date(Date.now() + 600_000) }),
        ...(step.mode === 'commit' && { status: 'committing', processingAttempt: { increment: 1 } }),
      },
    });
    return { row: updated, replay: false };
  });
}

export function finishPendingStep(
  prisma: PrismaService,
  row: SellerDocument,
  data: { multipartUploadId?: string; multipartCompleteHash?: string } = {},
) {
  return prisma.withWorkspace(row.workspaceId, async (tx) => {
    await lockDocumentQuota(tx, row.workspaceId, row.companyId);
    const { count } = await tx.sellerDocument.updateMany({
      where: { id: row.id, status: 'pending_upload', deletedAt: null, leaseToken: row.leaseToken },
      data: { ...data, leaseToken: null, leaseUntil: null },
    });
    if (count !== 1) {
      throw new ConflictException({
        error: { code: 'SELLER_DOCUMENT_NOT_PENDING_UPLOAD', message: '上传占位已被收回' },
      });
    }
  });
}
