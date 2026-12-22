import { evidenceWindow, selectAnswerEvidence, type RetrievalQuestion } from '../ai-tasks/retrieval-answerability';
import { directProductTerms, productFamilyVerificationTerms, type ProductIntent } from './product-intent';
import { assessSharedPoolEvidence, sharedFactCurrent } from './shared-pool-evidence';
import type { EntityGraphQueryEmbedding } from '../shared-facts/entity-graph-types';
import {
  classifyFreshnessTier,
  foldRecallText,
  isFactCompleteForSkipCrawl,
  productTagOverlapRatio,
  projectEntityGraphToObjectiveProfile,
  type DomainCooldownService,
  type DomainCooldownStatus,
  type EntityGraphFact,
  type EntityGraphRecallFilter,
  type EntityGraphRecallRow,
  type EntityGraphRepository,
  type FreshnessTier,
  type ObjectiveCompanyProfile,
  type ObjectiveTradeRole,
} from '../shared-facts';

export type { FreshnessTier, ObjectiveCompanyProfile } from '../shared-facts';

const DEFAULT_RECALL_LIMIT = 200;
const MAX_RECALL_LIMIT = 500;
const COOLDOWN_CHECK_CONCURRENCY = 12;

const EMPTY_COOLDOWN: DomainCooldownStatus = Object.freeze({
  cooledDown: false,
  distinctWorkspaces30d: 0,
  retryAfterDays: 0,
  advisoryOnly: true,
});

export interface SharedPoolRecallQuery {
  /** Explicit knowledge question only. ICP discovery ranks leads that can still need verification. */
  readonly question?: RetrievalQuestion;
  readonly countries?: readonly string[];
  /** Explicit restrictions are sent to the repository. Preferences affect ranking only. */
  readonly tradeRoles?: readonly ObjectiveTradeRole[];
  readonly preferredTradeRoles?: readonly ObjectiveTradeRole[];
  readonly excludedTradeRoles?: readonly ObjectiveTradeRole[];
  readonly partnerBrands?: readonly string[];
  readonly certifications?: readonly string[];
  readonly productTags?: readonly string[];
  readonly productIntent?: ProductIntent;
  readonly applicationSegments?: readonly string[];
  readonly keywords?: readonly string[];
  readonly queryEmbedding?: EntityGraphQueryEmbedding | null;
  readonly cooldownCategory?: string | null;
  /** Default true (returns hot + warm). */
  readonly includeWarm?: boolean;
  /** Default false (>180d cold entities excluded unless opted in). */
  readonly includeCold?: boolean;
  /** Default false (down-ranks crowded domains rather than dropping them). */
  readonly excludeCooledDown?: boolean;
  /** Default 200, max 500. */
  readonly limit?: number;
  readonly nowMs?: number;
}

export type CompetitionHint = 'low' | 'moderate' | 'hot';

export interface SharedPoolRecallCandidate {
  readonly profile: ObjectiveCompanyProfile;
  readonly freshnessTier: FreshnessTier;
  /** Only complete, unexpired hot evidence may bypass verification. */
  readonly skipCrawl: boolean;
  /** Includes recently verified rows whose source has already expired. */
  readonly needsAsyncRefresh: boolean;
  readonly similarityScore: number | null;
  readonly relevanceScore: number;
  readonly fairnessRankScore: number;
  readonly cooldown: DomainCooldownStatus;
  readonly competitionHint: CompetitionHint;
}

export interface SharedPoolRecallResult {
  readonly candidates: readonly SharedPoolRecallCandidate[];
  readonly totalScanned: number;
  readonly hotCount: number;
  readonly warmCount: number;
  readonly coldCount: number;
  readonly cooledDownCount: number;
  readonly degraded: boolean;
}

