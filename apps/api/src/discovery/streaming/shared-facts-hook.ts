import { sharedFactCurrent } from '../shared-pool-evidence';
import { HARRIER_EMBEDDING_MODEL, type EmbeddingsClient } from '../../infra-clients/embeddings.client';
import type { EntityGraphQueryEmbedding } from '../../shared-facts/entity-graph-types';
import type { SalesHomepage } from '../../shared-facts/website-sales-evidence';
import { PrismaClient } from '@prisma/client';
import Redis, { type RedisOptions } from 'ioredis';
import {
  buildEntityGraphEmbeddingText,
  classifyFreshnessTier,
  DEFAULT_COOLDOWN_THRESHOLD,
  DEFAULT_GREEN_FACT_TTL_DAYS,
  DomainCooldownService,
  EMBEDDING_DIMENSIONS,
  entityGraphFactToGreenCompanyFact,
  InMemoryDomainCooldownBackend,
  InMemoryEntityGraphRepository,
  InMemorySharedFactRepository,
  isFactCompleteForSkipCrawl,
  normalizeCompanyDomain,
  PostgresDomainCooldownBackend,
  PostgresEntityGraphRepository,
  PostgresSharedFactRepository,
  RedisDomainCooldownBackend,
  RedisSharedFactRepository,
  sanitizeEntityGraphFact,
  SharedGreenFactStore,
  type DomainCooldownBackend,
  type DomainCooldownStatus,
  type EntityGraphFact,
  type EntityGraphRepository,
  type EntityGraphSanitizeInput,
  type FreshnessTier,
  type GreenCompanyFact,
  type GreenFactSourceKind,
  type PlatformSharedSqlClient,
  type SharedFactRepository,
  type SharedFactWriteOutcome,
} from '../../shared-facts';
import {
  SharedPoolRecallService,
  type SharedPoolRecallPort,
  type SharedPoolRecallQuery,
  type SharedPoolRecallResult,
} from '../shared-pool-recall';
import type { StreamingCompanyExtraction } from './raw-http-extractor';

export type SharedGreenFactsMode = 'off' | 'readonly' | 'on';

export { normalizeCompanyDomain } from '../../shared-facts';

const REDIS_TIMEOUT_MS = 1_500;
const L0_INSPECT_CONCURRENCY = 8;

const EMPTY_COOLDOWN: DomainCooldownStatus = Object.freeze({
  cooledDown: false,
  distinctWorkspaces30d: 0,
  retryAfterDays: 0,
  advisoryOnly: true,
});

export interface SharedFactsRedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxMode: 'PX', ttlMs: number): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  zremrangebyscore(key: string, min: string | number, max: string | number): Promise<number>;
  zadd(key: string, score: number, member: string): Promise<number | string>;
  pexpire(key: string, milliseconds: number): Promise<number>;
  zcard(key: string): Promise<number>;
  zrange(key: string, start: number, stop: number, withScores: 'WITHSCORES'): Promise<string[]>;
  connect?(): Promise<void>;
  on(event: 'error', listener: () => void): unknown;
  quit(): Promise<unknown>;
  disconnect(): void;
}

/** Structural port for optional 1024d entity-graph embeddings (avoids cross-module coupling). */
export type SharedFactsEmbeddingsPort = Pick<EmbeddingsClient, 'model' | 'version' | 'embed' | 'embedQuery'>;

export type SharedFactsRedisFactory = (url: string, options: RedisOptions) => SharedFactsRedisLike;

export interface L0DomainAdvisory {
  readonly sharedFactAvailable: boolean;
  readonly cooldown: DomainCooldownStatus;
}

export const EMPTY_L1_PREFETCH: L1PreFetchOutcome = Object.freeze({
  hit: false, fact: null, syntheticExtraction: null, cooldown: EMPTY_COOLDOWN,
});

export interface L1PreFetchOutcome {
  readonly fallbackSummary?: string;
  readonly fallbackFact?: GreenCompanyFact;
  readonly hit: boolean;
  readonly fact: GreenCompanyFact | null;
  readonly syntheticExtraction: StreamingCompanyExtraction | null;
  readonly cooldown: DomainCooldownStatus;
  readonly freshnessTier?: FreshnessTier | null;
  readonly skipCrawl?: boolean;
  readonly factVersionHash?: string | null;
  readonly entityFact?: EntityGraphFact | null;
}

/** Unconditional live-company objective write-back DTO (Wave 2 Pillar 1). */
export interface WriteObjectiveProfileInput extends EntityGraphSanitizeInput {
  readonly isImportedBuyer: boolean;
  readonly sourceKind?: GreenFactSourceKind;
  readonly now?: Date;
}

