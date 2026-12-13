import { HARRIER_EMBEDDING_MODEL } from '../infra-clients/embeddings.client';
import type { EntityGraphFact, EntityGraphQueryEmbedding } from './entity-graph-types';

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
const UNSPACED_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const UNSPACED_BOUNDARY_CLASS =
  '[\u0e00-\u0eff\u1000-\u109f\u1100-\u11ff\u1780-\u17ff\u2e80-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]';
const SHORT_BOUNDED_RECALL_TOKEN_RE = /^[\p{L}\p{N}]{1,3}$/u;
const SHORT_LATIN_PLURALIZABLE_TOKEN_RE = /^(?=.*\p{Script=Latin})[\p{Script=Latin}\p{N}]{2,3}$/u;
const UPPER_ACRONYM_PLURAL_RE = /^[A-Z0-9]{2,4}s$/u;

export const RANK_ONLY_EMBEDDING_MODELS: ReadonlySet<string> = new Set([
  HARRIER_EMBEDDING_MODEL.toLowerCase(),
]);

/**
 * Canonical text folding aligned across JavaScript and PostgreSQL 16 (`C.UTF-8` + `NFKC`):
 * normalizes compatibility width/forms (`ＰＶ` -> `pv`, `\u3000`/`\u00A0` -> `' '`), folds
 * Turkish `İ` (`U+0130`) to `'i'` without leaving `\u0307`, and collapses consecutive whitespace.
 */
export function foldRecallText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\u0130/gu, 'i')
    .toLowerCase()
    .replace(/\u0307/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Models such as Harrier are rank-only in the shared pool: vector similarity orders
 * candidates that already satisfy structured/product filters and must not relax
 * `productTags` via `HYBRID_VECTOR_SIMILARITY_THRESHOLD`.
 */
export function isRankOnlyQueryEmbedding(
  queryEmbedding: Pick<EntityGraphQueryEmbedding, 'model' | 'rankOnly'> | null | undefined,
): boolean {
  if (!queryEmbedding) return false;
  const normModel = queryEmbedding.model.trim().toLowerCase();
  return Boolean(queryEmbedding.rankOnly) || RANK_ONLY_EMBEDDING_MODELS.has(normModel);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isShortBoundedRecallToken(token: string): boolean {
  return !UNSPACED_SCRIPT_RE.test(token) && SHORT_BOUNDED_RECALL_TOKEN_RE.test(token);
}

function shortTokenPluralSuffix(token: string): string {
  return SHORT_LATIN_PLURALIZABLE_TOKEN_RE.test(token) ? 's?' : '';
}

/**
 * Matches a recall token against text, requiring word boundaries (or script transitions to/from
 * unspaced East/Southeast Asian scripts such as `LED灯具`, `太阳能PV组件`, `AC伺服`) for 1–3 char
 * non-unspaced tokens (`ac`, `pv`, `ev`, `led`, `vfd`, `air`, `oil`, `gas`, `c`, `газ`, etc.)
 * so they do not collide with unrelated substrings (`packaging`, `pvc`, `beverage`, `assembled`,
 * `sleds`, `repair`, `boiler`, `gasket`, `магазин`). Multi-word phrases, CJK/Hangul/Kana/Thai
 * tokens, and tokens of length >= 4 keep substring matching for compound product terms.
 */
export function matchesRecallProductToken(text: string, token: string): boolean {
  const clean = foldRecallText(token);
  if (!clean) return false;
  const hay = foldRecallText(text);
  if (isShortBoundedRecallToken(clean)) {
    const boundary = `[^\\p{L}\\p{N}\\p{M}]|${UNSPACED_BOUNDARY_CLASS}`;
    const plural = shortTokenPluralSuffix(clean);
    return new RegExp(`(^|${boundary})${escapeRegex(clean)}${plural}($|${boundary})`, 'iu').test(hay);
  }
  return hay.includes(clean);
}

function singularizeToken(token: string, rawToken?: string): string {
  if (rawToken && UPPER_ACRONYM_PLURAL_RE.test(rawToken.normalize('NFKC'))) {
    return foldRecallText(rawToken.normalize('NFKC').slice(0, -1));
  }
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
  if (
    token.length === 4 &&
    /^[a-z0-9]{3}s$/u.test(token) &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is') &&
    !token.endsWith('as') &&
    !token.endsWith('os') &&
    token !== 'lens'
  ) {
    return token.slice(0, -1);
  }
  return token;
}

export function escapeSqlLike(value: string): string {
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
    const clean = foldRecallText(val);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const raw of tags) {
    const normalizedRaw = raw.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    const phrase = foldRecallText(normalizedRaw);
    if (!phrase) continue;
    const rawWords = normalizedRaw.split(/[^\p{L}\p{N}\p{M}]+/gu).filter(Boolean);
    if (rawWords.length === 0) continue;

    const firstWordFolded = foldRecallText(rawWords[0]!);
    const isSinglePlainWord = rawWords.length === 1 && phrase === firstWordFolded;
    if (isSinglePlainWord) {
      const rawWord = rawWords[0]!;
      const isUnspaced = UNSPACED_SCRIPT_RE.test(phrase);
      const stem = isUnspaced ? phrase : singularizeToken(phrase, rawWord);
      if (stem !== phrase && phrase.endsWith('ies')) {
        push(phrase);
      }
      push(stem || phrase);
      if (out.length >= MAX_RECALL_PATTERNS) return out;
      continue;
    }

    push(phrase);
    if (out.length >= MAX_RECALL_PATTERNS) return out;
    for (const rawWord of rawWords) {
      const word = foldRecallText(rawWord);
      if (!word) continue;
      const isUnspaced = UNSPACED_SCRIPT_RE.test(word);
      if (!isUnspaced && (word.length < 2 || RECALL_STOPWORDS.has(word))) continue;
      const stem = isUnspaced ? word : singularizeToken(word, rawWord);
      if (stem && (isUnspaced || (stem.length >= 2 && !RECALL_STOPWORDS.has(stem)))) {
        if (stem !== word && word.endsWith('ies')) {
          push(word);
          if (out.length >= MAX_RECALL_PATTERNS) return out;
        }
        push(stem);
      } else {
        push(word);
      }
      if (out.length >= MAX_RECALL_PATTERNS) return out;
    }
  }
  return out;
}

/** Converts product tags into SQL `ILIKE`/`LIKE` wildcard patterns (`%token%`). */
export function buildProductTagLikePatterns(tags: readonly string[] | undefined): string[] | null {
  const tokens = extractRecallProductTokens(tags);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `%${escapeSqlLike(token)}%`);
}