/** Structural port contract shared with Track B (`@streaming-ai-eng`) L0 recall orchestration. */
export interface SharedPoolRecallPort {
  recallCandidates(query: SharedPoolRecallQuery): Promise<SharedPoolRecallResult>;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function overlapRatio(haystack: readonly string[], needles: readonly string[] | undefined): number {
  if (!needles || needles.length === 0 || haystack.length === 0) return 0;
  const cleanNeedles = needles.map((n) => foldRecallText(n)).filter(Boolean);
  if (cleanNeedles.length === 0) return 0;
  const set = new Set(haystack.map((v) => foldRecallText(v)).filter(Boolean));
  let hits = 0;
  for (const needle of cleanNeedles) {
    if (set.has(needle)) hits += 1;
  }
  return hits / cleanNeedles.length;
}

function trustTierBonus(tier: 1 | 2 | 3 | 4): number {
  if (tier === 1) return 0.1;
  if (tier === 2) return 0.08;
  if (tier === 3) return 0.05;
  return 0.02;
}

function freshnessMultiplier(tier: FreshnessTier): number {
  if (tier === 'hot') return 1.0;
  if (tier === 'warm') return 0.92;
  return 0.78;
}

function cooldownFairnessFactor(cooldown: DomainCooldownStatus): {
  readonly multiplier: number;
  readonly hint: CompetitionHint;
} {
  if (cooldown.cooledDown) return { multiplier: 0.4, hint: 'hot' };
  if (cooldown.distinctWorkspaces30d >= 2) return { multiplier: 0.75, hint: 'moderate' };
  if (cooldown.distinctWorkspaces30d === 1) return { multiplier: 0.9, hint: 'low' };
  return { multiplier: 1.0, hint: 'low' };
}

function computeStructuredRelevance(fact: EntityGraphFact, query: SharedPoolRecallQuery): number {
  let bonus = trustTierBonus(fact.sourceTrustTier);
  bonus += overlapRatio(fact.partnerBrands, query.partnerBrands) * 0.14;
  bonus += overlapRatio(fact.certifications, query.certifications) * 0.12;
  bonus += productTagOverlapRatio([...fact.productCategories, ...fact.techSpecTags], query.productTags) * 0.12;
  bonus += overlapRatio(fact.applicationSegments, query.applicationSegments) * 0.08;
  const roleHints = query.preferredTradeRoles ?? query.tradeRoles;
  if (roleHints?.some((r) => foldRecallText(r) === foldRecallText(fact.tradeRole))) {
    bonus += 0.08;
  }
  if (fact.roleEmailBuckets.procurement.length > 0 || fact.supplierPortalUrl) {
    bonus += 0.04;
  }
  return clamp01(bonus);
}

/**
 * Pure deterministic anti-collision fairness ranker:
 * combines objective relevance (optional 1024d cosine similarity + structured signals + trust tier)
 * with freshness decay (`hot > warm > cold`) and HMAC cooldown down-ranking so crowded domains are
 * automatically de-prioritized without revealing tenant identities.
 */
export function rankSharedPoolCandidates(input: {
  readonly rows: readonly EntityGraphRecallRow[];
  readonly cooldownByDomain: ReadonlyMap<string, DomainCooldownStatus>;
  readonly query: SharedPoolRecallQuery;
  readonly nowMs?: number;
}): SharedPoolRecallResult {
  const nowMs = input.nowMs ?? input.query.nowMs ?? Date.now();
  const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, input.query.limit ?? DEFAULT_RECALL_LIMIT));

  let hotCount = 0;
  let warmCount = 0;
  let coldCount = 0;
  let cooledDownCount = 0;
  const ranked: SharedPoolRecallCandidate[] = [];
  const needsVerification = new Set<ObjectiveCompanyProfile>();

  // A stale duplicate must neither replace a current source nor force it into verification.
  const selected = new Map<string, EntityGraphRecallRow>();
  for (const row of input.rows) {
    const key = JSON.stringify([row.fact.domain, row.fact.entityId]);
    const prior = selected.get(key);
    if (prior) {
      const current = sharedFactCurrent(row.fact, nowMs);
      const previous = sharedFactCurrent(prior.fact, nowMs);
      if (current !== previous ? !current : Date.parse(row.fact.observedAt) <= Date.parse(prior.fact.observedAt)) continue;
    }
    selected.set(key, row);
  }
  for (const row of selected.values()) {
    const { fact, similarityScore } = row;
    const evidence = assessSharedPoolEvidence(fact, { ...input.query, nowMs });
    if (evidence.productMatch === 'none') continue;
    if (input.query.question && (!evidence.current || evidence.marketNeedsVerification || evidence.productMatch !== 'direct')) continue;
    const freshnessTier = classifyFreshnessTier(fact.lastVerifiedAt, nowMs);
    const cooldown = input.cooldownByDomain.get(fact.domain) ?? EMPTY_COOLDOWN;
    if (cooldown.cooledDown) cooledDownCount += 1;
    if (input.query.excludeCooledDown && cooldown.cooledDown) continue;


    if (freshnessTier === 'hot') hotCount += 1;
    else if (freshnessTier === 'warm') warmCount += 1;
    else coldCount += 1;

    const structured = computeStructuredRelevance(fact, input.query);
    const relevanceScore =
      similarityScore !== null
        ? round4(clamp01(0.55 * clamp01(similarityScore) + 0.45 * clamp01(0.4 + structured)))
        : round4(clamp01(0.42 + structured));

    const fairness = cooldownFairnessFactor(cooldown);
    const fairnessRankScore = round4(
      relevanceScore * freshnessMultiplier(freshnessTier) * fairness.multiplier,
    );

    const profile: ObjectiveCompanyProfile = evidence.current ? projectEntityGraphToObjectiveProfile(fact, {
      nowMs,
      cooldownFlagged: cooldown.cooledDown,
      distinctWorkspaces30d: cooldown.distinctWorkspaces30d,
      retryAfterDays: cooldown.retryAfterDays,
    }) : {
      domain: fact.domain, entityId: fact.entityId, factVersionHash: fact.factVersionHash,
      freshnessTier, cooldownFlagged: cooldown.cooledDown,
      legalName: null, country: null, tradeRole: 'unknown', summary: null,
      productTags: [], certifications: [], partnerBrands: [], roleEmails: [], supplierPortalUrl: null,
    };

    if (evidence.productMatch === 'family' || evidence.marketNeedsVerification) needsVerification.add(profile);
    const skipCrawl = evidence.current && !needsVerification.has(profile) && isFactCompleteForSkipCrawl({
      freshnessTier,
      websiteSummary: fact.websiteSummary,
      tradeRole: fact.tradeRole,
    });
    ranked.push({
      profile,
      freshnessTier,
      skipCrawl,
      needsAsyncRefresh: !skipCrawl,
      similarityScore: similarityScore !== null ? round4(similarityScore) : null,
      relevanceScore,
      fairnessRankScore,
      cooldown,
      competitionHint: fairness.hint,
    });
  }

  ranked.sort((a, b) => {
    const aNeedsVerification = needsVerification.has(a.profile);
    const bNeedsVerification = needsVerification.has(b.profile);
    if (aNeedsVerification !== bNeedsVerification) return aNeedsVerification ? 1 : -1;
    if (b.fairnessRankScore !== a.fairnessRankScore) return b.fairnessRankScore - a.fairnessRankScore;
    const tierA = a.profile.sourceTrustTier ?? 4;
    const tierB = b.profile.sourceTrustTier ?? 4;
    if (tierA !== tierB) return tierA - tierB;
    return a.profile.domain < b.profile.domain ? -1 : a.profile.domain > b.profile.domain ? 1 : 0;
  });

  return {
    candidates: ranked.slice(0, limit),
    totalScanned: input.rows.length,
    hotCount,
    warmCount,
    coldCount,
    cooledDownCount,
    degraded: false,
  };
}