export function resolveSharedGreenFactsMode(
  env: NodeJS.ProcessEnv = process.env,
): SharedGreenFactsMode {
  const raw = env.ADR003_SHARED_GREEN_FACTS?.trim().toLowerCase();
  if (!raw || raw === 'off' || raw === 'false' || raw === '0') return 'off';
  if (raw === 'on' || raw === 'true' || raw === '1') return 'on';
  if (raw === 'readonly' || raw === 'shadow' || raw === 'observe') return 'readonly';
  return 'off';
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveOptionalRedisUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'redis:' || parsed.protocol === 'rediss:') return raw;
  } catch {
    // Ignore malformed optional REDIS_URL; fall back to in-memory store.
  }
  return null;
}

function buildReusableFitTextFromGreenFact(fact: GreenCompanyFact): string {
  const sections: string[] = [];
  if (fact.legalName) sections.push(`Company: ${fact.legalName}`);
  if (fact.country) sections.push(`Country: ${fact.country}`);
  if (fact.tradeRole !== 'unknown') sections.push(`Trade role: ${fact.tradeRole}`);
  if (fact.websiteSummary) sections.push(fact.websiteSummary);
  if (fact.productCategories.length > 0) {
    sections.push(`Products: ${fact.productCategories.join(', ')}`);
  }
  return sections.join('\n').trim();
}

/**
 * Projects a verified zero-PII ADR-003 Layer 1 `GreenCompanyFact` into a synthetic
 * `StreamingCompanyExtraction` so L1 can skip HTTP/Crawl4AI network fetches while
 * preserving `fit-v3` evidence quality and strict zero-PII compliance.
 */
export function greenFactToStreamingExtraction(fact: GreenCompanyFact): StreamingCompanyExtraction {
  const socialLinks = fact.linkedinCompanyUrl ? [fact.linkedinCompanyUrl] : [];
  return {
    domain: fact.domain,
    homepageUrl: fact.homepageUrl,
    fetchMethod: 'skipped',
    usedCrawl4aiFallback: false,
    usedWwwRetry: false,
    pdfSkipped: false,
    robotsBlocked: false,
    title: fact.legalName,
    metaDescription: fact.websiteSummary,
    visibleText: buildReusableFitTextFromGreenFact(fact),
    jsonLd: {
      organizationNames: fact.legalName ? [fact.legalName] : [],
      descriptions: fact.websiteSummary ? [fact.websiteSummary] : [],
      emails: [...fact.roleEmails],
      phones: [...fact.switchboardPhones],
      socialLinks,
      products: [...fact.productCategories],
      jobPostings: [],
    },
    channels: {
      roleEmails: [...fact.roleEmails],
      otherEmails: [],
      phones: [...fact.switchboardPhones],
      ...(fact.switchboardPhoneContexts
        ? { phoneContexts: { ...fact.switchboardPhoneContexts } }
        : {}),
      socialLinks,
      hasInquiryForm: Boolean(fact.inquiryFormUrl),
      contactFormUrl: fact.inquiryFormUrl,
      contactPageUrl: fact.contactPageUrl,
      impressumUrl: fact.impressumUrl,
      careersPageUrl: null,
    },
    pagesFetched: [fact.homepageUrl],
    failureReason: null,
  };
}

export type SharedFactsBackendKind = 'postgres' | 'redis' | 'memory';

export interface SharedFactsDiagnostics {
  readonly mode: SharedGreenFactsMode;
  readonly backendKind: SharedFactsBackendKind;
  readonly pgReaderConfigured: boolean;
  readonly pgWriterConfigured: boolean;
  readonly redisFallbackConfigured: boolean;
  readonly cooldownConfigured: boolean;
}

export interface CreateSharedFactsHookOptions {
  readonly redisFactory?: SharedFactsRedisFactory;
  readonly pgReader?: PlatformSharedSqlClient;
  readonly pgWriter?: PlatformSharedSqlClient;
  readonly pgClientFactory?: (datasourceUrl: string) => PlatformSharedSqlClient & { $disconnect(): Promise<void> };
  readonly embeddings?: SharedFactsEmbeddingsPort;
}

