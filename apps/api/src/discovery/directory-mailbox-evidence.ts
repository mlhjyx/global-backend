import type { Prisma } from '@prisma/client';
import { normalizeCompanyName } from './identity';
import { foldRoleText } from './providers/social-role-lexicon';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from './contact-classifier';
import { loadEmailDerivedNamePendingContactIds } from './contact-name-review';
import { cleanEmail } from '../acquisition/clean';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import { inferEmailPattern, type KnownEmailSample } from './email-format-learning';
import { inferWebsiteMailbox } from './providers/website-mailbox';
import { contactMayUseExternalProcessing } from './company-suppression-gate';
import { MAX_CONTACTS_PER_DISCOVERY_ADAPTER } from './execution-envelope';
import type { ProviderContactRecord } from './provider-contract';

type DirectoryPage = { url: string; text: string };
interface Entry { company: string; fullName: string; email: string; sourceUrl: string }
interface Person {
  id: string;
  fullName: string;
  nameDerivedPendingReview?: boolean;
  title: string | null;
  contactPoints: { value: string }[];
}
interface Company { name: string; domain: string }
const emailToken = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;
const fold = (s: string) => foldRoleText(s).trim();
function companyKey(name: string): string {
  const normalized = normalizeCompanyName(name).trim();
  // Registries may omit a trailing business description in an independently identified trading name.
  return normalized.split(' ').length >= 3 ? normalized.replace(/ services$/u, '') : normalized;
}

