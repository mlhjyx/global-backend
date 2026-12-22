import { isISO8601 } from 'class-validator';
import { createHash } from 'node:crypto';
import { isContactFreeText, isStableSafeHttpsUrl } from '../discovery/raw-source-provider-normalizer';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';

export interface SalesHomepage {
  url: string;
  text: string;
  fetchedAt: string;
}

export interface WebsiteSalesEvidence {
  url: string;
  quote: string;
  products?: string[];
  pageHash: string;
  observedAt: string;
}

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const SALES = /\b(?:distributors?|distribution|dealers?|stockists?|resellers?|suppliers?|resale|resell|sell|suppl(?:y|ies)|for sale)\b|授权经销|整机销售/iu;
// Only keep a whole commercial statement. Unknown proper names, addresses and personal
// biographies never become global evidence. Corporate brands/products are supplied by
// the public objective extractor, independently of the buyer's ICP.
const BUSINESS_WORDS = new Set(('a an the of for by to from with and or as in at on our their its we us are is be were have has been ' +
  'not no longer only also both which that all across including range full new used leading premium official registered ' +
  'authorised authorized independent exclusive approved certified appointed platinum specialist local national worldwide ' +
  'distributors distributor dealer dealers distribution stockist stockists reseller resellers suppliers supplier supply supplies ' +
  'supplying sell sells sales for sale products product market two the way in reliable we re servicing repairs brand brands manufacturers manufacturer equipment industrial machinery ' +
  'systems system units services sales installation ' +
  'and maintenance repair parts accessories genuine available offer offers proud to act ' +
  'quality high low control also offer machines solutions ltd limited').split(' '));

const BUSINESS_PATH = new Set(('home index en gb uk us about company products product services service brand brands sale sales installations ' +
  'installation and our industrial equipment machines dealer dealers distributor distributors ' +
  'suppliers supplier catalogue catalog shop solutions business distribution authorised authorized partnerships partners ' +
  'systems news articles html htm php').split(' '));

