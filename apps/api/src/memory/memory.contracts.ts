import {
  hasVersionedDiscoveryCompletion,
  matchesDiscoveryCompletionV3,
  type DiscoveryCompletionEnvelope,
} from '../runtime/discovery-completion-contract';

/**
 * D-MA-7 memory layer v0 contracts.
 *
 * Design: docs/superpowers/plans/2026-11-08-memory-layer-v0.md (APPROVED).
 * These parsers are the write boundary: only whitelisted aggregate fields may
 * reach mem_run_episode, so a future event field cannot silently carry PII into
 * memory. Unknown top-level keys are rejected, not ignored.
 */

export const MEMORY_WORKFLOW_DISCOVERY = 'discovery';
export const MEMORY_WORKFLOW_OUTREACH_FEEDBACK = 'outreach_feedback';
export const MEMORY_OUTREACH_OUTCOME_EVENT = 'OutreachOutcomeRecorded';
export const MEMORY_EVENT_TYPES = [
  'DiscoveryRunCompleted',
  'LeadsScored',
] as const;
export type MemoryEventType = (typeof MEMORY_EVENT_TYPES)[number];

export const OUTREACH_OUTCOME_EVENT_TYPES = [
  'outreach_reply_positive',
  'opportunity_created',
  'opportunity_won',
  'outreach_hard_bounce',
] as const;
export type OutreachOutcomeEventType = (typeof OUTREACH_OUTCOME_EVENT_TYPES)[number];

export const MEMORY_EPISODE_PHASES = [
  'run_completed',
  'results_backfilled',
] as const;
export type MemoryEpisodePhase = (typeof MEMORY_EPISODE_PHASES)[number];

export const MEMORY_SCOPE_TYPES = [
  'workspace',
  'icp',
  'source',
  'channel',
  'industry',
  'country',
] as const;
export type MemoryScopeType = (typeof MEMORY_SCOPE_TYPES)[number];

export const MEMORY_RUN_STATUSES = [
  'DONE',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
] as const;
export type MemoryRunStatus = (typeof MEMORY_RUN_STATUSES)[number];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class MemoryPayloadError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_PAYLOAD' | 'INVALID_AGGREGATE' | 'PAYLOAD_TOO_LARGE' = 'INVALID_PAYLOAD',
  ) {
    super(message);
    this.name = 'MemoryPayloadError';
  }
}

export interface MemoryProvenance {
  eventType: string;
  schemaVersion: number;
  producer: string;
  eventId: string;
  correlationId: string | null;
  causationId: string | null;
}

export interface RunCompletedPayload {
  planId: string;
  status: MemoryRunStatus;
  cost: number;
  costBasis: string;
  taskRef?: { taskId: string; taskRunId: string };
  stats: Record<string, unknown>;
  truncated?: true;
}

export interface ResultsBackfilledPayload {
  scored: number;
  queues: Record<string, number>;
  truncated?: true;
}

export interface OutreachOutcomeEpisodePayload {
  eventId: string;
  eventType: OutreachOutcomeEventType;
  icpId: string;
  leadId?: string;
  canonicalCompanyId?: string;
  companyDomain?: string;
  industry?: string;
  country?: string;
  stage?: string;
  intent?: string;
  positiveSignals: number;
  negativeSignals: number;
  scoreDeltaApplied: number;
}

export interface MemoryConsumerConfig {
  enabled: boolean;
  pollMs: number;
  lookbackDays: number;
  batchSize: number;
}

export interface MemorySemanticConfig {
  enabled: boolean;
  minN: number;
  maxCiWidth: number;
  briefMaxTokens: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Keys that name person-level data. Counters such as `contacts` are allowed. */
const PII_KEY = /(^|_)(email|phone|mobile|linkedin|full_?name|first_?name|last_?name|contact_?(name|email))$/i;

function assertNoPersonalData(
  value: unknown,
  path: string,
  depth = 0,
): void {
  if (depth > 6) {
    throw new MemoryPayloadError(`stats nested too deeply at ${path}`);
  }
  if (typeof value === 'string') {
    if (value.length > 200) {
      throw new MemoryPayloadError(`stats string too long at ${path}`);
    }
    return;
  }
  if (finiteNumber(value) || typeof value === 'boolean' || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 100) {
      throw new MemoryPayloadError(`stats array too long at ${path}`);
    }
    value.forEach((item, index) =>
      assertNoPersonalData(item, `${path}[${index}]`, depth + 1),
    );
    return;
  }
  const object = record(value);
  if (!object) {
    throw new MemoryPayloadError(`unsupported stats value at ${path}`);
  }
  for (const [key, child] of Object.entries(object)) {
    if (key.length > 256) {
      throw new MemoryPayloadError(`stats key too long at ${path}`);
    }
    if (PII_KEY.test(key)) {
      throw new MemoryPayloadError(
        `personal-data key '${key}' is not allowed in memory payloads (${path})`,
      );
    }
    assertNoPersonalData(child, `${path}.${key}`, depth + 1);
  }
}

