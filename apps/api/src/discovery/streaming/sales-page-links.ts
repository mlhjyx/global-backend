import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText, isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { companyWebsiteSource } from '../website-profile/company-overview';
import { readWebsiteIdentity } from './qualification-evidence';

export interface SalesPageLink {
  url: string;
  label: string;
}

export function isBuyerTermsPage(url: string): boolean {
  return /\/(?:terms(?:[-_](?:and[-_]conditions|of[-_](?:use|sale|business|service)))?|site[-_]usage|(?:membership|user)[-_]agreement)(?:\.html?)?\/?$/iu
    .test(new URL(url).pathname);
}

export function readSalesPageLinks(html: string, base: string, includeCompanyPages = false): SalesPageLink[] {
  const observed = new Map<string, SalesPageLink>();
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/giu, '');
  for (const link of markup.matchAll(/<a\b[^>]*\shref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu)) {
    const url = URL.parse(decodeHtmlEntities(link[1]!), base);
    if (!url) continue;
    url.hash = '';
    if (!isStableSafeHttpsUrl(url.href) || observed.has(url.href)) continue;
    const label = decodeHtmlEntities(link[2]!.replace(/<[^>]*>/gu, ' ')).replace(/\s+/gu, ' ').trim().slice(0, 160);
    const candidate = { url: url.href, label };
    const companyPage = includeCompanyPages && (isBuyerTermsPage(url.href) ||
      /(?:^|[-_/])[a-z]{2,3}\/?$/iu.test(url.pathname) || /(?:^|\/)(?:about(?:-us)?|(?:the-)?company(?:-profile)?|unternehmen|locations|standorte|purchasing|procurement|einkauf|(?:(?:worldwide|global)[-_])?contacts?(?:-us)?|kontakt|impressum|legal(?:-notice)?)(?:[./_-]|$)/iu.test(url.pathname));
    if (!isContactFreeText(label) || (!companyPage && !isShopLink(candidate) && !STORE_PAGE.test(url.pathname))) continue;
    observed.set(url.href, candidate);
    if (observed.size >= 500) break;
  }
  return [...observed.values()];
}

const STORE_LINK = /\b(?:stores?|shops?|parts|spares|consumables|accessor(?:y|ies))\b/iu;
const STORE_PAGE = /\/(?:c|p|product(?:s|-detail|-category)?|shop|collections?|catalog(?:ue)?s?)\/[^/]/iu;

export function isShopLink(link: SalesPageLink): boolean {
  const page = new URL(link.url);
  return STORE_LINK.test(link.label) || STORE_LINK.test(page.pathname) ||
    /(?:shop|store|parts)(?:\.|-)/iu.test(page.hostname);
}

export function salesCatalogPriority(link: SalesPageLink): number {
  const path = new URL(link.url).pathname;
  if (/\/(?:c|categories?|collections?)\/[^/]+\/?$/iu.test(path) &&
      /\b(?:accessor(?:y|ies)|consumables)\b/iu.test(link.label + ' ' + path)) return 2;
  return /\/(?:shop|store|catalog(?:ue)?)\/?$/iu.test(path) ? 1 : 0;
}

export function productCatalogNouns(terms: readonly string[]): string[] {
  return [...new Set(terms.flatMap(term => {
    const noun = term.split(/\s+for\s+/iu)[0]?.match(/[a-z]{4,}$/iu)?.[0]?.replace(/s$/iu, '');
    return noun ? [noun] : [];
  }))];
}

export function productPageScore(link: SalesPageLink, terms: readonly string[], catalog = false): number {
  const page = new URL(link.url);
  const path = decodeURIComponent(page.pathname).replace(/[-_/]/gu, ' ');
  const text = link.label + ' ' + path;
  const detail = STORE_PAGE.test(page.pathname);
  if (hasProductTerm(text, terms)) return detail ? 3 : 1;
  // A category can omit the product qualifier (e.g. "Chillers"). This
  // ranks navigation only. The fetched text must substantiate the exact product.
  return catalog && detail && hasProductTerm(text, productCatalogNouns(terms)) ? 2 : 0;
}

export function sameCompanyShop(
  legalText: string, buyer: { name: string; registrationNumber?: string | null },
): boolean {
  const numbers = readWebsiteIdentity(legalText).registrationNumbers;
  if (numbers.length > 1) return false;
  if (buyer.registrationNumber && numbers.length) return numbers[0] === buyer.registrationNumber;
  const fullName = buyer.name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!/\b(?:ltd|limited|plc|llp|llc|inc|gmbh)$/u.test(fullName)) return false;
  const legalName = fullName.replace(/\blimited$/u, 'ltd');
  const text = legalText.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\blimited\b/gu, 'ltd');
  for (const declaration of text.matchAll(/\b(?:is (?:a|the) trading (?:name|style) of|is owned and operated by)\s+/gu)) {
    if ((text.slice(declaration.index! + declaration[0].length) + ' ').startsWith(legalName + ' ')) return true;
  }
  return false;
}

export function firstPartySalesLink(link: SalesPageLink, domain: string): boolean {
  return Boolean(companyWebsiteSource(link.url, domain));
}
