import { getActivePiiKeyId } from '../compliance/pii-crypto';
import { readPublic, type AvatarFetchContext } from './fetch';
import { loadSharp } from '../discovery/contact-image-ocr/sharp-loader';
import type { PrismaService } from '../prisma/prisma.service';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { audit, checkRow, checkedRows, holdSharedPhoto, publishPhoto } from './store';
import { avatarEnabled, avatarKeys, seal, unseal } from './policy';

const imageLimit = 2_500_000;

export async function fetchAvatarPage(url: string, delayMs: number, ctx: AvatarFetchContext) {
  return (await readPublic(url, delayMs, false, ctx)).toString('utf8');
}

export async function makeThumbnail(bytes: Buffer) {
  if (!bytes.length || bytes.length > imageLimit) throw Error('AVATAR_SIZE');
  const sharp = await loadSharp();
  const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 16_000_000 });
  const meta = await image.metadata();
  if (
    !['jpeg', 'png', 'webp', 'heif'].includes(meta.format) ||
    !meta.width ||
    !meta.height ||
    Math.min(meta.width, meta.height) < 80 ||
    Math.max(meta.width, meta.height) > Math.min(meta.width, meta.height) * 2.25 ||
    (meta.pages ?? 1) !== 1
  )
    throw Error('AVATAR_SHAPE');
  const result = await image
    .rotate()
    .resize(192, 192, { fit: 'cover', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();
  if (result.length > 64_000) throw Error('AVATAR_OUTPUT_SIZE');
  return result;
}

// The database owns the claim. Never hold the transaction over network or
// decoding. A later claim increments attempts, fencing off late completions.
export async function processNext(
  prisma: PrismaService,
  workspaceId: string,
  fetchImage?: (url: string) => Promise<Buffer>,
  broker?: AvatarFetchContext['broker'],
  signal?: AbortSignal,
  candidateId?: string,
) {
  if (!avatarEnabled(workspaceId)) return 'DISABLED';
  if (!fetchImage && !broker) throw Error('AVATAR_BROKER_REQUIRED');
  const claimed = await prisma.withWorkspace(workspaceId, async (tx) => {
    const [next] = await tx.$queryRaw<{ id: string }[]>`
      SELECT pending.id FROM public.contact_avatar pending
      WHERE pending.workspace_id=${workspaceId}::uuid AND pending.status='QUEUED' AND pending.expires_at>now()
        AND (${candidateId ?? null}::uuid IS NULL OR pending.id=${candidateId ?? null}::uuid)
        AND (pending.retry_at IS NULL OR pending.retry_at<=now())
        -- Prefer an existing Exa observation for this person only. Keep the
        -- website fallback available if the photo fails or is rejected.
        AND (pending.source='exa' OR NOT EXISTS (
          SELECT 1 FROM public.contact_avatar preferred
          WHERE preferred.workspace_id=pending.workspace_id AND preferred.contact_id=pending.contact_id
            AND preferred.source='exa' AND preferred.status IN ('QUEUED','REVIEW','APPROVED')
            AND preferred.expires_at>now()
        ))
      ORDER BY pending.observed_at,pending.id LIMIT 1 FOR UPDATE OF pending SKIP LOCKED`;
    if (!next) return null;
    const row = await tx.contactAvatar.update({
      where: { id: next.id },
      data: { attempts: { increment: 1 }, retryAt: new Date(Date.now() + 180_000) },
    });
    const checked = await checkRow(tx, row);
    if (!checked || row.attempts > 3) {
      await tx.contactAvatar.delete({ where: { id: row.id } });
      return 'SKIPPED';
    }
    return { row, checked };
  });
  if (!claimed) return 'IDLE';
  if (typeof claimed === 'string') return claimed;
  const { row, checked } = claimed;
  const where = { id: row.id, workspaceId, attempts: row.attempts, status: 'QUEUED' };
  let b64: string;
  try {
    const url = checked.candidate.imageUrl;
    const bytes = fetchImage
      ? await fetchImage(url)
      : await readPublic(url, checked.paths.delay, true, {
          workspaceId,
          companyId: row.companyId,
          source: checked.candidate.source,
          pageUrl: checked.candidate.pageUrl,
          broker: broker!,
          signal,
          authorizeExternalAction: () =>
            prisma.withWorkspace(workspaceId, async (tx) => {
              const current = await tx.contactAvatar.findFirst({ where });
              const result = current && (await checkRow(tx, current));
              return (
                !!result &&
                result.candidate.imageUrl === url &&
                result.candidate.pageUrl === checked.candidate.pageUrl
              );
            }),
        });
    b64 = (await makeThumbnail(bytes)).toString('base64');
  } catch {
    await prisma.withWorkspace(workspaceId, (tx) =>
      tx.contactAvatar.updateMany({
        where,
        data: {
          status: 'FAILED',
          sourceCipher: null,
          retryAt: null,
          expiresAt: new Date(Math.min(row.expiresAt.getTime(), Date.now() + 86400000)),
        },
      }),
    );
    return 'FAILED';
  }
  return prisma.withWorkspace(workspaceId, async (tx) => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
    const fresh = await tx.contactAvatar.findFirst({ where });
    const current = fresh && await checkRow(tx, fresh);
    if (!fresh || !current) {
      await tx.contactAvatar.deleteMany({ where });
      return 'SKIPPED';
    }
    const keys = avatarKeys(workspaceId, 'image', b64);
    const imageKey = keys[0];
    const blocked = await tx.contactAvatar.findFirst({
      where: {
        workspaceId,
        contactId: row.contactId,
        imageKey: { in: keys },
        expiresAt: { gt: new Date() },
        status: 'REJECTED',
      },
      select: { id: true },
    });
    const result = await tx.contactAvatar.updateMany({
      where,
      data: blocked
        ? { status: 'REJECTED', imageKey, sourceCipher: null, retryAt: null }
        : { status: 'REVIEW', imageKey, thumbnail: seal(workspaceId, row.id, b64, true), retryAt: null },
    });
    if (!result.count) return 'SKIPPED';
    // Even a rejected repeat is evidence that two contacts share an image.
    await holdSharedPhoto(tx, fresh, keys);
    if (blocked) return 'SKIPPED';
    await audit(tx, fresh, 'store');
    const canAutoApprove =
      (current.candidate.source === 'exa' && Boolean(current.candidate.exaEmployer)) ||
      (current.candidate.source === 'website' && current.grant.autoApprove === true);
    if (canAutoApprove && (await publishPhoto(tx, fresh, keys))) return 'APPROVED';
    return 'REVIEW';
  });
}

