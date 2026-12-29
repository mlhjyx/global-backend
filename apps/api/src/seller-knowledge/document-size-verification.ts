import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { sellerDocumentCanonicalPrefix, type SellerDocumentsStorage } from './seller-documents.storage';

// Older multipart commits allowed a size tolerance and retained the declared size. A
// reservation has no published object, and continues to count its entire reserved size.
function unverified(tx: Prisma.TransactionClient, workspaceId: string) {
  return tx.sellerDocument.findMany({
    where: {
      workspaceId, deletedAt: null, storageSizeVerified: false,
      OR: [{ contentHash: { not: null } }, { status: { in: ['queued', 'processing', 'ready', 'failed_terminal'] } }],
    },
    select: { id: true, companyId: true, objectKey: true, contentHash: true, sizeBytes: true, status: true },
    orderBy: { id: 'asc' },
  });
}

type Historical = Awaited<ReturnType<typeof unverified>>[number];
type Measurement = Historical & { actual: bigint };

function unavailable() {
  return new ServiceUnavailableException({
    error: { code: 'DOCUMENT_STORAGE_SIZE_UNVERIFIED', message: '暂时无法核实存量资料大小，请稍后重试' },
  });
}

function changed() {
  return new ConflictException({
    error: { code: 'DOCUMENT_LIMIT_USAGE_CONFLICT', message: '存量资料已变化，请重新预览' },
  });
}

// Only HEAD the registered objects of this workspace. Never enumerate a bucket or hold
// a database connection over remote calls. No metadata is written by a preview.
export async function measureHistoricalDocuments(
  prisma: PrismaService, storage: SellerDocumentsStorage, workspaceId: string,
): Promise<Measurement[]> {
  const rows = await prisma.withWorkspace(workspaceId, tx => unverified(tx, workspaceId));
  const measured: Measurement[] = [];
  for (let offset = 0; offset < rows.length; offset += 16) {
    const batch = await Promise.all(rows.slice(offset, offset + 16).map(async row => {
      const prefix = sellerDocumentCanonicalPrefix(workspaceId.toLowerCase(), row.companyId, row.id);
      const filename = row.objectKey.slice(prefix.length);
      if (!row.objectKey.startsWith(prefix) || !filename || filename.includes('/') || filename.includes('..')) throw unavailable();
      const head = await storage.head(row.objectKey).catch(() => null);
      if (!head || !Number.isSafeInteger(head.size) || head.size < 1) throw unavailable();
      return { ...row, actual: BigInt(head.size) };
    }));
    measured.push(...batch);
  }
  return measured;
}

// Re-read under the quota lock. Another admission may already have verified some or
// all of these rows. Their recorded bytes are now authoritative and need no adjustment.
// A new or replaced unverified object requires a fresh measurement outside the lock.
export async function verifiedSizes(
  tx: Prisma.TransactionClient, workspaceId: string, measured: Measurement[],
) {
  const byId = new Map(measured.map(row => [row.id, row]));
  const records: Measurement[] = [];
  let total = 0n, ready = 0n, pendingUpload = 0n, pending = 0n;
  for (const row of await unverified(tx, workspaceId)) {
    const before = byId.get(row.id);
    if (!before || before.companyId !== row.companyId || before.objectKey !== row.objectKey ||
        before.contentHash !== row.contentHash || before.sizeBytes !== row.sizeBytes) throw changed();
    const delta = before.actual - row.sizeBytes;
    total += delta;
    if (row.status === 'ready') ready += delta;
    if (row.status === 'pending_upload') pendingUpload += delta;
    if (row.status === 'pending_upload' || row.status === 'committing') pending += delta;
    records.push(before);
  }
  return { records, total, ready, pending, pendingUpload };
}

