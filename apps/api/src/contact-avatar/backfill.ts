import {
  isCompanyWebsitePageUrl,
  isStatutoryDisclosurePageUrl,
} from '../discovery/impressum/find-legal-pages';
import { normEvalName } from '../discovery/page-person-contact-verifier';
import type { ProviderContactRecord } from '../discovery/provider-contract';
import { attachWebsiteAvatarCandidates } from '../discovery/providers/website-avatar';
import { isNewsPageUrl } from '../discovery/providers/website-page-snapshot';
import { isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  collectVerifiedWebOrigins,
  isValidCanonicalOrigin,
  readCompanyWebOrigins,
} from '../discovery/web-origin';
import type { PrismaService } from '../prisma/prisma.service';
import { avatarEnabled, hashKey, httpsUrl, permittedPaths, photoGrant, type Tx } from './policy';
import { currentWebsitePerson, rememberCandidate, usableAvatarPoint } from './store';
import { fetchAvatarPage } from './worker';
import type { AvatarFetchContext } from './fetch';

export interface BackfillOptions {
  workspaceId: string;
  companyId?: string;
  contactId?: string;
  /** The unit of work is a complete page, never half a team. */
  maxPages?: number;
  after?: string;
  apply?: boolean;
  signal?: AbortSignal;
  broker?: AvatarFetchContext['broker'];
}

type DB = Pick<PrismaService, 'withWorkspace'>;
type Page = { cursor: string; url: string; ids: string[]; companyId: string; people: number };
type Target = { person: ProviderContactRecord; contactId: string; fingerprint: string };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const MAX_PEOPLE_PER_PAGE = 200;

export function checkBackfillOptions(options: BackfillOptions) {
  const { workspaceId, companyId, contactId, maxPages = 5, after } = options;
  if (
    !UUID.test(workspaceId) ||
    (companyId !== undefined && !UUID.test(companyId)) ||
    (contactId !== undefined && !UUID.test(contactId)) ||
    !Number.isInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > 25 ||
    (after !== undefined && !/^[a-f0-9]{64}$/u.test(after))
  ) {
    throw Error('AVATAR_BACKFILL_INVALID_OPTIONS');
  }
  return maxPages;
}

// Enumerate every distinct source page, then recheck the latest evidence before use.
async function pagesToCheck(tx: Tx, options: BackfillOptions, maxPages: number) {
  const { workspaceId, companyId, contactId, after } = options;
  return tx.$queryRaw<Page[]>`
    WITH latest AS (
      SELECT DISTINCT ON (f.entity_id,f.source_url) c.company_id, f.entity_id, f.source_url
      FROM public.field_evidence f JOIN public.canonical_contact c
        ON c.workspace_id = f.workspace_id AND c.id = f.entity_id
      WHERE f.workspace_id = ${workspaceId}::uuid AND f.entity_type = 'contact' AND f.field = 'person.page_binding'
      ORDER BY f.entity_id, f.source_url, f.fetched_at DESC, f.id DESC
    ), grouped AS (
      SELECT encode(sha256(convert_to(${workspaceId}::text || '/' || source_url, 'UTF8')), 'hex') AS cursor,
        source_url AS url, min(company_id::text) AS "companyId", count(*)::int AS people,
        CASE WHEN count(*) <= ${MAX_PEOPLE_PER_PAGE} AND count(DISTINCT company_id) = 1
          THEN array_agg(entity_id::text ORDER BY entity_id) ELSE ARRAY[]::text[] END AS ids
      FROM latest WHERE source_url IS NOT NULL GROUP BY source_url
      HAVING bool_or(
        (${companyId ?? null}::uuid IS NULL OR company_id = ${companyId ?? null}::uuid)
        AND (${contactId ?? null}::uuid IS NULL OR entity_id = ${contactId ?? null}::uuid)
      )
    )
    SELECT * FROM grouped WHERE cursor > ${after ?? ''} ORDER BY cursor LIMIT ${maxPages + 1}`;
}

