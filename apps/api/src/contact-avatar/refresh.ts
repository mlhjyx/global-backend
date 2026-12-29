import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../discovery/web-origin';
import type { PrismaService } from '../prisma/prisma.service';
import { runContactAvatarBackfill } from './backfill';
import { avatarEnabled, httpsUrl, photoGrant, type Tx } from './policy';
import type { AvatarFetchContext } from './fetch';

const MAX_ATTEMPTS = 3;
const LEASE_MS = 15 * 60_000;
export const refreshEnabled = (workspaceId: string) => avatarEnabled(workspaceId) && process.env.CONTACT_AVATAR_REFRESH_ENABLED === 'true';

/**
 * Call inside an already-authorized tenant transaction. This path never invokes
 * a search, a model, or a website. Only workspace/company IDs enter the queue.
 */
export async function requestAvatarRefresh(tx: Tx, workspaceId: string, companyId: string): Promise<boolean> {
  if (!refreshEnabled(workspaceId)) return false;
  await tx.$executeRaw`SAVEPOINT optional_avatar_refresh`;
  try {
    const company = await tx.canonicalCompany.findFirst({
      where: { workspaceId, id: companyId },
      select: { domain: true, attributes: true, status: true },
    });
    if (!company?.domain || company.status === 'SUPPRESSED') return false;
    const domain = company.domain;
    const origins = collectVerifiedWebOrigins(readCompanyWebOrigins(company.attributes));
    const pending = await tx.$queryRaw<{ url: string }[]>`
      SELECT DISTINCT f.source_url AS url
      FROM public.canonical_contact c
      JOIN public.field_evidence f ON f.workspace_id=c.workspace_id AND f.entity_id=c.id
      WHERE c.workspace_id=${workspaceId}::uuid AND c.company_id=${companyId}::uuid AND c.affiliation_status='CURRENT'
        AND f.entity_type='contact' AND f.field='person.page_binding'
        AND f.provider_key IN ('decision_maker','public_web') AND f.source_url IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.contact_avatar a
          WHERE a.workspace_id=c.workspace_id AND a.contact_id=c.id
            AND a.status<>'REJECTED' AND a.expires_at>now())
      ORDER BY url LIMIT 200`;
    if (!pending.some(({ url }) => {
      const page = httpsUrl(url);
      return page && !page.search && isCompanyWebsitePageUrl(url, domain, origins) &&
        !!photoGrant(workspaceId, 'website', page.origin);
    })) return false;

    // Never reset a pending task, including its retry, lease or page cursor.
    // Completed, empty scans are deliberately coalesced for 24 hours too.
    const count = await tx.$executeRaw`
      INSERT INTO public.contact_avatar_refresh AS existing (workspace_id, company_id)
      VALUES (${workspaceId}::uuid, ${companyId}::uuid)
      ON CONFLICT (workspace_id, company_id) DO UPDATE
        SET retry_at=now(), updated_at=now(), completed_at=NULL, attempts=0,
            cursor=CASE WHEN existing.attempts>=${MAX_ATTEMPTS} THEN existing.cursor ELSE NULL END
        WHERE existing.completed_at <= now() - interval '24 hours'`;
    return count === 1;
  } catch {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT optional_avatar_refresh`;
    console.warn('CONTACT_AVATAR_REFRESH_SKIPPED');
    return false;
  } finally {
    await tx.$executeRaw`RELEASE SAVEPOINT optional_avatar_refresh`;
  }
}

type Options = {
  signal?: AbortSignal;
  broker?: AvatarFetchContext['broker'];
  fetchPage?: (url: string, delayMs: number) => Promise<string>;
};

/** One claim covers at most five pages. Commit the lease before any network I/O.
 * Expired workers cannot advance a newer worker's cursor or clear its retry. */
export async function processNextRefresh(prisma: PrismaService, workspaceId: string, options: Options = {}) {
  if (!refreshEnabled(workspaceId)) return 'DISABLED';
  if (options.signal?.aborted) return 'PAUSED';
  const claim = await prisma.withWorkspace(workspaceId, async tx => {
    const [next] = await tx.$queryRaw<{ companyId: string }[]>`
      SELECT company_id AS "companyId" FROM public.contact_avatar_refresh
      WHERE workspace_id=${workspaceId}::uuid AND completed_at IS NULL AND retry_at<=now()
      ORDER BY retry_at, company_id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!next) return null;
    return tx.contactAvatarRefresh.update({
      where: { workspaceId_companyId: { workspaceId, companyId: next.companyId } },
      data: { attempts: { increment: 1 }, retryAt: new Date(Date.now() + LEASE_MS) },
    });
  });
  if (!claim) return 'IDLE';

  const { companyId, attempts, cursor, retryAt } = claim;
  type Batch = Awaited<ReturnType<typeof runContactAvatarBackfill>>;
  let batch: Batch | undefined;
  if (attempts <= MAX_ATTEMPTS) {
    try {
      batch = await runContactAvatarBackfill(prisma, {
        workspaceId, companyId, maxPages: 5, apply: true, broker: options.broker, signal: options.signal, after: cursor ?? undefined,
      }, options.fetchPage);
    } catch {
      // Never log provider or DB errors containing source locators or identities.
    }
  }
  const failed = !batch || batch.failedPages > 0 || !batch.enabled;
  const retry = failed && attempts < MAX_ATTEMPTS;
  // Retry only this batch. After the final website failure retain subsequent
  // pages. A DB failure without a checkpoint retains the cursor for resumption.
  const nextCursor = retry || !batch ? cursor : batch.nextCursor;
  const done = !retry && (!batch || (!batch.paused && !nextCursor));
  const changed = await prisma.withWorkspace(workspaceId, tx => tx.contactAvatarRefresh.updateMany({
    where: { workspaceId, companyId, completedAt: null, attempts, retryAt },
    data: {
      cursor: nextCursor, completedAt: done ? new Date() : null,
      attempts: retry || (failed && done) ? attempts : 0,
      retryAt: new Date(Date.now() + (retry ? attempts * 60_000 : 0)),
    },
  }));
  if (!changed.count) return 'STALE';
  if (retry) return 'RETRY';
  if (failed) return 'FAILED';
  if (batch?.paused) return 'PAUSED';
  return done ? 'DONE' : 'CONTINUE';
}