export interface ProductTagSqlMatchers {
  readonly likePatterns: string[] | null;
  readonly regexPatterns: string[] | null;
}

/**
 * Splits product tag recall tokens into `LIKE`/`ILIKE` patterns (phrases, unspaced CJK/Hangul/Thai
 * scripts, and tokens of length >= 4, preserving `pg_trgm` GIN usage) and PostgreSQL word-boundary
 * regex patterns for short 1–3 char tokens to prevent unrelated substring collisions.
 */
export function buildProductTagSqlMatchers(tags: readonly string[] | undefined): ProductTagSqlMatchers {
  const tokens = extractRecallProductTokens(tags);
  if (tokens.length === 0) return { likePatterns: null, regexPatterns: null };
  const like: string[] = [];
  const regex: string[] = [];
  const boundary = `[^[:alnum:]]|${UNSPACED_BOUNDARY_CLASS}`;
  for (const token of tokens) {
    if (isShortBoundedRecallToken(token)) {
      const plural = shortTokenPluralSuffix(token);
      regex.push(`(^|${boundary})${escapeRegex(token)}${plural}($|${boundary})`);
    } else {
      like.push(`%${escapeSqlLike(token)}%`);
    }
  }
  return {
    likePatterns: like.length > 0 ? like : null,
    regexPatterns: regex.length > 0 ? regex : null,
  };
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
  const cleanNeedles = needles.filter((needle) => foldRecallText(needle).length > 0);
  if (cleanNeedles.length === 0) return 0;
  const hayBlob = haystack.map((item) => foldRecallText(item)).filter(Boolean).join(' | ');
  if (!hayBlob) return 0;
  let hits = 0;
  for (const rawNeedle of cleanNeedles) {
    const phrase = foldRecallText(rawNeedle);
    if (matchesRecallProductToken(hayBlob, phrase)) {
      hits += 1;
      continue;
    }
    const tokens = extractRecallProductTokens([rawNeedle]).filter((t) => t !== phrase);
    if (tokens.some((token) => matchesRecallProductToken(hayBlob, token))) {
      hits += 1;
    }
  }
  return hits / cleanNeedles.length;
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
