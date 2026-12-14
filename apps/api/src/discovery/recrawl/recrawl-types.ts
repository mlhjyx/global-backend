import { representativeLeadWhere } from '../../lead/lead-query-hygiene';
/**
 * Shared types, explicit free-source/tool whitelists, and PII-free telemetry contracts
 * for existing-company recrawl (`CompanyRecrawlService` + CLI).
 */

export const FREE_RECRAWL_SOURCE_KEYS = Object.freeze([
  'website',
  'directory',
  'ted',
  'openfda',
  'gleif',
  'vies',
  'wikidata',
  'companies_house',
  'inpi_rne',
  'decision_maker',
  'public_web',
  'social_presence',
] as const);

export type FreeRecrawlSourceKey = (typeof FREE_RECRAWL_SOURCE_KEYS)[number];

/**
 * Paid contact/email finders, paid email verifiers, and paid commercial search/registry
 * sources that MUST remain excluded by default regardless of `data_provider.status` in DB.
 */
export const PAID_RECRAWL_PROVIDER_KEYS = Object.freeze([
  'prospeo',
  'hunter',
  'apollo',
  'pdl',
  'findymail',
  'millionverifier',
  'emailable',
  'zerobounce',
  'truelist',
  'google_places',
  'opencorporates',
  'serper',
  'exa',
  'brave',
] as const);

export const PAID_RECRAWL_PROVIDER_SET: ReadonlySet<string> = new Set(
  PAID_RECRAWL_PROVIDER_KEYS,
);

export const PAID_EMAIL_VERIFIER_KEYS: ReadonlySet<string> = new Set([
  'millionverifier',
  'emailable',
  'zerobounce',
  'truelist',
]);

/**
 * Explicit allowlist of free / self-hosted broker tool IDs permitted by default during recrawl.
 * Any tool outside this set is fail-closed blocked unless both `allowPaidSources=true` AND
 * its owning paid source is explicitly listed in `--sources`.
 */
export const FREE_RECRAWL_TOOL_IDS = Object.freeze([
  'http.get',
  'web_origin.resolve',
  'crawl4ai.fetch',
  'crawl4ai.render',
  'searxng.search',
  'social.search',
  'social.fetch',
  'companies_house.search',
  'inpi_rne.search',
  'gleif.fetch',
  'vies.check',
  'wikidata.entity',
  'wikidata.sparql',
  'ted.search',
  'openfda.search',
  'smtp.rcpt_probe',
] as const);

export const FREE_RECRAWL_TOOL_ID_SET: ReadonlySet<string> = new Set(FREE_RECRAWL_TOOL_IDS);

/**
 * Narrow per-source mapping from an explicitly opted-in paid source key to the exact broker
 * tool IDs it may invoke. Enabling `--allow-paid-sources --sources serper` unlocks ONLY
 * Serper tools and never unlocks Exa, Google Places, or paid email verifiers.
 */
export const PAID_TOOL_IDS_BY_SOURCE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  serper: Object.freeze(['serper.search', 'social.search_serper']),
  exa: Object.freeze(['exa.search', 'social.search_exa_people']),
  brave: Object.freeze(['brave.search']),
  google_places: Object.freeze(['google_places.search', 'google_places.discover']),
  opencorporates: Object.freeze(['opencorporates.search']),
  hunter: Object.freeze(['contact_email.find.hunter', 'contact_enrichment.hunter']),
  prospeo: Object.freeze(['contact_email.find.prospeo', 'contact_enrichment.prospeo']),
  apollo: Object.freeze(['contact_enrichment.apollo']),
  pdl: Object.freeze(['contact_enrichment.pdl']),
  findymail: Object.freeze(['contact_enrichment.findymail']),
  millionverifier: Object.freeze(['contact_email.verify.millionverifier']),
  emailable: Object.freeze(['contact_email.verify.emailable']),
  zerobounce: Object.freeze(['contact_email.verify.zerobounce']),
  truelist: Object.freeze(['contact_email.verify.truelist']),
});

/**
 * Legacy flat view of known paid tool IDs (superset enforced by the free-tool allowlist above).
 */
export const PAID_RECRAWL_TOOL_IDS = Object.freeze([
  'social.search_serper',
  'social.search_exa_people',
  'serper.search',
  'exa.search',
  'brave.search',
  'google_places.search',
  'google_places.discover',
  'opencorporates.search',
  'contact_email.find.hunter',
  'contact_email.find.prospeo',
  'contact_email.verify.millionverifier',
  'contact_email.verify.emailable',
  'contact_email.verify.zerobounce',
  'contact_email.verify.truelist',
] as const);

