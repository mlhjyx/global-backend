import { createHash } from 'node:crypto';
import type { ContactAvatar, Prisma } from '@prisma/client';
import { blindContactKeyCandidates, decryptPii, encryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { sourcePolicyDomainSuffixes } from '../discovery/source-policy-domain';
import type { ContactAvatarCandidate } from '../discovery/provider-contract';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';

export type Tx = Prisma.TransactionClient;
export type Candidate = ContactAvatarCandidate & { fullName: string; title?: string };
export type Grant = { ref: string; until: Date };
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

export function avatarEnabled() {
  return process.env.CONTACT_AVATAR_ENABLED === 'true';
}

// Exact workspace + provider + origin. A general search or crawl grant is not
// permission to copy or display a person's photograph.
export function photoGrant(workspaceId: string, source: string, origin: string): Grant | null {
  if (
    !avatarEnabled() ||
    !maintenanceWorkspaces().includes(workspaceId) ||
    (source === 'exa' && process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true')
  )
    return null;
  try {
    const list = JSON.parse(process.env.CONTACT_AVATAR_GRANTS ?? '[]');
    if (!Array.isArray(list)) return null;
    const found = list.filter(
      (g) => g?.workspaceId === workspaceId && g.source === source && g.origin === origin,
    );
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
    return until.getTime() > Date.now() ? { ref: g.ref, until } : null;
  } catch {
    return null;
  }
}

export function httpsUrl(raw: string) {
  if (!raw || raw.length > 4096 || /[\s\\]/u.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.password && !u.username && !u.hash && !u.port ? u : null;
  } catch {
    return null;
  }
}

export function validCandidate(c: ContactAvatarCandidate): boolean {
  const page = httpsUrl(c.pageUrl);
  const image = httpsUrl(c.imageUrl);
  if (!page || !image || page.search || !c.evidence) return false;
  if (c.source === 'website')
    return (
      page.origin === image.origin &&
      ['same_card', 'personal_channel', 'named_image'].includes(c.evidence) &&
      [...image.searchParams].every(
        ([k, v]) => /^(?:w|h|width|height|q|v)$/u.test(k) && /^\d{1,20}$/u.test(v),
      )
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
export async function permittedPaths(tx: Tx, urls: URL[], cache?: Map<string, Promise<Policy[]>>) {
  const domains = [...new Set(urls.flatMap((u) => sourcePolicyDomainSuffixes(u.hostname)))];
  const key = JSON.stringify(domains);
  const query =
    cache?.get(key) ??
    tx.sourcePolicy.findMany({
      where: { domain: { in: domains } },
    });
  cache?.set(key, query);
  const policies = await query;
  let days = 30;
  let delay = 0;
  for (const u of urls) {
    const applicable = policies.filter((p) => sourcePolicyDomainSuffixes(u.hostname).includes(p.domain));
    if (!applicable.length) return null;
    for (const p of applicable) {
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
