import { createHash } from 'node:crypto';
import { normalizeDomain } from './identity';
import { cleanDirectoryCompanyName, isDirectoryNoiseEntry, normalizeDirectoryWebsiteDomain, resolveDirectoryCompanyCountry } from './directory-record-cleaner';

export const DIRECTORY_LISTING_SCHEMA = 'directory-listing/v1';
export const DIRECTORY_LISTING_PRODUCER = 'directory.parse_cards';

export function directoryCardEvidenceEnabled(): boolean {
  return process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === '1';
}

type HintFor = (anchor: Element) => { sourceUrl: string; targetUrl: string } | null | undefined;
type Category = 'distributor' | 'manufacturer' | 'service' | 'member';

export interface DirectoryCardEvidence {
  key: string;
  name: string;
  country?: string;
  category?: Category;
  websiteUrl?: string;
  websiteBinding: 'none' | 'label' | 'company_name' | 'ambiguous';
}

export interface DirectoryListingEvidence {
  version: typeof DIRECTORY_LISTING_SCHEMA;
  pageDigest: string;
  cards: DirectoryCardEvidence[];
  complete: boolean;
  nextUrl?: string;
}

export interface DirectoryCardTrace {
  readonly pageOrdinal: number;
  readonly method: 'deterministic' | 'model';
  readonly card?: DirectoryCardEvidence;
}

const CARD_SELECTOR = '.member-card, .directory-member, [data-member-id], article[class*="member_category-"], .type-member[class*="member_category-"]';
const NAME_SELECTOR = '[itemprop="name"], .member-name, .member-title, .entry-title';
const CATEGORY_TITLES = /^(?:(?:all|our) )?(?:distributors?|manufacturers?|suppliers?|service providers?|member categories|membership categories|categories|products? (?:and|&) services|directory|members)$/iu;
const WEBSITE_LABEL = /^(?:visit (?:(?:the|our) )?(?:website|site)|(?:company |official )?web ?site)$/iu;
const OUTBOUND_PATH = /(?:^|\/)(?:redirect|out|go|url|exit|click|track|outbound|leave|away|jump)(?:[/.]|$)/iu;
const OUTBOUND_PARAMETER = /^(?:url|target|redirect|redirect_uri|destination|next|to|u|link|href|goto)$/iu;
const SHORT_LINK_DOMAINS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'lnkd.in', 'ow.ly', 'buff.ly', 'linktr.ee', 't.ly', 'rb.gy', 'rebrand.ly']);
const CARD_OWNER_BLOCK = 'article, li, section, .card, .member-card, [data-member-id]';
const EXCLUDED_REGION = 'nav, footer, [role="navigation"], [role="menubar"], .sponsors, .sponsor, .social-links';
const MAX_CARDS = 100;

export function directoryNameKey(name: string): string {
  return (cleanDirectoryCompanyName(name) ?? '').normalize('NFKC').toLowerCase();
}

