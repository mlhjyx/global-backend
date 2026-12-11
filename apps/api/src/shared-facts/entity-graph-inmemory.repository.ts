import { hasProductTerm } from '../discovery/product-intent';
import { salesProvenance, type SalesHomepage } from './website-sales-evidence';
import {
  assertEntityGraphFactClean,
  classifyFreshnessTier,
  type EntityGraphFact,
} from './entity-graph-model';
import {
  extractRecallProductTokens,
  HYBRID_VECTOR_SIMILARITY_THRESHOLD,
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

function cosineSimilarity(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length || a.length === 0) return null;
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
  return denom > 0 ? Math.max(-1, Math.min(1, dot / denom)) : null;
}

function listMatchesAny(haystack: readonly string[], needles: readonly string[] | undefined): boolean {
  if (!needles || needles.length === 0) return true;
  const haySet = new Set(haystack.map((s) => s.toLowerCase()));
  return needles.some((n) => haySet.has(n.toLowerCase()));
}

function matchesFreshnessAndGovernance(
  fact: EntityGraphFact,
  filter: EntityGraphRecallFilter,
  nowMs: number,
): boolean {
  if (fact.healthStatus !== 'live') return false;
  if (fact.operatingStatus !== 'active' && fact.operatingStatus !== 'unknown') return false;
  if (fact.sanctionsStatus === 'potential_match' || fact.sanctionsStatus === 'confirmed_hit') return false;
  const tier = classifyFreshnessTier(fact.lastVerifiedAt, nowMs);
  if (tier === 'warm' && filter.includeWarm === false) return false;
  if (tier === 'cold' && filter.includeCold !== true) return false;
  return true;
}

function searchableFactBlob(fact: EntityGraphFact): string {
  return [
    fact.domain,
    fact.legalName ?? '',
    ...fact.legalAliases,
    ...fact.partnerBrands,
    ...fact.productCategories,
    ...fact.techSpecTags,
    ...fact.applicationSegments,
    ...fact.certifications,
    fact.websiteSummary ?? '',
  ]
    .join(' ')
    .toLowerCase();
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
  const tagText = [...fact.productCategories, ...fact.techSpecTags].map((s) => s.toLowerCase());
  if (tokens.some((token) => tagText.some((tag) => tag.includes(token)))) {
    return true;
  }
  const blob = searchableFactBlob(fact);
  return tokens.some((token) => blob.includes(token));
}

function matchesTaxonomyFilters(
  fact: EntityGraphFact,
  filter: EntityGraphRecallFilter,
  similarityScore: number | null,
): boolean {
  if (filter.countries && filter.countries.length > 0) {
    const set = new Set(filter.countries.map((c) => c.trim().toUpperCase()));
    if (!fact.country || !set.has(fact.country.toUpperCase())) return false;
  }
  if (filter.tradeRoles && filter.tradeRoles.length > 0 && !filter.tradeRoles.includes(fact.tradeRole)) {
    return false;
  }
  if (filter.excludedTradeRoles && filter.excludedTradeRoles.includes(fact.tradeRole)) return false;
  if (!listMatchesAny(fact.partnerBrands, filter.partnerBrands)) return false;
  if (!listMatchesAny(fact.certifications, filter.certifications)) return false;
  const direct = filter.directProductTerms;
  const productMatches = direct?.length
    ? [...fact.productCategories, ...fact.techSpecTags, fact.websiteSummary ?? ''].some(term => hasProductTerm(term, direct))
    : matchesProductTagsHybrid(fact, filter.productTags, similarityScore);
  if (!productMatches) return false;
  if (!listMatchesAny(fact.applicationSegments, filter.applicationSegments)) return false;
  return true;
}

function matchesKeywords(fact: EntityGraphFact, keywords: readonly string[] | undefined): boolean {
  if (!keywords || keywords.length === 0) return true;
  const blob = searchableFactBlob(fact);
  return keywords.some((kw) => kw.trim().length > 0 && blob.includes(kw.trim().toLowerCase()));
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
    const matched: EntityGraphRecallRow[] = [];
    for (const fact of this.entries.values()) {
      const similarityScore = queryEmbedding && fact.embedding &&
        fact.embedModel === queryEmbedding.model && fact.embedVersion === queryEmbedding.version
        ? cosineSimilarity(queryEmbedding.vector, fact.embedding)
        : null;
      const productSimilarity = queryEmbedding?.rankOnly ? null : similarityScore;
      if (!factMatchesRecallFilter(fact, filter, nowMs, productSimilarity)) continue;
      matched.push({ fact, similarityScore });
    }
    return matched
      .sort((a, b) => (b.similarityScore ?? -1) - (a.similarityScore ?? -1) || a.fact.domain.localeCompare(b.fact.domain))
      .slice(0, limit);
  }

  async deleteByDomain(normalizedDomain: string): Promise<boolean> {
    return this.entries.delete(normalizedDomain);
  }

  size(): number {
    return this.entries.size;
  }
}