const QUERY_RECEIPT_TOTALS = [
  'accepted',
  'quarantined',
  'rejected',
  'governanceDenied',
  'duplicate',
  'usageQuantity',
  'costCents',
] as const;

/** Bound individual stats values before applying the episode-wide JSONB limit. */
function compactStatsValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length > 200 ? `${value.slice(0, 199)}…` : value;
  }
  if (finiteNumber(value) || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => compactStatsValue(item, depth + 1));
  }
  const object = record(value);
  if (!object || depth >= 5) return null;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(object)) {
    if (key.length > 256) {
      throw new MemoryPayloadError(`stats key too long at ${key}`);
    }
    out[key] = compactStatsValue(child, depth + 1);
  }
  return out;
}

/**
 * `perQuery` is a store of full receipts (one per query); keep only its size and
 * numeric totals. Other top-level keys keep their compacted counts.
 */
function summarizeStats(stats: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stats)) {
    if (key === 'perQuery') {
      const receipts = record(value) ?? {};
      const totals: Record<string, number> = {
        queries: Object.keys(receipts).length,
      };
      for (const field of QUERY_RECEIPT_TOTALS) totals[field] = 0;
      for (const receipt of Object.values(receipts)) {
        const row = record(receipt);
        if (!row) continue;
        for (const field of QUERY_RECEIPT_TOTALS) {
          const count = row[field];
          if (finiteNumber(count)) totals[field] += count;
        }
      }
      out.perQuery = totals;
    } else {
      out[key] = compactStatsValue(value, 0);
    }
  }
  return out;
}

/** Reject unknown top-level keys; a new event field must be reviewed before it is stored. */
function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new MemoryPayloadError(`unexpected memory payload key '${key}'`);
    }
  }
  for (const key of required) {
    if (!(key in value)) {
      throw new MemoryPayloadError(`missing memory payload key '${key}'`);
    }
  }
}

export function parseRunCompletedPayload(
  payload: unknown,
  envelope?: DiscoveryCompletionEnvelope,
): RunCompletedPayload {
  const object = record(payload);
  if (!object) throw new MemoryPayloadError('run payload is not an object');
  const versioned = hasVersionedDiscoveryCompletion(object);
  if (versioned && (!envelope || !matchesDiscoveryCompletionV3(object, envelope))) {
    throw new MemoryPayloadError('v3 run completion does not match its envelope');
  }
  exactKeys(
    object,
    versioned ? ['planId', 'status'] : ['planId', 'status', 'stats'],
    [
      'cost', 'costBasis', 'taskRef',
      ...(versioned ? ['stats', 'executionContractVersion', 'executionOrigin', 'icpId', 'runId', 'run_id'] : []),
    ],
  );
  if (typeof object.planId !== 'string' || !UUID_RE.test(object.planId)) {
    throw new MemoryPayloadError('planId is not a UUID');
  }
  if (
    typeof object.status !== 'string' ||
    !(MEMORY_RUN_STATUSES as readonly string[]).includes(object.status)
  ) {
    throw new MemoryPayloadError('status is not a known run status');
  }
  const cost = object.cost ?? 0;
  if (!finiteNumber(cost) || cost < 0) {
    throw new MemoryPayloadError('cost is not a non-negative number');
  }
  const costBasis = object.costBasis ?? 'usage_ledger-runid/v1';
  if (typeof costBasis !== 'string' || costBasis.length > 64) {
    throw new MemoryPayloadError('costBasis is not a short string');
  }
  let taskRef: RunCompletedPayload['taskRef'];
  if (object.taskRef !== undefined) {
    const ref = record(object.taskRef);
    if (
      !ref ||
      typeof ref.taskId !== 'string' ||
      typeof ref.taskRunId !== 'string' ||
      ref.taskId.length > 128 ||
      ref.taskRunId.length > 128
    ) {
      throw new MemoryPayloadError('taskRef is malformed');
    }
    taskRef = { taskId: ref.taskId, taskRunId: ref.taskRunId };
  }
  const stats = versioned && object.stats === undefined ? {} : record(object.stats);
  if (!stats) throw new MemoryPayloadError('stats is not an object');
  const summarized = summarizeStats(stats);
  assertNoPersonalData(summarized, 'stats');
  return {
    planId: object.planId,
    status: object.status as MemoryRunStatus,
    cost,
    costBasis,
    ...(taskRef ? { taskRef } : {}),
    stats: summarized,
  };
}

