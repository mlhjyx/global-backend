import { createHash } from 'node:crypto';
import { publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { directoryMemberNodes, outsideDirectoryContent } from './directory-member-groups';
import { directoryCardCountry } from './directory-card-country';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { isContactFreeText } from './raw-source-provider-normalizer';
import { normalizeDomain } from './identity';
import { cleanDirectoryCompanyName, isDirectoryNoiseEntry, normalizeDirectoryWebsiteDomain } from './directory-record-cleaner';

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
  countryBasis?: string;
  businessText?: string;
  websiteRejection?: 'website.malformed_protocol';
  websiteUrl?: string;
  /** Safe href for the card's Markdown. Durable evidence uses the origin above. */
  websiteHref?: string;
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

const TITLE = '[itemprop="name"],.member-name,.member-title,.entry-title,.card-title,h1,h2,h3,h4,h5,h6,strong,b';
const CATEGORY_TITLES = /^(?:(?:all|our) )?(?:distributors?|manufacturers?|suppliers?|service providers?|member categories|membership categories|categories|products? (?:and|&) services|directory|members|description|address|contact(?: details)?|website|ansprechpartner|über uns|about)$/iu;
const WEBSITE_LABEL = /^(?:visit (?:(?:the|our) )?(?:website|site)|(?:company |official )?web ?site)$/iu;
const OUTBOUND_PATH = /(?:^|\/)(?:redirect|out|go|url|exit|click|track|outbound|leave|away|jump)(?:[/.]|$)/iu;
const OUTBOUND_PARAMETER = /^(?:url|target|redirect|redirect_uri|destination|next|to|u|link|href|goto)$/iu;
const SHORT_LINK_DOMAINS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'lnkd.in', 'ow.ly', 'buff.ly', 'linktr.ee', 't.ly', 'rb.gy', 'rebrand.ly']);
// The existing ACK projection accepts 100 digests per receipt. Continue with
// another range on the same response; never discard the tail of the DOM.
export const DIRECTORY_CARD_SEGMENT_SIZE = 100;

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
  const directory = findAssociationDirectoryByDomain(sourceDomain);
  const overlay = directory && page.pathname.replace(/\/$/u, '') === new URL(directory.directoryUrl).pathname.replace(/\/$/u, '')
    ? directory.cardOverlay : undefined;
  function readCard(node: Element, members?: Set<Element>): Omit<DirectoryCardEvidence, 'key'> | undefined {
    const owned = (el: Element) => {
      if (outsideDirectoryContent(el)) return false;
      for (let ancestor: Element | null = el; ancestor && ancestor !== node; ancestor = ancestor.parentElement) {
        if (members?.has(ancestor) || ancestor.matches('article,[data-member-id],.member-card')) return false;
        if (node.localName === 'li' && ancestor.localName === 'li' &&
            (!el.matches('a[href]') || !WEBSITE_LABEL.test(el.textContent?.trim() ?? '') ||
              ancestor.querySelector(TITLE))) return false;
      }
      return true;
    };
    const id = node.getAttribute('data-member-id');
    const modal = overlay?.kind === 'mta_member_modal' && id && /^\d+$/u.test(id)
      ? node.querySelector(`[id="memberProfileModal${id}"]`) : undefined;
    const modalField = (label: string) => modal ? [...modal.querySelectorAll('h2,h3,h4')].find(el =>
      el.textContent?.trim().toLowerCase() === label)?.parentElement : undefined;
    const anchors = node.matches('a[href]') ? [node] : [...node.querySelectorAll('a[href]')].filter(owned);
    const labelOf = (el: Element) => (el.textContent?.trim() || el.getAttribute('aria-label') ||
      el.getAttribute('title') || el.querySelector('img[alt]')?.getAttribute('alt') ||
      el.querySelector('img[title]')?.getAttribute('title') || '').replace(/\s+/gu, ' ').trim();
    const validName = (text: string) => {
      const cleaned = cleanDirectoryCompanyName(text);
      return cleaned && !CATEGORY_TITLES.test(cleaned) && !WEBSITE_LABEL.test(cleaned) &&
        !/^(?:www\.|https?:|[\w.-]+\.[a-z]{2,}\/?$)/iu.test(cleaned) && isContactFreeText(cleaned) &&
        !isDirectoryNoiseEntry({ name: cleaned, sourceDirectoryDomain: sourceDomain }) ? cleaned : undefined;
    };
    const headings = [...node.querySelectorAll(TITLE)].filter(el => owned(el) && !el.closest('[role="dialog"],.modal'));
    // Prefer explicit card titles. Later headings often label the products or contact section.
    const titleSelector = '[itemprop="name"],.member-name,.member-title,.entry-title,.card-title,.card-header > strong';
    const explicitHeading = headings.find(el => el.matches(titleSelector));
    const heading = explicitHeading ?? headings[0];
    if (heading) {
      const peers = headings.filter(el => explicitHeading ? el.matches(titleSelector) : el.localName === heading.localName);
      const identities = new Set(peers.map(el => validName(labelOf(el))).filter(Boolean).map(n => directoryNameKey(n!)));
      if (identities.size > 1) return undefined;
    }
    if (node.localName === 'li' && node.querySelector('ul,ol') &&
        (!heading || heading.matches('strong,b')) &&
        !anchors.some(a => a.closest('li') === node)) return undefined;
    const name = heading ? validName(labelOf(heading)) :
      validName(node.getAttribute('data-name') ?? '') ??
      anchors.map(labelOf).map(validName).find(Boolean) ??
      [...node.querySelectorAll('img[alt]')].filter(owned).map(img => validName(img.getAttribute('alt') ?? '')).find(Boolean) ??
      (node.localName === 'li' ? validName([...node.childNodes].filter(c => c.nodeType === 3).map(c => c.textContent).join(' ')) : undefined);
    if (!name || isDirectoryNoiseEntry({ name: name.replace(/^the\s+/iu, ''), sourceDirectoryDomain: sourceDomain })) return undefined;
    const links = new Map<string, { url: string; href: string; basis: 'label' | 'company_name' }>();
    let websiteRejection: DirectoryCardEvidence['websiteRejection'];
    const websiteBlock = modalField('website');
    if (websiteBlock && /\bhttps?(?:\/\/|:\/(?!\/)|:\/\/https?[:/])/iu.test(websiteBlock.textContent ?? '')) {
      websiteRejection = 'website.malformed_protocol';
    }
    for (const anchor of anchors) {
      if (id && overlay?.kind === 'mta_member_modal' && (!websiteBlock || !websiteBlock.contains(anchor))) continue;
      // A nested block naming another organisation owns its own link.
      const block = anchor.closest('li,section,article,.card');
      if (block && block !== node && node.contains(block) && !block.contains(heading ?? node) && block.querySelector(TITLE)) continue;
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if ((/^https?[:/]/iu.test(href) && !/^https?:\/\/[^/:]/iu.test(href)) ||
          /^https?:\/\/(?:https?[:/]|[^/]+\/https?:\/\/)/iu.test(href)) {
        websiteRejection = 'website.malformed_protocol';
        continue;
      }
      if (!/^(?:https?:)?\/\//iu.test(href)) continue;
      const hint = hintFor(anchor);
      const url = hint ? URL.parse(hint.targetUrl) : null;
      if (!url || OUTBOUND_PATH.test(url.pathname) || [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
      const domain = normalizeDirectoryWebsiteDomain(url.href, sourceDomain);
      if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      const label = labelOf(anchor);
      const basis = WEBSITE_LABEL.test(label) || normalizeDirectoryWebsiteDomain(label, sourceDomain) === domain
        ? 'label' : directoryNameKey(label) === directoryNameKey(name) ? 'company_name' : undefined;
      const hrefForModel = publicEvidenceSourceUrl(url.href);
      if (basis && hrefForModel) links.set(domain, { url: url.origin, href: hrefForModel, basis });
    }
    const website = links.size === 1 ? links.values().next().value : undefined;
    const place = directoryCardCountry(node, pageUrl, owned, modalField('address') ?? undefined);
    const businessText = [...node.querySelectorAll('[itemprop="industry"],.member-products,.member-services,[data-member-products]')]
      .filter(owned).map(el => el.textContent?.replace(/\s+/gu, ' ').trim()).filter(isContactFreeText)
      .filter(value => value.length <= 240 && !/[<>@]/u.test(value)).slice(0, 3).join(' ');
    return { name, ...(businessText ? { businessText } : {}), country: place?.country, countryBasis: place?.basis, category: categoryFor(node),
      ...(website ? { websiteUrl: website.url, websiteHref: website.href } : {}), ...(websiteRejection ? { websiteRejection } : {}),
      websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none') };
  }
  const evaluated = new Map<Element, ReturnType<typeof readCard>>();
  const cardFor = (n: Element) => {
    if (!evaluated.has(n)) evaluated.set(n, readCard(n));
    return evaluated.get(n);
  };
  const candidates = directoryMemberNodes(document, node => {
    const card = cardFor(node);
    return { named: !!card, linked: !!card?.websiteUrl, ambiguous: card?.websiteBinding === 'ambiguous' };
  }, overlay?.kind === 'bcas_member_category'
    ? 'article[class*="member_category-"],.type-member[class*="member_category-"]' : undefined);
  const members = new Set(candidates);
  const identified = new Set<Element>();
  const cards = candidates.flatMap((n, position) => {
    const card = readCard(n, members);
    if (card) identified.add(n);
    return card ? [{ ...card, key: digest(`${pageDigest}:${position}`) }] : [];
  });
  const next = document.querySelector('a[rel~="next"][href]');
  const candidate = next ? URL.parse(hintFor(next)?.targetUrl ?? '') : null;
  return {
    version: DIRECTORY_LISTING_SCHEMA,
    pageDigest,
    cards,
    complete: cards.length >= 2 && candidates.every(node => {
      if (identified.has(node)) return true;
      const heading = node.querySelector('.card-title,h1,h2,h3,h4,h5,h6');
      if (heading && isDirectoryNoiseEntry({ name: (heading.textContent ?? '').replace(/^the\s+/iu, ''), sourceDirectoryDomain: sourceDomain })) return true;
      return node.localName === 'li' && !!node.querySelector('ul,ol') &&
        ![...node.querySelectorAll('a[href]')].some(a => a.closest('li') === node);
    }),
    ...(candidate?.origin === page.origin && candidate.href !== page.href ? { nextUrl: candidate.href } : {}),
  };
}

/** Public company fields only. Each line belongs to the immediately preceding card. */
export function directoryCardMarkdown(cards: readonly DirectoryCardEvidence[]) {
  return cards.map(card => [
    `## ${card.name}`, card.country, card.category, card.businessText,
    card.websiteUrl ? `[Website](${card.websiteHref ?? card.websiteUrl})` : undefined,
  ].filter(Boolean).join('\n')).join('\n\n');
}

export function *directoryCardSegments(listing: DirectoryListingEvidence, remaining: () => number) {
  let cards: DirectoryCardEvidence[] = [];
  const names = new Set<string>();
  let modelChars = 0;
  for (const card of listing.cards) {
    const name = directoryNameKey(card.name);
    const chars = listing.complete ? 0 : directoryCardMarkdown([card]).length + 2;
    if (cards.length && (cards.length >= Math.min(DIRECTORY_CARD_SEGMENT_SIZE, remaining()) ||
        (!listing.complete && (names.has(name) || modelChars + chars > 24_000)))) {
      yield { ...listing, cards };
      cards = [];
      names.clear();
      modelChars = 0;
    }
    modelChars += chars;
    cards.push(card);
    names.add(name);
  }
  if (cards.length) yield { ...listing, cards };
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