// Expiration is independent from collection. The worker keeps one cursor per tenant.
export async function maintainAvatars(
  prisma: PrismaService,
  workspaceId: string,
  limit = 50,
  after?: string,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('AVATAR_LIMIT');
  return prisma.withWorkspace(workspaceId, async (tx) => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
    const now = new Date();
    const expired = await tx.contactAvatar.findMany({
      where: { workspaceId, expiresAt: { lte: now } },
      select: { id: true },
      take: limit,
    });
    const ids = expired.map((r) => r.id);
    const remaining = limit - ids.length;
    let cursor = after;
    if (remaining && avatarEnabled(workspaceId)) {
      const rows = await tx.contactAvatar.findMany({
        where: {
          workspaceId,
          expiresAt: { gt: now },
          status: { in: ['QUEUED', 'APPROVED', 'REVIEW'] },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: remaining,
      });
      const valid = await checkedRows(tx, rows);
      const keyPrefix = rows.length ? 'bi:v2:' + getActivePiiKeyId() + ':' : '';
      cursor = rows.length === remaining ? rows[rows.length - 1].id : undefined;
      for (const row of rows) {
        if (!valid.includes(row)) {
          ids.push(row.id);
          continue;
        }
        if (
          !row.sourceCipher ||
          (row.sourceKey.startsWith(keyPrefix) && (!row.imageKey || row.imageKey.startsWith(keyPrefix)))
        )
          continue;
        // Rewrap with the active tenant key while the old key is still available.
        const raw = unseal(row, row.sourceCipher);
        const image = row.thumbnail ? unseal(row, row.thumbnail, true) : null;
        const url = new URL(JSON.parse(raw).imageUrl);
        const sourceKey = avatarKeys(workspaceId, 'source', row.contactId, url.origin, url.pathname)[0];
        const imageKey = image ? avatarKeys(workspaceId, 'image', image)[0] : null;
        if (sourceKey !== row.sourceKey || imageKey !== row.imageKey) {
          await tx.contactAvatar.update({
            where: { id: row.id },
            data: {
              sourceKey,
              imageKey,
              sourceCipher: seal(workspaceId, row.id, raw),
              thumbnail: image ? seal(workspaceId, row.id, image, true) : null,
            },
          });
          await audit(tx, row, 'rewrap');
        }
      }
    }
    const removed = ids.length
      ? (await tx.contactAvatar.deleteMany({ where: { workspaceId, id: { in: ids } } })).count
      : 0;
    return { removed, cursor };
  });
}
export async function cleanupAvatars(prisma: PrismaService, workspaceId: string, limit = 100) {
  return (await maintainAvatars(prisma, workspaceId, limit)).removed;
}