export const PAID_RECRAWL_TOOL_ID_SET: ReadonlySet<string> = new Set(PAID_RECRAWL_TOOL_IDS);

export const FREE_CONTACT_ADAPTER_KEYS: ReadonlySet<string> = new Set([
  'decision_maker',
  'public_web',
  'companies_house',
  'inpi_rne',
  'social_presence',
  'ted',
  'openfda',
]);

export const FREE_ENRICHMENT_ADAPTER_KEYS: ReadonlySet<string> = new Set([
  'gleif',
  'vies',
  'wikidata',
]);

export const DEFAULT_RECRAWL_CONCURRENCY = 3;
export const MAX_RECRAWL_CONCURRENCY = 4;
export const DEFAULT_RECRAWL_DOMAIN_DELAY_MS = 2_000;
export const DEFAULT_RECRAWL_ANOMALY_WINDOW_SIZE = 20;
export const DEFAULT_RECRAWL_ANOMALY_FAILURE_RATE = 0.3;

export interface RecrawlTargetCompany {
  readonly leadId?: string;
  readonly icpId?: string;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly domain?: string | null;
  readonly country?: string | null;
}

export interface RecrawlLeadScope {
  readonly fitVerdicts: readonly string[];
  readonly queues: readonly string[];
  readonly buyerOnly: boolean;
}

export function recrawlLeadFilter(scope?: RecrawlLeadScope) {
  if (!scope) return undefined;
  const clauses: Array<Record<string, unknown>> = [];
  if (scope.fitVerdicts.length) clauses.push({ fitVerdict: { in: [...scope.fitVerdicts] } });
  if (scope.queues.length) {
    clauses.push({ queue: { in: [...scope.queues] } });
    if (!scope.fitVerdicts.length && !scope.queues.includes('sanctions_hold')) {
      clauses.push({ fitVerdict: { not: null } });
    }
  }
  if (scope.buyerOnly) {
    clauses.push({ fitVerdict: { in: ['match', 'weak'] }, queue: { in: ['recommended', 'needs_contact', 'needs_review'] } });
  }
  return clauses.length ? { leads: { some: { AND: [...clauses, representativeLeadWhere()] } } } : undefined;
}

export interface CompanyRecrawlOptions {
  readonly expectedInputDigest?: string;
  readonly leadScope?: RecrawlLeadScope;
  readonly batchId?: string;
  readonly dryRun: boolean;
  /** Explicit whitelist of sources to run. Defaults to `FREE_RECRAWL_SOURCE_KEYS`. */
  readonly sources: readonly string[];
  /** Explicit operator opt-in required before any paid source or paid tool may run. */
  readonly allowPaidSources: boolean;
  /** Bounded worker concurrency (`1..4`, default `3`). */
  readonly concurrency: number;
  /** Sliding-window sample count before anomaly auto-pause activates (default `20`). */
  readonly anomalyWindowSize?: number;
  /** Failure/incomplete rate threshold `[0..1]` triggering auto-pause (default `0.30`). */
  readonly anomalyFailureRateThreshold?: number;
  /** Optional path to JSONL checkpoint ledger (0600, PII-free). */
  readonly checkpointFile?: string | null;
  /** Optional pause trigger file path; when present on disk, stops gracefully after in-flight companies. */
  readonly pauseFile?: string | null;
  /** Re-process companies even if already recorded in checkpoint ledger. */
  readonly force?: boolean;
  /** Default false: skip suspected mainland China peers unless workspace targets CN. */
  readonly includeChinesePeers?: boolean;
  /** Default polite interval between requests to the same non-B2B domain (ms). Set 0 in offline tests. */
  readonly defaultDomainDelayMs?: number;
  /** Override per-domain delay for B2B robots-exception sites (default 5000ms). Set 0 in offline tests. */
  readonly b2bDomainDelayMs?: number;
  /** Override per-domain delay for social/archive sites (default 3000ms). Set 0 in offline tests. */
  readonly socialDomainDelayMs?: number;
  /** Override per-domain delay for INPI RNE (default 1000ms). Set 0 in offline tests. */
  readonly inpiDomainDelayMs?: number;
  /** Optional external abort signal for graceful cancellation. */
  readonly signal?: AbortSignal;
  /** Optional lock key for single-instance PostgreSQL advisory lock. */
  readonly lockKey?: string;
  /** Optional session-level DB URL for advisory lock acquisition (fail-closed on PgBouncer / port 6432). */
  readonly lockDatabaseUrl?: string | null;
  /** Skip advisory lock only in isolated unit/offline harness when explicitly configured. */
  readonly skipAdvisoryLock?: boolean;
  /** 第一档 ②：只消费已到期且 `HTTP_BLOCKED (consecutiveFailures === 1)` 的公司执行单次诚实复测。 */
  readonly retryDueBlocked?: boolean;
  /** 第一档 ①：批处理尾部等待真限流退避最小堆的最大时长（ms，默认 35 分钟）。 */
  readonly maxRateLimitDelayWaitMs?: number;
}