export async function recordVerifiedSizes(tx: Prisma.TransactionClient, workspaceId: string, measured: Measurement[]) {
  if (!measured.length) return;
  // One update for the whole set. Join on immutable identity and compare the old measurement
  // once more. A partial update aborts this transaction, including the limit revision.
  const data = JSON.stringify(measured, (_, v) => typeof v === 'bigint' ? v.toString() : v);
  const count = await tx.$executeRaw`
    UPDATE public.seller_document AS d
       SET size_bytes = m.actual, storage_size_verified = true, updated_at = now()
      FROM jsonb_to_recordset(${data}::jsonb)
        AS m(id uuid, "companyId" uuid, "objectKey" text, "contentHash" text, "sizeBytes" bigint, actual bigint)
     WHERE d.workspace_id = ${workspaceId}::uuid AND d.id = m.id AND d.company_id = m."companyId"
       AND d.object_key = m."objectKey" AND d.content_hash IS NOT DISTINCT FROM m."contentHash"
       AND d.size_bytes = m."sizeBytes" AND d.deleted_at IS NULL AND NOT d.storage_size_verified
  `;
  if (count !== measured.length) throw changed();
}

// Called under the admission lock, after correcting the published objects. Protect
// the valid prefix of older reservations even when a later booking used a stale
// total. A rejected file still holds its bytes until removal, but cannot be revived.
export async function confirmLegacyReservations(
  tx: Prisma.TransactionClient, workspaceId: string, used: bigint, limit: bigint,
  operation: { commit: string } | { nextLimit: bigint } | 'reserve',
): Promise<boolean> {
  const unchecked = {
    workspaceId, deletedAt: null, admissionBytesChecked: false, storageSizeVerified: false, contentHash: null,
  };
  const pending = { ...unchecked, status: { in: ['pending_upload', 'committing'] } };
  if (used <= limit) {
    await tx.sellerDocument.updateMany({ where: pending, data: { admissionBytesChecked: true } });
    return true;
  }
  // Rows predating the rollout have only a revision and a creation timestamp.
  // Keep peers together. A random document id is not evidence of admission order.
  const rows = await tx.sellerDocument.findMany({
    where: { ...unchecked, status: { in: ['pending_upload', 'committing', 'rejected'] } },
    orderBy: [{ admissionVersion: 'asc' }, { legacyAdmissionOrder: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
    select: { id: true, status: true, sizeBytes: true, admissionVersion: true, legacyAdmissionOrder: true, createdAt: true },
  });
  let remaining = limit - used + rows.reduce((sum, row) => sum + row.sizeBytes, 0n);
  const eligible: string[] = [];
  for (let i = 0; i < rows.length && remaining > 0n;) {
    const first = rows[i];
    const group = [first];
    for (i++; i < rows.length; i++) {
      const next = rows[i];
      if (next.admissionVersion !== first.admissionVersion || next.legacyAdmissionOrder !== first.legacyAdmissionOrder ||
          next.createdAt.getTime() !== first.createdAt.getTime()) break;
      group.push(next);
    }
    const bytes = group.reduce((sum, row) => sum + row.sizeBytes, 0n);
    if (bytes > remaining) {
      // An ambiguous boundary must not permanently reject a possible prior claim.
      // Preserve the prior limit and pending rows until a cancellation or expiry
      // resolves the tie. A new reservation still receives the usual quota refusal.
      if (operation !== 'reserve' && group.length > 1 && group.some(row =>
        row.status !== 'rejected' && row.sizeBytes <= remaining &&
        ('commit' in operation ? row.id === operation.commit : operation.nextLimit < limit))) {
        throw new ConflictException({ error: {
          code: 'DOCUMENT_LIMIT_USAGE_CONFLICT', message: '同一时刻的旧上传预留无法区分先后，请待相关预留释放后重试',
        } });
      }
      break;
    }
    remaining -= bytes;
    for (const row of group) if (row.status !== 'rejected') eligible.push(row.id);
  }
  if (eligible.length) {
    await tx.sellerDocument.updateMany({
      where: { ...pending, id: { in: eligible } }, data: { admissionBytesChecked: true },
    });
  }
  return operation !== 'reserve' && 'commit' in operation && eligible.includes(operation.commit);
}
