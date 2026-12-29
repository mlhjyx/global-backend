import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type SellerDocumentRejection } from '@prisma/client';
import { createHash } from 'node:crypto';
import { SellerDocumentsStorage } from './seller-documents.storage';
import { confirmLegacyReservations, measureHistoricalDocuments, recordVerifiedSizes, verifiedSizes } from './document-size-verification';
import type { RequestContext } from '../auth/request-context';
import { lockCompanyProfile } from '../company/understanding-state';
import { PrismaService } from '../prisma/prisma.service';

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const MAX_BYTES_PER_WORKSPACE_CEILING = 1_099_511_627_776n;

export const SELLER_DOCUMENT_QUOTA = Object.freeze({
  perWorkspace: envInt('SELLER_DOCUMENTS_MAX_PER_WORKSPACE', 500),
  perCompany: envInt('SELLER_DOCUMENTS_MAX_PER_COMPANY', 200),
  bytesPerWorkspace: envInt('SELLER_DOCUMENTS_MAX_BYTES_PER_WORKSPACE', 2 * 1024 * 1024 * 1024),
});

// Shared with require_seller_document_admission. Cast through uuid to serialize
// all spellings of the same workspace, including the first managed revision.
export async function lockDocumentQuota(tx: Prisma.TransactionClient, workspaceId: string, companyId?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}::uuid::text, 12221100))`;
  if (companyId) await lockCompanyProfile(tx, workspaceId, companyId);
}

export async function readDocumentLimits(tx: Prisma.TransactionClient, workspaceId: string) {
  const current = await tx.sellerDocumentLimit.findFirst({
    where: { workspaceId },
    orderBy: { version: 'desc' },
    select: {
      version: true,
      operationId: true,
      maxPerWorkspace: true,
      maxPerCompany: true,
      maxBytesPerWorkspace: true,
    },
  });
  const defaultBytes = BigInt(SELLER_DOCUMENT_QUOTA.bytesPerWorkspace);
  return current ? {
    version: current.version,
    operationId: current.operationId,
    maxPerWorkspace: current.maxPerWorkspace,
    maxPerCompany: current.maxPerCompany,
    maxBytesPerWorkspace: current.maxBytesPerWorkspace ?? defaultBytes,
  } : {
    version: 0,
    operationId: null,
    maxPerWorkspace: SELLER_DOCUMENT_QUOTA.perWorkspace,
    maxPerCompany: SELLER_DOCUMENT_QUOTA.perCompany,
    maxBytesPerWorkspace: defaultBytes,
  };
}

export function uploadRequestHash(
  workspaceId: string,
  companyId: string,
  userId: string,
  input: { filename: string; mime: string; size: number },
): string {
  return createHash('sha256').update(JSON.stringify([
    'seller-documents/presign', workspaceId.toLowerCase(), companyId.toLowerCase(), userId.toLowerCase(),
    input.filename, input.mime, input.size,
  ])).digest('hex');
}

// Rejected uploads with no canonical object cannot be retried or committed.
// They still consume their reserved bytes until the object is removed.
export const countedDocuments: Prisma.SellerDocumentWhereInput = {
  deletedAt: null, NOT: { status: 'rejected', contentHash: null },
};

type LimitCommand = {
  expectedUsage: string;
  operationId: string;
  expectedVersion: number;
  version: number;
  maxPerWorkspace: number;
  maxPerCompany: number;
  maxBytesPerWorkspace?: string;
};

function publicDecision(row: SellerDocumentRejection) {
  return {
    requestId: row.requestId, operationId: row.operationId, companyId: row.companyId,
    version: row.version, maxPerWorkspace: row.maxPerWorkspace, maxPerCompany: row.maxPerCompany,
    workspaceCount: row.workspaceCount, companyCount: row.companyCount,
    workspaceBytes: row.workspaceBytes.toString(), maxBytesPerWorkspace: row.maxBytesPerWorkspace.toString(),
    requestedBytes: row.requestedBytes.toString(), dimension: row.dimension, decidedAt: row.decidedAt.toISOString(),
  };
}

async function snapshotState(
  tx: Prisma.TransactionClient, workspaceId: string, requestId?: string,
  correction?: { total: bigint; pending: bigint },
) {
  const limits = await readDocumentLimits(tx, workspaceId);
  const companies = await tx.companyProfile.findMany({
    where: { workspaceId, deletedAt: null }, select: { id: true, name: true }, orderBy: { id: 'asc' },
  });
  const groups = await tx.sellerDocument.groupBy({
    by: ['companyId', 'status'], where: { workspaceId, ...countedDocuments },
    _count: { _all: true },
  });
  const byteGroups = await tx.sellerDocument.groupBy({
    by: ['status'], where: { workspaceId, deletedAt: null },
    _sum: { sizeBytes: true },
  });
  const counts = new Map<string, { count: number; pendingCount: number }>();
  let workspaceCount = 0;
  let pendingCount = 0;
  for (const { companyId, status, _count } of groups) {
    const usage = counts.get(companyId) ?? { count: 0, pendingCount: 0 };
    usage.count += _count._all;
    workspaceCount += _count._all;
    if (status === 'pending_upload' || status === 'committing') {
      usage.pendingCount += _count._all;
      pendingCount += _count._all;
    }
    counts.set(companyId, usage);
  }
  let workspaceBytes = correction?.total ?? 0n;
  let pendingBytes = correction?.pending ?? 0n;
  for (const { status, _sum } of byteGroups) {
    const bytes = _sum.sizeBytes ?? 0n;
    workspaceBytes += bytes;
    if (status === 'pending_upload' || status === 'committing') {
      pendingBytes += bytes;
    }
  }
  const recent = await tx.sellerDocumentRejection.findMany({
    where: { workspaceId }, orderBy: [{ decidedAt: 'desc' }, { requestId: 'desc' }], take: 20,
  });
  const decision = requestId ? await tx.sellerDocumentRejection.findUnique({
    where: { workspaceId_requestId: { workspaceId, requestId } },
  }) : null;

  let matchedDocument = null;
  if (decision?.operationId) {
    const doc = await tx.sellerDocument.findFirst({
      where: { workspaceId, admissionKey: decision.operationId, companyId: decision.companyId, deletedAt: null },
      select: {
        id: true, uploadedBy: true, companyId: true, filename: true, mime: true, sizeBytes: true,
        status: true, admissionVersion: true,
      },
    });
    if (doc && uploadRequestHash(workspaceId, doc.companyId, doc.uploadedBy, {
      filename: doc.filename, mime: doc.mime, size: Number(doc.sizeBytes),
    }) === decision.requestHash) {
      matchedDocument = { documentId: doc.id, status: doc.status, version: doc.admissionVersion };
    }
  }
  const usage = companies.map(({ id, name }) => ({
    companyId: id, name, ...(counts.get(id) ?? { count: 0, pendingCount: 0 }),
  }));
  const companyTuple = usage.map(c => [c.companyId, c.count, c.pendingCount]);
  const legacyUsageDigest = createHash('sha256').update(JSON.stringify([
    workspaceCount, pendingCount, companyTuple,
  ])).digest('hex');
  const usageDigest = createHash('sha256').update(JSON.stringify([
    workspaceCount, pendingCount, workspaceBytes.toString(), pendingBytes.toString(), companyTuple,
  ])).digest('hex');
  return {
    legacyUsageDigest,
    view: {
      workspaceId,
      version: limits.version,
      operationId: limits.operationId,
      maxPerWorkspace: limits.maxPerWorkspace,
      maxPerCompany: limits.maxPerCompany,
      maxBytesPerWorkspace: limits.maxBytesPerWorkspace.toString(),
      workspaceCount,
      pendingCount,
      workspaceBytes: workspaceBytes.toString(),
      pendingBytes: pendingBytes.toString(),
      observedAt: new Date().toISOString(),
      companies: usage,
      usageDigest,
      decision: decision ? publicDecision(decision) : null,
      recent: recent.map(publicDecision),
      matchedDocument,
    },
  };
}

async function snapshot(tx: Prisma.TransactionClient, workspaceId: string, requestId?: string) {
  return (await snapshotState(tx, workspaceId, requestId)).view;
}

@Injectable()
export class DocumentLimitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: SellerDocumentsStorage,
  ) {}

  async inspect(ctx: RequestContext, requestId?: string) {
    const measured = await measureHistoricalDocuments(this.prisma, this.storage, ctx.workspaceId);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockDocumentQuota(tx, ctx.workspaceId);
      const correction = await verifiedSizes(tx, ctx.workspaceId, measured);
      return (await snapshotState(tx, ctx.workspaceId, requestId, correction)).view;
    });
  }

  async apply(ctx: RequestContext & { documentDeadline?: number }, command: LimitCommand) {
    const { workspaceId } = ctx;
    const { operationId, expectedVersion, version, maxPerWorkspace, maxPerCompany, expectedUsage } = command;
    if (version !== expectedVersion + 1) {
      throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_VERSION_INVALID', message: '额度版本必须连续递增' } });
    }
    const maxBytesExplicit = command.maxBytesPerWorkspace !== undefined;
    let requestedMaxBytes: bigint | undefined;
    if (maxBytesExplicit) {
      if (typeof command.maxBytesPerWorkspace !== 'string' || !/^[1-9]\d{0,12}$/.test(command.maxBytesPerWorkspace)) {
        throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_RANGE_INVALID', message: '空间总字节上限必须为正整数' } });
      }
      requestedMaxBytes = BigInt(command.maxBytesPerWorkspace);
      if (requestedMaxBytes < 1n || requestedMaxBytes > MAX_BYTES_PER_WORKSPACE_CEILING) {
        throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_RANGE_INVALID', message: '空间总字节上限必须在 1 字节到 1 TiB 之间' } });
      }
    }
    const measured = await measureHistoricalDocuments(this.prisma, this.storage, workspaceId);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockDocumentQuota(tx, workspaceId);
      const nextMaxBytes = requestedMaxBytes !== undefined
        ? requestedMaxBytes
        : expectedVersion === 0
          ? null
          : (await tx.sellerDocumentLimit.findUnique({
              where: { workspaceId_version: { workspaceId, version: expectedVersion } },
              select: { maxBytesPerWorkspace: true },
            }))?.maxBytesPerWorkspace ?? null;
      const prior = await tx.sellerDocumentLimit.findUnique({
        where: { workspaceId_operationId: { workspaceId, operationId } },
      });
      if (prior) {
        if (
          prior.expectedUsage !== expectedUsage ||
          prior.version !== version ||
          prior.maxPerWorkspace !== maxPerWorkspace ||
          prior.maxPerCompany !== maxPerCompany ||
          prior.maxBytesPerWorkspace !== nextMaxBytes ||
          prior.maxBytesExplicit !== maxBytesExplicit
        ) {
          throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_OPERATION_CONFLICT', message: '操作号已用于其他参数' } });
        }
        // A retry is read-only and reports the same usage as a fresh inspection,
        // including a historical count-only command that never persisted actual sizes.
        const correction = await verifiedSizes(tx, workspaceId, measured);
        return (await snapshotState(tx, workspaceId, undefined, correction)).view;
      }
      if (maxPerCompany > maxPerWorkspace) {
        throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_RANGE_INVALID', message: '公司份数不能超过空间总份数' } });
      }
      const correction = await verifiedSizes(tx, workspaceId, measured);
      const { view: active, legacyUsageDigest } = await snapshotState(tx, workspaceId, undefined, correction);
      // Accept pre-upgrade count-only digests strictly for legacy count-only commands
      // (omitting maxBytesPerWorkspace) so in-flight pre-upgrade proposals stay actionable.
      // Any command specifying maxBytesPerWorkspace must bind the byte-aware digest.
      const usageMatches =
        active.usageDigest === expectedUsage ||
        (!maxBytesExplicit && legacyUsageDigest === expectedUsage);
      if (!usageMatches) {
        throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_USAGE_CONFLICT', message: '额度影响范围已变更，请重新预览' } });
      }
      if (active.version !== expectedVersion) {
        throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_VERSION_CONFLICT', message: '额度版本已变更，请刷新' } });
      }
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } });
      if (!workspace) throw new NotFoundException('workspace not found');
      await recordVerifiedSizes(tx, workspaceId, correction.records);
      // The preview already charged valid in-flight reservations against the old
      // limit. Preserve that fact when a new limit is lower. An understated
      // historical total that exceeded the old allowance cannot certify a booking.
      if (active.pendingCount > 0) {
        const priorLimit = BigInt(active.maxBytesPerWorkspace);
        await confirmLegacyReservations(tx, workspaceId, BigInt(active.workspaceBytes), priorLimit,
          { nextLimit: nextMaxBytes ?? priorLimit });
      }
      // A command may have expired in the workspace lock queue. A later read under
      // the same lock must be able to establish that this operation can no longer land.
      if (ctx.documentDeadline !== undefined && Date.now() >= ctx.documentDeadline) {
        throw new ConflictException({ error: { code: 'DOCUMENT_AUTHORIZATION_EXPIRED', message: '申请已过期' } });
      }
      await tx.sellerDocumentLimit.create({
        data: {
          workspaceId,
          operationId,
          version,
          maxPerWorkspace,
          maxPerCompany,
          maxBytesPerWorkspace: nextMaxBytes,
          maxBytesExplicit,
          expectedUsage,
        },
      });
      return snapshot(tx, workspaceId);
    });
  }
}
