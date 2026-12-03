import { MAX_COMPANIES_HOUSE_REGISTRY_PHRASES } from '../../execution-limits/execution-envelope';
import { canonicalNace, nacePrefixesForIsicCodes } from '../../registry/industry-map';
import { readBuyerProcurementScenario } from '../buyer-procurement-scenarios';
import { productCategorySearchTerms, productTerms } from '../product-intent';
import type { CompanyDiscoveryQuery } from '../provider-contract';
import { searchableTerms, searchLanguageFor, tradeRoleFor } from '../search-localization';

type RegistryQuery = Pick<CompanyDiscoveryQuery, 'keywords' | 'filters'>;

/** Legal-name searches use product phrases, with no stand-alone words or buyer-role suffixes. */
export function readRegistrySearchPhrases(query: RegistryQuery): string[] {
  const { filters } = query;
  const terms = searchableTerms([
    ...productCategorySearchTerms(query),
    ...productTerms(query.keywords),
    ...productTerms(filters.product),
    ...productTerms(filters.sub_industry),
    ...productTerms(filters.industry),
  ], searchLanguageFor(query));
  const phrases = new Map<string, string>();
  for (const term of terms) {
    const phrase = term.normalize('NFKC').replace(/\s+/gu, ' ').trim()
      .replace(/\s+(?:distributors?|distribution|wholesalers?|wholesale|stockists?|importers?|suppliers?|dealers?|resellers?)$/iu, '');
    const tokenized = phrase.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    if (phrase.length > 200 || tokenized.length < 2 || !/\p{L}/u.test(phrase)) continue;
    const key = tokenized.join(' ').replace(/([a-z]{3})s$/u, '$1');
    if (!phrases.has(key)) phrases.set(key, phrase);
    if (phrases.size === MAX_COMPANIES_HOUSE_REGISTRY_PHRASES) break;
  }
  return [...phrases.values()];
}

const SELLER_EXEMPT_NACE_DIVISIONS = new Set(['41', '42', '43', '81']);

function sellerInConstructionOrBuildingServices(industryCode: string | null | undefined): boolean {
  const code = industryCode?.trim().toUpperCase();
  if (!code) return false;
  if (code === 'F') return true;
  const prefixes = nacePrefixesForIsicCodes([code]);
  if (prefixes.length) return prefixes.some(prefix => SELLER_EXEMPT_NACE_DIVISIONS.has(prefix.slice(0, 2)));
  // ISIC and NACE share these divisions, including classes absent from the crosswalk.
  const division = canonicalNace(code.replace(/^(?:F(?=4[123])|N(?=81))/u, ''))?.slice(0, 2);
  return division !== undefined && SELLER_EXEMPT_NACE_DIVISIONS.has(division);
}

// Companies House condensed UK SIC. Broad specialised and installation codes
// (e.g. 43290 / 43999) can describe relevant equipment businesses.
const UNRELATED_SIC = new Map([
  ['41202', 'residential_building'],
  ['42110', 'transport_construction'], ['42120', 'transport_construction'], ['42130', 'transport_construction'],
  ['81300', 'landscaping'],
]);

export function registrySicFilterApplies(query: RegistryQuery, sellerIndustryCode?: string | null): boolean {
  const { filters } = query;
  const scenario = readBuyerProcurementScenario(filters);
  const role = tradeRoleFor(query);
  const distributor = scenario ? scenario === 'distribution'
    : role ? role === 'distributor' : filters.buyer_segment === 'product_channel';
  return distributor && !sellerInConstructionOrBuildingServices(sellerIndustryCode);
}

export function hasUnrelatedRegistrySic(sicCodes: readonly string[] | undefined): boolean {
  if (!sicCodes?.length) return false;
  const classification = UNRELATED_SIC.get(sicCodes[0]!);
  return classification !== undefined && sicCodes.every((code) => UNRELATED_SIC.get(code) === classification);
}
