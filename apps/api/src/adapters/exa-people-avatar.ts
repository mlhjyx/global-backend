import type { ProviderContactRecord } from '../discovery/provider-contract';
import { foldRoleText, ROLE_WORDS, SHORT_ROLE_WORDS } from '../discovery/providers/social-role-lexicon';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';
import { normalizePersonName } from '../discovery/person-name';

type Hint = { profile: string; names: string[]; imageUrl: string; path: string; currentEmployers: string[] };

const exactText = (value: string) => value.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
const germanRoles = ROLE_WORDS.filter((word) =>
  /(?:leiter|fuhrer|kaufer|haber|schafter|ist|ingenieur|manager|grunder|berater|techniker|referent|meister|entwickler)$/u.test(
    foldRoleText(word),
  ),
);
const roleWords = new Set(
  [
    ...ROLE_WORDS,
    ...SHORT_ROLE_WORDS,
    ...germanRoles.map((word) => word + 'in'),
    'geschaftsleitung',
    'mitglied',
  ].map(foldRoleText),
);
const qualifiers = new Set(
  (
    'of and for in de und et y di van der des the la le ' +
    'emea dach apac latam na eu europe global international north south east west central uk us usa ' +
    'germany deutschland france italy spain benelux nordics americas ' +
    'senior procurement purchasing sourcing supply chain operations logistics commercial sales marketing ' +
    'engineering technical technology manufacturing production quality finance product business development ' +
    'strategy solar energy industrial automotive einkauf logistik vertrieb technik produktion ' +
    'geschaeftsfuehrung achats acquisti compras inkoop vice key account general country regional area ' +
    'export plant site category technischer technische kaufmannischer kaufmannische strategischer strategische ' +
    'geschaftsfuhrender geschaftsfuhrende photovoltaik maschinenbau anlagenbau b2b oem rd it automation ' +
    'robotics osterreich schweiz austria switzerland m w d'
  )
    .split(' ')
    .map(foldRoleText),
);

// Preserve distinguishing words and spelling. Only a legal form at the end
// of the name may be discarded, never a prefix such as "AG Insurance".
const legalSuffix =
  /(?:^| )(?:gmbh co kg|ug haftungsbeschrankt|sp z o o|s r l|s p a|b v|n v|s a r l|s a|s l|e k|e v|e g|gmbh|mbh|ag|kg|ohg|ug|gbr|kgaa|se|inc|ltd|limited|llc|corp|corporation|plc|sas|sarl|srl|spa|bv|nv|aps|oy|oyj|ab|ltda)$/u;
function employerKey(value: string): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/gu, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(legalSuffix, '');
}

export function employersMatch(observed: string, company: { name: string; domain?: string }): boolean {
  const key = employerKey(observed);
  return Boolean(key && key === employerKey(company.name));
}

const pastRole =
  /(?:^|[^\p{L}\p{N}])(?:former|formerly|previously|ex|retired|past|alum|alumni|emeritus)(?![\p{L}\p{N}])/iu;
function isSafeRoleText(value: string, employers: readonly string[]): boolean {
  if (value.length > 256 || /@|\b(?:chez|presso)\b/iu.test(value) || pastRole.test(value)) return false;
  const [role, tail, extra] = value.trim().split(/\s+(?:at|bei)\s+/iu);
  if (
    extra !== undefined ||
    (tail !== undefined && !employers.some((name) => employersMatch(tail, { name })))
  )
    return false;
  const tokens = foldRoleText(role.replace(/\bR&D\b/giu, 'rd')).split(' ');
  return (
    tokens.some((token) => roleWords.has(token)) &&
    tokens.every((token) => roleWords.has(token) || qualifiers.has(token))
  );
}

const honorifics = new Set(['dr', 'prof', 'mr', 'mrs', 'ms', 'ing', 'dipl']);
function personNameTokens(name: string) {
  const tokens = normalizePersonName(name.replace(/\p{Pd}/gu, ' '))
    .split(/\s+/u)
    .filter(Boolean);
  while (tokens.length && honorifics.has(tokens[0]!)) tokens.shift();
  return tokens;
}

