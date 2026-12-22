import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type SellerDocumentRejection } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { RequestContext } from '../auth/request-context';
import { lockCompanyProfile } from '../company/understanding-state';
import { PrismaService } from '../prisma/prisma.service';

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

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
    select: { version: true, operationId: true, maxPerWorkspace: true, maxPerCompany: true },
  });
  return current ?? {
    version: 0, operationId: null,
    maxPerWorkspace: SELLER_DOCUMENT_QUOTA.perWorkspace,
    maxPerCompany: SELLER_DOCUMENT_QUOTA.perCompany,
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

async function snapshot(tx: Prisma.TransactionClient, workspaceId: string, requestId?: string) {
  const limits = await readDocumentLimits(tx, workspaceId);
  const companies = await tx.companyProfile.findMany({
    where: { workspaceId, deletedAt: null }, select: { id: true, name: true }, orderBy: { id: 'asc' },
  });
  const groups = await tx.sellerDocument.groupBy({
    by: ['companyId', 'status'], where: { workspaceId, ...countedDocuments },
    _count: { _all: true },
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
  const usageDigest = createHash('sha256').update(JSON.stringify([
    workspaceCount, pendingCount, usage.map(c => [c.companyId, c.count, c.pendingCount]),
  ])).digest('hex');
  return {
    workspaceId, ...limits, workspaceCount, pendingCount, observedAt: new Date().toISOString(),
    companies: usage, usageDigest,
    decision: decision ? publicDecision(decision) : null,
    recent: recent.map(publicDecision),
    matchedDocument,
  };
}

@Injectable()
export class DocumentLimitsService {
  constructor(private readonly prisma: PrismaService) {}

  inspect(ctx: RequestContext, requestId?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockDocumentQuota(tx, ctx.workspaceId);
      return snapshot(tx, ctx.workspaceId, requestId);
    });
  }

  apply(ctx: RequestContext & { documentDeadline?: number }, command: LimitCommand) {
    const { workspaceId } = ctx;
    const { operationId, expectedVersion, version, maxPerWorkspace, maxPerCompany, expectedUsage } = command;
    if (version !== expectedVersion + 1) {
      throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_VERSION_INVALID', message: '额度版本必须连续递增' } });
    }
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockDocumentQuota(tx, workspaceId);
      const prior = await tx.sellerDocumentLimit.findUnique({
        where: { workspaceId_operationId: { workspaceId, operationId } },
      });
      if (prior) {
        if (prior.expectedUsage !== expectedUsage || prior.version !== version || prior.maxPerWorkspace !== maxPerWorkspace || prior.maxPerCompany !== maxPerCompany) {
          throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_OPERATION_CONFLICT', message: '操作号已用于其他参数' } });
        }
        // A late retry after a newer revision must report the actual current limits.
        return snapshot(tx, workspaceId);
      }
      if (maxPerCompany > maxPerWorkspace) {
        throw new BadRequestException({ error: { code: 'DOCUMENT_LIMIT_RANGE_INVALID', message: '公司份数不能超过空间总份数' } });
      }
      const active = await snapshot(tx, workspaceId);
      if (active.usageDigest !== expectedUsage) {
        throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_USAGE_CONFLICT', message: '额度影响范围已变更，请重新预览' } });
      }
      if (active.version !== expectedVersion) {
        throw new ConflictException({ error: { code: 'DOCUMENT_LIMIT_VERSION_CONFLICT', message: '额度版本已变更，请刷新' } });
      }
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } });
      if (!workspace) throw new NotFoundException('workspace not found');
      // A command may have expired in the workspace lock queue. A later read under
      // the same lock must be able to establish that this operation can no longer land.
      if (ctx.documentDeadline !== undefined && Date.now() >= ctx.documentDeadline) {
        throw new ConflictException({ error: { code: 'DOCUMENT_AUTHORIZATION_EXPIRED', message: '申请已过期' } });
      }
      await tx.sellerDocumentLimit.create({
        data: { workspaceId, operationId, version, maxPerWorkspace, maxPerCompany, expectedUsage },
      });
      return snapshot(tx, workspaceId);
    });
  }
}