export interface SharedFactsStreamingHookOptions {
  readonly mode: SharedGreenFactsMode;
  readonly factStore: SharedGreenFactStore;
  readonly cooldownService: DomainCooldownService;
  readonly entityGraphRepo?: EntityGraphRepository;
  readonly embeddings?: SharedFactsEmbeddingsPort;
  readonly defaultTtlDays?: number;
  readonly backendKind?: SharedFactsBackendKind;
  readonly pgReaderConfigured?: boolean;
  readonly pgWriterConfigured?: boolean;
  readonly redisFallbackConfigured?: boolean;
  readonly closeClient?: () => Promise<void>;
}

function derivePreferredFetchStrategy(extraction: StreamingCompanyExtraction): string {
  if (extraction.usedCrawl4aiFallback) return 'crawl4ai';
  if (extraction.usedWwwRetry) return 'raw_http_www';
  return extraction.fetchMethod;
}

function extractPassiveDnsMetadata(extraction: StreamingCompanyExtraction): {
  mxProvider: string | null;
  mailSecurity: Record<string, unknown> | null;
} {
  const dns = extraction.passiveDns as Record<string, unknown> | null | undefined;
  if (!dns || typeof dns !== 'object') return { mxProvider: null, mailSecurity: null };
  const mxProvider = typeof dns.mxProvider === 'string' ? dns.mxProvider : null;
  const mxHosts = Array.isArray(dns.mxRecords)
    ? dns.mxRecords.filter((x): x is string => typeof x === 'string')
    : undefined;
  const hasSec = typeof dns.hasSpf === 'boolean' || typeof dns.hasDmarc === 'boolean' || Boolean(mxHosts?.length);
  return {
    mxProvider,
    mailSecurity: hasSec
      ? {
          ...(typeof dns.hasSpf === 'boolean' ? { spf: dns.hasSpf } : {}),
          ...(typeof dns.hasDmarc === 'boolean' ? { dmarc: dns.hasDmarc } : {}),
          ...(mxHosts ? { mxHosts } : {}),
        }
      : null,
  };
}

export class SharedFactsStreamingHook implements SharedPoolRecallPort {
  private readonly mode: SharedGreenFactsMode;
  private readonly factStore: SharedGreenFactStore;
  private readonly cooldownService: DomainCooldownService;
  private readonly entityGraphRepo: EntityGraphRepository;
  private readonly dedicatedEntityGraphRepo: boolean;
  private readonly embeddings?: SharedFactsEmbeddingsPort;
  private readonly pendingEmbeddings = new Set<Promise<void>>();
  private readonly recallService: SharedPoolRecallService;
  private readonly defaultTtlDays: number;
  private readonly backendKind: SharedFactsBackendKind;
  private readonly pgReaderConfigured: boolean;
  private readonly pgWriterConfigured: boolean;
  private readonly redisFallbackConfigured: boolean;
  private readonly closeClient?: () => Promise<void>;

  constructor(options: SharedFactsStreamingHookOptions) {
    this.mode = options.mode;
    this.factStore = options.factStore;
    this.cooldownService = options.cooldownService;
    this.dedicatedEntityGraphRepo = Boolean(options.entityGraphRepo);
    this.entityGraphRepo = options.entityGraphRepo ?? new InMemoryEntityGraphRepository();
    this.embeddings = options.embeddings;
    this.recallService = new SharedPoolRecallService(this.entityGraphRepo, this.cooldownService);
    this.defaultTtlDays = options.defaultTtlDays ?? DEFAULT_GREEN_FACT_TTL_DAYS;
    this.backendKind = options.backendKind ?? 'memory';
    this.pgReaderConfigured = options.pgReaderConfigured ?? false;
    this.pgWriterConfigured = options.pgWriterConfigured ?? false;
    this.redisFallbackConfigured = options.redisFallbackConfigured ?? false;
    this.closeClient = options.closeClient;
  }

  getMode(): SharedGreenFactsMode {
    return this.mode;
  }

  getDiagnostics(): SharedFactsDiagnostics {
    return {
      mode: this.mode,
      backendKind: this.backendKind,
      pgReaderConfigured: this.pgReaderConfigured,
      pgWriterConfigured: this.pgWriterConfigured,
      redisFallbackConfigured: this.redisFallbackConfigured,
      cooldownConfigured: this.cooldownService.isConfigured(),
    };
  }

  isEnabled(): boolean {
    return this.mode !== 'off';
  }

  canWrite(): boolean {
    return this.mode === 'on';
  }

  getEntityGraphRepository(): EntityGraphRepository {
    return this.entityGraphRepo;
  }

