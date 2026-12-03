import { ASSOCIATION_DIRECTORY_CATALOG } from './association-directory-catalog';
import { buyerSegment, type BuyerSegment } from './buyer-segments';
import { normalizeDomain } from './identity';
import { hasProductTerm, productSearchAnchors, productTerms, readProductIntent } from './product-intent';
import type { CompanyDiscoveryQuery } from './provider-contract';
import {
  isForeignCountryDomain,
  targetCountryCodes,
  targetCountryMentionTerms,
  targetCountryTlds,
  tradeRoleFor,
} from './search-localization';
import { TRADE_FAIR_CATALOG } from './trade-fair-catalog';

const CHANNEL = /\b(?:distributors?|suppliers?|stockists?|wholesalers?|resellers?|dealers?|importers?|großhändler|distributeurs?|distribuidores?)\b|分销|经销|代理商|供应商|批发/iu;
const RESALE_CHANNEL = /\b(?:distributors?|stockists?|wholesalers?|resellers?|dealers?|importers?|großhändler|distributeurs?|distribuidores?)\b|分销|经销|代理商|批发/iu;
const BUYERS_GUIDE = /\bbuyers?(?:'s|’s)?\s+guide\b|采购指南/iu;
const OEM = /\b(?:oems?|integrators?|manufacturers?|producers?|fabricators?|hersteller|fabricants?|fabricantes?)\b|整机厂|制造商|集成商/iu;
const END_USER = /\b(?:users?|operators?|buyers?|procurement|utilities|plants?|factories)\b|终端|采购|工厂|运营商/iu;

const CATALOG_BY_DOMAIN = new Map(ASSOCIATION_DIRECTORY_CATALOG.map(entry => [entry.domain, entry]));
const FAIR_BY_LISTING_URL = new Map(TRADE_FAIR_CATALOG.map(entry => [entry.exhibitorUrl, entry]));

function roleAllows(
  text: string,
  segment: BuyerSegment | undefined,
  applicationOnly: boolean,
  curated: boolean,
): boolean {
  const channel = CHANNEL.test(text);
  const resaleChannel = RESALE_CHANNEL.test(text);
  const buyersGuide = BUYERS_GUIDE.test(text);
  const oem = OEM.test(text);
  const endUser = END_USER.test(text);
  switch (segment) {
    case 'product_channel':
      if (!curated) {
        // Uncurated search-discovered directories need explicit channel wording; generic
        // buyer's guides (e.g. trade-magazine product guides) list global OEMs unless they
        // explicitly target distributors/wholesalers/dealers.
        if (buyersGuide && !resaleChannel) return false;
        return channel && (!oem || resaleChannel);
      }
      return channel || !(oem || endUser);
    case 'application_channel':
      if (!curated && buyersGuide && !resaleChannel) return false;
      return channel;
    case 'oem_integrator': return oem || (!applicationOnly && !(channel || endUser));
    case 'end_user': return endUser || (!applicationOnly && !(channel || oem));
    default: return true;
  }
}

function uncuratedMarketAllows(
  host: string,
  text: string,
  targetCodes: readonly string[],
  targetTlds: ReadonlySet<string>,
  countryMentions: readonly string[],
): boolean {
  if (targetTlds.size === 0) return true;
  if (isForeignCountryDomain(host, targetTlds)) return false;
  const tld = host.toLowerCase().split('.').pop() ?? '';
  if (targetTlds.has(tld)) return true;
  // US targets routinely use generic .com/.org/.net domains without explicit country text.
  if (targetCodes.includes('us')) return true;
  // Non-US targets on generic TLDs (.com/.org/.net) must explicitly signal the target market
  // in their title, host, or path so global/US trade-magazine directories are not crawled.
  return countryMentions.length > 0 && hasProductTerm(text, countryMentions);
}

export function directoryListingRelevance(query: CompanyDiscoveryQuery) {
  const filters = query.filters ?? {};
  const intent = readProductIntent(filters);
  const anchors = productSearchAnchors(query);
  const industries = productTerms([...productTerms(filters.industry), ...productTerms(filters.sub_industry)]);
  const legacyRole = tradeRoleFor(query);
  const segment = buyerSegment(filters.buyer_segment)
    ?? (legacyRole === 'manufacturer' ? 'oem_integrator'
      : legacyRole === 'distributor' || query.keywords?.some(term => CHANNEL.test(term)) ? 'product_channel' : undefined);
  const useApplication = segment === 'oem_integrator' || segment === 'end_user';
  const matchTerms = anchors.length > 0 ? anchors : industries.length > 0 ? industries : productTerms(query.keywords);
  const targetCodes = targetCountryCodes(query);
  const targetTlds = targetCountryTlds(query);
  const countryMentions = targetCountryMentionTerms(query);
  return (url: string, title: string): boolean => {
    const host = normalizeDomain(url);
    if (!host) return false;
    const association = CATALOG_BY_DOMAIN.get(host);
    const fair = FAIR_BY_LISTING_URL.get(url);
    const curated = Boolean(association || fair);
    const tags = association?.industryTags ?? fair?.topics ?? [];

    let path: string;
    try { path = decodeURIComponent(new URL(url).pathname); } catch { return false; }
    // Reviewed catalog categories carry more weight than an ambiguous search title.
    const text = curated
      ? [association?.name ?? fair?.name, fair?.industry, ...tags].join(' ; ')
      : [title, host, path].join(' ; ');
    if (!curated && !uncuratedMarketAllows(host, text, targetCodes, targetTlds, countryMentions)) {
      return false;
    }
    const specificCatalogTags = tags.filter(tag => /\s|[\p{Script=Han}]/u.test(tag));
    // A curated category can be shorter than the seller's full specification,
    // e.g. rotary screw compressor within oil-injected rotary screw compressors.
    if (hasProductTerm(text, matchTerms) ||
        matchTerms.some(term => hasProductTerm(term.replace(/\sfor\s+.+$/iu, ''), specificCatalogTags))) {
      return roleAllows(text, segment, false, curated);
    }
    return useApplication && hasProductTerm(text, intent.adjacent_applications) && roleAllows(text, segment, true, curated);
  };
}
