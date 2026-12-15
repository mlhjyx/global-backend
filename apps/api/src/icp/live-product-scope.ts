import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { readSelectionMarker } from '../company/offering-selection';
import { lockCompanyProfile } from '../company/understanding-state';
import {
  isExploratoryOfferingRecord, normalizeCaseFoldOfferingName, offeringCoreDigest, readFrozenProductScope,
} from './product-selection-scope';

type IcpScope = { companyId: string; companyAttributes: unknown };

/** A null result means a frozen selection no longer matches. An empty map is valid
 * for an unscoped legacy profile and does not promote search terms to products. */
export async function loadConfirmedIcpProducts(
  tx: Prisma.TransactionClient, workspaceId: string, icp: IcpScope,
): Promise<Map<string, string> | null> {
  const live = await tx.offering.findMany({
    where: { workspaceId, companyId: icp.companyId },
    select: { id: true, name: true, description: true, attributes: true },
  });
  const scope = readFrozenProductScope(icp.companyAttributes, icp.companyId, live.length);
  if (scope.sellerCompanyId !== icp.companyId || scope.selectionMode === 'unsupported_version' ||
      scope.selectionMode === 'explicit_empty' || scope.selectionMode === 'profile_canceled') return null;
  const selected = new Map<string, string>();
  for (const item of scope.confirmedItems) {
    const normalized = normalizeCaseFoldOfferingName(item.name);
    const matches = live.filter(row => item.offeringId ? row.id === item.offeringId
      : normalizeCaseFoldOfferingName(row.name) === normalized);
    const row = matches[0];
    if (!row || matches.length !== 1 || normalizeCaseFoldOfferingName(row.name) !== normalized ||
        readSelectionMarker(row.attributes)?.selectedByUser === false || isExploratoryOfferingRecord(row) ||
        (item.coreDigest && offeringCoreDigest({ ...row, companyId: icp.companyId }) !== item.coreDigest)) return null;
    selected.set(normalized, row.name);
  }
  return selected;
}

/** Serialize admission with edits to the same seller, without holding a lock over model calls. */
export async function assertCurrentIcpProducts(
  tx: Prisma.TransactionClient, workspaceId: string, icp: IcpScope,
): Promise<void> {
  await lockCompanyProfile(tx, workspaceId, icp.companyId);
  if (!await loadConfirmedIcpProducts(tx, workspaceId, icp)) {
    throw new ConflictException({
      error: { code: 'ICP_PRODUCT_SCOPE_INVALIDATED', message: '卖家产品已变更，请重新核对产品并确认画像' },
    });
  }
}
