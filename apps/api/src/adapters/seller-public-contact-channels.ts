import { classifyContactEmail } from '../discovery/contact-classifier';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { extractFooterContactsFromDocument } from './footer-contact-capture';
import type { PublicContact } from './contact-extractor';

export const SELLER_CONTACT_SECTION = '## Company public channels v1';
const CONTACT_HEADER = `\n\n${SELLER_CONTACT_SECTION}\n`;
const MAX_CHANNELS = 12;
const ROLE_ADDRESS = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
const ORG_PHONE_LABEL = /\b(?:switchboard|main office|corporate office|headquarters|main line|reception|zentrale|standard téléphonique|centralino)\b|总机|總機|本社代表/iu;
const ORGANIZATION_ITEM = '[itemtype$="/Organization"],[itemtype$="/Corporation"],[itemtype$="/LocalBusiness"]';
const PERSONAL_ITEM = '[itemtype$="/Person"],[itemprop="employee"],[rel="author"]';

function companySocialUrl(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
  const host = url.hostname.replace(/^www\./u, '');
  const allowed = host === 'linkedin.com' ? /^\/company\/[a-z0-9_-]{2,100}\/?$/iu :
    host === 'youtube.com' ? /^\/(?:channel\/|c\/|@)[a-z0-9_-]{2,100}\/?$/iu :
    ['facebook.com', 'instagram.com', 'twitter.com', 'x.com'].includes(host)
      ? /^\/(?!share|intent|profile|login)[a-z0-9._-]{2,100}\/?$/iu : undefined;
  if (!allowed?.test(url.pathname)) return undefined;
  url.search = '';
  url.hash = '';
  return url.href;
}

function normalizeChannel(type: string, raw: string, sourceUrl: string): PublicContact | undefined {
  const value = raw.trim();
  if (type === 'email') {
    const email = value.toLowerCase();
    if (!ROLE_ADDRESS.test(email) || email.length > 160 ||
        !isCompanyWebsitePageUrl(`https://${email.split('@')[1]}/`, new URL(sourceUrl).hostname) ||
        ['personal', 'other'].includes(classifyContactEmail(email).emailType)) return undefined;
    return { type, value: email, sourceUrl };
  }
  if (type === 'phone' && /^\+?[0-9][0-9(). -]{5,22}[0-9]$/u.test(value)) {
    const phone = value.replace(/[^0-9+]/gu, '');
    if (/^\+?\d{7,16}$/u.test(phone)) return { type, value: phone, sourceUrl };
  }
  if (type === 'social') {
    const social = companySocialUrl(value);
    if (social) return { type, value: social, sourceUrl };
  }
  return undefined;
}

function channelLines(channels: readonly PublicContact[]): string {
  return [...new Set(channels.map(({ type, value }) => `${type} ${value}`))].slice(0, MAX_CHANNELS).join('\n');
}

/** Capture only organization channels. The returned section is not part of PageEvidence. */
export function captureSellerPublicContactSection(document: Document, sourceUrl: string): string {
  const channels: PublicContact[] = [];
  const add = (type: string, value: string) => {
    const contact = normalizeChannel(type, value, sourceUrl);
    if (contact) channels.push(contact);
  };
  for (const email of extractFooterContactsFromDocument(document, sourceUrl).roleEmails) add('email', email);
  for (const anchor of Array.from(document.querySelectorAll('a[href]')).slice(0, 300)) {
    if (anchor.closest('script,template,[hidden],[aria-hidden="true"]') || anchor.closest(PERSONAL_ITEM)) continue;
    const value = anchor.getAttribute('href')?.trim() ?? '';
    if (value.toLowerCase().startsWith('mailto:')) add('email', value.slice(7));
    if (!anchor.closest('footer,[role="contentinfo"]')) continue;
    const label = anchor.getAttribute('aria-label') || anchor.parentElement?.textContent || '';
    if (value.toLowerCase().startsWith('tel:') && ORG_PHONE_LABEL.test(label)) add('phone', value.slice(4));
    if (/linkedin\.com\/company\//iu.test(value) || /\b(?:official|company|corporate)\b/iu.test(label)) add('social', value);
  }
  for (const el of Array.from(document.querySelectorAll(ORGANIZATION_ITEM)).slice(0, 10)) {
    if (el.closest(PERSONAL_ITEM)) continue;
    for (const channel of Array.from(el.querySelectorAll('[itemprop="telephone"],[itemprop="sameAs"]')).slice(0, 12)) {
      if (channel.closest(PERSONAL_ITEM)) continue;
      const value = channel.getAttribute('content') || channel.getAttribute('href') || channel.textContent || '';
      if (channel.getAttribute('itemprop') === 'telephone') add('phone', value.replace(/^tel:/iu, ''));
      else add('social', value);
    }
  }
  const lines = channelLines(channels);
  return lines ? `${SELLER_CONTACT_SECTION}\n${lines}` : '';
}

export function sellerContactSectionRange(text: string): { start: number; end: number; contacts: string } | undefined {
  const start = text.indexOf(CONTACT_HEADER);
  if (start < 0) return undefined;
  const from = start + CONTACT_HEADER.length;
  const nextSection = text.indexOf('\n\n## ', from);
  const end = nextSection < 0 ? text.length : nextSection;
  return { start, end, contacts: text.slice(from, end) };
}

export function readSellerPublicContacts(text: string, sourceUrl: string): PublicContact[] {
  if (!text.startsWith('## Website evidence v1\n\n') || !URL.canParse(sourceUrl)) return [];
  const section = sellerContactSectionRange(text);
  return (section?.contacts.split('\n').slice(0, MAX_CHANNELS) ?? []).flatMap(line => {
    const entry = /^(email|phone|social) (\S+(?: \S+)*)$/u.exec(line);
    const item = entry && normalizeChannel(entry[1], entry[2], sourceUrl);
    return item ? [item] : [];
  });
}

export function validatedSellerContactSection(text: string, sourceUrl: string): string {
  return channelLines(readSellerPublicContacts(text, sourceUrl));
}