/**
 * L0 Shared-Pool Recall Service querying `platform_shared.company_fact` (read-only via `app_user`)
 * and joining HMAC-hashed `platform_shared.domain_cooldown_touch` fairness signals.
 */
export class SharedPoolRecallService implements SharedPoolRecallPort {
  constructor(
    private readonly repository: EntityGraphRepository,
    private readonly cooldownService?: DomainCooldownService,
  ) {}

  async recallCandidates(query: SharedPoolRecallQuery): Promise<SharedPoolRecallResult> {
    const nowMs = query.nowMs ?? Date.now();
    const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, query.limit ?? DEFAULT_RECALL_LIMIT));
    const window = query.question ? evidenceWindow(limit) : limit;
    const vector = query.queryEmbedding?.vector;
    if (query.question && (!vector || vector.length !== 1024 ||
        !vector.every((v) => Number.isFinite(v) && Math.abs(v) <= 65504) ||
        !vector.some((v) => Math.abs(v) > 2 ** -25))) {
      return { candidates: [], totalScanned: 0, hotCount: 0, warmCount: 0, coldCount: 0, cooledDownCount: 0, degraded: true };
    }
    const familyTerms = productFamilyVerificationTerms(query.productIntent);
    // Over-fetch slightly so down-ranked/excluded crowded domains still yield full target limit.
    const scanLimit = Math.min(MAX_RECALL_LIMIT, Math.max(window, Math.ceil(window * 1.5)));

    const filter: EntityGraphRecallFilter = {
      countries: query.countries,
      tradeRoles: query.tradeRoles,
      excludedTradeRoles: query.excludedTradeRoles,
      partnerBrands: query.partnerBrands,
      certifications: query.certifications,
      productTags: query.productTags,
      directProductTerms: query.productIntent ? directProductTerms(query.productIntent) : undefined,
      applicationSegments: query.applicationSegments,
      keywords: query.keywords,
      queryEmbedding: query.queryEmbedding,
      includeWarm: query.includeWarm ?? true,
      includeCold: query.includeCold ?? false,
      limit: scanLimit,
      nowMs,
    };
    let rows: readonly EntityGraphRecallRow[];
    try {
      rows = await this.repository.recallByFilters(filter);
    } catch {
      return {
        candidates: [],
        totalScanned: 0,
        hotCount: 0,
        warmCount: 0,
        coldCount: 0,
        cooledDownCount: 0,
        degraded: true,
      };
    }

    if (familyTerms.length && query.productTags?.length && rows.length < scanLimit) {
      // Retain the original shortlist before filling free slots with product family candidates.
      const known = new Set(rows.map(({ fact }) => fact.domain));
      const more = await this.repository.recallByFilters({
        ...filter,
        productTags: [...query.productTags, ...familyTerms],
        directProductTerms: undefined,
      }).catch(() => []);
      rows = [...rows, ...more.filter(({ fact }) => !known.has(fact.domain)).slice(0, scanLimit - rows.length)];
    }

    const cooldownByDomain = new Map<string, DomainCooldownStatus>();
    let cooldownDegraded = false;
    if (this.cooldownService && this.cooldownService.isConfigured() && rows.length > 0) {
      for (let i = 0; i < rows.length; i += COOLDOWN_CHECK_CONCURRENCY) {
        const batch = rows.slice(i, i + COOLDOWN_CHECK_CONCURRENCY);
        const settled = await Promise.all(
          batch.map(async ({ fact }) => {
            const status = await this.cooldownService!.checkCooldown(fact.domain, {
              nowMs,
              category: query.cooldownCategory,
            });
            return { domain: fact.domain, status };
          }),
        );
        for (const item of settled) {
          if (item.status.degraded) cooldownDegraded = true;
          cooldownByDomain.set(item.domain, item.status);
        }
      }
    }

    const result = rankSharedPoolCandidates({ rows, cooldownByDomain, query: { ...query, limit: window }, nowMs });
    if (query.question) {
      const candidates = await selectAnswerEvidence(
        query.question, 'company', result.candidates,
        ({ profile: p }) => ({
          title: p.legalName ?? p.domain,
          text: JSON.stringify({
            country: p.country, role: p.tradeRole, summary: p.summary, products: p.productTags,
            applications: p.applicationSegments, certifications: p.certifications,
            brands: p.partnerBrands, markets: p.endMarkets,
          }),
        }),
      );
      return { ...result, candidates: candidates?.slice(0, limit) ?? [], degraded: cooldownDegraded || candidates === null };
    }
    return cooldownDegraded ? { ...result, degraded: true } : result;
  }
}
