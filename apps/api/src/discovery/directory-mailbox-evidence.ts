import type { Prisma } from '@prisma/client';
import { normalizeCompanyName } from './identity';
import { foldRoleText } from './providers/social-role-lexicon';
import { isPlaceholderContact } from './providers/contact-quality-filter';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from './contact-classifier';
import { cleanEmail } from '../acquisition/clean';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import { inferEmailPattern, type KnownEmailSample } from './email-format-learning';
import { inferWebsiteMailbox } from './providers/website-mailbox';
import { contactMayUseExternalProcessing } from './company-suppression-gate';
import { MAX_CONTACTS_PER_DISCOVERY_ADAPTER } from './execution-envelope';
import type { ProviderContactRecord } from './provider-contract';

type DirectoryPage = { url: string; text: string };
interface Entry { company: string; fullName: string; email: string; sourceUrl: string }
interface Person { id: string; fullName: string; title: string | null; contactPoints: { value: string }[] }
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
    const matches = roster.filter(person => normalized.includes(' ' + fold(person.fullName) + ' '));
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
  if (matches.length !== 1 || !person || isPlaceholderContact(person) ||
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
    if (isPlaceholderContact(p) || !personNameParts(p.fullName) || p.contactPoints.length || unique.some(s => s.contactId === p.id)) continue;
    const email = inferWebsiteMailbox(p.fullName, company.domain, [...unique, ...website]);
    if (!email || known.has(email)) continue;
    guesses.set(email, guesses.has(email) ? null : { externalId: p.id, expectedContactId: p.id, fullName: p.fullName, inferredEmail: email });
  }
  return [...source, ...[...guesses.values()].filter((v): v is ProviderContactRecord => v !== null)].slice(0, MAX_CONTACTS_PER_DISCOVERY_ADAPTER);
}

export async function directoryContactRecords(tx: Prisma.TransactionClient, workspaceId: string, company: Company & { id: string },
  pages: DirectoryPage[], website: KnownEmailSample[]) {
  const roster = await tx.canonicalContact.findMany({
    where: { workspaceId, companyId: company.id }, orderBy: { id: 'asc' }, take: 201,
    select: { id: true, fullName: true, title: true, contactPoints: { where: { type: 'email' }, select: { value: true } } },
  });
  // An incomplete roster cannot rule out a name/address collision.
  if (roster.length > 200) return [];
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