function compatibleToken(a: string, b: string) {
  return a === b || (/^\p{L}$/u.test(a) && b.startsWith(a)) || (/^\p{L}$/u.test(b) && a.startsWith(b));
}

export function personNamesCompatible(contactName: string, observedName?: string): boolean {
  if (!contactName?.trim() || !observedName?.trim()) return false;
  const a = personNameTokens(contactName);
  const b = personNameTokens(observedName);
  if (a.length < 2 || b.length < 2 || a.at(-1) !== b.at(-1) || !compatibleToken(a[0], b[0])) return false;
  return (
    a.length === 2 ||
    b.length === 2 ||
    (a.length === b.length && a.slice(1, -1).every((token, i) => compatibleToken(token, b[i + 1])))
  );
}

type Fields = Record<string, unknown>;
const present = (value: unknown) => value != null && (typeof value !== 'string' || Boolean(value.trim()));
const isRecord = (value: unknown): value is Fields =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const employerFields = (p: Fields) =>
  [p.company, p.organization, p.companyName, p.company_name, p.employer]
    .filter(present)
    .map((value) => (isRecord(value) ? value.name : value));
const roleFields = (p: Fields) =>
  [p.role, p.title, p.jobTitle, p.job_title, p.position, p.headline].filter(present);
const currentDates = new Set(['present', 'current', 'now', 'heute', 'aktuell', 'bis heute']);

function jobStatus(job: Fields) {
  if (job.dates != null && !isRecord(job.dates)) return 'ambiguous';
  const dates = [job.dates?.to, job.dates?.endDate, job.endDate, job.end_date, job.to].filter(present);
  const flags = [job.isCurrent, job.is_current, job.current].filter(present);
  if (flags.some((v) => typeof v !== 'boolean') || dates.some((v) => typeof v !== 'string'))
    return 'ambiguous';
  const markers = dates.map((value) => currentDates.has(exactText(String(value))));
  const current = flags.includes(true) || markers.includes(true);
  const ended = flags.includes(false) || markers.includes(false);
  if (ended) return current ? 'ambiguous' : 'ended';
  if (
    current ||
    job.dates?.to === null ||
    job.dates?.endDate === null ||
    job.endDate === null ||
    job.end_date === null ||
    job.to === null
  )
    return 'current';
  return 'undated';
}

export function exaEmployment(
  props: Fields,
  headline: readonly string[],
  mode: 'discovery' | 'contents' = 'discovery',
) {
  const singles = employerFields(props);
  if (present(headline[2])) singles.push(headline[2]);
  const roles = roleFields(props);
  if (present(headline[1])) roles.push(headline[1]);
  const history = props.workHistory ?? [];
  const jobs = new Map<string, string>();
  const employers = new Map<string, string>();
  let valid =
    headline.length <= 3 && Array.isArray(history) &&
    ![props.isCurrent, props.is_current, props.current].includes(false);
  let undated = false;
  function collect(fields: unknown[]) {
    const names = new Map<string, string>();
    for (const value of fields) {
      const key = typeof value === 'string' && value.length <= 256 && employerKey(value);
      if (!key || typeof value !== 'string') valid = false;
      else {
        names.set(key, value.trim());
        employers.set(key, value.trim());
      }
    }
    return names;
  }
  const stated = collect(singles);
  for (const job of Array.isArray(history) ? history : []) {
    if (!isRecord(job)) {
      valid = false;
      continue;
    }
    const status = jobStatus(job);
    if (status === 'ended') continue;
    const fields = collect(employerFields(job));
    if (status === 'ambiguous' || fields.size !== 1) valid = false;
    if (status === 'undated') undated = true;
    for (const [key, name] of fields) jobs.set(key, name);
    const affiliation = mode === 'contents' && typeof job.title === 'string'
      ? job.title.match(/(?:@|\b(?:at|bei|chez|presso)\b)(.*)/isu)
      : null;
    if (
      affiliation &&
      (!isRecord(job.company) ||
        typeof job.company.name !== 'string' ||
        !employersMatch(affiliation[1]!, { name: job.company.name }))
    ) valid = false;
    for (const role of roleFields(job)) {
      if (
        typeof role !== 'string' ||
        pastRole.test(role) ||
        ((mode === 'discovery' || role !== job.title) && !isSafeRoleText(role, [...fields.values()]))
      )
        valid = false;
    }
  }
  // Undated claims alone do not prove concurrent positions. An ended-only
  // history cannot be overridden by the summary or headline.
  const hasHistory = Array.isArray(history) && history.length > 0;
  const current = hasHistory ? jobs : stated;
  if (
    !current.size ||
    (current.size > 1 && (!hasHistory || undated)) ||
    [...stated.keys()].some((key) => !current.has(key)) ||
    roles.some((role) => typeof role !== 'string' || !isSafeRoleText(role, [...current.values()]))
  )
    valid = false;
  return { employers: [...employers.values()], currentEmployers: valid ? [...current.values()] : [] };
}

