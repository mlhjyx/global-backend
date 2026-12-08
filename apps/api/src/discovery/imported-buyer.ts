import type { Prisma } from '@prisma/client';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const PRIVATE_IMPORT_ORIGINS = new Set([
  'imported_buyer',
  'imported-buyer',
  'tenant_import',
  'tenant-import',
  'csv_import',
  'csv-import',
  'crm_import',
  'crm-import',
  'manual_import',
  'private_upload',
  'customer_list',
]);

function isPrivateImportOriginTag(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const lower = value.trim().toLowerCase();
  return (
    PRIVATE_IMPORT_ORIGINS.has(lower) ||
    lower.startsWith('import:') ||
    lower.startsWith('imported_') ||
    lower.startsWith('imported-')
  );
}

export async function detectImportedBuyerInTx(
  tx: Prisma.TransactionClient,
  companyId: string,
  attributes: unknown,
): Promise<boolean> {
  if (isPlainRecord(attributes)) {
    const origin = attributes.origin ?? attributes.source ?? attributes.sourceKind;
    if (
      attributes.imported_buyer === true ||
      attributes.isImportedBuyer === true ||
      (typeof attributes.importBatchId === 'string' && attributes.importBatchId.trim().length > 0) ||
      isPrivateImportOriginTag(origin)
    ) {
      return true;
    }
  }
  const txAny = tx as unknown as {
    importedBuyer?: { findFirst?: (args: unknown) => Promise<unknown> };
    companyChannelSighting?: { findFirst?: (args: unknown) => Promise<unknown> };
  };
  if (typeof txAny.importedBuyer?.findFirst === 'function') {
    const importedRow = await txAny.importedBuyer.findFirst({
      where: { canonicalCompanyId: companyId },
      select: { id: true },
    });
    if (importedRow) return true;
  }
  if (typeof txAny.companyChannelSighting?.findFirst === 'function') {
    const importSighting = await txAny.companyChannelSighting.findFirst({
      where: { companyId, externalRef: { startsWith: 'import:' } },
      select: { id: true },
    });
    if (importSighting) return true;
  }
  return false;
}
