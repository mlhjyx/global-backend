import { MAX_COMPANIES_HOUSE_REGISTRY_PHRASES } from '../../execution-limits/execution-envelope';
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

const INDUSTRIAL_EQUIPMENT = /\b(?:industrial (?:machinery|equipment|automation)|electrical equipment|air compressors?|rotary screw compressors?|variable (?:speed|frequency) drives?|(?:ac|inverter) drives?)\b|工业设备|工业电气|工业自动化|工业机械|空压机|变频器/iu;

// Companies House condensed UK SIC. Broad specialised and installation codes
// (e.g. 43290 / 43999) can describe relevant equipment businesses.
const UNRELATED_SIC = new Map([
  ['41202', 'residential_building'],
  ['42110', 'transport_construction'], ['42120', 'transport_construction'], ['42130', 'transport_construction'],
  ['81300', 'landscaping'],
]);

export function registrySicFilterApplies(query: RegistryQuery): boolean {
  const { filters } = query;
  const scenario = readBuyerProcurementScenario(filters);
  const role = tradeRoleFor(query);
  const distributor = scenario ? scenario === 'distribution'
    : role ? role === 'distributor' : filters.buyer_segment === 'product_channel';
  return distributor && [
    ...productCategorySearchTerms(query),
    ...productTerms(filters.confirmed_products),
    ...productTerms(filters.product),
    ...productTerms(filters.industry),
    ...productTerms(filters.sub_industry),
  ].some((term) => INDUSTRIAL_EQUIPMENT.test(term));
}

export function hasUnrelatedRegistrySic(sicCodes: readonly string[] | undefined): boolean {
  if (!sicCodes?.length) return false;
  const classification = UNRELATED_SIC.get(sicCodes[0]!);
  return classification !== undefined && sicCodes.every((code) => UNRELATED_SIC.get(code) === classification);
}