export function salesEvidenceUrl(
  value: unknown,
  domain: string,
  vocabulary: readonly string[] = [],
  verifiedOrigins?: readonly string[],
): value is string {
  if (!isStableSafeHttpsUrl(value) || !isCompanyWebsitePageUrl(value, domain, verifiedOrigins)) return false;
  const path = new URL(value).pathname;
  // Links can themselves contain personal names. Only retain company/business paths.
  const terms = new Set(vocabulary.flatMap(term => term.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
  return !path.includes('%') && (path.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .every(token => BUSINESS_PATH.has(token) || terms.has(token));
}

export function salesPageHash(text: string): string {
  return createHash('sha256').update(text.normalize('NFKC').replace(/\s+/gu, ' ').trim()).digest('hex');
}

function businessStatement(text: string, vocabulary: readonly string[], productTags: readonly string[]): boolean {
  if (text.length < 12 || text.length > 260 || !SALES.test(text) || !isContactFreeText(text) ||
    /[^\p{L}\p{N} &,.()/'’-]/u.test(text)) return false;
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  // A single brand (or an explicit list of single brands) immediately qualifying
  // equipment may be missing from the earlier objective profile. Never admit a
  // standalone personal name or an arbitrary multi-word phrase through this path.
  const singular = (word: string) => word.replace(/s$/u, '');
  const tagWords = productTags.map(tag => words(tag).map(singular));
  const productWords = new Set(tagWords.flat());
  const brandedProduct = /\b(?:[Ss]uppliers?|[Dd]istributors?|[Dd]ealers?) of ([A-Z][A-Za-z0-9]{1,24}(?: and [A-Z][A-Za-z0-9]{1,24})?) /gu;
  const brands = [...text.matchAll(brandedProduct)].flatMap(match => {
    const following = words(text.slice(match.index + match[0].length)).map(singular);
    const productFollows = tagWords.some(tag => tag.some((_, i) =>
      tag.slice(i).every((word, j) => following[j] === word)));
    return productFollows ? match[1]!.split(' and ') : [];
  });
  const allowed = new Set([...vocabulary, ...brands].flatMap(words));
  return words(text).every(word => BUSINESS_WORDS.has(word) || allowed.has(word) || productWords.has(singular(word)));
}

export function captureSalesEvidence(
  page: SalesHomepage,
  domain: string,
  vocabulary: readonly string[],
  productTags: readonly string[] = [],
  verifiedOrigins?: readonly string[],
): WebsiteSalesEvidence[] {
  if (!salesEvidenceUrl(page.url, domain, vocabulary, verifiedOrigins) || !Number.isFinite(Date.parse(page.fetchedAt))) return [];
  const pageHash = salesPageHash(page.text);
  return page.text.split(/(?<=[.!?])\s+|[\r\n]+/u).map(line => line.trim().replace(/[.!?]$/u, ''))
    .filter(line => businessStatement(line, vocabulary, productTags)).slice(0, 3)
    .map(quote => ({
      url: page.url, quote, observedAt: page.fetchedAt, pageHash,
      products: productTags.filter(tag => tag.length >= 3 && tag.length <= 80 && isContactFreeText(tag) &&
        quote.toLowerCase().includes(tag.toLowerCase())).slice(0, 4),
    }));
}

export function currentSalesObservation(value: unknown, now = Date.now()): value is string {
  // Provider timestamps can carry an explicit UTC offset. Reject zone-less dates and
  // calendar overflows, then compare instants rather than a particular serialization.
  if (typeof value !== 'string' || value.length > 40 || !isISO8601(value, { strict: true, strictSeparator: true }) ||
      !/T.*(?:Z|[+-]\d\d:?\d\d)$/u.test(value)) return false;
  const age = now - Date.parse(value);
  return age >= -5 * 60_000 && age < MAX_AGE_MS;
}

export function validSalesEvidence(
  items: unknown,
  domain: string,
  now: number,
  vocabulary: readonly string[],
  productTags: readonly string[],
  verifiedOrigins?: readonly string[],
): WebsiteSalesEvidence[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  return items.filter((item): item is WebsiteSalesEvidence => {
    if (!item || !salesEvidenceUrl(item.url, domain, vocabulary, verifiedOrigins) || typeof item.quote !== 'string' ||
      !businessStatement(item.quote, vocabulary, productTags) || typeof item.pageHash !== 'string' || !/^[0-9a-f]{64}$/u.test(item.pageHash) ||
      typeof item.observedAt !== 'string') return false;
    return currentSalesObservation(item.observedAt, now);
  }).sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)).filter(item => {
    const key = item.url + '\n' + item.quote;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 6).map(({url, quote, products, observedAt, pageHash}) => ({
    url, quote, observedAt: new Date(observedAt).toISOString(), pageHash,
    products: Array.isArray(products) ? products.filter(tag => typeof tag === 'string' && vocabulary.includes(tag) && quote.toLowerCase().includes(tag.toLowerCase()) && isContactFreeText(tag)).slice(0, 4) : [],
  }));
}

/** Authoritative projection for both persistence adapters, rebuilt from the public company row. */
export function salesProvenance(fact: import('./entity-graph-types').EntityGraphFact | null,
  page: SalesHomepage, now = Date.now()): import('./entity-graph-types').FieldProvenanceEntry | null {
  if (!fact || fact.healthStatus !== 'live' || Date.parse(fact.expiresAt) <= now) return null;
  const vocabulary = [...fact.productCategories, ...fact.partnerBrands, ...(fact.legalName ? [fact.legalName] : [])];
  const captured = captureSalesEvidence(page, fact.domain, vocabulary, fact.productCategories);
  const items = validSalesEvidence(captured, fact.domain, now, vocabulary, fact.productCategories);
  if (!items.length) return null;
  return { tier: 2, sourceKind: 'public_web_streaming', observedAt: items[0]!.observedAt, salesEvidence: items };
}