  async embedQueryText(text: string, workspaceId?: string,
    authorizeExternalAction?: () => Promise<boolean>): Promise<EntityGraphQueryEmbedding | null> {
    if (!this.isEnabled() || !this.embeddings) return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    try {
      const vec = await this.embeddings.embedQuery(trimmed, 'buyer_company', AbortSignal.timeout(5_000), workspaceId,
        authorizeExternalAction);
      if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS || !vec.every(Number.isFinite)) {
        return null;
      }
      return {
        vector: vec,
        model: this.embeddings.model.trim().slice(0, 80) || 'embeddings',
        version: this.embeddings.version.trim().slice(0, 64) || 'v1',
        rankOnly: this.embeddings.model === HARRIER_EMBEDDING_MODEL,
      };
    } catch {
      return null;
    }
  }

  private scheduleAsyncEmbeddingUpdate(fact: EntityGraphFact, authorizeExternalAction?: () => Promise<boolean>): void {
    if (!this.canWrite() || !this.embeddings || fact.embedding) return;
    const embedText = buildEntityGraphEmbeddingText(fact);
    if (!embedText) return;
    const client = this.embeddings;
    const task = (async () => {
      const vectors = await client.embed([embedText], AbortSignal.timeout(8_000), undefined, authorizeExternalAction);
      const vec = vectors[0];
      if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS || !vec.every(Number.isFinite)) {
        return;
      }
      await this.entityGraphRepo.upsertEntityGraphFact(
        {
          ...fact,
          embedding: vec,
          embedModel: client.model?.trim().slice(0, 80) || 'embeddings',
          embedVersion: client.version?.trim().slice(0, 64) || 'v1',
        },
        { nowMs: Date.now(), allowHistoricalWarm: true },
      );
    })()
      .catch(() => undefined)
      .finally(() => {
        this.pendingEmbeddings.delete(task);
      });
    this.pendingEmbeddings.add(task);
  }

  async recallCandidates(query: SharedPoolRecallQuery): Promise<SharedPoolRecallResult> {
    if (!this.isEnabled()) {
      return {
        candidates: [],
        totalScanned: 0,
        hotCount: 0,
        warmCount: 0,
        coldCount: 0,
        cooledDownCount: 0,
        degraded: false,
      };
    }
    if (query.question && query.queryEmbedding === undefined) {
      const queryEmbedding = await this.embedQueryText(query.question.text, query.question.workspaceId);
      return this.recallService.recallCandidates({ ...query, queryEmbedding });
    }
    return this.recallService.recallCandidates(query);
  }

  async inspectL0Domains(
    domains: readonly (string | null | undefined)[],
    nowMs = Date.now(),
    category?: string | null,
  ): Promise<Map<string, L0DomainAdvisory>> {
    const out = new Map<string, L0DomainAdvisory>();
    if (!this.isEnabled()) return out;

    const normalized = [...new Set(domains.map((d) => normalizeCompanyDomain(d)).filter((d): d is string => d !== null))];
    for (let i = 0; i < normalized.length; i += L0_INSPECT_CONCURRENCY) {
      const batch = normalized.slice(i, i + L0_INSPECT_CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (domain) => {
          const [fact, cooldown] = await Promise.all([
            this.readActiveFact(domain, nowMs),
            this.cooldownService.checkCooldown(domain, { nowMs, category }),
          ]);
          return { domain, sharedFactAvailable: fact !== null, cooldown };
        }),
      );
      for (const item of settled) {
        out.set(item.domain, {
          sharedFactAvailable: item.sharedFactAvailable,
          cooldown: item.cooldown,
        });
      }
    }
    return out;
  }

  private async readActiveFact(
    normalizedDomain: string,
    nowMs: number,
  ): Promise<{ green: GreenCompanyFact; entity: EntityGraphFact | null } | null> {
    const entity = await this.entityGraphRepo.getByDomain(normalizedDomain, { nowMs, includeExpired: true }).catch(() => null);
    const active = entity && sharedFactCurrent(entity, nowMs) ? entity : null;
    if (this.dedicatedEntityGraphRepo && active) {
      return { green: entityGraphFactToGreenCompanyFact(active), entity: active };
    }
    const green = await this.factStore.get(normalizedDomain, nowMs);
    if (!green || !sharedFactCurrent(green, nowMs)) return null;
    // Do not attribute an independent fallback observation to an older graph revision.
    return { green, entity: active?.observedAt === green.observedAt && active.sourceKind === green.sourceKind ? active : null };
  }

  async lookupL1PreFetch(input: {
    domain: string | null | undefined;
    nowMs?: number;
    category?: string | null;
  }): Promise<L1PreFetchOutcome> {
    if (!this.isEnabled()) {
      return EMPTY_L1_PREFETCH;
    }
    const domain = normalizeCompanyDomain(input.domain);
    if (!domain) {
      return EMPTY_L1_PREFETCH;
    }
    const nowMs = input.nowMs ?? Date.now();
    const [loaded, cooldown] = await Promise.all([
      this.readActiveFact(domain, nowMs),
      this.cooldownService.checkCooldown(domain, { nowMs, category: input.category }),
    ]);
    if (!loaded) {
      return { hit: false, fact: null, syntheticExtraction: null, cooldown };
    }
    const { green, entity } = loaded;
    const freshnessTier = entity ? classifyFreshnessTier(entity.lastVerifiedAt, nowMs) : 'hot';
    const isNotExpired = Date.parse(green.expiresAt) > nowMs;
    const isWebsiteFact = green.sourceKind === 'public_web' || green.sourceKind === 'public_web_streaming';
    const skipCrawl =
      isWebsiteFact &&
      isNotExpired &&
      isFactCompleteForSkipCrawl({
        freshnessTier,
        websiteSummary: green.websiteSummary,
        tradeRole: green.tradeRole,
      });
    if (!skipCrawl) {
      return {
        hit: false,
        fact: null,
        syntheticExtraction: null,
        cooldown,
        freshnessTier,
        skipCrawl: false,
        ...(isNotExpired && isWebsiteFact && green.websiteSummary
          ? { fallbackSummary: green.websiteSummary.slice(0, 1000), fallbackFact: green } : {}),
        factVersionHash: entity?.factVersionHash ?? null,
        entityFact: entity,
      };
    }
    return {
      hit: true,
      fact: green,
      syntheticExtraction: greenFactToStreamingExtraction(green),
      cooldown,
      freshnessTier,
      skipCrawl: true,
      factVersionHash: entity?.factVersionHash ?? null,
      entityFact: entity,
    };
  }

  /**
   * Unconditional full-objective write-back into the 7-layer `platform_shared.company_fact` graph.
   * NEVER gated on tenant `fitVerdict === 'match'`. Blocks `imported_buyer`, parked/404, and non-company domains.
   */
  async writeBackFromObjectiveProfile(
    input: WriteObjectiveProfileInput,
    authorizeExternalAction?: () => Promise<boolean>,
  ): Promise<SharedFactWriteOutcome | null> {
    if (!this.canWrite()) return null;
    const now = input.now ?? new Date();
    const sanitized = sanitizeEntityGraphFact(
      {
        ...input,
        sourceKind: input.sourceKind ?? 'public_web_streaming',
      },
      { now, ttlDays: this.defaultTtlDays },
    );
    if (!sanitized.accepted) {
      return {
        stored: false,
        degraded: false,
        reason: sanitized.reason,
        details: sanitized.details,
      };
    }
    return this.persistEntityGraphFact(sanitized.fact, sanitized.strippedPiiCount, sanitized.strippedReasons, now,
      authorizeExternalAction);
  }

  private async persistEntityGraphFact(
    fact: EntityGraphFact,
    strippedPiiCount: number,
    strippedReasons: readonly string[],
    now: Date,
    authorizeExternalAction?: () => Promise<boolean>,
  ): Promise<SharedFactWriteOutcome> {
    try {
      const res = await this.entityGraphRepo.upsertEntityGraphFact(fact, { nowMs: now.getTime() });
      const greenFact = entityGraphFactToGreenCompanyFact(res.fact);
      if (!res.written) {
        return {
          stored: false,
          degraded: false,
          reason: 'PREFERRED_FACT_RETAINED',
          details: 'The repository declined an expired or lower-priority observation.',
        };
      }
      this.scheduleAsyncEmbeddingUpdate(res.fact, authorizeExternalAction);
      return {
        stored: true,
        degraded: false,
        fact: greenFact,
        strippedPiiCount,
        strippedReasons,
      };
    } catch {
      const fallback = await this.factStore.putFromRaw(
        {
          domain: fact.domain,
          homepageUrl: fact.homepageUrl,
          legalName: fact.legalName,
          country: fact.country,
          tradeRole: fact.tradeRole,
          websiteSummary: fact.websiteSummary,
          emails: fact.roleEmails,
          phones: fact.switchboardPhones,
          ...(entityGraphFactToGreenCompanyFact(fact).switchboardPhoneContexts
            ? {
                switchboardPhoneContexts:
                  entityGraphFactToGreenCompanyFact(fact).switchboardPhoneContexts,
              }
            : {}),
          inquiryFormUrl: fact.inquiryFormUrl,
          contactPageUrl: fact.contactPageUrl,
          impressumUrl: fact.impressumUrl,
          linkedinCompanyUrl: fact.linkedinCompanyUrl,
          productCategories: fact.productCategories,
          sourceKind: fact.sourceKind,
        },
        { now, ttlDays: this.defaultTtlDays },
      );
      return fallback.stored ? { ...fallback, degraded: true } : { ...fallback, degraded: true };
    }
  }

  async writeBackFromStreamingExtraction(input: {
    domain: string | null | undefined;
    legalName?: string | null;
    country?: string | null;
    tradeRole?: string | null;
    extraction: StreamingCompanyExtraction;
    isImportedBuyer: boolean;
    channelExternalRefs?: readonly string[];
    companyAttributes?: Record<string, unknown> | null;
    now?: Date;
  }, authorizeExternalAction?: () => Promise<boolean>): Promise<SharedFactWriteOutcome | null> {
    if (!this.canWrite()) return null;
    if (input.extraction.fetchMethod === 'skipped' || input.extraction.pagesFetched.length === 0) {
      return null;
    }
    const now = input.now ?? new Date();
    const dnsMeta = extractPassiveDnsMetadata(input.extraction);
    const sharedPayload = {
      domain: input.domain,
      homepageUrl: input.extraction.homepageUrl,
      legalName: input.legalName ?? input.extraction.title,
      country: input.country ?? null,
      tradeRole: input.tradeRole ?? 'unknown',
      title: input.extraction.title,
      metaDescription: input.extraction.metaDescription,
      descriptionSnippets: input.extraction.jsonLd.descriptions,
      emails: input.extraction.channels.roleEmails,
      phones: input.extraction.channels.phones,
      ...(input.extraction.channels.phoneContexts
        ? { switchboardPhoneContexts: input.extraction.channels.phoneContexts }
        : {}),
      inquiryFormUrl: input.extraction.channels.contactFormUrl,
      contactPageUrl: input.extraction.channels.contactPageUrl,
      impressumUrl: input.extraction.channels.impressumUrl,
      socialLinks: input.extraction.channels.socialLinks,
      productCategories: input.extraction.jsonLd.products,
      sourceKind: 'public_web_streaming' as const,
      isImportedBuyer: input.isImportedBuyer,
      channelExternalRefs: input.channelExternalRefs,
      companyAttributes: input.companyAttributes ?? null,
    };
    const sanitized = sanitizeEntityGraphFact(
      {
        ...sharedPayload,
        roleEmails: input.extraction.channels.roleEmails,
        managementPageUrl: input.extraction.channels.statutoryDisclosureUrl ?? input.extraction.channels.impressumUrl,
        mxProvider: dnsMeta.mxProvider,
        mailSecurity: dnsMeta.mailSecurity,
        preferredFetchStrategy: derivePreferredFetchStrategy(input.extraction),
      },
      { now, ttlDays: this.defaultTtlDays },
    );
    if (!sanitized.accepted) {
      return { stored: false, degraded: false, reason: sanitized.reason, details: sanitized.details };
    }
    if (this.dedicatedEntityGraphRepo) {
      return this.persistEntityGraphFact(sanitized.fact, sanitized.strippedPiiCount, sanitized.strippedReasons, now,
        authorizeExternalAction);
    }
    const outcome = await this.factStore.putFromRaw(sharedPayload, { now, ttlDays: this.defaultTtlDays });
    if (outcome.stored) {
      await this.entityGraphRepo.upsertEntityGraphFact(sanitized.fact, { nowMs: now.getTime() }).catch(() => undefined);
    }
    return outcome;
  }

  async saveHomepageSalesEvidence(rawDomain: string, isImportedBuyer: boolean,
    page: SalesHomepage): Promise<void> {
    if (!this.canWrite() || isImportedBuyer) return;
    const domain = normalizeCompanyDomain(rawDomain);
    if (domain && !await this.entityGraphRepo.saveHomepageSalesEvidence(domain, page).catch(() => false)) {
      console.warn('[streaming-l1] homepage evidence write skipped');
    }
  }

  async recordDeadDomainSignal(input: {
    domain: string | null | undefined;
    reason: string;
    immediate?: boolean;
    now?: Date;
  }): Promise<EntityGraphFact | null> {
    if (!this.canWrite()) return null;
    const domain = normalizeCompanyDomain(input.domain);
    if (!domain) return null;
    return this.entityGraphRepo
      .recordHealthSignal(domain, 'dead_domain', input.reason, { now: input.now, immediate: input.immediate })
      .catch(() => null);
  }

  async recordHardBounceSignal(input: {
    domain: string | null | undefined;
    reason: string;
    immediate?: boolean;
    now?: Date;
  }): Promise<EntityGraphFact | null> {
    if (!this.canWrite()) return null;
    const domain = normalizeCompanyDomain(input.domain);
    if (!domain) return null;
    return this.entityGraphRepo
      .recordHealthSignal(domain, 'hard_bounce', input.reason, { now: input.now, immediate: input.immediate })
      .catch(() => null);
  }

  async recordQualifiedTouch(input: {
    domain: string | null | undefined;
    workspaceId: string;
    isImportedBuyer: boolean;
    nowMs?: number;
    category?: string | null;
  }): Promise<DomainCooldownStatus | null> {
    if (!this.canWrite() || input.isImportedBuyer) return null;
    return this.cooldownService.recordTouch(input.domain, input.workspaceId, {
      nowMs: input.nowMs,
      category: input.category,
    });
  }

  async close(): Promise<void> {
    if (this.pendingEmbeddings.size > 0) {
      await Promise.allSettled([...this.pendingEmbeddings]);
    }
    if (this.closeClient) await this.closeClient();
  }
}