// Keep the signed locator off SearchProviderHit and off the closed tool/receipt
// schema. Only the exact live objects from this invocation can carry the hint.
const rawHints = new WeakMap<object, Hint>();
const liveHints = new WeakMap<object, Hint & { workspaceId: string }>();

export function linkedInProfile(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  if (
    !/^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/in\/[\p{L}\p{N}\p{M}_%-]+\/?(?:[?#][^\s\\]*)?$/iu.test(
      value,
    )
  )
    return null;
  return normalizedLinkedinForIdentity(value)?.split('/').at(-1) ?? null;
}

export function exaProfilePhotoPath(value: string): string | null {
  if (
    value.length > 2048 ||
    !value.startsWith('https://media.licdn.com/dms/image/') ||
    /[\s\\#]/u.test(value)
  )
    return null;
  const url = URL.parse(value);
  if (
    !url ||
    url.href !== value ||
    !/^\/dms\/image\/(?:v2\/)?[\w-]+\/profile-displayphoto-(?:shrink|scale|crop)_\d+_\d+\/(?:[\w-]+\/)*[\w-]+$/u.test(
      url.pathname,
    )
  )
    return null;
  for (const key of url.searchParams.keys()) {
    if (!['e', 'v', 't'].includes(key) || url.searchParams.getAll(key).length !== 1) return null;
  }
  // CDNs may serve several renditions of the same asset in one response.
  return url.pathname.replace(/profile-displayphoto-(?:shrink|scale|crop)_\d+_\d+/gu, 'profile-displayphoto');
}

export function rememberExaAvatar(
  hit: { url: string },
  row: Record<string, unknown>,
  entity: Record<string, unknown> | undefined,
  props: Record<string, unknown> | undefined,
  headline: readonly string[],
  mode: 'discovery' | 'contents' = 'discovery',
): boolean {
  if (
    process.env.CONTACT_AVATAR_ENABLED !== 'true' ||
    process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true' ||
    typeof row.image !== 'string' ||
    !Array.isArray(row.entities) ||
    row.entities.length !== 1 ||
    entity?.type !== 'person' ||
    !props
  )
    return false;
  const profile = linkedInProfile(hit.url);
  if (!profile || linkedInProfile(row.url) !== profile) return false;
  for (const other of [
    entity.url,
    props.linkedinUrl,
    props.linkedin_url,
    props.profileUrl,
    props.profile_url,
    props.url,
  ]) {
    if (present(other) && linkedInProfile(other) !== profile) return false;
  }
  const path = exaProfilePhotoPath(row.image);
  if (!path) return false;
  if (typeof props.name !== 'string' || props.name.length > 200) return false;
  const fields = [props.name, entity.name, props.fullName, props.full_name, row.author, headline[0]].filter(
    present,
  );
  const { firstName, lastName } = props;
  if (present(firstName) && present(lastName)) {
    if (typeof firstName !== 'string' || typeof lastName !== 'string') return false;
    fields.push(firstName.trim() + ' ' + lastName.trim());
  } else if (present(firstName)) {
    if (typeof firstName !== 'string' || firstName.length > 200) return false;
    const [given] = personNameTokens(props.name);
    const observed = normalizePersonName(firstName);
    if (observed !== given && !(/^\p{L}$/u.test(observed) && given?.startsWith(observed))) return false;
  } else if (present(lastName)) {
    if (
      typeof lastName !== 'string' || lastName.length > 200 ||
      normalizePersonName(lastName) !== personNameTokens(props.name).at(-1)
    ) return false;
  }
  const names = fields.filter((v): v is string => typeof v === 'string' && v.length <= 200);
  // Compare every pair: an abbreviated name must not bridge two explicit conflicts.
  if (
    !present(props.name) ||
    fields.length !== names.length ||
    !names.every((a) => names.every((b) => personNamesCompatible(a, b)))
  )
    return false;
  const { currentEmployers } = exaEmployment(props, headline, mode);
  if (!currentEmployers.length) return false;
  rawHints.set(hit, { profile, names, imageUrl: row.image, path, currentEmployers });
  return true;
}

// Count raw rows before discarding invalid URLs or missing person entities.
// Signed query parameters and rendition sizes cannot distinguish owners.
export function exaPhotoCounts(rows: readonly unknown[], counts = new Map<string, number>()) {
  for (const row of rows) {
    if (!isRecord(row) || typeof row.image !== 'string') continue;
    const image = row.image.trim();
    if (image.length > 2048 || URL.parse(image)?.hostname !== 'media.licdn.com') continue;
    const path = exaProfilePhotoPath(image.replace(/^https:\/\/media\.licdn\.com\//iu, 'https://media.licdn.com/'));
    if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}

export function removeConflictingExaAvatars(hits: readonly object[], rows: readonly unknown[]): void {
  const photos = exaPhotoCounts(rows);
  const profiles = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    const profile = isRecord(row) && linkedInProfile(row.url);
    if (!profile) continue;
    if (profiles.has(profile)) repeated.add(profile);
    profiles.add(profile);
  }
  for (const hit of hits) {
    const hint = rawHints.get(hit);
    if (hint && (repeated.has(hint.profile) || photos.get(hint.path) !== 1)) rawHints.delete(hit);
  }
}

export function transferExaAvatar(hit: object, result: { url: string }, workspaceId: string): void {
  const hint = rawHints.get(hit);
  if (!hint) return;
  rawHints.delete(hit);
  if (workspaceId && linkedInProfile(result.url) === hint.profile)
    liveHints.set(result, { ...hint, workspaceId });
}

// Only the original, immutable candidate from an attributed live result can
// establish an automatic match. Plain copies and replayed JSON cannot.
const employers = new WeakMap<
  object,
  { workspaceId: string; person: string; name: string; domain?: string }
>();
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
  result: object,
  workspaceId: string,
  pageUrl: string,
  fullName: string,
  company: { name: string; domain?: string },
): ProviderContactRecord['avatarCandidate'] {
  const hint = liveHints.get(result);
  if (
    !hint ||
    process.env.CONTACT_AVATAR_ENABLED !== 'true' ||
    process.env.CONTACT_AVATAR_EXA_ENABLED !== 'true' ||
    hint.workspaceId !== workspaceId ||
    linkedInProfile(pageUrl) !== hint.profile
  )
    return undefined;
  const name = normalizePersonName(fullName);
  if (
    !name ||
    !hint.names.every((observed) => personNamesCompatible(fullName, observed)) ||
    !hint.currentEmployers.some((employer) => employersMatch(employer, company))
  )
    return undefined;
  const candidate = Object.freeze(
    Object.defineProperty(
      {
        source: 'exa' as const,
        pageUrl,
        evidence: 'profile_image' as const,
        imageUrl: hint.imageUrl,
      },
      'imageUrl',
      { enumerable: false },
    ),
  );
  employers.set(candidate, {
    workspaceId,
    person: name,
    name: exactText(company.name),
    domain: company.domain,
  });
  return candidate;
}