export type RecrawlCompanyStatus =
  | 'completed'
  | 'incomplete'
  | 'rate_limit_deferred'
  | 'dry_run'
  | 'skipped_no_source'
  | 'needs_reconciliation'
  | 'skipped_checkpoint'
  | 'skipped_suppressed'
  | 'skipped_cn_peer'
  | 'skipped_not_found'
  | 'skipped_cost_cap'
  | 'failed';

export type RecrawlStopReason =
  | 'completed'
  | 'incomplete'
  | 'already_running'
  | 'cost_cap_exceeded'
  | 'anomaly_rate_exceeded'
  | 'infra_unavailable'
  | 'paused'
  | 'signal';

export interface RecrawlSourceOutcome {
  readonly stage?: string;
  readonly replayed?: boolean;
  readonly partial?: boolean;
  readonly source: string;
  readonly attempted: boolean;
  readonly succeeded: boolean;
  readonly skippedReason?: string;
  readonly errorCode?: string;
  readonly rawRejected?: number;
  readonly rawSqlValidationRejected?: number;
}

/** Strictly PII-free per-company execution result & checkpoint record. */
export interface RecrawlCompanyResult {
  readonly inputDigest: string;
  readonly attemptId: string;
  readonly pendingStages?: readonly string[];
  readonly ts: string;
  readonly batchId: string;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly status: RecrawlCompanyStatus;
  readonly skipReason: string | null;
  readonly objectiveProfileReused: boolean;
  readonly fieldsBackfilled: readonly string[];
  readonly contactsCreated: number;
  readonly contactsMerged: number;
  readonly contactsModified: number;
  readonly existingOnly: number;
  readonly newContactChannels: number;
  readonly contactsVisible: number | null;
  readonly contactsSkippedSuppressed: number;
  readonly channelsWritten: number;
  readonly rawRejected: number;
  readonly rawSqlValidationRejected: number;
  readonly estimatedMicrousdDelta: number;
  readonly sources: readonly RecrawlSourceOutcome[];
  readonly errorCode: string | null;
  readonly nextRetryAtMs?: number;
  readonly rateLimitAttempt?: number;
}

export interface RecrawlSourceAggregate {
  readonly partial: number;
  readonly empty: number;
  readonly byReason: Readonly<Record<string, number>>;
  readonly source: string;
  readonly attempts: number;
  readonly successes: number;
  readonly failures: number;
  readonly skipped: number;
  readonly successRate: number;
  readonly rawRejected: number;
  readonly rawSqlValidationRejected: number;
}

export interface RecrawlCostSnapshot {
  readonly pricingBasis: 'official_list';
  readonly modelCalls: number;
  readonly failedModelCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly webSearchRequests: number;
  readonly paidToolCalls: number;
  readonly paidToolMicrousd: number;
  readonly paidToolUsd: number;
  /** Estimated total spend at official list prices plus paid external tool charges. */
  readonly estimatedMicrousd: number;
  readonly estimatedUsd: number;
  readonly estimatedOfficialUsd: number;
  /** Informational gateway-calibrated reference spend. */
  readonly estimatedGatewayMicrousd: number;
  readonly estimatedGatewayUsd: number;
  readonly byModel: Readonly<
    Record<
      string,
      {
        readonly calls: number;
        readonly failedCalls: number;
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens: number;
        readonly estimatedMicrousd: number;
        readonly estimatedGatewayMicrousd: number;
      }
    >
  >;
}

