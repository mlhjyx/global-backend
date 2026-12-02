/** Search snippets can contain personal data. Only this closed business vocabulary
 * leaves the search adapter, and only for a company-domain fallback query. */
const businessTerms = {
  distributor: /\bdistribut(?:or|ors|ion)\b/iu,
  wholesaler: /\bwholesal(?:er|ers|e)\b/iu,
  stockist: /\b(?:stockists?|in stock)\b/iu,
  manufacturer: /\bmanufactur(?:er|ers|ing)\b/iu,
  importer: /\bimporters?\b/iu,
  installation: /\b(?:installation|installers?)\b/iu,
  maintenance: /\b(?:maintenance|repairs?)\b/iu,
  rental: /\b(?:rental|hire)\b/iu,
  'air compressors': /\b(?:air compressors?|compressed air)\b/iu,
  'water chillers': /\b(?:chillers?|industrial cooling)\b/iu,
  'industrial drives': /\b(?:inverters?|variable (?:frequency|speed) drives?|VFDs?)\b/iu,
} as const;

export const SEARCH_SUMMARY_TERMS = Object.freeze(Object.keys(businessTerms));

export function snippetBusinessTerms(content: unknown): string[] {
  if (typeof content !== 'string') return [];
  const snippet = content.slice(0, 1200);
  return Object.entries(businessTerms).filter(([, re]) => re.test(snippet)).map(([term]) => term);
}
