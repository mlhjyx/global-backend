import { Resolver } from 'node:dns/promises';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { cleanEmail } from '../../acquisition/clean';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { applyLearnedPattern, inferEmailPattern, type KnownEmailSample } from '../email-format-learning';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { decodeCfEmail, decodeHtmlEntities, decodeObfuscatedEmails } from '../impressum/impressum-extract';
import { canonicalizeSuppressionValue } from '../suppression-value';

export function companyEmailDomain(email: string, companyDomain: string): string | null {
  const host = canonicalizeSuppressionValue('domain', email.split('@')[1] ?? '');
  const company = canonicalizeSuppressionValue('domain', companyDomain);
  return host && company && (host === company || host.endsWith(`.${company}`)) ? host : null;
}

/** Read explicit mailto and Cloudflare email attributes, without treating HTML/script text as evidence. */
export function websiteHtmlEmailLinks(html: string): string[] {
  const values = new Set<string>();
  const bounded = html.slice(0, 300_000);
  for (const match of bounded.matchAll(/<a\s+[^<>]{0,2048}\bhref\s*=\s*["']mailto:([^"'?\s]+)[^"']*["']/giu)) {
    try {
      values.add(decodeURIComponent(decodeHtmlEntities(match[1]!)));
    } catch {
      // Malformed percent encodings are not addresses.
    }
    if (values.size >= 30) break;
  }
  for (const match of bounded.matchAll(/\bdata-cfemail=["']([0-9a-f]{4,512})["']/giu)) {
    if (values.size >= 30) break;
    const email = decodeCfEmail(match[1]!);
    if (email) values.add(email);
  }
  return [...values].flatMap((value) => cleanEmail(value)?.value ?? []);
}

export function collectWebsitePersonalEmails(
  companyDomain: string, url: string, text: string, html?: string,
): string[] {
  if (!isCompanyWebsitePageUrl(url, companyDomain)) return [];
  const visible = extractPublicContacts([{ url, text }], 80)
    .filter((contact) => contact.type === 'email').map((contact) => contact.value);
  const linked = html ? websiteHtmlEmailLinks(html) : [];
  return [...new Set([...visible, ...linked, ...decodeObfuscatedEmails(text)])].flatMap((value) => {
    const email = cleanEmail(value);
    return email?.kind === 'personal' && !isBusinessRoleMailbox(value) && !isRecruitmentMailbox(value) && companyEmailDomain(email.value, companyDomain)
      ? [email.value] : [];
  }).slice(0, 30);
}

export function matchWebsiteMailbox(fullName: string, emails: readonly string[]): string | undefined {
  const matches = emails.filter((email) => inferEmailPattern([{ fullName, email }]));
  return matches.length === 1 ? matches[0] : undefined;
}

/** A single unambiguous format for this domain, inferred only from independently named sources. */
export function inferWebsiteMailbox(
  fullName: string, domain: string, observations: readonly KnownEmailSample[],
): string | undefined {
  const samples = observations.filter(({ email }) => email.split('@')[1] === domain && !isBusinessRoleMailbox(email) && !isRecruitmentMailbox(email));
  const learned = inferEmailPattern(samples, { requireUnique: true });
  if (!learned || learned.support !== samples.length) return undefined;
  const [candidate, other] = applyLearnedPattern(learned, fullName, domain);
  if (!candidate || other || cleanEmail(candidate.email)?.kind !== 'personal' ||
      samples.some(({ email }) => email === candidate.email)) return undefined;
  return candidate.email;
}

/** Domain-only DNS check. Successful MX never establishes mailbox validity. */
export async function websiteDomainHasMx(domain: string): Promise<boolean> {
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  try {
    return (await resolver.resolveMx(domain)).some(({ exchange }) => Boolean(exchange && exchange !== '.'));
  } catch {
    return false;
  }
}
