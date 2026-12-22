import {
  MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE,
  SEARCH_PRODUCT_CATEGORY_TERM_MAX_LENGTH,
} from '../ai-tasks/query-plan-search-categories.schema';
import { normalizeDomain } from '../discovery/identity';
import { hasProductTerm, matchesSearchTarget, planProductReference, productTerms, sameProductPhrase, type ProductIntent } from '../discovery/product-intent';
import { isContactFreeText } from '../discovery/raw-source-provider-normalizer';
import type { PlanQueryShape } from '../discovery/icp-to-cpv';
import { searchLanguageFor, searchableTerms, tradeRoleTerms, type SearchLanguage } from '../discovery/search-localization';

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

export { planProductReference };

interface SearchBinding {
  term: string;
  confirmedProduct: string;
}
type SearchBindings = ReadonlyMap<SearchLanguage, readonly SearchBinding[]>;

/** Bind a proposed category to an actual selected product before using it in a frozen query. */
export function validatePlanSearchBindings(
  raw: unknown,
  intent: ProductIntent,
  languages: readonly SearchLanguage[],
  attributes: unknown,
): SearchBindings {
  const selected = new Map<string, string | null>();
  for (const product of intent.confirmed_products) {
    // Preserve legacy full-name citations. Never let a literal name or
    // another selection shadow a reference after normalization.
    for (const citation of [product, planProductReference(product)]) {
      const key = normalized(citation);
      selected.set(key, selected.has(key) && selected.get(key) !== product ? null : product);
    }
  }
  const attrs = record(attributes);
  const seller = record(attrs.seller_profile);
  const host = normalizeDomain(typeof seller.website === 'string' ? seller.website : null);
  const hostLabel = host?.split('.')[0];
  const excluded = productTerms([
    seller.company_name, hostLabel && hostLabel.length >= 4 ? hostLabel : undefined,
    ...productTerms(seller.brand), ...productTerms(attrs.brand), ...productTerms(attrs.brands), ...intent.adjacent_applications,
  ]);
  const results = new Map<SearchLanguage, SearchBinding[]>();
  if (!Array.isArray(raw) || selected.size === 0) return results;

  for (const language of languages) {
    const group = raw.find(entry => record(entry).language === language);
    const terms = record(group).terms;
    if (!Array.isArray(terms) || terms.length > MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE) continue;
    const accepted: SearchBinding[] = [];
    for (const entry of terms) {
      const { term, confirmedProduct: basis, reason } = record(entry);
      if (typeof term !== 'string' || typeof basis !== 'string') continue;
      const category = term.normalize('NFKC').trim().replace(/\s+/gu, ' ');
      const product = selected.get(normalized(basis));
      if (!product || !validCategory(category, language, excluded) ||
          !matchesSearchTarget(product, category, intent.requirementSearch)) continue;
      // A translation or non-literal category needs an explicit relationship to the actual offering.
      const productName = normalized(basis);
      const reference = planProductReference(product);
      if (productName !== normalized(product) && basis !== reference) continue;
      const safeReason = typeof reason === 'string' && reference !== product
        ? reason.replaceAll(reference, 'item') : reason;
      const rationale = typeof reason === 'string' && reason.length <= 250 && isContactFreeText(safeReason)
        ? normalized(reason) : '';
      const categoryName = normalized(category);
      // Explanations only support exploratory queries. Verbosity cannot override a product conflict.
      const explanation = rationale.replaceAll(productName, ' ').replaceAll(categoryName, ' ').trim();
      const justified = rationale.includes(productName) && rationale.includes(categoryName) &&
        /[\p{L}\p{M}]/u.test(explanation) && !/^[a-z]$/u.test(explanation);
      const requested = intent.requirementSearch?.some(pair =>
        pair.confirmedProduct === product && sameProductPhrase(pair.term, category));
      if (requested || hasProductTerm(product, [category]) || justified) accepted.push({ term: category, confirmedProduct: product });
    }
    if (accepted.length) results.set(language, accepted);
  }
  return results;
}

// Preserve the terms-only projection for callers that do not freeze a plan.
export function validatePlanSearchCategories(
  ...args: Parameters<typeof validatePlanSearchBindings>
): ReadonlyMap<SearchLanguage, readonly string[]> {
  return new Map([...validatePlanSearchBindings(...args)].map(([language, entries]) =>
    [language, productTerms(entries.map(({ term }) => term))]));
}

/** Only the planner's validated pairs can establish a product association.
 * A model-supplied filter is never the authority for this mapping. */
export function attachPlanSearchCategories(query: PlanQueryShape, bindings: SearchBindings): PlanQueryShape {
  const language = searchLanguageFor(query);
  const entries = bindings.get(language);
  const filters = { ...query.filters };
  delete filters.search_product_categories;
  delete filters.search_product_language;
  delete filters.search_product_bindings;
  delete filters.search_product_targets;
  if (entries?.length) {
    filters.search_product_language = language;
    filters.search_product_categories = productTerms(entries.map(({ term }) => term));
    filters.search_product_bindings = entries;
  }
  return { ...query, filters };
}