export function parseLeadsScoredPayload(
  payload: unknown,
): ResultsBackfilledPayload {
  const object = record(payload);
  if (!object) throw new MemoryPayloadError('scored payload is not an object');
  exactKeys(object, ['scored', 'queues'], []);
  if (!Number.isInteger(object.scored) || (object.scored as number) < 0) {
    throw new MemoryPayloadError('scored is not a non-negative integer');
  }
  const queues = record(object.queues);
  if (!queues) throw new MemoryPayloadError('queues is not an object');
  const normalized: Record<string, number> = {};
  for (const [key, value] of Object.entries(queues)) {
    if (key.length > 64 || !Number.isInteger(value) || (value as number) < 0) {
      throw new MemoryPayloadError('queues contains an invalid counter');
    }
    normalized[key] = value as number;
  }
  return { scored: object.scored as number, queues: normalized };
}

const DISCOVERY_SUMMARY_FIELDS = [
  'pipelineMode', 'queriesTotal', 'queriesSucceeded', 'queriesFailed', 'rawCount',
  'canonicalCount', 'fitEvaluated', 'fitFailed', 'fitTimedOut', 'fitUnjudged',
  'fitExcluded', 'contactsCreated', 'contactsEnriched', 'watchesRegistered',
] as const;
const SCORED_QUEUES = ['recommended', 'needs_contact', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold'] as const;

/** Candidate display details have lower priority than stage and admission summaries. */
export function* episodePayloadVariants(
  payload: RunCompletedPayload | ResultsBackfilledPayload,
): Generator<RunCompletedPayload | ResultsBackfilledPayload> {
  yield payload;
  if ('stats' in payload) {
    const { stats } = payload;
    const progress = record(stats.streaming);
    if (progress && 'recentCandidates' in progress) {
      const streaming = { ...progress };
      delete streaming.recentCandidates;
      yield { ...payload, stats: { ...stats, streaming }, truncated: true };
    }

    const summary: Record<string, unknown> = {};
    for (const key of DISCOVERY_SUMMARY_FIELDS) {
      const value = stats[key];
      if (finiteNumber(value) || typeof value === 'string') summary[key] = value;
    }
    if (stats.perQuery !== undefined) summary.perQuery = stats.perQuery;
    const fit = record(stats.fit);
    if (fit) {
      summary.fit = Object.fromEntries(
        ['match', 'weak', 'mismatch'].filter((key) => finiteNumber(fit[key])).map((key) => [key, fit[key]]),
      );
    }
    yield { ...payload, stats: summary, truncated: true };
    return;
  }

  const queues: Record<string, number> = {};
  for (const key of SCORED_QUEUES) {
    if (payload.queues[key] !== undefined) queues[key] = payload.queues[key];
  }
  yield { ...payload, queues, truncated: true };
}

function containsRawEmailAddress(value: string): boolean {
  // Linear O(n) scan without backtracking regexes (CodeQL js/polynomial-redos safe).
  return value.includes('@');
}

export function parseOutreachOutcomePayload(
  payload: unknown,
): OutreachOutcomeEpisodePayload {
  const object = record(payload);
  if (!object) throw new MemoryPayloadError('outreach outcome payload is not an object');
  exactKeys(
    object,
    ['eventId', 'eventType', 'icpId', 'positiveSignals', 'negativeSignals', 'scoreDeltaApplied'],
    ['leadId', 'canonicalCompanyId', 'companyDomain', 'industry', 'country', 'stage', 'intent'],
  );
  if (typeof object.eventId !== 'string' || object.eventId.trim().length === 0 || object.eventId.length > 128) {
    throw new MemoryPayloadError('eventId must be a 1..128 string');
  }
  if (containsRawEmailAddress(object.eventId)) {
    throw new MemoryPayloadError('eventId must not contain personal email addresses');
  }
  if (
    typeof object.eventType !== 'string' ||
    !(OUTREACH_OUTCOME_EVENT_TYPES as readonly string[]).includes(object.eventType)
  ) {
    throw new MemoryPayloadError('eventType is not a known outreach outcome event');
  }
  if (typeof object.icpId !== 'string' || !UUID_RE.test(object.icpId)) {
    throw new MemoryPayloadError('icpId is not a UUID');
  }
  if (!Number.isInteger(object.positiveSignals) || (object.positiveSignals as number) < 0) {
    throw new MemoryPayloadError('positiveSignals is not a non-negative integer');
  }
  if (!Number.isInteger(object.negativeSignals) || (object.negativeSignals as number) < 0) {
    throw new MemoryPayloadError('negativeSignals is not a non-negative integer');
  }
  if (!finiteNumber(object.scoreDeltaApplied) || Math.abs(object.scoreDeltaApplied) > 100) {
    throw new MemoryPayloadError('scoreDeltaApplied is out of bounds');
  }

  const optionalUuid = (key: 'leadId' | 'canonicalCompanyId'): string | undefined => {
    const val = object[key];
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'string' || !UUID_RE.test(val)) {
      throw new MemoryPayloadError(`${key} is not a UUID`);
    }
    return val;
  };
  const optionalSafeString = (
    key: 'companyDomain' | 'industry' | 'country' | 'stage' | 'intent',
    maxLen: number,
  ): string | undefined => {
    const val = object[key];
    if (val === undefined || val === null) return undefined;
    if (typeof val !== 'string' || val.length > maxLen) {
      throw new MemoryPayloadError(`${key} is not a valid short string`);
    }
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    if (containsRawEmailAddress(trimmed)) {
      throw new MemoryPayloadError(`${key} must not contain personal email addresses`);
    }
    return trimmed;
  };

  const leadId = optionalUuid('leadId');
  const canonicalCompanyId = optionalUuid('canonicalCompanyId');
  const companyDomain = optionalSafeString('companyDomain', 255);
  const industry = optionalSafeString('industry', 120);
  const country = optionalSafeString('country', 16);
  const stage = optionalSafeString('stage', 64);
  const intent = optionalSafeString('intent', 64);

  return {
    eventId: object.eventId.trim(),
    eventType: object.eventType as OutreachOutcomeEventType,
    icpId: object.icpId,
    ...(leadId ? { leadId } : {}),
    ...(canonicalCompanyId ? { canonicalCompanyId } : {}),
    ...(companyDomain ? { companyDomain } : {}),
    ...(industry ? { industry } : {}),
    ...(country ? { country } : {}),
    ...(stage ? { stage } : {}),
    ...(intent ? { intent } : {}),
    positiveSignals: object.positiveSignals as number,
    negativeSignals: object.negativeSignals as number,
    scoreDeltaApplied: object.scoreDeltaApplied as number,
  };
}