/** Strictly PII-free batch run summary emitted by `CompanyRecrawlService` and CLI. */
export interface RecrawlRunSummary {
  readonly inputDigest: string;
  readonly needsReconciliation: number;
  readonly unattempted: number;
  readonly batchId: string;
  readonly mode: 'dry_run' | 'execute';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly stopReason: RecrawlStopReason;
  readonly sources: readonly string[];
  readonly allowPaidSources: boolean;
  readonly totalTargets: number;
  readonly processed: number;
  readonly completed: number;
  readonly incomplete: number;
  readonly dryRunPlanned: number;
  readonly failed: number;
  readonly skippedByReason: Readonly<Record<string, number>>;
  readonly objectiveProfileCacheHits: number;
  readonly fieldsBackfilledTotal: number;
  readonly fieldsBackfilledByField: Readonly<Record<string, number>>;
  readonly contactsCreated: number;
  readonly contactsMerged: number;
  readonly contactsModified: number;
  readonly existingOnly: number;
  readonly newContactChannels: number;
  readonly contactsVisible: number | null;
  readonly contactsSkippedSuppressed: number;
  readonly channelsWritten: number;
  readonly rawRejectedTotal: number;
  readonly rawSqlValidationRejectedTotal: number;
  readonly paidToolCallsBlocked: Readonly<Record<string, number>>;
  readonly perSource: readonly RecrawlSourceAggregate[];
  readonly domainHealth: readonly import('../source-domain-health').SourceDomainHealthLedgerEntry[];
  readonly cost: RecrawlCostSnapshot;
  readonly checkpointFile: string | null;
}

/**
 * Resolves the exact set of paid broker tool IDs unlocked for an explicitly opted-in source list.
 * Returns an empty set whenever `allowPaidSources` is false or no paid source is named.
 */
export function resolveAllowedPaidToolIds(
  sources: readonly string[],
  allowPaidSources: boolean,
): ReadonlySet<string> {
  if (!allowPaidSources) return new Set<string>();
  const unlocked = new Set<string>();
  for (const raw of sources) {
    const key = raw.trim().toLowerCase();
    const tools = PAID_TOOL_IDS_BY_SOURCE[key];
    if (!tools) continue;
    for (const toolId of tools) {
      unlocked.add(toolId);
    }
  }
  return unlocked;
}

/**
 * Validates and normalizes the requested `--sources` whitelist.
 *  - Fails closed when any paid source is named without explicit `allowPaidSources=true`.
 *  - Fails closed when `allowPaidSources=true` is passed without explicitly naming at least
 *    one paid source in `--sources` (so `--allow-paid-sources` alone can never silently unlock tools).
 */
export function resolveRecrawlSources(
  requested: readonly string[] | undefined,
  allowPaidSources: boolean,
): string[] {
  const freeSet = new Set<string>(FREE_RECRAWL_SOURCE_KEYS);
  if (!requested || requested.length === 0) {
    if (allowPaidSources) {
      throw new Error(
        'RECRAWL_PAID_SOURCES_MUST_BE_EXPLICIT: --allow-paid-sources requires naming at least one paid source in --sources',
      );
    }
    return [...FREE_RECRAWL_SOURCE_KEYS];
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  const blockedPaid: string[] = [];
  const unknown: string[] = [];
  let explicitPaidCount = 0;
  for (const raw of requested) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    if (PAID_RECRAWL_PROVIDER_SET.has(key)) {
      if (!allowPaidSources) {
        blockedPaid.push(key);
        continue;
      }
      explicitPaidCount += 1;
    } else if (!freeSet.has(key)) {
      unknown.push(key);
      continue;
    }
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(key);
    }
  }
  if (blockedPaid.length > 0) {
    throw new Error(
      `RECRAWL_PAID_SOURCES_REQUIRE_OPT_IN: paid source(s) [${blockedPaid.join(', ')}] blocked by default; pass --allow-paid-sources to explicitly enable`,
    );
  }
  if (unknown.length > 0) {
    throw new Error(
      `RECRAWL_UNKNOWN_SOURCES: unrecognized source(s) [${unknown.join(', ')}]; allowed free sources: [${FREE_RECRAWL_SOURCE_KEYS.join(', ')}]`,
    );
  }
  if (normalized.length === 0) {
    throw new Error('RECRAWL_EMPTY_SOURCES: at least one source must be selected');
  }
  if (allowPaidSources && explicitPaidCount === 0) {
    throw new Error(
      'RECRAWL_PAID_SOURCES_MUST_BE_EXPLICIT: --allow-paid-sources requires naming at least one paid source in --sources',
    );
  }
  return normalized;
}