type OwnedDisconnectableClient = { $disconnect(): Promise<void> };

const FORBIDDEN_SCOPED_USERNAMES = new Set(['global', 'app_user', 'postgres']);

function resolveOptionalPostgresUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return null;
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') return null;
    return trimmed;
  } catch {
    return null;
  }
}

function resolveOptionalScopedPostgresUrl(raw: string | undefined): string | null {
  const url = resolveOptionalPostgresUrl(raw);
  if (!url) return null;
  try {
    const username = decodeURIComponent(new URL(url).username);
    if (!username || FORBIDDEN_SCOPED_USERNAMES.has(username)) return null;
    return url;
  } catch {
    return null;
  }
}

function createRedisFallbackClient(
  redisUrl: string | null,
  redisFactory: SharedFactsRedisFactory,
): SharedFactsRedisLike | null {
  if (!redisUrl) return null;
  const raw = redisFactory(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: REDIS_TIMEOUT_MS,
    commandTimeout: REDIS_TIMEOUT_MS,
    enableOfflineQueue: false,
    ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
  });
  raw.on('error', () => {});
  const initialConnect =
    typeof raw.connect === 'function'
      ? Promise.resolve(raw.connect()).catch(() => undefined)
      : null;
  if (!initialConnect) return raw;
  const ready = async () => {
    await initialConnect;
  };
  return {
    get: async (key) => { await ready(); return raw.get(key); },
    set: async (key, value, pxMode, ttlMs) => { await ready(); return raw.set(key, value, pxMode, ttlMs); },
    del: async (...keys) => { await ready(); return raw.del(...keys); },
    zremrangebyscore: async (key, min, max) => { await ready(); return raw.zremrangebyscore(key, min, max); },
    zadd: async (key, score, member) => { await ready(); return raw.zadd(key, score, member); },
    pexpire: async (key, milliseconds) => { await ready(); return raw.pexpire(key, milliseconds); },
    zcard: async (key) => { await ready(); return raw.zcard(key); },
    zrange: async (key, start, stop, withScores) => { await ready(); return raw.zrange(key, start, stop, withScores); },
    connect: () => raw.connect!(),
    on: (event, listener) => raw.on(event, listener),
    quit: () => raw.quit(),
    disconnect: () => raw.disconnect(),
  };
}