async function eligible(tx: Tx, workspaceId: string, page: Page, contactId: string): Promise<Target | null> {
  const active = await tx.contactAvatar.findFirst({
    // Rejected source keys are checked when saving the new observation.
    where: { workspaceId, contactId, status: { not: 'REJECTED' }, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (active) return null;
  const verified = await currentWebsitePerson(tx, workspaceId, page.companyId, contactId, page.url);
  if (!verified) return null;
  const c = verified.person;
  if (
    !c ||
    c.companyId !== page.companyId ||
    c.affiliationStatus !== 'CURRENT' ||
    !c.company.domain ||
    !isCompanyWebsitePageUrl(
      page.url,
      c.company.domain,
      collectVerifiedWebOrigins(readCompanyWebOrigins(c.company.attributes)),
    )
  )
    return null;
  const emails = c.contactPoints
    .filter((p) => p.type === 'email' && usableAvatarPoint(p))
    .map((p) => p.value)
    .sort();
  const profiles = c.contactPoints.filter((p) => p.type === 'linkedin' && usableAvatarPoint(p)).map((p) => p.value);
  if (profiles.length > 1) return null;
  const person: ProviderContactRecord = {
    externalId: contactId,
    fullName: c.fullName,
    title: c.title ?? undefined,
    sourcePage: page.url,
    affiliationStatus: 'CURRENT',
    pageBinding: {
      digest: verified.proofId,
      status: 'CURRENT',
      reason: 'persisted_page_binding',
      points: {},
      rejected: verified.rejected,
    },
    email: emails[0],
    additionalEmails: emails.slice(1),
    linkedin: profiles[0],
  };
  return { person, contactId, fingerprint: hashKey(verified.proofId, JSON.stringify(person)) };
}

export async function runContactAvatarBackfill(
  db: DB,
  options: BackfillOptions,
  fetchPage?: (url: string, delayMs: number) => Promise<string>,
) {
  const maxPages = checkBackfillOptions(options);
  const { workspaceId, signal } = options;
  const result = {
    dryRun: options.apply !== true,
    enabled: avatarEnabled(workspaceId),
    scannedPages: 0,
    scannedPeople: 0,
    eligible: 0,
    skipped: 0,
    fetched: 0,
    failedPages: 0,
    noCandidate: 0,
    queued: 0,
    nextCursor: null as string | null,
    paused: false,
  };
  if (!result.enabled) return result;
  const pages = await db.withWorkspace(workspaceId, (tx) => pagesToCheck(tx, options, maxPages));
  let previous = options.after ?? null;
  for (const page of pages.slice(0, maxPages)) {
    if (signal?.aborted) {
      result.paused = true;
      result.nextCursor = previous;
      return result;
    }
    previous = page.cursor;
    result.scannedPages++;
    result.scannedPeople += page.people;
    const url = httpsUrl(page.url);
    const siteGrant = url ? photoGrant(workspaceId, 'website', url.origin) : null;
    if (
      !url ||
      !isValidCanonicalOrigin(url.origin) ||
      !isStableSafeHttpsUrl(page.url) ||
      isNewsPageUrl(page.url) ||
      isStatutoryDisclosurePageUrl(page.url) ||
      !page.ids.length ||
      !siteGrant
    ) {
      result.skipped += page.people;
      continue;
    }
    // Include the complete roster when detecting same-company namesakes, even
    // on a one-contact run. Do not hand the roster to the external fetcher.
    const names = await db.withWorkspace(workspaceId, (tx) =>
      tx.canonicalContact.findMany({
        where: { workspaceId, companyId: page.companyId },
        select: { id: true, fullName: true },
        take: 1001,
      }),
    );
    const counts = new Map<string, number>();
    for (const { fullName } of names) {
      const key = normEvalName(fullName);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const targets: Target[] = [];
    if (names.length <= 1000) {
      for (const id of page.ids) {
        if (options.contactId && id !== options.contactId.toLowerCase()) continue;
        const t = await db.withWorkspace(workspaceId, (tx) => eligible(tx, workspaceId, page, id));
        if (t && counts.get(normEvalName(t.person.fullName)) === 1) targets.push(t);
      }
    }
    const currentGrant = photoGrant(workspaceId, 'website', url.origin);
    const allowUnlisted = currentGrant?.allowUnlistedDomains === true;
    const paths =
      targets.length &&
      currentGrant &&
      (await db.withWorkspace(workspaceId, (tx) => permittedPaths(tx, [url], undefined, allowUnlisted)));
    if (!paths || !currentGrant) {
      result.skipped += page.people;
      continue;
    }
    result.eligible += targets.length;
    result.skipped += page.people - targets.length;
    if (result.dryRun) continue;
    let html: string;
    try {
      if (fetchPage) {
        html = await fetchPage(page.url, paths.delay);
      } else {
        if (!options.broker) throw Error('AVATAR_BROKER_REQUIRED');
        html = await fetchAvatarPage(page.url, paths.delay, {
          broker: options.broker,
          workspaceId,
          companyId: page.companyId,
          source: 'website',
          signal,
          authorizeExternalAction: async () => {
            const liveGrant = photoGrant(workspaceId, 'website', url.origin);
            if (signal?.aborted || !liveGrant) return false;
            const liveAllowUnlisted = liveGrant.allowUnlistedDomains === true;
            for (const target of targets) {
              const stillEligible = await db.withWorkspace(workspaceId, async (tx) => {
                const now = await eligible(tx, workspaceId, page, target.contactId);
                return (
                  !!now &&
                  now.fingerprint === target.fingerprint &&
                  !!(await permittedPaths(tx, [url], undefined, liveAllowUnlisted))
                );
              });
              if (stillEligible) return !signal?.aborted && !!photoGrant(workspaceId, 'website', url.origin);
            }
            return false;
          },
        });
      }
      if (!html.trim()) throw Error('AVATAR_EMPTY_PAGE');
      result.fetched++;
    } catch {
      result.failedPages++;
      continue;
    }
    // A filter controls writes, not the ownership boundary. Keep other
    // employees as exclusion-only names, including those with an active photo.
    const targetIds = new Set(targets.map((t) => t.contactId));
    const excludedNames = names.filter((c) => !targetIds.has(c.id)).map((c) => c.fullName);
    attachWebsiteAvatarCandidates(
      html,
      page.url,
      targets.map((t) => t.person),
      excludedNames,
    );
    for (const t of targets) {
      if (!t.person.avatarCandidate) {
        result.noCandidate++;
        continue;
      }
      const queued = await db.withWorkspace(workspaceId, async (tx) => {
        await lockWorkspaceSuppressionPolicy(tx, workspaceId);
        const now = await eligible(tx, workspaceId, page, t.contactId);
        if (!now || now.fingerprint !== t.fingerprint) return false;
        return rememberCandidate(tx, workspaceId, page.companyId, t.contactId, t.person, new Date());
      });
      if (queued) result.queued++;
      else result.skipped++;
    }
  }
  result.nextCursor = pages.length > maxPages ? previous : null;
  return result;
}
