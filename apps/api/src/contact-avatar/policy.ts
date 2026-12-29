import { createHash } from 'node:crypto';
import type { ContactAvatar, Prisma } from '@prisma/client';
import { blindContactKeyCandidates, decryptPii, encryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { exaProfilePhotoPath } from '../adapters/exa-people-avatar';
import { matchSourcePolicyDomains, sourcePolicyDomainSuffixes } from '../discovery/source-policy-domain';
import type { ContactAvatarCandidate } from '../discovery/provider-contract';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';
import { isValidCanonicalOrigin } from '../discovery/web-origin/web-origin-contract';

export type Tx = Prisma.TransactionClient;
export type Candidate = ContactAvatarCandidate & {
  fullName: string;
  title?: string;
  pageGrantRef?: string;
  exaEmployer?: { name: string; domain?: string };
};
export type Grant = {
  ref: string;
  until: Date;
  pageRef?: string;
  allowUnlistedDomains?: boolean;
  autoApprove?: boolean;
};
export const hashKey = (...values: string[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function avatarKeys(workspaceId: string, kind: 'image' | 'source', ...parts: string[]) {
  return blindContactKeyCandidates(JSON.stringify(parts), {
    workspaceId,
    purpose: 'contact-avatar.' + kind,
    includeLegacyV1: false,
  });
}

// This list survives removal of a site's grant. It permits maintenance only.
// Each actual fetch still needs the workspace, origin, source and action grant.
export function maintenanceWorkspaces(): string[] {
  const ids = (process.env.CONTACT_AVATAR_WORKSPACES ?? '').split(',').map((id) => id.trim());
  return [...new Set(ids.filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id)))];
}

export function avatarEnabled(workspaceId: string) {
  return process.env.CONTACT_AVATAR_ENABLED === 'true' && maintenanceWorkspaces().includes(workspaceId);
}

// Exact workspace + provider + origin. A general search or crawl grant is not
// permission to copy or display a person's photograph.
export function photoGrant(workspaceId: string, source: string, origin: string): Grant | null {
  return lookupGrant(workspaceId, source, origin);
}

function lookupGrant(
  workspaceId: string,
  source: string,
  origin: string,
  media?: { page: URL; image: URL },
  allowWildcard = true,
): Grant | null {
  if (
    !avatarEnabled(workspaceId) ||
    (source === 'exa' && process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true')
  )
    return null;
  try {
    const list = JSON.parse(process.env.CONTACT_AVATAR_GRANTS ?? '[]');
    if (!Array.isArray(list)) return null;
    const matchEntry = (g: Record<string, unknown>, targetOrigin: string) =>
      g?.workspaceId === workspaceId &&
      g.source === source &&
      g.origin === targetOrigin &&
      (media
        ? g.pageOrigin === media.page.origin &&
          typeof g.pathPrefix === 'string' &&
          /^(?:\/[A-Za-z0-9_-]+){2,}\/$/u.test(g.pathPrefix) &&
          media.image.pathname.startsWith(g.pathPrefix)
        : g.pageOrigin === undefined && g.pathPrefix === undefined);
    const exact = list.filter((g) => g && typeof g === 'object' && matchEntry(g, origin));
    // Allow an explicit workspace-wide website grant (origin: "*") so tenants do
    // not have to hand-list hundreds of customer company domains individually.
    const found =
      exact.length > 0
        ? exact
        : allowWildcard && !media && source === 'website'
          ? list.filter((g) => g && typeof g === 'object' && matchEntry(g, '*'))
          : [];
    if (found.length !== 1) return null;
    const g = found[0];
    if (
      typeof g.ref !== 'string' ||
      !/^[a-zA-Z0-9._-]{1,100}$/u.test(g.ref) ||
      g.store !== true ||
      g.display !== true ||
      typeof g.until !== 'string'
    )
      return null;
    const until = new Date(g.until);
    if (!(until.getTime() > Date.now())) return null;
    return {
      ref: g.ref,
      until,
      ...(g.allowUnlistedDomains === true ? { allowUnlistedDomains: true } : {}),
      ...(g.autoApprove === true ? { autoApprove: true } : {}),
    };
  } catch {
    return null;
  }
}

export function httpsUrl(raw: string) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || /[\s\\]/u.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.password && !u.username && !u.hash && !u.port ? u : null;
  } catch {
    return null;
  }
}

/** URL syntax only. The caller must independently establish ownership and both source permissions. */
export function validWebsiteImageLocator(page: URL, image: URL): boolean {
  if (
    !httpsUrl(page.href) ||
    !httpsUrl(image.href) ||
    page.search ||
    !isValidCanonicalOrigin(page.origin) ||
    !isValidCanonicalOrigin(image.origin)
  )
    return false;
  const external = page.origin !== image.origin;
  if (
    external &&
    !/^(?:\/[A-Za-z0-9_-]+){2,}\/[A-Za-z0-9_.-]+\.(?:avif|png|webp|jpe?g)$/iu.test(image.pathname)
  )
    return false;
  const seen = new Set<string>();
  for (const [key, value] of image.searchParams) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (!external && key === 'x-version' && /^\d{1,12}$/u.test(value)) continue;
    if (external && key === 'auto' && value === 'format') continue;
    if (!/^(?:w|h|width|height|q|v)$/u.test(key) || !/^\d{1,20}$/u.test(value)) return false;
  }
  return true;
}