export function buildProvenance(input: {
  eventType: string;
  schemaVersion: number;
  producer: string;
  eventId: string;
  correlationId: string | null;
  causationId: string | null;
}): MemoryProvenance {
  return {
    eventType: input.eventType,
    schemaVersion: input.schemaVersion,
    producer: input.producer,
    eventId: input.eventId,
    correlationId: input.correlationId,
    causationId: input.causationId,
  };
}

/**
 * Wilson score interval (95%): the conservative posterior lower bound used for
 * `n>=minN && ciWidth<=maxCiWidth`. Pure stdlib, no dependency.
 */
export function wilsonInterval(
  successes: number,
  failures: number,
  z = 1.96,
): { low: number; high: number } {
  const n = successes + failures;
  if (n <= 0) return { low: 0, high: 1 };
  const phat = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (phat + z2 / (2 * n)) / denominator;
  const margin =
    (z * Math.sqrt((phat * (1 - phat)) / n + z2 / (4 * n * n))) / denominator;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

export function readMemoryConsumerConfig(
  env: NodeJS.ProcessEnv = process.env,
): MemoryConsumerConfig {
  const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  };
  return {
    enabled: env.MEMORY_LAYER_V0_ENABLED === 'true',
    pollMs: int(env.MEMORY_CONSUMER_POLL_MS, 60_000, 5_000, 3_600_000),
    lookbackDays: int(env.MEMORY_CONSUMER_LOOKBACK_DAYS, 14, 1, 90),
    batchSize: int(env.MEMORY_CONSUMER_BATCH_SIZE, 100, 1, 500),
  };
}

export function readMemorySemanticConfig(
  env: NodeJS.ProcessEnv = process.env,
): MemorySemanticConfig {
  const number = (raw: string | undefined, fallback: number) => {
    const parsed = Number.parseFloat(raw ?? '');
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    enabled: env.MEMORY_SEMANTIC_CONSUMPTION_ENABLED === 'true',
    minN: Math.max(1, Math.trunc(number(env.MEMORY_STRATEGY_MIN_N, 30))),
    maxCiWidth: Math.min(
      1,
      Math.max(0, number(env.MEMORY_STRATEGY_MAX_CI_WIDTH, 0.2)),
    ),
    briefMaxTokens: Math.min(
      2000,
      Math.max(200, Math.trunc(number(env.MEMORY_BRIEF_MAX_TOKENS, 2000))),
    ),
  };
}