function resolvePgClientsFromEnv(
  env: NodeJS.ProcessEnv,
  mode: SharedGreenFactsMode,
  options: CreateSharedFactsHookOptions,
): {
  pgReader?: PlatformSharedSqlClient;
  pgWriter?: PlatformSharedSqlClient;
  ownedClients: OwnedDisconnectableClient[];
} {
  const makeClient =
    options.pgClientFactory ?? ((datasourceUrl: string) => new PrismaClient({ datasourceUrl }));
  const ownedClients: OwnedDisconnectableClient[] = [];

  let pgReader = options.pgReader;
  if (!pgReader) {
    const appUrl = resolveOptionalPostgresUrl(env.APP_DATABASE_URL);
    if (appUrl) {
      const client = makeClient(appUrl);
      pgReader = client;
      ownedClients.push(client);
    }
  }

  let pgWriter = options.pgWriter;
  if (!pgWriter && mode === 'on') {
    const workerOpsUrl = resolveOptionalScopedPostgresUrl(env.CUSTOMER_WORKER_OPS_DATABASE_URL);
    if (workerOpsUrl) {
      const client = makeClient(workerOpsUrl);
      pgWriter = client;
      ownedClients.push(client);
    }
  }

  return { pgReader, pgWriter, ownedClients };
}

