import { createHash } from 'node:crypto';
import { readProductRequirements } from '../icp/product-requirements';
import { isSafeBusinessText } from './raw-source-field-contract';
import { conflictingSearchCategory } from './product-taxonomy-scope';
import { searchLanguageFor, searchableTerms } from './search-localization';

// Keep the full identity in the frozen plan. The model only needs a stable
// citation that fits both confirmedProduct and its 250-character rationale.
export function planProductReference(product: string): string {
  if (product.length <= 120) return product;
  return 'item_' + createHash('sha256').update(product).digest('hex').slice(0, 20);
}

type SearchTarget = { confirmedProduct: string; term: string };

export interface ProductIntent {
  readonly confirmed_products: readonly string[];
  readonly direct_product_synonyms: readonly string[];
  readonly adjacent_applications: readonly string[];
  /** Local recall hints only. Never a qualification alias or a model-supplied filter. */
  readonly requirementSearch?: readonly (SearchTarget & { offeringId: string })[];
}

const SOLAR_PRODUCT = /\b(?:solar|photovoltaics?|pv|hjt|topcon)\b|fotovolta|fotowolta|zonnepane|solaranlag|solarteur|güneş\s+enerj|太陽光|태양광|光伏|太阳能|điện mặt trời|โซล่าเซลล์/iu;
const SOLAR_CHANNEL = /\bepc\b|工程总包/iu;
interface ProductAlias {
  pattern: RegExp;
  terms: readonly string[];
  searchTerms?: readonly string[];
}

const ALIASES: readonly ProductAlias[] = [
  { pattern: /\b(?:water chillers?|industrial chillers?|laser chillers?)\b|冷水机/iu, terms: ['water chiller', 'industrial chiller', '冷水机'] },
  {
    pattern: /\b(?:variable frequency drives?|variable speed drives?|vfds?|vsds?|ac drives?|frequency inverters?)\b|变频器/iu,
    terms: ['variable frequency drive', 'variable speed drive', 'VFD', 'AC drive', '变频器'],
    searchTerms: ['variable frequency drive', 'frequency inverter', '变频器'],
  },
  {
    pattern: /\b(?:air compressors?|compressed air)\b|空压机|空气压缩机/iu,
    terms: ['air compressor', 'compressed air equipment', '空压机'],
  },
  { pattern: /\bstainless steel pumps?\b|不锈钢泵/iu, terms: ['stainless steel pump', '不锈钢泵'] },
];

const OIL_INJECTED_SCREW_ALIASES = [
  'oil-injected screw compressor',
  'oil-injected rotary screw compressor',
  'oil-injected rotary screw air compressor',
  'oil-flooded rotary screw compressor',
  'oil-flooded rotary screw air compressor',
  'oil-lubricated rotary screw compressor',
  'oil-lubricated rotary screw air compressor',
  'fluid-injected screw compressor',
  'fluid-injected rotary screw compressor',
  'fluid-injected rotary screw air compressor',
  '喷油螺杆空压机',
] as const;
const SCREW_COMPRESSOR_FAMILY = ['rotary screw compressor', 'air compressor', '螺杆压缩机', '空压机'] as const;
const BROAD_COMPRESSOR_TERMS = [
  ...SCREW_COMPRESSOR_FAMILY, 'rotary screw air compressor', 'screw compressor', 'industrial air compressor',
  'compressed air equipment', '空气压缩机', '螺杆空压机',
] as const;
const EAST_ASIAN_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function isOilInjectedScrewCompressor(product: string): boolean {
  const text = normalizedText(product);
  return /\b(?:oil (?:injected|flooded|lubricated)|fluid injected) (?:rotary )?screw (?:air )?compressors?\b/u.test(text) ||
    /(?:喷油|油润滑|注油)\s*螺杆\s*(?:空压机|(?:空气)?压缩机)/u.test(text);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function productTerms(value: unknown): string[] {
  return boundedTerms(value, false);
}

function boundedTerms(value: unknown, identity: boolean): string[] {
  const items = Array.isArray(value) ? value : [value];
  const terms = new Map<string, string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const term = item.trim();
    // JSON Schema maxLength counts Unicode code points, including non-BMP names.
    if (!term || (identity ? term.length > 1000 || [...term].length > 500 : term.length > 200)) continue;
    if (!terms.has(term.toLowerCase())) terms.set(term.toLowerCase(), term);
    if (terms.size >= (identity ? 30 : 20)) break;
  }
  return [...terms.values()];
}

