import { directProductPhrasePatterns, hasProductTerm } from '../discovery/product-intent';
import { salesProvenance, type SalesHomepage } from './website-sales-evidence';
import {
  assertEntityGraphFactClean,
  classifyFreshnessTier,
  EMBEDDING_DIMENSIONS,
  type EntityGraphFact,
} from './entity-graph-model';
import {
  extractRecallProductTokens,
  foldRecallText,
  HYBRID_VECTOR_SIMILARITY_THRESHOLD,
  isRankOnlyQueryEmbedding,
  matchesRecallProductToken,
} from './entity-graph-recall-matching';
import type {
  EntityGraphGetOptions,
  EntityGraphRecallFilter,
  EntityGraphRecallRow,
  EntityGraphRepository,
  EntityGraphUpsertOptions,
  EntityGraphUpsertResult,
} from './postgres-entity-graph.repository';
import { applyHealthSuppressionSignal, mergeEntityGraphFacts } from './trust-tier-merge';

function isValidEmbeddingVector(vec: readonly number[] | null | undefined): vec is readonly number[] {
  return (
    Array.isArray(vec) &&
    vec.length === EMBEDDING_DIMENSIONS &&
    vec.every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number | null {
  if (!isValidEmbeddingVector(a) || !isValidEmbeddingVector(b)) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return null;
  const sim = dot / denom;
  return Number.isFinite(sim) ? Math.max(-1, Math.min(1, sim)) : null;
}

function compareCodePointAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVerifiedDesc(aIso: string, bIso: string): number {
  const ta = Date.parse(aIso);
  const tb = Date.parse(bIso);
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  return 0;
}

function normalizeFilterValues(values: readonly string[] | undefined, upper = false): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  for (const raw of values) {
    const clean = upper ? raw.normalize('NFKC').trim().toUpperCase() : foldRecallText(raw);
    if (!clean) continue;
    out.push(clean);
  }
  return out;
}

function listMatchesAny(haystack: readonly string[], needles: readonly string[] | undefined): boolean {
  const normalizedNeedles = normalizeFilterValues(needles);
  if (normalizedNeedles.length === 0) return true;
  const haySet = new Set(haystack.map((s) => foldRecallText(s)).filter(Boolean));
  return normalizedNeedles.some((n) => haySet.has(n));
}

function matchesFreshnessAndGovernance(
  fact: EntityGraphFact,
  filter: EntityGraphRecallFilter,
  nowMs: number,
): boolean {
  if (fact.healthStatus !== 'live') return false;
  if (fact.operatingStatus !== 'active' && fact.operatingStatus !== 'unknown') return false;
  if (fact.sanctionsStatus !== 'clear' && fact.sanctionsStatus !== 'unscreened') return false;
  const tier = classifyFreshnessTier(fact.lastVerifiedAt, nowMs);
  if (tier === 'warm' && filter.includeWarm === false) return false;
  if (tier === 'cold' && filter.includeCold !== true) return false;
  return true;
}

function searchableFactBlob(fact: EntityGraphFact): string {
  return foldRecallText(
    [
      fact.domain,
      fact.legalName ?? '',
      ...fact.aliasDomains,
      ...fact.legalAliases,
      ...fact.partnerBrands,
      ...fact.productCategories,
      ...fact.techSpecTags,
      ...fact.applicationSegments,
      ...fact.certifications,
      fact.websiteSummary ?? '',
    ].join(' '),
  );
}

function matchesProductTagsHybrid(
  fact: EntityGraphFact,
  productTags: readonly string[] | undefined,
  similarityScore: number | null,
): boolean {
  const tokens = extractRecallProductTokens(productTags);
  if (tokens.length === 0) return true;
  if (similarityScore !== null && similarityScore >= HYBRID_VECTOR_SIMILARITY_THRESHOLD) {
    return true;
  }
  const tagText = [...fact.productCategories, ...fact.techSpecTags].map((s) => foldRecallText(s));
  if (tokens.some((token) => tagText.some((tag) => matchesRecallProductToken(tag, token)))) {
    return true;
  }
  const blob = searchableFactBlob(fact);
  return tokens.some((token) => matchesRecallProductToken(blob, token));
}

function matchesTaxonomyFilters(
  fact: EntityGraphFact,
  filter: EntityGraphRecallFilter,
  similarityScore: number | null,
): boolean {
  const countries = normalizeFilterValues(filter.countries, true);
  if (countries.length > 0) {
    const set = new Set(countries);
    if (!fact.country || !set.has(fact.country.trim().toUpperCase())) return false;
  }
  const tradeRoles = normalizeFilterValues(filter.tradeRoles);
  if (tradeRoles.length > 0 && !tradeRoles.includes(foldRecallText(fact.tradeRole))) {
    return false;
  }
  const excludedTradeRoles = normalizeFilterValues(filter.excludedTradeRoles);
  if (excludedTradeRoles.length > 0 && excludedTradeRoles.includes(foldRecallText(fact.tradeRole))) {
    return false;
  }
  if (!listMatchesAny(fact.partnerBrands, filter.partnerBrands)) return false;
  if (!listMatchesAny(fact.certifications, filter.certifications)) return false;
  const direct = filter.directProductTerms;
  const hasDirectTerms = Boolean(directProductPhrasePatterns(direct));
  const productMatches = hasDirectTerms && direct
    ? [...fact.productCategories, ...fact.techSpecTags, fact.websiteSummary ?? ''].some(term => hasProductTerm(term, direct))
    : matchesProductTagsHybrid(fact, filter.productTags, similarityScore);
  if (!productMatches) return false;
  if (!listMatchesAny(fact.applicationSegments, filter.applicationSegments)) return false;
  return true;
}

function matchesKeywords(fact: EntityGraphFact, keywords: readonly string[] | undefined): boolean {
  const normalizedKeywords = normalizeFilterValues(keywords);
  if (normalizedKeywords.length === 0) return true;
  const blob = searchableFactBlob(fact);
  return normalizedKeywords.some((kw) => blob.includes(kw));
}

function factMatchesRecallFilter(
  fact: EntityGraphFact,
  filter: EntityGraphRecallFilter,
  nowMs: number,
  similarityScore: number | null,
): boolean {
  return (
    matchesFreshnessAndGovernance(fact, filter, nowMs) &&
    matchesTaxonomyFilters(fact, filter, similarityScore) &&
    matchesKeywords(fact, filter.keywords)
  );
}

export class InMemoryEntityGraphRepository implements EntityGraphRepository {
  private readonly entries = new Map<string, EntityGraphFact>();

  constructor(private readonly maxEntries = 20_000) {}

  async getByDomain(normalizedDomain: string, opts: EntityGraphGetOptions = {}): Promise<EntityGraphFact | null> {
    const fact = this.entries.get(normalizedDomain);
    if (!fact) return null;
    if (!opts.includeSuppressed && fact.healthStatus !== 'live') return null;
    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.includeExpired && Date.parse(fact.expiresAt) <= nowMs) return null;
    return fact;
  }

  async upsertEntityGraphFact(
    incoming: EntityGraphFact,
    opts: EntityGraphUpsertOptions = {},
  ): Promise<EntityGraphUpsertResult> {
    assertEntityGraphFactClean(incoming);
    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.allowHistoricalWarm && Date.parse(incoming.expiresAt) <= nowMs) {
      return {
        written: false,
        fact: incoming,
        mergedWithExisting: false,
        changedFields: [],
        preservedStrongerFields: [],
      };
    }
    const existing = this.entries.get(incoming.domain);
    if (existing) {
      const mergedResult = mergeEntityGraphFacts(existing, incoming);
      assertEntityGraphFactClean(mergedResult.merged);
      this.entries.set(incoming.domain, mergedResult.merged);
      return {
        written: true,
        fact: mergedResult.merged,
        mergedWithExisting: true,
        changedFields: mergedResult.changedFields,
        preservedStrongerFields: mergedResult.preservedStrongerFields,
      };
    }
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(incoming.domain, incoming);
    return {
      written: true,
      fact: incoming,
      mergedWithExisting: false,
      changedFields: ['*'],
      preservedStrongerFields: [],
    };
  }

  async saveHomepageSalesEvidence(domain: string, page: SalesHomepage): Promise<boolean> {
    const current = this.entries.get(domain);
    const entry = salesProvenance(current ?? null, page);
    if (!entry || !current || (current.fieldProvenance['sales.home']?.observedAt ?? '') > entry.observedAt) return false;
    this.entries.set(domain, { ...current, fieldProvenance: { ...current.fieldProvenance, 'sales.home': entry } });
    return true;
  }

  async recordHealthSignal(
    normalizedDomain: string,
    kind: 'dead_domain' | 'hard_bounce',
    reason: string,
    opts: { now?: Date; immediate?: boolean } = {},
  ): Promise<EntityGraphFact | null> {
    const existing = this.entries.get(normalizedDomain);
    if (!existing) return null;
    const updated = applyHealthSuppressionSignal(existing, kind, reason, opts);
    this.entries.set(normalizedDomain, updated);
    return updated;
  }

  async recallByFilters(filter: EntityGraphRecallFilter): Promise<readonly EntityGraphRecallRow[]> {
    const nowMs = filter.nowMs ?? Date.now();
    const limit = Math.min(500, Math.max(1, filter.limit ?? 200));
    const queryEmbedding = filter.queryEmbedding;
    const hasQueryVector = Boolean(queryEmbedding && isValidEmbeddingVector(queryEmbedding.vector));
    const matched: EntityGraphRecallRow[] = [];
    for (const fact of this.entries.values()) {
      const similarityScore = hasQueryVector && queryEmbedding && fact.embedding &&
        fact.embedModel === queryEmbedding.model && fact.embedVersion === queryEmbedding.version
        ? cosineSimilarity(queryEmbedding.vector, fact.embedding)
        : null;
      const productSimilarity = isRankOnlyQueryEmbedding(queryEmbedding) ? null : similarityScore;
      if (!factMatchesRecallFilter(fact, filter, nowMs, productSimilarity)) continue;
      matched.push({ fact, similarityScore });
    }
    if (hasQueryVector) {
      return matched
        .sort((a, b) => {
          if (a.similarityScore === null && b.similarityScore !== null) return 1;
          if (a.similarityScore !== null && b.similarityScore === null) return -1;
          if (a.similarityScore !== null && b.similarityScore !== null && b.similarityScore !== a.similarityScore) {
            return b.similarityScore - a.similarityScore;
          }
          return compareVerifiedDesc(a.fact.lastVerifiedAt, b.fact.lastVerifiedAt) ||
            compareCodePointAsc(a.fact.domain, b.fact.domain);
        })
        .slice(0, limit);
    }
    return matched
      .sort((a, b) =>
        a.fact.sourceTrustTier - b.fact.sourceTrustTier ||
        compareVerifiedDesc(a.fact.lastVerifiedAt, b.fact.lastVerifiedAt) ||
        compareCodePointAsc(a.fact.domain, b.fact.domain),
      )
      .slice(0, limit);
  }

  async deleteByDomain(normalizedDomain: string): Promise<boolean> {
    return this.entries.delete(normalizedDomain);
  }

  size(): number {
    return this.entries.size;
  }
}
