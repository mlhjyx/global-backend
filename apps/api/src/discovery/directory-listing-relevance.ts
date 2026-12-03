import { ASSOCIATION_DIRECTORY_CATALOG } from './association-directory-catalog';
import { buyerSegment, type BuyerSegment } from './buyer-segments';
import { normalizeDomain } from './identity';
import { hasProductTerm, productSearchAnchors, productTerms, readProductIntent } from './product-intent';
import type { CompanyDiscoveryQuery } from './provider-contract';
import { tradeRoleFor } from './search-localization';
import { TRADE_FAIR_CATALOG } from './trade-fair-catalog';

const CHANNEL = /\b(?:distributors?|suppliers?|stockists?|wholesalers?|resellers?|dealers?|importers?|großhändler|distributeurs?|distribuidores?)\b|分销|经销|代理商|供应商|批发/iu;
const OEM = /\b(?:oems?|integrators?|manufacturers?|producers?|fabricators?|hersteller|fabricants?|fabricantes?)\b|整机厂|制造商|集成商/iu;
const END_USER = /\b(?:users?|operators?|buyers?|procurement|utilities|plants?|factories)\b|终端|采购|工厂|运营商/iu;

const CATALOG_BY_DOMAIN = new Map(ASSOCIATION_DIRECTORY_CATALOG.map(entry => [entry.domain, entry]));
const FAIR_BY_LISTING_URL = new Map(TRADE_FAIR_CATALOG.map(entry => [entry.exhibitorUrl, entry]));

function roleAllows(text: string, segment: BuyerSegment | undefined, applicationOnly: boolean): boolean {
  const channel = CHANNEL.test(text);
  const oem = OEM.test(text);
  const endUser = END_USER.test(text);
  switch (segment) {
    case 'product_channel': return channel || !(oem || endUser);
    case 'application_channel': return channel;
    case 'oem_integrator': return oem || (!applicationOnly && !(channel || endUser));
    case 'end_user': return endUser || (!applicationOnly && !(channel || oem));
    default: return true;
  }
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
  return (url: string, title: string): boolean => {
    const host = normalizeDomain(url);
    if (!host) return false;
    const association = CATALOG_BY_DOMAIN.get(host);
    const fair = FAIR_BY_LISTING_URL.get(url);
    const tags = association?.industryTags ?? fair?.topics ?? [];

    let path: string;
    try { path = decodeURIComponent(new URL(url).pathname); } catch { return false; }
    // Reviewed catalog categories carry more weight than an ambiguous search title.
    const text = association || fair
      ? [association?.name ?? fair?.name, fair?.industry, ...tags].join(' ; ')
      : [title, host, path].join(' ; ');
    const specificCatalogTags = tags.filter(tag => /\s|[\p{Script=Han}]/u.test(tag));
    // A curated category can be shorter than the seller's full specification,
    // e.g. rotary screw compressor within oil-injected rotary screw compressors.
    if (hasProductTerm(text, matchTerms) ||
        matchTerms.some(term => hasProductTerm(term.replace(/\sfor\s+.+$/iu, ''), specificCatalogTags))) {
      return roleAllows(text, segment, false);
    }
    return useApplication && hasProductTerm(text, intent.adjacent_applications) && roleAllows(text, segment, true);
  };
}