export function hasSolarProduct(terms: readonly string[]): boolean {
  return terms.some((term) => SOLAR_PRODUCT.test(term));
}

export function readProductIntent(value: unknown): ProductIntent {
  const input = record(value);
  const buyer = record(input.buyer_spec);
  const scope = record(input.product_scope);
  const requirements = Object.hasOwn(scope, 'productRequirements') ? readProductRequirements(input) : [];
  // The offering identity follows the catalogue and frozen scope bounds.
  // It is not necessarily suitable as a search keyword.
  const confirmed = boundedTerms(requirements.length ? scope.confirmedProducts : input.confirmed_products ?? buyer.confirmed_products ??
    (input.inputBasis === 'selected_products' ? input.inputProducts : undefined), true);
  const solar = hasSolarProduct(confirmed);
  const adjacent = productTerms([
    ...productTerms(input.adjacent_applications ?? buyer.adjacent_applications),
    ...confirmed.map((term) => /\sfor\s+(.+)$/iu.exec(term)?.[1]),
  ]);
  const aliases = confirmed.flatMap((product) => isOilInjectedScrewCompressor(product)
    ? OIL_INJECTED_SCREW_ALIASES
    : ALIASES.filter(({ pattern }) => pattern.test(product)).flatMap(({ terms }) => terms));
  // These names describe the saleable cooling component only when the selected product
  // itself establishes the laser use. Never make "laser equipment" a product alias.
  if (confirmed.some(term => /laser|激光/iu.test(term) && /chiller|冷水机/iu.test(term))) {
    aliases.push('laser chiller', 'laser cooling unit');
  }
  const hasConfirmedSubtype = confirmed.some(isOilInjectedScrewCompressor);
  const intent: ProductIntent = {
    confirmed_products: confirmed,
    direct_product_synonyms: productTerms([
      ...aliases,
      ...productTerms(input.direct_product_synonyms ?? buyer.direct_product_synonyms),
    ]).filter((term) => (solar || !SOLAR_PRODUCT.test(term)) &&
      (!hasConfirmedSubtype || !isBroadCompressorTerm(term) || confirmed.some((product) => sameProductPhrase(product, term))) &&
      !adjacent.some((application) => normalizedText(application) === normalizedText(term)) &&
      (!hasProductTerm(term, adjacent) || hasProductTerm(term, [...aliases, ...confirmed]))),
    adjacent_applications: adjacent,
  };
  if (requirements.length) {
    // Give every selected category a turn before spending bounded slots on alternatives.
    const pairs = [...requirements.map(row => ({ row, text: row.targetCategory })),
      ...requirements.flatMap(row => row.acceptableAlternatives.map(text => ({ row, text })))];
    const hints = pairs.flatMap(({ row, text }) => {
      const term = text.normalize('NFKC').trim().replace(/\s+/gu, ' ');
      if (!confirmed.includes(row.productName) || !isSafeBusinessText(term, 160, 640) ||
          !/\p{L}/u.test(term) || /\bitem_[a-f0-9]{20}\b/iu.test(term)) return [];
      return [{ offeringId: row.offeringId, confirmedProduct: row.productName, term }];
    });
    // Many existing consumers spread intent into buyer_spec, prompts and provider filters.
    // Only the search boundary below projects vetted pairs into frozen search bindings.
    Object.defineProperty(intent, 'requirementSearch', { value: hints, enumerable: false });
  }
  return intent;
}

