import type { Prisma } from '@prisma/client';

type CompanyUpdateManyTx = Prisma.TransactionClient & {
  canonicalCompany?: {
    updateMany?: Prisma.TransactionClient['canonicalCompany']['updateMany'];
  };
};

function isValidDate(value: Date | null | undefined): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * 单调推进 `canonical_company.last_seen_at`（只增不退，绝不触碰 SUPPRESSED 行）。
 *
 * 并发与乱序安全：通过 SQL `WHERE (last_seen_at IS NULL OR last_seen_at < $seenAt)` 原子防回退；
 * 不递增 `version`，避免纯时效水位写入与并发属性 CAS 互相冲突。
 * 注意：Prisma `updateMany` 命中更新时会按 `@updatedAt` 自动刷新 `canonical_company.updated_at`。
 */
export async function touchCanonicalCompanyLastSeenAt(
  tx: Prisma.TransactionClient,
  args: { workspaceId: string; companyId: string; seenAt: Date },
): Promise<number> {
  if (!isValidDate(args.seenAt)) return 0;
  const repo = (tx as CompanyUpdateManyTx).canonicalCompany;
  if (typeof repo?.updateMany !== 'function') return 0;
  const updated = await repo.updateMany({
    where: {
      id: args.companyId,
      workspaceId: args.workspaceId,
      status: { not: 'SUPPRESSED' },
      OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: args.seenAt } }],
    },
    data: { lastSeenAt: args.seenAt },
  });
  return updated.count;
}

/**
 * 单调推进 `canonical_company.last_checked_at`（资格判定、补全、官网/工商核查完成后写入，只增不退）。
 * 同样通过 Prisma `updateMany` 原子防回退（不递增 `version`，命中更新时会按 `@updatedAt` 刷新 `updated_at`）。
 */
export async function touchCanonicalCompanyLastCheckedAt(
  tx: Prisma.TransactionClient,
  args: { workspaceId: string; companyId: string; checkedAt: Date },
): Promise<number> {
  if (!isValidDate(args.checkedAt)) return 0;
  const repo = (tx as CompanyUpdateManyTx).canonicalCompany;
  if (typeof repo?.updateMany !== 'function') return 0;
  const updated = await repo.updateMany({
    where: {
      id: args.companyId,
      workspaceId: args.workspaceId,
      status: { not: 'SUPPRESSED' },
      OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: args.checkedAt } }],
    },
    data: { lastCheckedAt: args.checkedAt },
  });
  return updated.count;
}
