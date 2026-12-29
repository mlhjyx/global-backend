import type { ProviderContactRecord } from '../discovery/provider-contract';
import { normalizePersonName } from '../discovery/person-name';

type Hint = { profile: string; name: string; imageUrl: string; path: string };

// Keep the signed locator off SearchProviderHit and off the closed tool/receipt
// schema. Only the exact live objects from this invocation can carry the hint.
const rawHints = new WeakMap<object, Hint>();
const liveHints = new WeakMap<object, Hint & { workspaceId: string }>();

function linkedInProfile(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const match = /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([\p{L}\p{N}_-]+)\/?(?:[?#][^\s\\]*)?$/iu.exec(value);
  return match?.[1]?.toLowerCase() ?? null;
}

function profilePhotoPath(value: string): string | null {
  if (value.length > 2048 || !value.startsWith('https://media.licdn.com/dms/image/') ||
      /[\s\\#]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.href !== value ||
      !/^\/dms\/image\/(?:v2\/)?[\w-]+\/profile-displayphoto-(?:shrink|scale)_\d+_\d+\/(?:[\w-]+\/)*[\w-]+$/u.test(url.pathname)) return null;
  for (const key of url.searchParams.keys()) {
    if (!['e', 'v', 't'].includes(key) || url.searchParams.getAll(key).length !== 1) return null;
  }
  // CDNs may serve several renditions of the same asset in one response.
  return url.pathname.replace(/profile-displayphoto-(?:shrink|scale)_\d+_\d+/gu, 'profile-displayphoto');
}

export function rememberExaAvatar(
  hit: { url: string },
  row: Record<string, unknown>,
  entity: Record<string, unknown> | undefined,
  props: Record<string, unknown> | undefined,
): void {
  if (process.env.CONTACT_AVATAR_ENABLED !== 'true' || process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true' || typeof row.image !== 'string' ||
      !Array.isArray(row.entities) || row.entities.length !== 1 || entity?.type !== 'person' ||
      typeof props?.name !== 'string' || !props.name.trim() || props.name.length > 200) return;
  const profile = linkedInProfile(hit.url);
  if (!profile || linkedInProfile(row.url) !== profile) return;
  for (const other of [props.linkedinUrl, props.linkedin_url, props.profileUrl, props.profile_url, props.url]) {
    if (other != null && linkedInProfile(other) !== profile) return;
  }
  const path = profilePhotoPath(row.image);
  if (!path) return;
  rawHints.set(hit, { profile, name: props.name, imageUrl: row.image, path });
}

/** Detect shared pictures even when two URLs have different signing parameters.
 * Duplicate profiles with inconsistent pictures also cannot establish ownership. */
export function removeConflictingExaAvatars(hits: readonly object[]): void {
  const photos = new Map<string, string>();
  const profiles = new Map<string, Hint | null>();
  for (const hit of hits) {
    const hint = rawHints.get(hit);
    if (!hint) continue;
    const { profile, path } = hint;
    if (!photos.has(path)) photos.set(path, profile);
    else if (photos.get(path) !== profile) photos.set(path, '');
    const existing = profiles.get(profile);
    if (existing === undefined) profiles.set(profile, hint);
    else if (existing && (existing.path !== path || existing.name !== hint.name)) profiles.set(profile, null);
  }
  for (const hit of hits) {
    const hint = rawHints.get(hit);
    if (hint && (!profiles.get(hint.profile) || !photos.get(hint.path))) rawHints.delete(hit);
  }
}

export function transferExaAvatar(hit: object, result: { url: string }, workspaceId: string): void {
  const hint = rawHints.get(hit);
  if (!hint) return;
  rawHints.delete(hit);
  if (workspaceId && linkedInProfile(result.url) === hint.profile) liveHints.set(result, { ...hint, workspaceId });
}

// Only the original, immutable candidate from an attributed live result can
// establish an automatic match. Plain copies and replayed JSON cannot.
const employers = new WeakMap<object, { workspaceId: string; person: string; name: string; domain?: string }>();
export function matchedExaEmployer(candidate: object, workspaceId: string, fullName: string) {
  const match = employers.get(candidate);
  return match?.workspaceId === workspaceId && match.person === normalizePersonName(fullName)
    ? { name: match.name, domain: match.domain }
    : undefined;
}

/** Called only after social attribution accepts the employer and the person.
 * The contact can be shallow-copied. Its private URL requires explicit access
 * by encrypted persistence and never appears in JSON or ordinary inspection. */
export function liveExaAvatar(
  result: object, workspaceId: string, pageUrl: string, fullName: string, company: { name: string; domain?: string },
): ProviderContactRecord['avatarCandidate'] {
  const hint = liveHints.get(result);
  if (!hint || process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true' ||
      hint.workspaceId !== workspaceId || linkedInProfile(pageUrl) !== hint.profile) return undefined;
  const name = normalizePersonName(hint.name);
  if (!name || normalizePersonName(fullName) !== name) return undefined;
  const candidate = Object.freeze(Object.defineProperty({
    source: 'exa' as const, pageUrl, evidence: 'profile_image' as const, imageUrl: hint.imageUrl,
  }, 'imageUrl', { enumerable: false }));
  employers.set(candidate, { workspaceId, person: name, name: company.name, domain: company.domain });
  return candidate;
}