export function createSharedFactsHookFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  redisFactoryOrOptions: SharedFactsRedisFactory | CreateSharedFactsHookOptions = {},
): SharedFactsStreamingHook {
  const options: CreateSharedFactsHookOptions =
    typeof redisFactoryOrOptions === 'function'
      ? { redisFactory: redisFactoryOrOptions }
      : redisFactoryOrOptions;
  const redisFactory: SharedFactsRedisFactory =
    options.redisFactory ?? ((url, opts) => new Redis(url, opts));

  const mode = resolveSharedGreenFactsMode(env);
  const embeddings = env.SHARED_POOL_EMBEDDINGS_ENABLED?.trim().toLowerCase() === 'false'
    ? undefined : options.embeddings;
  const ttlDays = parsePositiveIntEnv(env.ADR003_GREEN_FACT_TTL_DAYS, DEFAULT_GREEN_FACT_TTL_DAYS);
  const threshold = parsePositiveIntEnv(
    env.ADR003_DOMAIN_COOLDOWN_THRESHOLD,
    DEFAULT_COOLDOWN_THRESHOLD,
  );
  const pepper = env.ADR003_DOMAIN_COOLDOWN_PEPPER ?? null;
  const inMemoryFactRepo = new InMemorySharedFactRepository();
  const inMemoryCooldown = new InMemoryDomainCooldownBackend();

  if (mode === 'off') {
    return new SharedFactsStreamingHook({
      mode: 'off',
      backendKind: 'memory',
      factStore: new SharedGreenFactStore(inMemoryFactRepo),
      cooldownService: new DomainCooldownService({
        pepper,
        backend: inMemoryCooldown,
        fallbackBackend: inMemoryCooldown,
        maxDistinctWorkspaces30d: threshold,
      }),
      defaultTtlDays: ttlDays,
    });
  }

  const redisClient = createRedisFallbackClient(resolveOptionalRedisUrl(env), redisFactory);
  const fallbackFactRepo: SharedFactRepository = redisClient
    ? new RedisSharedFactRepository(redisClient)
    : inMemoryFactRepo;
  const fallbackCooldownBackend: DomainCooldownBackend = redisClient
    ? new RedisDomainCooldownBackend(redisClient)
    : inMemoryCooldown;

  const { pgReader, pgWriter, ownedClients } = resolvePgClientsFromEnv(env, mode, options);
  const effectiveReader = pgReader ?? pgWriter;
  const backendKind: SharedFactsBackendKind = effectiveReader
    ? 'postgres'
    : redisClient
      ? 'redis'
      : 'memory';

  const primaryFactRepo: SharedFactRepository = effectiveReader
    ? new PostgresSharedFactRepository(effectiveReader, pgWriter)
    : fallbackFactRepo;
  const primaryCooldownBackend: DomainCooldownBackend = effectiveReader
    ? new PostgresDomainCooldownBackend(effectiveReader, pgWriter)
    : fallbackCooldownBackend;
  const entityGraphRepo: EntityGraphRepository | undefined = effectiveReader
    ? new PostgresEntityGraphRepository(effectiveReader, pgWriter)
    : undefined;

  const closeClient =
    ownedClients.length > 0 || redisClient
      ? async () => {
          const tasks: Promise<unknown>[] = ownedClients.map((c) =>
            c.$disconnect().catch(() => undefined),
          );
          if (redisClient) {
            tasks.push(
              redisClient.quit().catch(() => {
                redisClient.disconnect();
              }),
            );
          }
          await Promise.allSettled(tasks);
        }
      : undefined;

  return new SharedFactsStreamingHook({
    mode,
    backendKind,
    pgReaderConfigured: Boolean(effectiveReader),
    pgWriterConfigured: Boolean(pgWriter),
    redisFallbackConfigured: Boolean(redisClient),
    factStore: new SharedGreenFactStore(
      primaryFactRepo,
      effectiveReader ? fallbackFactRepo : inMemoryFactRepo,
    ),
    cooldownService: new DomainCooldownService({
      pepper,
      backend: primaryCooldownBackend,
      fallbackBackend: effectiveReader ? fallbackCooldownBackend : inMemoryCooldown,
      maxDistinctWorkspaces30d: threshold,
    }),
    ...(entityGraphRepo ? { entityGraphRepo } : {}),
    ...(embeddings ? { embeddings } : {}),
    defaultTtlDays: ttlDays,
    closeClient,
  });
}