function categoryFor(node: Element): Category | undefined {
  const tokens = (node.getAttribute('class') ?? '').split(/\s+/u);
  const explicit = node.getAttribute('data-category')?.trim().toLowerCase();
  const tag = explicit ?? tokens.find(token => token.startsWith('member_category-'))?.slice('member_category-'.length);
  if (tag === 'distributor' || tag === 'manufacturer' || tag === 'member') return tag;
  if (tag === 'service' || tag === 'service-provider') return 'service';
  return undefined;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Runs only during inspection of an admitted response, before any text compression. */
export function inspectDirectoryListing(
  document: Document, pageUrl: string, hintFor: HintFor,
): DirectoryListingEvidence {
  const page = new URL(pageUrl);
  const sourceDomain = normalizeDomain(pageUrl) ?? '';
  const pageDigest = digest(document.documentElement?.outerHTML ?? document.toString());
  const candidates = [...document.querySelectorAll(CARD_SELECTOR)].filter(node =>
    !node.matches('main, body, ul, ol, [role="list"]') &&
    !node.closest(EXCLUDED_REGION) && !node.querySelector(CARD_SELECTOR));
  const cards: DirectoryCardEvidence[] = [];
  for (const [position, node] of candidates.slice(0, MAX_CARDS).entries()) {
    const headings = [NAME_SELECTOR, 'h2', 'h3', 'h4'].map(selector => [...node.querySelectorAll(selector)])
      .find(matches => matches.length > 0) ?? [];
    const names = [...new Set(headings.map(heading => cleanDirectoryCompanyName(heading.textContent ?? ''))
      .filter((name): name is string => Boolean(name)))];
    if (names.length !== 1) continue;
    const name = names[0]!;
    if (CATEGORY_TITLES.test(name) || isDirectoryNoiseEntry({ name, sourceDirectoryDomain: sourceDomain })) continue;
    const countryField = node.getAttribute('data-country')?.trim() ??
      node.querySelector('.member-country, [itemprop="addressCountry"]')?.textContent?.trim();
    const country = resolveDirectoryCompanyCountry({ location: countryField, pageUrl, sourceDirectoryDomain: sourceDomain }) ??
      (sourceDomain === 'bcas.org.uk' ? 'GB' : undefined);
    const links = new Map<string, { url: string; basis: 'label' | 'company_name' }>();
    for (const anchor of node.querySelectorAll('a[href]')) {
      if (anchor.closest(EXCLUDED_REGION) || !/^(?:https?:)?\/\//iu.test(anchor.getAttribute('href')?.trim() ?? '')) continue;
      const block = anchor.closest(CARD_OWNER_BLOCK);
      if (block && block !== node && node.contains(block) && !headings.some(heading => block.contains(heading)) &&
          block.querySelector(`${NAME_SELECTOR}, h2, h3, strong, b`)) continue;
      const hint = hintFor(anchor);
      const url = hint ? URL.parse(hint.targetUrl) : null;
      if (!url || OUTBOUND_PATH.test(url.pathname) ||
          [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
      const domain = normalizeDirectoryWebsiteDomain(url.href, sourceDomain);
      if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      const label = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const basis = WEBSITE_LABEL.test(label) || normalizeDirectoryWebsiteDomain(label, sourceDomain) === domain
        ? 'label' : directoryNameKey(label) === directoryNameKey(name) ? 'company_name' : undefined;
      if (!basis) continue;
      const prior = links.get(domain);
      if (!prior || (prior.basis === 'company_name' && basis === 'label')) {
        links.set(domain, { url: url.origin, basis });
      }
    }
    const website = links.size === 1 ? links.values().next().value : undefined;
    cards.push({
      key: digest(`${pageDigest}:${position}`),
      name,
      country,
      category: categoryFor(node),
      ...(website ? { websiteUrl: website.url } : {}),
      websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none'),
    });
  }
  const next = document.querySelector('a[rel~="next"][href]');
  const candidate = next ? URL.parse(hintFor(next)?.targetUrl ?? '') : null;
  return {
    version: DIRECTORY_LISTING_SCHEMA,
    pageDigest,
    cards,
    complete: candidates.length === cards.length && cards.length >= 2 &&
      new Set(cards.map(card => directoryNameKey(card.name))).size === cards.length &&
      cards.every(card => card.category === 'distributor' || card.category === 'manufacturer' ||
        card.category === 'service' ||
        /\b(?:ltd|limited|llc|plc|inc|corp|gmbh|bv|group|systems|industrial|engineering|equipment|supply)\b/iu.test(card.name)),
    ...(candidate?.origin === page.origin && candidate.href !== page.href ? { nextUrl: candidate.href } : {}),
  };
}

export function bindDirectoryCard(
  listing: DirectoryListingEvidence | undefined, name: string,
): DirectoryCardEvidence | undefined {
  const key = directoryNameKey(name);
  if (!key) return undefined;
  const matches = listing?.cards.filter(card => directoryNameKey(card.name) === key);
  return matches?.length === 1 ? matches[0] : undefined;
}

export interface DirectoryListingProjection {
  schema: typeof DIRECTORY_LISTING_SCHEMA;
  producer: typeof DIRECTORY_LISTING_PRODUCER;
  method: 'deterministic' | 'model';
  pageDigest: string;
  cards: { key: string; digest: string; nameDigest: string; websiteDigest: string }[];
}

export function directorySourcePageDigest(stableUrl: string): string {
  return digest(stableUrl);
}

export function projectDirectoryListing(
  listing: DirectoryListingEvidence, method: 'deterministic' | 'model',
): DirectoryListingProjection {
  return {
    schema: DIRECTORY_LISTING_SCHEMA,
    producer: DIRECTORY_LISTING_PRODUCER,
    method,
    pageDigest: listing.pageDigest,
    cards: listing.cards.map(({ key, name, websiteUrl, websiteBinding, country, category }) => ({
      key,
      digest: digest(JSON.stringify([key, name, websiteUrl, websiteBinding, country, category])),
      nameDigest: digest(JSON.stringify([key, name])),
      websiteDigest: digest(JSON.stringify([key, websiteUrl, websiteBinding])),
    })),
  };
}
