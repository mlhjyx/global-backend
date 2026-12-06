import { Resolver } from 'node:dns/promises';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { cleanEmail } from '../../acquisition/clean';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { applyLearnedPattern, inferEmailPattern, type KnownEmailSample } from '../email-format-learning';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import {
  decodeObfuscatedEmails,
  extractCfEmails,
  extractDeobfuscatedEmailsFromHtml,
} from '../email-deobfuscation';
import { contactImageOcrEnabled } from '../contact-image-ocr/config';
import { extractInlineSvgContactsFromHtml } from '../contact-image-ocr/svg-text';
import { canonicalizeSuppressionValue } from '../suppression-value';

export function companyEmailDomain(email: string, companyDomain: string): string | null {
  const host = canonicalizeSuppressionValue('domain', email.split('@')[1] ?? '');
  const company = canonicalizeSuppressionValue('domain', companyDomain);
  return host && company && (host === company || host.endsWith(`.${company}`)) ? host : null;
}

/**
 * Read explicit mailto links (including entity/percent-encoded mailto) and locally deobfuscable
 * emails (CF, 2A client-side JS templates, 4A CSS/DOM obfuscation, 4B SPA embedded JSON scoped
 * by companyDomain/explicit contact fields), without treating arbitrary script text as evidence.
 */
export function websiteHtmlEmailLinks(html: string, companyDomain?: string): string[] {
  const bounded = html.slice(0, 3_000_000);
  return extractDeobfuscatedEmailsFromHtml(bounded, { cap: 30, domain: companyDomain }).flatMap(
    (value) => cleanEmail(value)?.value ?? [],
  );
}

export function collectWebsitePersonalEmails(
  companyDomain: string, url: string, text: string, html?: string,
): string[] {
  if (!isCompanyWebsitePageUrl(url, companyDomain)) return [];
  const visible = extractPublicContacts([{ url, text }], 80)
    .filter((contact) => contact.type === 'email').map((contact) => contact.value);
  const linked = html ? websiteHtmlEmailLinks(html, companyDomain) : [];
  const svgEmails =
    html && contactImageOcrEnabled() ? extractInlineSvgContactsFromHtml(html, url).emails : [];
  return [...new Set([...visible, ...linked, ...svgEmails, ...extractCfEmails(text, 30), ...decodeObfuscatedEmails(text, 30)])].flatMap((value) => {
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
