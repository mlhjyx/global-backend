import {
  MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE,
  SEARCH_PRODUCT_CATEGORY_TERM_MAX_LENGTH,
} from '../ai-tasks/query-plan-search-categories.schema';
import { normalizeDomain } from '../discovery/identity';
import { hasProductTerm, hasSolarProduct, productTerms, type ProductIntent } from '../discovery/product-intent';
import { isContactFreeText } from '../discovery/raw-source-provider-normalizer';
import { searchableTerms, tradeRoleTerms, type SearchLanguage } from '../discovery/search-localization';

const CATEGORY_NAME = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ’'-]*$/u;
const GENERIC_CATEGORY = /^(?:industrial |commercial )?(?:equipment|products?|components?|parts|machinery|materials)$|^(?:设备|工业设备|产品|零件|配件|机械|材料)$/iu;
const MODEL_CODE = /^[A-Z]{1,6}[ -]?\d{2,}[A-Z0-9-]*$/u;
const CHANNEL_ROLE = /\b(?:distributors?|wholesalers?|dealers?|importers?|resellers?|stockists?|suppliers?|manufacturers?)\b/iu;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalized(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function validCategory(term: string, language: SearchLanguage, excluded: readonly string[]): boolean {
  return term.length >= 2 && term.length <= SEARCH_PRODUCT_CATEGORY_TERM_MAX_LENGTH &&
    term.split(' ').length <= 6 && CATEGORY_NAME.test(term) && /\p{L}/u.test(term) &&
    !GENERIC_CATEGORY.test(term) && !term.split(/[ -]+/u).some(word => MODEL_CODE.test(word)) &&
    isContactFreeText(term) && !CHANNEL_ROLE.test(term) &&
    !hasProductTerm(term, [...excluded, ...tradeRoleTerms('distributor', language), ...tradeRoleTerms('manufacturer', language)]) &&
    searchableTerms([term], language).length === 1;
}

/** Bind a proposed category to an actual selected product before using it in a frozen query. */
export function validatePlanSearchCategories(
  raw: unknown,
  intent: ProductIntent,
  languages: readonly SearchLanguage[],
  attributes: unknown,
): ReadonlyMap<SearchLanguage, readonly string[]> {
  const selected = new Map(intent.confirmed_products.map(product => [normalized(product), product]));
  const attrs = record(attributes);
  const seller = record(attrs.seller_profile);
  const host = normalizeDomain(typeof seller.website === 'string' ? seller.website : null);
  const hostLabel = host?.split('.')[0];
  const excluded = productTerms([
    seller.company_name, hostLabel && hostLabel.length >= 4 ? hostLabel : undefined,
    ...productTerms(seller.brand), ...productTerms(attrs.brand), ...productTerms(attrs.brands), ...intent.adjacent_applications,
  ]);
  const results = new Map<SearchLanguage, readonly string[]>();
  const solar = hasSolarProduct(intent.confirmed_products);
  if (!Array.isArray(raw) || selected.size === 0) return results;

  for (const language of languages) {
    const group = raw.find(entry => record(entry).language === language);
    const terms = record(group).terms;
    if (!Array.isArray(terms) || terms.length > MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE) continue;
    const accepted: string[] = [];
    for (const entry of terms) {
      const { term, confirmedProduct: basis, reason } = record(entry);
      if (typeof term !== 'string' || typeof basis !== 'string') continue;
      const category = term.normalize('NFKC').trim().replace(/\s+/gu, ' ');
      const product = selected.get(normalized(basis));
      if (!product || !validCategory(category, language, excluded) || (!solar && hasSolarProduct([category]))) continue;
      // A translation or non-literal category needs an explicit relationship to the actual offering.
      const rationale = isContactFreeText(reason) && reason.length <= 250 ? normalized(reason) : '';
      const productName = normalized(product);
      const categoryName = normalized(category);
      const justified = rationale.includes(productName) && rationale.includes(categoryName) &&
        rationale.replace(productName, '').replace(categoryName, '').trim().length >= 10;
      if (hasProductTerm(product, [category]) || justified) accepted.push(category);
    }
    if (accepted.length) results.set(language, productTerms(accepted));
  }
  return results;
}
