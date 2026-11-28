import type { EntityGraphFact } from './entity-graph-types';

const RECALL_STOPWORDS = new Set<string>([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'is', 'of', 'on', 'or', 'the', 'to', 'with',
  'system', 'systems', 'product', 'products', 'solution', 'solutions', 'equipment', 'device', 'devices',
  'industrial', 'commercial', 'business', 'company', 'companies', 'service', 'services',
  'technology', 'technologies', 'supply', 'supplies', 'supplier', 'suppliers',
  'material', 'materials', 'part', 'parts', 'component', 'components', 'unit', 'units',
  'der', 'die', 'das', 'und', 'für', 'mit', 'von', 'des', 'les', 'pour', 'avec', 'del', 'los', 'las',
]);

const MAX_RECALL_PATTERNS = 24;
export const HYBRID_VECTOR_SIMILARITY_THRESHOLD = 0.45;

function singularizeToken(token: string): string {
  if (token.length >= 6 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    token.length >= 5 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1);
  }
  return token;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

/**
 * Expands raw product tags (e.g. `["Photovoltaic systems", "Solar PV modules"]`) into
 * clean lowercase semantic tokens & phrases (`["photovoltaic systems", "photovoltaic", "solar pv modules", "solar", "pv", "module"]`)
 * so lexical/hybrid L0 recall matches `"photovoltaic modules"` or `"solar pv"`.
 */
export function extractRecallProductTokens(tags: readonly string[] | undefined): string[] {
  if (!tags || tags.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const raw of tags) {
    const phrase = raw.trim().toLowerCase().replace(/\s+/gu, ' ');
    if (!phrase) continue;
    push(phrase);
    const words = phrase.split(/[^\p{L}\p{N}]+/gu).filter(Boolean);
    for (const word of words) {
      if (word.length < 2 || RECALL_STOPWORDS.has(word)) continue;
      const stem = singularizeToken(word);
      if (stem.length >= 2 && !RECALL_STOPWORDS.has(stem)) {
        push(stem);
      } else {
        push(word);
      }
      if (out.length >= MAX_RECALL_PATTERNS) return out;
    }
    if (out.length >= MAX_RECALL_PATTERNS) return out;
  }
  return out;
}

/** Converts product tags into SQL `ILIKE`/`LIKE` wildcard patterns (`%token%`). */
export function buildProductTagLikePatterns(tags: readonly string[] | undefined): string[] | null {
  const tokens = extractRecallProductTokens(tags);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `%${escapeSqlLike(token)}%`);
}

/**
 * Computes fuzzy token/substring overlap ratio in `[0, 1]` between candidate product tags
 * and query product tags so related phrases (e.g. `"Photovoltaic systems"` vs `"photovoltaic modules"`)
 * receive positive structured relevance instead of 0.
 */
export function productTagOverlapRatio(
  haystack: readonly string[],
  needles: readonly string[] | undefined,
): number {
  if (!needles || needles.length === 0 || haystack.length === 0) return 0;
  const hayBlob = haystack.map((item) => item.toLowerCase()).join(' | ');
  let hits = 0;
  for (const needle of needles) {
    const phrase = needle.trim().toLowerCase();
    if (!phrase) continue;
    if (hayBlob.includes(phrase)) {
      hits += 1;
      continue;
    }
    const tokens = extractRecallProductTokens([needle]).filter((t) => t !== phrase);
    if (tokens.some((token) => hayBlob.includes(token))) {
      hits += 1;
    }
  }
  return hits / needles.length;
}

/**
 * Deterministic, PII-free text representation of a 7-layer `EntityGraphFact` for 1024d embeddings.
 * Returns `null` if the entity lacks meaningful descriptive content beyond a bare domain.
 */
export function buildEntityGraphEmbeddingText(fact: Pick<
  EntityGraphFact,
  | 'legalName'
  | 'country'
  | 'tradeRole'
  | 'websiteSummary'
  | 'productCategories'
  | 'techSpecTags'
  | 'applicationSegments'
  | 'partnerBrands'
  | 'certifications'
  | 'endMarkets'
>): string | null {
  const sections: string[] = [];
  if (fact.legalName) sections.push(`Company: ${fact.legalName}`);
  if (fact.country) sections.push(`Country: ${fact.country}`);
  if (fact.tradeRole && fact.tradeRole !== 'unknown') sections.push(`Trade role: ${fact.tradeRole}`);
  if (fact.websiteSummary) sections.push(`Summary: ${fact.websiteSummary}`);
  const products = [...new Set([...fact.productCategories, ...fact.techSpecTags])];
  if (products.length > 0) sections.push(`Products: ${products.join(', ')}`);
  if (fact.applicationSegments.length > 0) sections.push(`Applications: ${fact.applicationSegments.join(', ')}`);
  if (fact.partnerBrands.length > 0) sections.push(`Brands: ${fact.partnerBrands.join(', ')}`);
  if (fact.certifications.length > 0) sections.push(`Certifications: ${fact.certifications.join(', ')}`);
  if (fact.endMarkets.length > 0) sections.push(`Markets: ${fact.endMarkets.join(', ')}`);
  const text = sections.join('\n').trim();
  return text.length >= 16 ? text.slice(0, 1_500) : null;
}
