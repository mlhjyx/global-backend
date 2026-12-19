import type { Prisma } from '@prisma/client';

/** Resolve the seller profile inside the caller's workspace transaction. */
export async function resolveDiscoveryCrawlProfile(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  linkedCompanyId: string | null | undefined,
): Promise<string | undefined> {
  const where = { workspaceId, deletedAt: null } as const;
  if (linkedCompanyId) {
    const linked = await tx.companyProfile.findFirst({
      where: { ...where, id: linkedCompanyId },
      select: { id: true },
    });
    if (linked) return linked.id;
  }
  const seller = await tx.companyProfile.findFirst({
    where,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  return seller?.id;
}

/** A bound run must never inherit another seller from the workspace. */
export async function requireRunSeller(
  tx: Prisma.TransactionClient, workspaceId: string, sellerId: string, commandSellerId?: string | null,
): Promise<string> {
  if ((commandSellerId != null && commandSellerId !== sellerId) ||
      !await tx.companyProfile.findFirst({ where: { id: sellerId, workspaceId, deletedAt: null }, select: { id: true } }))
    throw new Error('RUN_ICP_SELLER_INVALIDATED');
  return sellerId;
}