/** Parse one listing at a time. A neighbouring member or email must never be joined to this entry. */
export function directoryMailboxEntries(page: DirectoryPage, company: Company, roster: Person[]): Entry[] {
  const entries: Entry[] = [];
  const name = companyKey(company.name);
  if (!name) return [];
  const lines = page.text.slice(0, 40_000).split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/[*_#]/gu, '').trim();
    const cells = line.split('|').map(cell => cell.trim());
    const listedCompany = cells.find(cell => companyKey(cell) === name);
    if (!listedCompany) continue;
    const following: string[] = [lines[i]!];
    if (cells.length === 1) {
      if (!/^\s*(?:#{1,6}\s|\*\*)/u.test(lines[i]!)) continue;
      for (const next of lines.slice(i + 1, i + 25)) {
        if (/^\s*(?:#{1,6}\s|[-=]{3,}\s*$|\||\*\*[^*]+\*\*\s*$)/u.test(next)) break;
        following.push(next);

      }
    }
    const block = following.join('\n');
    const emails = [...new Set(block.toLowerCase().match(emailToken) ?? [])];
    if (emails.length !== 1) continue;
    // Prose can mention other staff. Prose listings need an explicit contact label.
    const contactLine = cells.length === 1
      ? /(?:^|\n)\s*\**(?:contact(?: person)?|attn|ansprechpartner)\s*:\**\s*([^\n|]+)/imu.exec(block)?.[1]
      : block;
    if (!contactLine) continue;
    const normalized = ' ' + fold(contactLine.replace(emailToken, ' ')) + ' ';
    const matches = roster.filter(
      person => person.nameDerivedPendingReview !== true && normalized.includes(' ' + fold(person.fullName) + ' '),
    );
    if (matches.length === 1) entries.push({ company: listedCompany, fullName: matches[0]!.fullName, email: emails[0]!, sourceUrl: page.url });
  }
  return entries;
}

/** Input pages must already have passed site-specific directory admission for personal enrichment. */
export function qualifyDirectoryMailbox(entry: Entry, company: Company, roster: Person[], admittedPages: ReadonlySet<string>) {
  let source: URL;
  try { source = new URL(entry.sourceUrl); } catch { return null; }
  const email = cleanEmail(entry.email);
  if (!admittedPages.has(entry.sourceUrl) || source.protocol !== 'https:' || source.username || source.password || source.port ||
      companyKey(entry.company) !== companyKey(company.name) || !email || email.kind !== 'personal' ||
      isBusinessRoleMailbox(email.value) || isRecruitmentMailbox(email.value) ||
      email.value.split('@')[1] !== company.domain.toLowerCase().replace(/^www\./u, '') ||
      !personNameParts(entry.fullName) || !inferEmailPattern([{ fullName: entry.fullName, email: email.value }])) return null;
  const matches = roster.filter(p => fold(p.fullName) === fold(entry.fullName));
  const person = matches[0];
  if (matches.length !== 1 || !person || person.nameDerivedPendingReview === true || isPlaceholderContact(person) ||
      person.contactPoints.some(p => p.value !== email.value) ||
      roster.some(other => other.id !== person.id && other.contactPoints.some(p => p.value === email.value))) return null;
  return { fullName: person.fullName, email: email.value, sourceUrl: entry.sourceUrl, contactId: person.id };
}

type Seed = NonNullable<ReturnType<typeof qualifyDirectoryMailbox>>;
export function directoryMailboxCandidates(company: Company, roster: Person[], seeds: Seed[], website: KnownEmailSample[]): ProviderContactRecord[] {
  const unique = [...new Map(seeds.map(seed => [seed.email, seed])).values()];
  if (!unique.length || unique.some(seed => seeds.some(other => other.contactId === seed.contactId && other.email !== seed.email))) return [];
  if (unique.some(s => website.some(w =>
    (fold(w.fullName) === fold(s.fullName) && w.email !== s.email) ||
    (w.email === s.email && fold(w.fullName) !== fold(s.fullName))))) return [];
  const source: ProviderContactRecord[] = unique.filter(s =>
    !roster.find(p => p.id === s.contactId)?.contactPoints.length).map(s => ({
    observationRef: JSON.stringify([s.sourceUrl, s.contactId]),
    externalId: s.contactId, expectedContactId: s.contactId, fullName: s.fullName,
    email: s.email, sourcePage: s.sourceUrl, emailSourcePage: s.sourceUrl, personalData: true,
  }));
  const known = new Set(roster.flatMap(p => p.contactPoints.map(pt => pt.value)));
  const guesses = new Map<string, ProviderContactRecord | null>();
  for (const p of roster) {
    if (p.nameDerivedPendingReview === true || isPlaceholderContact(p) || !personNameParts(p.fullName) || p.contactPoints.length || unique.some(s => s.contactId === p.id)) continue;
    const email = inferWebsiteMailbox(p.fullName, company.domain, [...unique, ...website]);
    if (!email || known.has(email)) continue;
    guesses.set(email, guesses.has(email) ? null : { externalId: p.id, expectedContactId: p.id, fullName: p.fullName, inferredEmail: email });
  }
  return [...source, ...[...guesses.values()].filter((v): v is ProviderContactRecord => v !== null)].slice(0, MAX_CONTACTS_PER_DISCOVERY_ADAPTER);
}

export function directoryLegacyMailboxEnabled(): boolean {
  return process.env.DIRECTORY_LEGACY_MAILBOX_ENABLED === '1';
}

/**
 * S6 ⑧ §7.3.2 Option B: companies that already materialized `directory_card_detail`
 * (or carry persisted directory card artifacts after the 14-day staging TTL expires)
 * stay on the PR-3 card path and never re-enter the legacy text-matching mailbox module.
 */
export async function companyHasMaterializedDirectoryCardDetail(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ materialized: boolean }[]>`
    SELECT (
      EXISTS (
        SELECT 1 FROM identity_link i
        JOIN directory_card_detail d
          ON d.workspace_id = i.workspace_id AND d.raw_record_id = i.raw_record_id
        WHERE i.workspace_id = ${workspaceId}::uuid
          AND i.canonical_type = 'company'
          AND i.canonical_id = ${companyId}::uuid
          AND d.materialized_at IS NOT NULL
      )
      OR EXISTS (
        SELECT 1 FROM field_evidence fe
        WHERE fe.workspace_id = ${workspaceId}::uuid
          AND fe.entity_type = 'company'
          AND fe.entity_id = ${companyId}::uuid
          AND fe.provider_key = 'directory'
          AND fe.field = 'directory.address'
      )
      OR EXISTS (
        SELECT 1 FROM company_contact_channel ccc
        WHERE ccc.workspace_id = ${workspaceId}::uuid
          AND ccc.company_id = ${companyId}::uuid
          AND ccc.source_type = 'directory'
      )
      OR EXISTS (
        SELECT 1 FROM contact_point cp
        JOIN canonical_contact cc
          ON cc.workspace_id = cp.workspace_id AND cc.id = cp.contact_id
        WHERE cp.workspace_id = ${workspaceId}::uuid
          AND cc.company_id = ${companyId}::uuid
          AND cp.type = 'email'
          AND cp.source_type = 'directory'
          AND cp.verification_method = 'provider_reported'
          AND EXISTS (
            SELECT 1 FROM field_evidence fe
            WHERE fe.workspace_id = cp.workspace_id
              AND fe.entity_type = 'contact'
              AND fe.entity_id = cp.contact_id
              AND fe.provider_key = 'directory'
          )
      )
    ) AS materialized
  `;
  return rows[0]?.materialized === true;
}

export async function directoryContactRecords(tx: Prisma.TransactionClient, workspaceId: string, company: Company & { id: string },
  pages: DirectoryPage[], website: KnownEmailSample[]) {
  const rawRoster = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId: company.id }, orderBy: { id: 'asc' }, take: 201,
    select: { id: true, fullName: true, title: true, contactPoints: { where: { type: 'email' }, select: { value: true } } },
  });
  // An incomplete roster cannot rule out a name/address collision.
  if (rawRoster.length > 200) return [];
  const derivedPendingIds = await loadEmailDerivedNamePendingContactIds(
    tx,
    rawRoster.map(person => person.id),
  );
  const roster: Person[] = rawRoster.map(person => ({
    ...person,
    nameDerivedPendingReview: derivedPendingIds.has(person.id),
  }));
  const seeds: Seed[] = [];
  const admittedPages = new Set(pages.map(page => page.url));
  for (const page of pages) {
    for (const entry of directoryMailboxEntries(page, company, roster)) {
      const seed = qualifyDirectoryMailbox(entry, company, roster, admittedPages);
      if (seed && await contactMayUseExternalProcessing(tx, { workspaceId, contactId: seed.contactId, email: seed.email })) seeds.push(seed);
    }
  }
  return directoryMailboxCandidates(company, roster, seeds, website);
}