export function websiteImageGrant(workspaceId: string, page: URL, image: URL): Grant | null {
  if (!validWebsiteImageLocator(page, image)) return null;
  if (page.origin === image.origin) return photoGrant(workspaceId, 'website', page.origin);
  const site = lookupGrant(workspaceId, 'website', page.origin, undefined, false);
  if (!site) return null;
  const media = lookupGrant(workspaceId, 'website', image.origin, {
    page,
    image,
  });
  return (
    media && {
      ref: media.ref,
      ...(site.autoApprove && media.autoApprove ? { autoApprove: true } : {}),
      pageRef: site.ref,
      until: new Date(Math.min(+media.until, +site.until)),
    }
  );
}

function candidateGrant(workspaceId: string, candidate: ContactAvatarCandidate): Grant | null {
  if (!validCandidate(candidate)) return null;
  const page = new URL(candidate.pageUrl);
  const image = new URL(candidate.imageUrl);
  return candidate.source === 'website'
    ? websiteImageGrant(workspaceId, page, image)
    : photoGrant(workspaceId, candidate.source, image.origin);
}

export function validCandidate(c: ContactAvatarCandidate): boolean {
  if (!c) return false;
  const page = httpsUrl(c.pageUrl);
  const image = httpsUrl(c.imageUrl);
  if (!page || !image || page.search || !c.evidence) return false;
  if (c.source === 'website')
    return (
      ['same_card', 'personal_channel', 'named_image'].includes(c.evidence) &&
      (page.origin === image.origin || (c.evidence === 'personal_channel' && image.href === c.imageUrl)) &&
      validWebsiteImageLocator(page, image)
    );
  return (
    c.source === 'exa' &&
    c.evidence === 'profile_image' &&
    !!normalizedLinkedinForIdentity(page.href) &&
    image.hostname === 'media.licdn.com' &&
    /profile-displayphoto/iu.test(image.pathname)
  );
}

export function seal(workspaceId: string, id: string, payload: string, thumbnail = false) {
  return encryptPii(payload, {
    workspaceId,
    deterministic: false,
    purpose: (thumbnail ? PII_PURPOSE.AVATAR_WEBP : PII_PURPOSE.AVATAR_SOURCE) + '.' + id,
  });
}
export function unseal(row: Pick<ContactAvatar, 'workspaceId' | 'id'>, cipher: string, thumbnail = false) {
  return decryptPii(cipher, {
    workspaceId: row.workspaceId,
    purpose: (thumbnail ? PII_PURPOSE.AVATAR_WEBP : PII_PURPOSE.AVATAR_SOURCE) + '.' + row.id,
    allowLegacyPlaintext: false,
  });
}

type Policy = import('@prisma/client').SourcePolicy;
// One photo-use grant, scoped to this tenant and the exact media origin.
// The profile is evidence, never a fetch target. An explicit site restriction
// still overrides the grant, including when reading an existing thumbnail.
export async function candidatePermission(
  tx: Tx, workspaceId: string, c: ContactAvatarCandidate, cache?: Map<string, Promise<Policy[]>>,
) {
  const grant = candidateGrant(workspaceId, c);
  if (!grant) return null;
  const image = new URL(c.imageUrl);
  const paths = c.source === 'exa'
    ? await checkPaths(tx, [image], cache, Boolean(exaProfilePhotoPath(c.imageUrl)))
    : await permittedPaths(tx, [new URL(c.pageUrl), image], cache, grant.allowUnlistedDomains === true);
  return paths && { grant, paths };
}

export function permittedPaths(
  tx: Tx,
  urls: URL[],
  cache?: Map<string, Promise<Policy[]>>,
  allowUnlisted = false,
) {
  return checkPaths(tx, urls, cache, allowUnlisted);
}

async function checkPaths(
  tx: Tx, urls: URL[], cache: Map<string, Promise<Policy[]>> | undefined, allowUnlisted: boolean,
) {
  // Equality in SQL misses legacy Unicode, case and trailing-dot spellings.
  // A truncated list cannot establish that an overriding denial is absent.
  const limit = 5000;
  const query = cache?.get('all') ?? Promise.resolve(tx.sourcePolicy.findMany({ take: limit }));
  cache?.set('all', query);
  const policies = await query;
  if (policies.length >= limit) return null;
  let days = 30;
  let delay = 0;
  for (const u of urls) {
    const applicable = matchSourcePolicyDomains(policies, sourcePolicyDomainSuffixes(u.hostname));
    if (!applicable.length) {
      // The standard http.get path still checks live robots and host limits.
      if (!allowUnlisted) return null;
      delay = Math.max(delay, 2000);
      continue;
    }
    for (const { policy: p } of applicable) {
      if (
        p.reviewStatus !== 'APPROVED' ||
        p.accessMode !== 'crawl' ||
        p.termsStatus !== 'REVIEWED_OK' ||
        p.robotsStatus !== 'ALLOWS' ||
        !p.personalData ||
        !Array.isArray(p.allowedPurpose) ||
        !p.allowedPurpose.includes('enrichment') ||
        p.retentionDays < 1
      )
        return null;
      if (
        p.allowedPaths !== null &&
        (!Array.isArray(p.allowedPaths) ||
          !p.allowedPaths.some((s) => typeof s === 'string' && u.pathname.startsWith(s)))
      )
        return null;
      if (
        p.disallowedPaths !== null &&
        (!Array.isArray(p.disallowedPaths) ||
          p.disallowedPaths.some((s) => typeof s !== 'string' || u.pathname.startsWith(s)))
      )
        return null;
      days = Math.min(days, p.retentionDays);
      delay = Math.max(delay, p.crawlDelayMs);
    }
  }
  return { delay, days };
}
