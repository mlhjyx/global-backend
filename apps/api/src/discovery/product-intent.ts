import { searchLanguageFor, searchableTerms } from './search-localization';

export interface ProductIntent {
  readonly confirmed_products: readonly string[];
  readonly direct_product_synonyms: readonly string[];
  readonly adjacent_applications: readonly string[];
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
  const items = Array.isArray(value) ? value : [value];
  const terms = new Map<string, string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const term = item.trim();
    if (term && term.length <= 200 && !terms.has(term.toLowerCase())) terms.set(term.toLowerCase(), term);
    if (terms.size >= 20) break;
  }
  return [...terms.values()];
}

export function hasSolarProduct(terms: readonly string[]): boolean {
  return terms.some((term) => SOLAR_PRODUCT.test(term));
}

export function readProductIntent(value: unknown): ProductIntent {
  const input = record(value);
  const buyer = record(input.buyer_spec);
  const confirmed = productTerms(input.confirmed_products ?? buyer.confirmed_products ??
    (input.inputBasis === 'selected_products' ? input.inputProducts : undefined));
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
  return {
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

function sameProductPhrase(left: string, right: string): boolean {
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
  return intent?.confirmed_products.some(isOilInjectedScrewCompressor) ? SCREW_COMPRESSOR_FAMILY : [];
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

/** Broader recall terms are search vocabulary. Keep qualification on the original product intent. */
export function productCategorySearchTerms(query: { filters?: Record<string, unknown> }): string[] {
  const intent = readProductIntent(query.filters);
  if (!intent.confirmed_products.length) return [];
  const language = searchLanguageFor(query);
  const accepted = query.filters?.search_product_language === language
    ? searchableTerms(productTerms(query.filters.search_product_categories), language).slice(0, 4)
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
  return localized.length ? localized : [...intent.confirmed_products];
}

/** Prefer names for the product itself over full names that include its application. */
export function productTopics(intent: ProductIntent): string[] {
  return intent.direct_product_synonyms.length
    ? [...intent.direct_product_synonyms]
    : [...intent.confirmed_products];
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
  const filters = { ...query.filters, ...intent, product: directProductTerms(intent) };
  const anchors = productSearchAnchors({ filters });
  const places = (providerKey ?? query.filters?.source_hint) === 'google_places';
  const language = searchLanguageFor({ filters });
  const categories = productCategorySearchTerms({ filters });
  const existing = searchableTerms(productTerms(query.keywords), language).filter((term) =>
    (!places || hasSolarProduct(intent.confirmed_products) ||
      (!SOLAR_PRODUCT.test(term) && !SOLAR_CHANNEL.test(term))) &&
    hasProductTerm(term, anchors));
  const segmented = ['application_channel', 'oem_integrator', 'end_user'].includes(String(query.filters?.buyer_segment));
  const reserved = categories.slice(0, 4);
  const retained = existing.slice(0, 8 - reserved.length);
  const keywords = productTerms([...retained, ...reserved, ...(segmented && existing.length ? [] : anchors)]).slice(0, 8);
  return { ...query, filters, keywords };
}
