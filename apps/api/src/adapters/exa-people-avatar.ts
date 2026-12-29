import type { ProviderContactRecord } from '../discovery/provider-contract';
import { ROLE_WORDS, SHORT_ROLE_WORDS } from '../discovery/providers/social-role-lexicon';
import { normalizePersonName } from '../discovery/person-name';

type Hint = { profile: string; name: string; imageUrl: string; path: string; employer?: string };

const exactText = (value: string) => value.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
const roleWords = new Set([...ROLE_WORDS, ...SHORT_ROLE_WORDS].map(exactText));

// Inspect ALL original fields, before the search adapter selects one value or
// composes a display title. Only accept a name, a plain role and one employer.
// Free text that might contain another name or affiliation is not proof.
function observedEmployer(props: Record<string, unknown>, headline: readonly string[], name: string) {
  if (headline.length > 3) return undefined;
  for (const value of [headline[0], props.fullName, props.full_name]) {
    if (value != null && (typeof value !== 'string' || exactText(value) !== exactText(name))) return undefined;
  }
  for (const value of [headline[1], props.role, props.title, props.jobTitle, props.job_title, props.position, props.headline]) {
    if (value == null) continue;
    if (typeof value !== 'string' || value.length > 256 ||
        !exactText(value).split(' ').every(word => roleWords.has(word))) return undefined;
  }
  const names = new Set<string>();
  for (const value of [headline[2], props.company, props.organization, props.companyName, props.company_name, props.employer]) {
    if (value == null) continue;
    if (typeof value !== 'string' || !value.trim() || value.length > 256) return undefined;
    names.add(exactText(value));
  }
  return names.size === 1 ? [...names][0] : undefined;
}

// Keep the signed locator off SearchProviderHit and off the closed tool/receipt
// schema. Only the exact live objects from this invocation can carry the hint.
const rawHints = new WeakMap<object, Hint>();
const liveHints = new WeakMap<object, Hint & { workspaceId: string }>();

function linkedInProfile(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const match = /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/([\p{L}\p{N}_-]+)\/?(?:[?#][^\s\\]*)?$/iu.exec(value);
  return match?.[1]?.toLowerCase() ?? null;
}

export function exaProfilePhotoPath(value: string): string | null {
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
  headline: readonly string[],
): void {
  if (process.env.CONTACT_AVATAR_ENABLED !== 'true' || process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true' || typeof row.image !== 'string' ||
      !Array.isArray(row.entities) || row.entities.length !== 1 || entity?.type !== 'person' ||
      typeof props?.name !== 'string' || !props.name.trim() || props.name.length > 200) return;
  const profile = linkedInProfile(hit.url);
  if (!profile || linkedInProfile(row.url) !== profile) return;
  for (const other of [props.linkedinUrl, props.linkedin_url, props.profileUrl, props.profile_url, props.url]) {
    if (other != null && linkedInProfile(other) !== profile) return;
  }
  const path = exaProfilePhotoPath(row.image);
  if (!path) return;
  rawHints.set(hit, { profile, name: props.name, imageUrl: row.image, path, employer: observedEmployer(props, headline, props.name) });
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
    else if (existing && (existing.path !== path || existing.name !== hint.name || existing.employer !== hint.employer)) profiles.set(profile, null);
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
  if (!name || normalizePersonName(fullName) !== name || !hint.employer ||
      hint.employer !== exactText(company.name)) return undefined;
  const candidate = Object.freeze(Object.defineProperty({
    source: 'exa' as const, pageUrl, evidence: 'profile_image' as const, imageUrl: hint.imageUrl,
  }, 'imageUrl', { enumerable: false }));
  employers.set(candidate, { workspaceId, person: name, name: hint.employer, domain: company.domain });
  return candidate;
}