function normalizedText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\u0130/gu, 'i')
    .toLowerCase()
    .replace(/\u0307/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

export { normalizedText as normalizeProductSearchText };

// Match only whole, multiword English search categories. These extra spellings
// must not enter the confirmed product list or create independent search slots.
export function categorySearchForms(categories: readonly string[], language: string): string[] {
  if (language !== 'en') return [];
  return categories.map(normalizedText)
    .filter(term => /^(?:[a-z]+ )+[a-z]{4,}s$/u.test(term) && !/(?:is|us|ss|ies)$/u.test(term))
    .map(term => term.slice(0, -1));
}

export function sameProductPhrase(left: string, right: string): boolean {
  const a = normalizedText(left);
  const b = normalizedText(right);
  return a === b || a === `${b}s` || `${a}s` === b;
}

function isBroadCompressorTerm(term: string): boolean {
  return BROAD_COMPRESSOR_TERMS.some((family) => sameProductPhrase(term, family));
}

/** Match a complete phrase, tolerating ordinary English singulars and plurals. */
export function hasProductTerm(text: string, terms: readonly string[]): boolean {
  const normalized = normalizedText(text);
  return terms.some((term) => {
    const phrase = normalizedText(term);
    if (!phrase) return false;
    if (EAST_ASIAN_SCRIPT.test(phrase)) {
      return normalized.includes(phrase);
    }
    return ` ${normalized} `.includes(` ${phrase} `) ||
      ` ${normalized} `.includes(` ${phrase}s `);
  });
}

export function directProductTerms(intent: ProductIntent): string[] {
  return [...intent.confirmed_products, ...intent.direct_product_synonyms];
}

/** Product family terms help locate candidates whose subtype must be verified on the website. */
export function productFamilyVerificationTerms(intent?: ProductIntent): readonly string[] {
  const family = intent?.confirmed_products.some(isOilInjectedScrewCompressor) ? SCREW_COMPRESSOR_FAMILY : [];
  const requested = intent?.requirementSearch?.map(pair => pair.term) ?? [];
  return requested.length ? [...new Set([...requested, ...categorySearchForms(requested, 'en'), ...family])] : family;
}

/** Exact phrases for PostgreSQL recall, using the same word boundaries and plural as hasProductTerm. */
export function directProductPhrasePatterns(terms: readonly string[] | undefined): string[] | null {
  const phrases = [...new Set(terms?.map(normalizedText).filter(Boolean) ?? [])];
  if (!phrases.length) return null;
  return phrases.map((phrase) => {
    const pattern = phrase.replace(/ /gu, '[^[:alnum:]]+');
    return EAST_ASIAN_SCRIPT.test(phrase) ? pattern : `(^|[^[:alnum:]])${pattern}s?($|[^[:alnum:]])`;
  });
}

/** A seller SKU is the citation. The user's category and allowed alternatives
 * are the search scope for that SKU only, including translated categories. */
export function matchesSearchTarget(product: string, term: string, targets: readonly SearchTarget[] = []): boolean {
  const owners = targets.filter(target => sameProductPhrase(target.term, term));
  if (owners.length) return owners.some(target => target.confirmedProduct === product);
  const own = targets.filter(target => target.confirmedProduct === product).map(target => target.term);
  const basis = own.length ? own : [product];
  return !conflictingSearchCategory(basis, term) && (!hasSolarProduct([term]) || hasSolarProduct(basis));
}

// Recheck a frozen pair against its own product, even when another
// product in the same plan belongs to a different equipment family.
function searchTermAllowed(
  term: string, filters: Record<string, unknown> | undefined, intent: ProductIntent, category: boolean,
  targets?: readonly SearchTarget[],
): boolean {
  const raw = filters?.search_product_bindings;
  if (raw !== undefined) {
    if (!Array.isArray(raw)) return false;
    const pairs = raw.map(record).filter((pair) => typeof pair.term === 'string' &&
      pair.term.toLowerCase() === term.toLowerCase());
    if (category || pairs.length) {
      // A bound synonym must obey the same language as its category.
      if (filters?.search_product_language !== searchLanguageFor({ filters })) return false;
      return pairs.some(({ confirmedProduct }) => typeof confirmedProduct === 'string' &&
        intent.confirmed_products.includes(confirmedProduct) && matchesSearchTarget(confirmedProduct, term, targets));
    }
  }
  // Older plans and unbound synonyms have no product-specific provenance.
  return !conflictingSearchCategory(intent.confirmed_products, term);
}

/** Broader recall terms are search vocabulary. Keep qualification on the original product intent. */
export function productCategorySearchTerms(query: { filters?: Record<string, unknown> }): string[] {
  const intent = readProductIntent(query.filters);
  if (!intent.confirmed_products.length) return [];
  const language = searchLanguageFor(query);
  const targets = query.filters?.search_product_targets;
  // Ten selected products, each with one category and up to six alternatives.
  if (targets !== undefined && (!Array.isArray(query.filters?.search_product_bindings) ||
      !Array.isArray(targets) || !targets.length || targets.length > 70 || !targets.every(target =>
        typeof target?.confirmedProduct === 'string' && intent.confirmed_products.includes(target.confirmedProduct) &&
        typeof target.term === 'string' && isSafeBusinessText(target.term, 160, 640)))) return [];
  const accepted = query.filters?.search_product_language === language
    ? searchableTerms(productTerms(query.filters.search_product_categories), language)
        .filter((term) => searchTermAllowed(term, query.filters, intent, true, targets)).slice(0, 4)
    : [];
  if (accepted.length) return accepted;
  const fallback = ALIASES
    .filter(({ pattern }) => intent.confirmed_products.some((term) => pattern.test(normalizedText(term))))
    .flatMap(({ terms, searchTerms }) => searchTerms ?? terms);
  return productTerms(searchableTerms(fallback, language)).slice(0, 4);
}

export function productSearchAnchors(query: { filters?: Record<string, unknown> }): string[] {
  const intent = readProductIntent(query.filters);
  if (!intent.confirmed_products.length) return [];
  const language = searchLanguageFor(query);
  const categories = productCategorySearchTerms(query);
  const names = searchableTerms([...intent.direct_product_synonyms, ...intent.confirmed_products], language);
  const localized = productTerms(query.filters?.search_product_language === language || language === 'en' || language === 'zh'
    ? [...categories, ...names]
    : [...names, ...categories]);
  return localized.length ? localized : productTerms(intent.confirmed_products);
}

/** Prefer names for the product itself over full names that include its application. */
export function productTopics(intent: ProductIntent): string[] {
  return intent.direct_product_synonyms.length
    ? [...intent.direct_product_synonyms]
    : productTerms(intent.confirmed_products);
}

export function anchorProductSearch(text: string, anchors: readonly string[]): string {
  return anchors.length && !hasProductTerm(text, anchors) ? `${anchors[0]} ${text}` : text;
}

/** Brand and model-generated searches also need the relationship named in their frozen slot. */
export function supplementarySearchAnchors(query: { filters?: Record<string, unknown>; keywords?: readonly string[] }): string[] {
  const anchors = productSearchAnchors(query);
  if (['oem_integrator', 'end_user'].includes(String(query.filters?.buyer_segment))) {
    const scoped = productTerms(query.keywords).filter(term => hasProductTerm(term, anchors));
    if (scoped.length) return scoped;
  }
  return anchors;
}

// Local user terms are bound to their own confirmed product, never promoted
// into direct synonyms. Keep the original target pairs separate from model
// translations so a replay can apply the same check without private ICP fields.
function bindRequirementSearchTerms(
  filters: Record<string, unknown>, intent: ProductIntent, keywords: readonly string[] | undefined,
): void {
  const requested = intent.requirementSearch;
  if (!requested?.length) return;
  filters.search_product_targets = requested.map(({ term, confirmedProduct }) => ({ term, confirmedProduct }));
  const language = searchLanguageFor({ filters });
  const bound = requested.filter(pair => searchableTerms([pair.term], language).length)
    .map(({ term, confirmedProduct }) => ({ term, confirmedProduct }));
  if (!bound.length) return;
  // A specific query may target the sixth alternative or the tenth offering.
  // Prioritize its actual phrases within the existing four category slots.
  const words = searchableTerms(productTerms(keywords), language);
  const mentioned = new Set(bound.filter(({ term }) => {
    const forms = [term, ...categorySearchForms([term], language)];
    return words.some(text => hasProductTerm(text, forms));
  }));
  bound.sort((a, b) => Number(mentioned.has(b)) - Number(mentioned.has(a)));

  const previous = filters.search_product_language === language && Array.isArray(filters.search_product_bindings)
    ? filters.search_product_bindings.map(record) : [];
  const categories = productTerms(filters.search_product_categories);
  const model = previous.flatMap(({ term, confirmedProduct }) =>
    typeof term === 'string' && typeof confirmedProduct === 'string' && categories.includes(term) &&
    intent.confirmed_products.includes(confirmedProduct) && matchesSearchTarget(confirmedProduct, term, requested) &&
    !requested.some(entry => sameProductPhrase(entry.term, term))
      ? [{ term, confirmedProduct }] : []);
  // Keep room for a localized category when the user supplied several alternatives.
  const leading = Math.max(2, mentioned.size);
  const pairs = [...bound.slice(0, leading), ...model, ...bound.slice(leading)];
  const terms = productTerms(pairs.map(pair => pair.term));
  filters.search_product_bindings = pairs.filter(pair => terms.includes(pair.term));
  filters.search_product_language = language;
  filters.search_product_categories = terms;
}

/**
 * The confirmed product is what is sold. An application describes where to find buyers.
 * A laser equipment dealer can sell water chillers; "laser equipment" alone cannot
 * replace the product. Keep qualified searches intact when providers replay a plan.
 * The plan first receives the intent from the ICP. Providers also apply it at dispatch. */
export function withProductIntent<Q extends { filters?: Record<string, unknown>; keywords?: readonly string[] }>(
  query: Q,
  intent: ProductIntent,
  providerKey?: string,
): Q {
  if (!intent.confirmed_products.length) return query;
  // Skip a conflicting alias at the search boundary, without changing
  // frozen seller products or the commercial qualification rules.
  const searchIntent = { ...intent, direct_product_synonyms: intent.direct_product_synonyms.filter(
    (term) => searchTermAllowed(term, query.filters, intent, false),
  ) };
  const filters: Record<string, unknown> = {
    ...query.filters, ...searchIntent, product: directProductTerms(searchIntent).filter((term) => term.length <= 200),
  };
  delete filters.requirementSearch;
  bindRequirementSearchTerms(filters, intent, query.keywords);
  const anchors = productSearchAnchors({ filters });
  const places = (providerKey ?? query.filters?.source_hint) === 'google_places';
  const language = searchLanguageFor({ filters });
  const categories = productCategorySearchTerms({ filters });
  const matching = [...anchors, ...categorySearchForms(categories, language)];
  // A replay can contain a removed or mistyped planner reference. Only
  // preserve a lookalike identifier if the seller actually selected it.
  const keywordsForSearch = productTerms(query.keywords).map((text) => {
    const clean = text.replace(/(?<![\p{L}\p{M}\p{N}_])item_[a-f0-9]{20}(?![\p{L}\p{M}\p{N}_])/giu, (token) =>
      intent.confirmed_products.some((product) => hasProductTerm(product, [token])) ? token : ' ');
    return clean === text ? text : clean.replace(/\s+/gu, ' ').trim();
  }).filter(Boolean);
  // For mixed selections require the solar phrase itself to match a vetted
  // anchor. A sibling product must never authorize an unrelated solar query.
  const solarAnchors = matching.filter(term => SOLAR_PRODUCT.test(term));
  const existing = searchableTerms(keywordsForSearch, language).filter((term) =>
    (filters.search_product_targets && SOLAR_PRODUCT.test(term))
      ? hasProductTerm(term, solarAnchors)
      : (!places || hasSolarProduct(intent.confirmed_products) ||
          (!SOLAR_PRODUCT.test(term) && !SOLAR_CHANNEL.test(term))) && hasProductTerm(term, matching));
  const segmented = ['application_channel', 'oem_integrator', 'end_user'].includes(String(query.filters?.buyer_segment));
  const reserved = categories.slice(0, 4);
  const retained = existing.slice(0, 8 - reserved.length);
  const keywords = productTerms([...retained, ...reserved, ...(segmented && existing.length ? [] : anchors)]).slice(0, 8);
  return { ...query, filters, keywords };
}
