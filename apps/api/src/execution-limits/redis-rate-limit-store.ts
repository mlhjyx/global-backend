import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  DIRECTORY_ROBOTS_DEFERRED_REASONS,
  DIRECTORY_ROBOTS_MAX_BACKOFF_MS,
  type DirectoryRobotsCooldown,
  type DirectoryRobotsFailure,
} from '../adapters/directory-robots-policy';
import {
  CRAWL_RATELIMIT_ATTEMPT_RETENTION_EXTRA_MS,
  CRAWL_RATELIMIT_KEY_PREFIX,
  computeCrawlRateLimitBackoff,
  normalizeCrawlRateLimitDomain,
  type CrawlRateLimitDecision,
  type CrawlRateLimitFence,
  type CrawlRateLimitFenceConfig,
  type CrawlRateLimitFenceState,
  type CrawlRateLimitRecordInput,
} from './crawl-rate-limit-fence';
import {
  buildTier2RedisKeys,
  CRAWL_TIER2_RATE_LIMIT_BUCKET_ID,
  formatTier2UtcDateBucket,
  hashTier2DomainKey,
  normalizeTier2RegistrableDomain,
  resolveCrawlTier2StoreConfig,
  TIER2_CLAIM_ADMISSION_SCRIPT,
  TIER2_CONSUME_PHYSICAL_REQUEST_SCRIPT,
  TIER2_DAILY_KEY_TTL_MS,
  TIER2_EXTEND_COOLDOWN_SCRIPT,
  TIER2_GET_SNAPSHOT_SCRIPT,
  TIER2_HEALTH_RETENTION_MS,
  TIER2_KILL_SWITCH_READ_SCRIPT,
  TIER2_KILL_SWITCH_SET_SCRIPT,
  TIER2_PREFLIGHT_SCRIPT,
  TIER2_RECORD_HONEST_OUTCOME_SCRIPT,
  TIER2_RECORD_TIER2_OUTCOME_SCRIPT,
  TIER2_STATS_RETENTION_MS,
  type CrawlTier2CircuitEvaluation,
  type CrawlTier2ClaimResult,
  type CrawlTier2HealthSnapshot,
  type CrawlTier2KillSwitchReason,
  type CrawlTier2PhysicalRequestGateResult,
  type CrawlTier2PreflightResult,
  type CrawlTier2Store,
  type CrawlTier2StoreConfig,
  type ResolvedCrawlTier2StoreConfig,
} from './crawl-tier2-store';
import type { RateLimitPriority, RateLimitSpec, RateLimitStore } from './rate-limiter';

export interface RedisScriptClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export class RateLimitStoreUnavailableError extends Error {
  readonly code = 'RATE_LIMIT_STORE_UNAVAILABLE';

  constructor(reason = 'authoritative rate-limit store unavailable') {
    super(reason);
    this.name = 'RateLimitStoreUnavailableError';
  }
}

type RateLimitAcquireScope = 'global' | 'workspace' | 'domain' | 'unknown';

export class RateLimitAcquireTimeoutError extends Error {
  readonly code = 'RATE_LIMIT_ACQUIRE_TIMEOUT';
  // Acquisition ended before dispatch. Keep tool metadata out of the control classifier's error fields.
  readonly #toolId: string;
  readonly #scope: RateLimitAcquireScope;

  constructor(toolId: string, scope: RateLimitAcquireScope = 'unknown') {
    super(`rate-limit acquisition timed out for ${toolId}`);
    this.name = 'RateLimitAcquireTimeoutError';
    this.#toolId = toolId;
    this.#scope = scope;
  }

  get toolId(): string {
    return this.#toolId;
  }

  get scope(): RateLimitAcquireScope {
    return this.#scope;
  }
}

const REDIS_CONFIG_INVALID_MESSAGE = 'Redis rate-limit configuration invalid';
const REDIS_PROTOCOL_INVALID_MESSAGE = 'Redis rate-limit protocol response invalid';
const PRIORITY_TOOL_ID = 'searxng.search';
const QUEUE_TICKET_TTL_MS = 5_000;
const PRIORITY_BURST = 3;
const ORDINARY_AGING_MS = 6_000;
// Covers all six possible leases held by one workspace for this tool.
const PEER_LOOKAHEAD = 6;
const MAX_ACQUIRE_WAIT_MS = 1_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const DEFAULT_CONCURRENCY_POLL_MS = 100;
export const MAX_CONCURRENCY_POLL_JITTER_MS = 25;
export const DEFAULT_RATE_LIMIT_LEASE_MS = 60_000;
export const DEFAULT_RATE_LIMIT_ACQUIRE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS = 15_000;
/** Per-tenant concurrency/RPS ceiling share of the global tool bucket (<= 40%, min 1 slot). */
export const DEFAULT_TENANT_TOOL_SHARE_RATIO = 0.4;
const VALID_TENANT_WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export function tenantToolLimitNamespace(workspaceId: string): string {
  const normalized = workspaceId.trim();
  if (!VALID_TENANT_WORKSPACE_ID.test(normalized) || normalized === 'platform') {
    throw new TypeError('invalid rate-limit workspaceId');
  }
  return `ws:${normalized}:tool-limit`;
}

export function computeTenantToolShare(
  spec: RateLimitSpec,
  shareRatio = DEFAULT_TENANT_TOOL_SHARE_RATIO,
): RateLimitSpec {
  const ratio =
    Number.isFinite(shareRatio) && shareRatio > 0 && shareRatio <= 1
      ? shareRatio
      : DEFAULT_TENANT_TOOL_SHARE_RATIO;
  const concurrency = Math.max(1, Math.floor(spec.concurrency * ratio));
  const scaledRps = spec.rps * ratio;
  const rps = spec.rps >= 1 ? Math.max(1, Number(scaledRps.toFixed(3))) : Math.max(0.1, Number(scaledRps.toFixed(3)));
  return { rps: Math.min(spec.rps, rps), concurrency: Math.min(spec.concurrency, concurrency) };
}

function isLoopbackRedisHost(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

/**
 * Validates the single Redis connection contract shared by managed readiness
 * and product composition. Credentials may be carried as URL userinfo, but the
 * value is never interpolated into an error. Remote plaintext, query options,
 * fragments, and non-numeric database paths are deliberately outside the
 * minimal managed-runtime contract.
 */
export function validateRedisConnectionUrl(value: string): string {
  const configured = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new RateLimitStoreUnavailableError(REDIS_CONFIG_INVALID_MESSAGE);
  }
  const databasePathValid =
    parsed.pathname === '' ||
    parsed.pathname === '/' ||
    (/^\/(?:0|[1-9][0-9]{0,4})$/u.test(parsed.pathname) && Number(parsed.pathname.slice(1)) <= 65_535);
  const transportValid =
    parsed.protocol === 'rediss:' ||
    (parsed.protocol === 'redis:' && isLoopbackRedisHost(parsed.hostname));
  if (
    !parsed.hostname ||
    !transportValid ||
    !databasePathValid ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new RateLimitStoreUnavailableError(REDIS_CONFIG_INVALID_MESSAGE);
  }
  return configured;
}

export class UnavailableRateLimitStore implements RateLimitStore {
  readonly crawlRateLimitFence: CrawlRateLimitFence;
  readonly crawlTier2Store: CrawlTier2Store;

  constructor(private readonly reason = 'authoritative rate-limit store unavailable') {
    this.crawlRateLimitFence = {
      check: async () => {
        throw new RateLimitStoreUnavailableError(this.reason);
      },
      recordRateLimit: async () => {
        throw new RateLimitStoreUnavailableError(this.reason);
      },
      clearOnSuccess: async () => {
        throw new RateLimitStoreUnavailableError(this.reason);
      },
    };
    const failClosed = async (): Promise<never> => {
      throw new RateLimitStoreUnavailableError(this.reason);
    };
    this.crawlTier2Store = {
      config: resolveCrawlTier2StoreConfig(),
      preflight: failClosed,
      isKillSwitchActive: failClosed,
      acquireSlot: failClosed,
      claimAdmission: failClosed,
      consumePhysicalRequest: failClosed,
      extendSecondaryBlockCooldown: failClosed,
      recordHonestEgressOutcome: failClosed,
      recordTier2DomainOutcome: failClosed,
      getHealthSnapshot: failClosed,
      tripKillSwitch: failClosed,
    };
  }

  configure(): void {}

  async acquire(): Promise<() => Promise<void>> {
    throw new RateLimitStoreUnavailableError(this.reason);
  }

  async respectDomainDelay(): Promise<void> {
    throw new RateLimitStoreUnavailableError(this.reason);
  }
}

const QUEUE_SETUP = `
-- ioredis can resend an unacknowledged EVAL after reconnect.
if redis.call('ZSCORE', KEYS[2], lease_id) then return {1, lease_id, 0} end
local ticket, priority, remaining_ms, queue_ttl_ms, burst, aging_ms, scope, peer_lookahead = unpack(ARGV, 5, 12)
for _, expired in ipairs(redis.call('ZRANGEBYSCORE', KEYS[5], '-inf', now_ms)) do
  redis.call('ZREM', KEYS[3], expired)
  redis.call('ZREM', KEYS[4], expired)
  redis.call('ZREM', KEYS[5], expired)
end
local lane = priority == 'domain_lookup' and KEYS[4] or KEYS[3]
redis.call('ZADD', lane, 'NX', now[1] * 1000000 + now[2], ticket)
redis.call('ZADD', KEYS[5], now_ms + tonumber(remaining_ms), ticket)
redis.call('PEXPIRE', lane, queue_ttl_ms)
redis.call('PEXPIRE', KEYS[5], queue_ttl_ms)
`.slice(1);

const QUEUE_GRANT = `
  local ordinary = redis.call('ZRANGE', KEYS[3], 0, 0, 'WITHSCORES')
  local lookup = redis.call('ZRANGE', KEYS[4], 0, 0)
  local streak = tonumber(redis.call('HGET', KEYS[1], 'priority_streak') or 0)
  local age_limit_us = (now_ms - tonumber(aging_ms)) * 1000
  local aged = ordinary[2] and tonumber(ordinary[2]) <= age_limit_us
  local prefer_lookup = lookup[1] and
    (not ordinary[1] or (streak < tonumber(burst) and (not aged or streak == 0)))
  local lane = prefer_lookup and KEYS[4] or KEYS[3]
  local next_ticket = prefer_lookup and lookup[1] or ordinary[1]
  local last_group = redis.call('HGET', KEYS[1], 'last_workspace_group')
  -- Let the next workspace take a turn in the shared bucket. Aged ordinary
  -- tickets keep their FIFO position. Workspace waiters already hold a tenant lease.
  if scope == 'global' and last_group and
     string.sub(next_ticket, 1, 64) == last_group and (prefer_lookup or not aged) then
    for _, peer in ipairs(redis.call('ZRANGE', lane, 1, peer_lookahead)) do
      if string.sub(peer, 1, 64) ~= last_group then
        next_ticket = peer
        break
      end
    end
  end
  if ticket ~= next_ticket then return {0, '', 25} end
  redis.call('ZREM', lane, ticket)
  redis.call('ZREM', KEYS[5], ticket)
  -- Count only competing grants, so idle ordinary traffic can use every slot.
  redis.call('HSET', KEYS[1], 'priority_streak', (prefer_lookup and ordinary[1]) and streak + 1 or 0)
  if scope == 'global' then
    redis.call('HSET', KEYS[1], 'last_workspace_group', string.sub(ticket, 1, 64))
  end
`.slice(1);

// Both modes debit the same bucket and lease set. An empty pair of fragments
// keeps the original EVAL, including its two keys and four arguments.
function acquisitionScript(queueSetup = '', queueGrant = ''): string {
  return `
local now = redis.call('TIME')
local now_ms = now[1] * 1000 + math.floor(now[2] / 1000)
local rps = tonumber(ARGV[1])
local concurrency = tonumber(ARGV[2])
local lease_ms = tonumber(ARGV[3])
local lease_id = ARGV[4]
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now_ms)
${queueSetup}local running = redis.call('ZCARD', KEYS[2])
local burst = math.max(1, rps)
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens') or burst)
local last_refill = tonumber(redis.call('HGET', KEYS[1], 'last_refill') or now_ms)
if now_ms > last_refill then
  tokens = math.min(burst, tokens + ((now_ms - last_refill) / 1000) * rps)
end
if tokens >= 1 and running < concurrency then
${queueGrant}  tokens = tokens - 1
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'last_refill', now_ms)
  redis.call('ZADD', KEYS[2], now_ms + lease_ms, lease_id)
  redis.call('PEXPIRE', KEYS[1], math.max(lease_ms * 2, 60000))
  redis.call('PEXPIRE', KEYS[2], math.max(lease_ms * 2, 60000))
  return {1, lease_id, 0}
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'last_refill', now_ms)
local token_wait = math.ceil((1 - math.min(tokens, 1)) * 1000 / rps)
local lease_wait = 0
if running >= concurrency then
  lease_wait = 100
  local first = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
  if first[2] then
    lease_wait = math.min(100, math.max(1, math.ceil(tonumber(first[2]) - now_ms)))
  end
end
return {0, '', math.max(1, math.min(1000, math.max(token_wait, lease_wait)))}
`;
}

const ACQUIRE_SCRIPT = acquisitionScript();
const QUEUED_ACQUIRE_SCRIPT = acquisitionScript(QUEUE_SETUP, QUEUE_GRANT);

const RELEASE_SCRIPT = `return redis.call('ZREM', KEYS[1], ARGV[1])`;
const WITHDRAW_SCRIPT = `
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('ZREM', KEYS[3], ARGV[2])
redis.call('ZREM', KEYS[4], ARGV[2])
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

const RENEW_SCRIPT = `
local now = redis.call('TIME')
local now_ms = now[1] * 1000 + math.floor(now[2] / 1000)
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], now_ms + tonumber(ARGV[2]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], math.max(tonumber(ARGV[2]) * 2, 60000))
return 1
`;

// Same key as ordinary reservations. The numeric lease token sorts after
// any timestamp so old workers also decline to enqueue behind an active wire.
// TTL covers the 48s activity cutoff plus the maximum 60s cooldown on crash.
const DOMAIN_REQUEST_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local current = redis.call('GET', KEYS[1])
local cooldown = tonumber(ARGV[3])
if ARGV[1] == 'finish' then
  if current ~= ARGV[2] then return -1 end
  redis.call('PSETEX', KEYS[1], cooldown, now + cooldown)
  return 0
end
local remaining = tonumber(current or 0) - now
if remaining > 0 then
  if remaining > 120000 then return cooldown end
  return remaining
end
redis.call('PSETEX', KEYS[1], 120000, ARGV[2])
return 0
`;

const DOMAIN_DELAY_SCRIPT = `
local now = redis.call('TIME')
local now_ms = now[1] * 1000 + math.floor(now[2] / 1000)
local delay_ms = tonumber(ARGV[1])
local max_wait_ms = tonumber(ARGV[2])
local next_at = tonumber(redis.call('GET', KEYS[1]) or 0)
-- An active request owns this domain. Return a bounded queue timeout
-- rather than interpreting the fencing token as a millisecond duration.
if next_at >= 8000000000000000 then return 120000 end
local assigned_at = math.max(now_ms, next_at)
local wait_ms = math.max(0, assigned_at - now_ms)
if max_wait_ms and max_wait_ms > 0 and wait_ms > max_wait_ms then
  return wait_ms
end
redis.call('SET', KEYS[1], assigned_at + delay_ms, 'PX', math.max(delay_ms * 4, 60000))
return wait_ms
`;

// Retain the failure count for an hour after the cooldown so another worker can back off again.
const DIRECTORY_ROBOTS_COOLDOWN_SCRIPT = `
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local operation = ARGV[1]
local raw = redis.call('GET', KEYS[1])
local existing = raw and cjson.decode(raw) or {0, 0, '', '', 0}
local function observed(state)
  return {now, state[1], state[2], state[3], state[4], state[5]}
end
if operation == 'set' then
  local duration = tonumber(ARGV[2])
  if existing[1] >= now + duration then return observed(existing) end
  local next_state = {now + duration, tonumber(ARGV[3]), ARGV[4], ARGV[5], tonumber(ARGV[6])}
  redis.call('PSETEX', KEYS[1], duration + tonumber(ARGV[7]), cjson.encode(next_state))
  return observed(next_state)
end
if existing[1] > now then return observed(existing) end
if operation == 'clear' then redis.call('DEL', KEYS[1]) end
return {now, 0, existing[2], '', '', 0}
`;

// 第一档 ① 真限流退避栅栏：原子 Lua 只增不减写入 { nextRetryAtMs, attempt, httpStatus }，
// 退避期满后保留 attempt 计数 1 小时以便 1m -> 5m -> 30m -> 第 4 次终止准确递增。
const CRAWL_RATE_LIMIT_FENCE_SCRIPT = `
local clock = redis.call('TIME')
local redis_now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local override_now = tonumber(ARGV[2]) or 0
local now_ms = override_now > 0 and override_now or redis_now
local op = ARGV[1]
local raw = redis.call('GET', KEYS[1])
local existing = raw and cjson.decode(raw) or {0, 0, 0}
local cur_next = tonumber(existing[1]) or 0
local cur_attempt = tonumber(existing[2]) or 0
local cur_status = tonumber(existing[3]) or 0
if op == 'check' then
  if cur_next > now_ms then
    return {now_ms, 1, cur_next, cur_attempt, cur_status}
  end
  return {now_ms, 0, 0, cur_attempt, cur_status}
end
if op == 'clear' then
  redis.call('DEL', KEYS[1])
  return {now_ms, 0, 0, 0, 0}
end
if op == 'record' then
  local candidate_next = tonumber(ARGV[3]) or 0
  local candidate_attempt = tonumber(ARGV[4]) or 1
  local http_status = tonumber(ARGV[5]) or 429
  local extra_ttl_ms = tonumber(ARGV[6]) or 3600000
  local next_at = math.max(cur_next, candidate_next)
  local next_attempt = cur_next > now_ms and math.max(cur_attempt, 1) or math.max(cur_attempt, candidate_attempt)
  local next_status = http_status > 0 and http_status or cur_status
  local pset_ttl = math.max(1000, math.max(next_at - now_ms, 0) + extra_ttl_ms)
  redis.call('PSETEX', KEYS[1], pset_ttl, cjson.encode({next_at, next_attempt, next_status}))
  return {now_ms, 1, next_at, next_attempt, next_status}
end
return {now_ms, 0, 0, cur_attempt, cur_status}
`;

function invalidProtocolResponse(message = REDIS_PROTOCOL_INVALID_MESSAGE): RateLimitStoreUnavailableError {
  return new RateLimitStoreUnavailableError(message);
}

function normalizeEvalArray(value: unknown, expectedLeaseId: string): [0 | 1, string, number] {
  if (!Array.isArray(value) || value.length !== 3) throw invalidProtocolResponse();
  const [allowed, grantedLeaseId, waitMs] = value;
  if (
    (allowed !== 0 && allowed !== 1) ||
    typeof grantedLeaseId !== 'string' ||
    typeof waitMs !== 'number' ||
    !Number.isSafeInteger(waitMs) ||
    waitMs < 0 ||
    waitMs > MAX_ACQUIRE_WAIT_MS
  ) {
    throw invalidProtocolResponse();
  }
  if (
    (allowed === 1 && (grantedLeaseId !== expectedLeaseId || waitMs !== 0)) ||
    (allowed === 0 && grantedLeaseId !== '')
  ) {
    throw invalidProtocolResponse();
  }
  return [allowed, grantedLeaseId, waitMs];
}

function normalizeTimerDelay(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_TIMER_DELAY_MS
  ) {
    throw invalidProtocolResponse('Redis domain-delay response invalid');
  }
  return value;
}

export class RedisRateLimitStore implements RateLimitStore {
  private readonly specs = new Map<string, RateLimitSpec>();
  private readonly namespace: string;
  private readonly tenantShareRatio: number;
  private readonly domainLookupPriority: boolean;
  private readonly leaseMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly maxDomainDelayWaitMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly hasCustomClock: boolean;
  private readonly random: () => number;
  private readonly crawlRateLimitKeyPrefix: string;
  private readonly crawlRateLimitConfig?: CrawlRateLimitFenceConfig;
  private readonly crawlTier2Config: ResolvedCrawlTier2StoreConfig;
  private readonly crawlTier2Keys: ReturnType<typeof buildTier2RedisKeys>;
  readonly crawlTier2Store: CrawlTier2Store;

  constructor(
    private readonly client: RedisScriptClient,
    options?: {
      namespace?: string;
      tenantShareRatio?: number;
      domainLookupPriority?: boolean;
      leaseMs?: number;
      acquireTimeoutMs?: number;
      maxDomainDelayWaitMs?: number;
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
      now?: () => number;
      random?: () => number;
      crawlRateLimitKeyPrefix?: string;
      crawlRateLimitConfig?: CrawlRateLimitFenceConfig;
      crawlTier2Config?: CrawlTier2StoreConfig;
    },
  ) {
    this.namespace = options?.namespace ?? 'global:tool-limit';
    this.domainLookupPriority = options?.domainLookupPriority ?? (process.env.DOMAIN_LOOKUP_PRIORITY === 'true');
    const rawRatio =
      options?.tenantShareRatio ??
      (process.env.TOOL_RATE_LIMIT_TENANT_SHARE_RATIO
        ? Number(process.env.TOOL_RATE_LIMIT_TENANT_SHARE_RATIO)
        : DEFAULT_TENANT_TOOL_SHARE_RATIO);
    this.tenantShareRatio =
      Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 1
        ? rawRatio
        : DEFAULT_TENANT_TOOL_SHARE_RATIO;
    this.leaseMs = options?.leaseMs ?? DEFAULT_RATE_LIMIT_LEASE_MS;
    this.acquireTimeoutMs = options?.acquireTimeoutMs ?? DEFAULT_RATE_LIMIT_ACQUIRE_TIMEOUT_MS;
    this.maxDomainDelayWaitMs =
      options?.maxDomainDelayWaitMs ?? DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS;
    this.sleep = options?.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
    this.hasCustomClock = typeof options?.now === 'function';
    this.now = options?.now ?? Date.now;
    this.random = options?.random ?? Math.random;
    this.crawlRateLimitKeyPrefix = options?.crawlRateLimitKeyPrefix ?? CRAWL_RATELIMIT_KEY_PREFIX;
    this.crawlRateLimitConfig = options?.crawlRateLimitConfig;
    this.crawlTier2Config = resolveCrawlTier2StoreConfig(options?.crawlTier2Config);
    this.crawlTier2Keys = buildTier2RedisKeys(this.crawlTier2Config.keyPrefix);
    this.specs.set(CRAWL_TIER2_RATE_LIMIT_BUCKET_ID, {
      rps: this.crawlTier2Config.globalRps,
      concurrency: this.crawlTier2Config.globalConcurrency,
    });
    this.crawlTier2Store = this.createCrawlTier2Store();
  }

  configure(toolId: string, rps: number, concurrency: number): void {
    if (!Number.isFinite(rps) || rps <= 0 || !Number.isInteger(concurrency) || concurrency <= 0) {
      throw new TypeError(`invalid rate-limit configuration for ${toolId}`);
    }
    this.specs.set(toolId, { rps, concurrency });
  }

  private maintainLease(leasesKey: string, leaseId: string): () => Promise<void> {
    let released = false;
    let renewalError: RateLimitStoreUnavailableError | undefined;
    let renewalInFlight: Promise<void> | undefined;
    const renewalIntervalMs = Math.max(1_000, Math.floor(this.leaseMs / 3));
    const renewalTimer = setInterval(() => {
      if (released || renewalError || renewalInFlight) return;
      renewalInFlight = this.client
        .eval(RENEW_SCRIPT, 1, leasesKey, leaseId, this.leaseMs)
        .then((renewed) => {
          if (renewed === 0) throw new RateLimitStoreUnavailableError('Redis rate-limit concurrency lease lost');
          if (renewed !== 1) throw invalidProtocolResponse('Redis rate-limit renewal response invalid');
        })
        .catch((error: unknown) => {
          renewalError =
            error instanceof RateLimitStoreUnavailableError
              ? error
              : new RateLimitStoreUnavailableError('Redis rate-limit renewal unavailable');
        })
        .finally(() => {
          renewalInFlight = undefined;
        });
    }, renewalIntervalMs);
    renewalTimer.unref?.();
    return async () => {
      if (released) return;
      released = true;
      clearInterval(renewalTimer);
      await renewalInFlight;
      let releasedLease: unknown;
      try {
        releasedLease = await this.client.eval(RELEASE_SCRIPT, 1, leasesKey, leaseId);
      } catch {
        throw new RateLimitStoreUnavailableError('Redis rate-limit release unavailable');
      }
      if (releasedLease !== 1) throw invalidProtocolResponse('Redis rate-limit release response invalid');
      if (renewalError) throw renewalError;
    };
  }

  private async acquireBucket(
    bucketNamespace: string,
    toolId: string,
    spec: RateLimitSpec,
    started: number,
    scope: 'workspace' | 'global' | 'domain',
    queue?: { id: string; group: string; priority?: RateLimitPriority },
    signal?: AbortSignal,
  ): Promise<() => Promise<void>> {
    const tag = `{${bucketNamespace}:${toolId}}`;
    const leasesKey = `${tag}:leases`;
    const queueKeys = queue ? [`${tag}:ordinary`, `${tag}:domain-lookup`, `${tag}:waiting-expiry`] : [];
    const keys = [`${tag}:bucket`, leasesKey, ...queueKeys];
    const ticket = queue ? `${queue.group}:${queue.id}` : '';
    let attempted = false;
    try {
      while (this.now() - started <= this.acquireTimeoutMs) {
        signal?.throwIfAborted();
        const leaseId = queue?.id ?? randomUUID();
        const queueArgs = queue ? [
          ticket,
          queue.priority ?? '',
          Math.max(1, Math.min(QUEUE_TICKET_TTL_MS, this.acquireTimeoutMs - (this.now() - started))),
          QUEUE_TICKET_TTL_MS,
          PRIORITY_BURST,
          ORDINARY_AGING_MS,
          scope,
          PEER_LOOKAHEAD,
        ] : [];
        let response: unknown;
        attempted = true;
        try {
          response = await this.client.eval(
            queue ? QUEUED_ACQUIRE_SCRIPT : ACQUIRE_SCRIPT,
            keys.length,
            ...keys,
            spec.rps,
            spec.concurrency,
            this.leaseMs,
            leaseId,
            ...queueArgs,
          );
        } catch {
          throw new RateLimitStoreUnavailableError('Redis rate-limit acquire unavailable');
        }
        if (queue) {
          signal?.throwIfAborted();
          if (this.now() - started >= this.acquireTimeoutMs) break;
        }
        const [allowed, , waitMs] = normalizeEvalArray(response, leaseId);
        if (allowed === 1) return this.maintainLease(leasesKey, leaseId);
        const timeLeft = this.acquireTimeoutMs - (this.now() - started);
        if (waitMs > timeLeft) break;
        const jitterMs =
          waitMs >= DEFAULT_CONCURRENCY_POLL_MS
            ? Math.floor(this.random() * (MAX_CONCURRENCY_POLL_JITTER_MS + 1))
            : 0;
        const sleepMs = Math.max(1, Math.min(MAX_ACQUIRE_WAIT_MS, timeLeft, waitMs + jitterMs));
        await this.sleep(sleepMs, signal);
      }
      throw new RateLimitAcquireTimeoutError(toolId, scope);
    } catch (error) {
      if (queue && attempted) {
        // The grant may have reached Redis even when its response was lost or
        // arrived after cancellation. Remove the wait ticket and lease together.
        await this.client.eval(WITHDRAW_SCRIPT, 1 + queueKeys.length, leasesKey, ...queueKeys, queue.id, ticket)
          .catch(() => undefined);
      }
      throw error;
    }
  }

  async acquire(
    toolId: string,
    _nowMs?: number,
    workspaceId?: string,
    signal?: AbortSignal,
    priority?: RateLimitPriority,
    queuedSignals?: AbortSignal[],
  ): Promise<() => Promise<void>> {
    const spec = this.specs.get(toolId);
    if (!spec) throw new RateLimitStoreUnavailableError(`rate-limit configuration missing for ${toolId}`);
    const started = this.now();
    const tenantNs =
      workspaceId && workspaceId.trim() !== '' && workspaceId.trim() !== 'platform'
        ? tenantToolLimitNamespace(workspaceId)
        : null;
    const queue = this.domainLookupPriority && toolId === PRIORITY_TOOL_ID
      ? { id: randomUUID(), group: createHash('sha256').update(tenantNs ?? 'platform').digest('hex'), priority }
      : undefined;
    const waitSignal = queue && queuedSignals ? AbortSignal.any(queuedSignals) : signal;
    if (!tenantNs) {
      return this.acquireBucket(this.namespace, toolId, spec, started, 'global', queue, waitSignal);
    }
    // Two-tier anti-noisy-neighbor acquisition:
    // 1) Acquire per-tenant share slot FIRST (`ws:<workspaceId>:tool-limit:<toolId>`, <= 40%, min 1)
    //    so a busy tenant waits on its own cap without occupying global slots.
    // 2) Acquire global tool slot SECOND (`global:tool-limit:<toolId>`); release tenant slot on failure.
    const tenantSpec = computeTenantToolShare(spec, this.tenantShareRatio);
    // The CH key stays under the existing shared 2 RPS / 2-slot bucket. One
    // workspace may overlap two slow reads without raising its request rate.
    if (toolId === 'companies_house.search' && this.tenantShareRatio === DEFAULT_TENANT_TOOL_SHARE_RATIO) {
      tenantSpec.concurrency = Math.min(2, spec.concurrency);
    }
    // Self-hosted SearXNG caps outbound rate at the global 3 RPS bucket; allow
    // one workspace up to 3 slots / 3 RPS so one slow query cannot head-of-line
    // block 4s summary or 12s domain lookups.
    if (toolId === PRIORITY_TOOL_ID && this.tenantShareRatio === DEFAULT_TENANT_TOOL_SHARE_RATIO) {
      tenantSpec.rps = Math.min(3, spec.rps);
      tenantSpec.concurrency = Math.min(3, spec.concurrency);
    }
    const releaseTenant = await this.acquireBucket(tenantNs, toolId, tenantSpec, started, 'workspace', queue, waitSignal);
    let releaseGlobal: () => Promise<void>;
    try {
      releaseGlobal = await this.acquireBucket(this.namespace, toolId, spec, started, 'global', queue, waitSignal);
    } catch (error) {
      await releaseTenant().catch(() => undefined);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      let firstError: unknown;
      try {
        await releaseGlobal();
      } catch (error) {
        firstError = error;
      }
      try {
        await releaseTenant();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
      if (firstError !== undefined) throw firstError;
    };
  }

  async acquireDirectoryDomain(domain: string, signal?: AbortSignal): Promise<() => Promise<void>> {
    return this.acquireBucket(`${this.namespace}:directory-domain`, normalizedDomain(domain),
      // This bucket owns concurrency. The existing domain-delay key owns pacing.
      { rps: 1_000, concurrency: 1 }, this.now(), 'domain', undefined, signal);
  }

  private async directoryRobotsCooldownState(
    origin: string, operation: 'read' | 'clear' | 'set', durationMs = 0, failure?: DirectoryRobotsFailure,
  ): ReturnType<DirectoryRobotsCooldown['get']> {
    try {
      const raw = await this.client.eval(DIRECTORY_ROBOTS_COOLDOWN_SCRIPT, 1,
        `${this.namespace}:directory-robots:v2:${origin}`, operation, durationMs,
        failure?.failureCount ?? 0, failure?.decision ?? '', failure?.reason ?? '',
        failure?.httpStatus ?? 0, DIRECTORY_ROBOTS_MAX_BACKOFF_MS);
      if (!Array.isArray(raw) || raw.length !== 6) throw invalidProtocolResponse();
      const [serverTime, retryAt, failureCount, decision, reason, status] = raw;
      if (!Number.isSafeInteger(serverTime) || serverTime <= 0 || !Number.isSafeInteger(retryAt) || retryAt < 0 ||
          !Number.isInteger(failureCount) || failureCount < 0 || failureCount > 3) throw invalidProtocolResponse();
      if (retryAt === 0) return { failureCount, serverTime };
      const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status as number : undefined;
      const facts = { failureCount, retryAt, ...(httpStatus !== undefined ? { httpStatus } : {}) };
      if (decision === 'denied' && reason === 'retry_after_limit') {
        return { failureCount, serverTime, active: { ...facts, decision, reason } };
      }
      const deferredReason = DIRECTORY_ROBOTS_DEFERRED_REASONS.find(candidate => candidate === reason);
      if (decision === 'deferred' && deferredReason) {
        return { failureCount, serverTime, active: { ...facts, decision, reason: deferredReason } };
      }
      throw invalidProtocolResponse();
    } catch {
      throw new RateLimitStoreUnavailableError('Redis directory robots cooldown unavailable');
    }
  }

  readonly directoryRobotsCooldown: DirectoryRobotsCooldown = {
    get: origin => this.directoryRobotsCooldownState(origin, 'read'),
    set: async (origin, durationMs, failure) => {
      if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > DIRECTORY_ROBOTS_MAX_BACKOFF_MS) {
        throw new TypeError('invalid directory robots cooldown duration');
      }
      const { active } = await this.directoryRobotsCooldownState(origin, 'set', durationMs, failure);
      if (!active) throw invalidProtocolResponse();
      return active;
    },
    clearExpired: async origin => (await this.directoryRobotsCooldownState(origin, 'clear')).active,
  };

  private async evalCrawlRateLimitFence(
    domain: string,
    op: 'check' | 'record' | 'clear',
    nowMs?: number,
    candidateNextMs = 0,
    candidateAttempt = 0,
    httpStatus = 0,
    retentionExtraMs = CRAWL_RATELIMIT_ATTEMPT_RETENTION_EXTRA_MS,
  ): Promise<{
    serverNowMs: number;
    active: boolean;
    nextRetryAtMs: number;
    attempt: number;
    httpStatus: number;
  }> {
    const overrideNow =
      typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0
        ? Math.trunc(nowMs)
        : this.hasCustomClock
          ? Math.trunc(this.now())
          : 0;
    try {
      const raw = await this.client.eval(
        CRAWL_RATE_LIMIT_FENCE_SCRIPT,
        1,
        `${this.crawlRateLimitKeyPrefix}${domain}`,
        op,
        overrideNow,
        candidateNextMs,
        candidateAttempt,
        httpStatus,
        retentionExtraMs,
      );
      if (!Array.isArray(raw) || raw.length !== 5) throw invalidProtocolResponse();
      const [serverNowMs, activeFlag, nextRetryAtMs, attempt, status] = raw;
      if (
        typeof serverNowMs !== 'number' ||
        !Number.isSafeInteger(serverNowMs) ||
        serverNowMs <= 0 ||
        (activeFlag !== 0 && activeFlag !== 1) ||
        typeof nextRetryAtMs !== 'number' ||
        !Number.isSafeInteger(nextRetryAtMs) ||
        nextRetryAtMs < 0 ||
        typeof attempt !== 'number' ||
        !Number.isInteger(attempt) ||
        attempt < 0 ||
        typeof status !== 'number' ||
        !Number.isInteger(status) ||
        status < 0
      ) {
        throw invalidProtocolResponse();
      }
      return {
        serverNowMs,
        active: activeFlag === 1,
        nextRetryAtMs,
        attempt,
        httpStatus: status,
      };
    } catch {
      throw new RateLimitStoreUnavailableError('Redis crawl rate-limit fence unavailable');
    }
  }

  readonly crawlRateLimitFence: CrawlRateLimitFence = {
    check: async (domainOrUrl: string, nowMs?: number): Promise<CrawlRateLimitFenceState> => {
      const domain = normalizeCrawlRateLimitDomain(domainOrUrl);
      if (!domain) {
        return { active: false, domain: '', nextRetryAtMs: 0, attempt: 0, httpStatus: 0 };
      }
      const state = await this.evalCrawlRateLimitFence(domain, 'check', nowMs);
      return {
        active: state.active,
        domain,
        nextRetryAtMs: state.nextRetryAtMs,
        attempt: state.attempt,
        httpStatus: state.httpStatus,
      };
    },
    recordRateLimit: async (
      domainOrUrl: string,
      input: CrawlRateLimitRecordInput,
    ): Promise<CrawlRateLimitDecision> => {
      const domain = normalizeCrawlRateLimitDomain(domainOrUrl);
      if (!domain) {
        throw new TypeError('invalid crawl rate-limit domain');
      }
      const retentionExtraMs =
        this.crawlRateLimitConfig?.attemptRetentionExtraMs ??
        CRAWL_RATELIMIT_ATTEMPT_RETENTION_EXTRA_MS;
      const existing = await this.evalCrawlRateLimitFence(domain, 'check', input.nowMs);
      const effectiveNowMs = existing.serverNowMs;
      const random = this.crawlRateLimitConfig?.random ?? this.random;

      if (existing.active) {
        const candidate = computeCrawlRateLimitBackoff({
          domain,
          previousAttempt: Math.max(0, existing.attempt - 1),
          httpStatus: input.httpStatus,
          retryAfterMs: input.retryAfterMs,
          crawlDelayMs: input.crawlDelayMs,
          nowMs: effectiveNowMs,
          random,
          ladderMs: this.crawlRateLimitConfig?.ladderMs,
          minWaitMs: this.crawlRateLimitConfig?.minWaitMs,
        });
        if (candidate.kind === 'long_cooldown') {
          await this.evalCrawlRateLimitFence(domain, 'clear', input.nowMs);
          return candidate;
        }
        const mergedNext =
          candidate.kind === 'defer'
            ? Math.max(existing.nextRetryAtMs, candidate.nextRetryAtMs)
            : existing.nextRetryAtMs;
        const written = await this.evalCrawlRateLimitFence(
          domain,
          'record',
          input.nowMs,
          mergedNext,
          existing.attempt,
          input.httpStatus,
          retentionExtraMs,
        );
        return {
          kind: 'defer',
          domain,
          attempt: written.attempt,
          waitMs: Math.max(0, written.nextRetryAtMs - written.serverNowMs),
          nextRetryAtMs: written.nextRetryAtMs,
          httpStatus: input.httpStatus,
          ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
          source: 'existing_fence',
        };
      }

      const decision = computeCrawlRateLimitBackoff({
        domain,
        previousAttempt: existing.attempt,
        httpStatus: input.httpStatus,
        retryAfterMs: input.retryAfterMs,
        crawlDelayMs: input.crawlDelayMs,
        nowMs: effectiveNowMs,
        random,
        ladderMs: this.crawlRateLimitConfig?.ladderMs,
        minWaitMs: this.crawlRateLimitConfig?.minWaitMs,
      });
      if (decision.kind === 'defer') {
        const written = await this.evalCrawlRateLimitFence(
          domain,
          'record',
          input.nowMs,
          decision.nextRetryAtMs,
          decision.attempt,
          input.httpStatus,
          retentionExtraMs,
        );
        return {
          ...decision,
          attempt: written.attempt,
          nextRetryAtMs: written.nextRetryAtMs,
          waitMs: Math.max(0, written.nextRetryAtMs - written.serverNowMs),
        };
      }
      await this.evalCrawlRateLimitFence(domain, 'clear', input.nowMs);
      return decision;
    },
    clearOnSuccess: async (domainOrUrl: string, nowMs?: number): Promise<void> => {
      const domain = normalizeCrawlRateLimitDomain(domainOrUrl);
      if (!domain) return;
      await this.evalCrawlRateLimitFence(domain, 'clear', nowMs);
    },
  };

  private parseTier2HealthSnapshot(raw: unknown): CrawlTier2HealthSnapshot {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalidProtocolResponse('Redis tier2 health snapshot invalid');
    }
    const obj = raw as Record<string, unknown>;
    const num = (v: unknown, fallback = 0): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    const nullableNum = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    return {
      killSwitchActive: obj.killSwitchActive === true,
      killSwitchValue: typeof obj.killSwitchValue === 'string' && obj.killSwitchValue ? obj.killSwitchValue : null,
      egressBaselineBlockRate: num(obj.egressBaselineBlockRate, this.crawlTier2Config.egressAnchorBaselineBlockRate),
      egressBaselineDomains: Math.trunc(num(obj.egressBaselineDomains, 0)),
      egressWindowBlockRate: nullableNum(obj.egressWindowBlockRate),
      egressWindowDomains: Math.trunc(num(obj.egressWindowDomains, 0)),
      majorWafBaselineBlockRate: nullableNum(obj.majorWafBaselineBlockRate),
      majorWafBaselineDomains: Math.trunc(num(obj.majorWafBaselineDomains, 0)),
      majorWafWindowBlockRate: nullableNum(obj.majorWafWindowBlockRate),
      majorWafWindowDomains: Math.trunc(num(obj.majorWafWindowDomains, 0)),
      liveRevisitBlockedCount: Math.trunc(num(obj.liveRevisitBlockedCount, 0)),
      liveRevisitTotal: Math.trunc(num(obj.liveRevisitTotal, 0)),
      tier2TotalDomains: Math.trunc(num(obj.tier2TotalDomains, 0)),
      tier2SecondaryBlockedDomains: Math.trunc(num(obj.tier2SecondaryBlockedDomains, 0)),
      tier2SecondaryBlockRate: nullableNum(obj.tier2SecondaryBlockRate),
    };
  }

  private parseTier2CircuitEvaluation(rawJson: unknown): CrawlTier2CircuitEvaluation {
    if (typeof rawJson !== 'string') {
      throw invalidProtocolResponse('Redis tier2 circuit response invalid');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw invalidProtocolResponse('Redis tier2 circuit JSON invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw invalidProtocolResponse('Redis tier2 circuit payload invalid');
    }
    const obj = parsed as Record<string, unknown>;
    const reason =
      typeof obj.tripReason === 'string' && obj.tripReason
        ? (obj.tripReason as CrawlTier2KillSwitchReason)
        : undefined;
    return {
      tripped: obj.tripped === true,
      newlyTripped: obj.newlyTripped === true,
      ...(reason ? { tripReason: reason } : {}),
      snapshot: this.parseTier2HealthSnapshot(obj.snapshot),
    };
  }

  private createCrawlTier2Store(): CrawlTier2Store {
    return {
      config: this.crawlTier2Config,
    preflight: async (registrableDomain: string, nowMs?: number): Promise<CrawlTier2PreflightResult> => {
      const domain = normalizeTier2RegistrableDomain(registrableDomain);
      if (!domain) {
        return { allowed: false, reason: 'domain_cooldown' };
      }
      const utcDate = formatTier2UtcDateBucket(nowMs ?? this.now());
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_PREFLIGHT_SCRIPT,
          4,
          this.crawlTier2Keys.killSwitch,
          this.crawlTier2Keys.domain(domain),
          this.crawlTier2Keys.daily(utcDate),
          this.crawlTier2Keys.dailyRequests(utcDate),
          this.crawlTier2Config.dailyMaxDomains,
          this.crawlTier2Config.dailyMaxRequests,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 preflight unavailable');
      }
      if (!Array.isArray(raw) || raw.length !== 3 || typeof raw[0] !== 'string') {
        throw invalidProtocolResponse('Redis tier2 preflight response invalid');
      }
      if (raw[0] === 'allowed') {
        return { allowed: true, dailyCount: Number(raw[2]) || 0 };
      }
      const reason = raw[1] as CrawlTier2PreflightResult['reason'];
      if (reason === 'kill_switch_active') {
        return { allowed: false, reason, killSwitchValue: String(raw[2] ?? '') };
      }
      if (reason === 'domain_cooldown') {
        return { allowed: false, reason, domainCooldownRemainingMs: Number(raw[2]) || 0 };
      }
      if (reason === 'daily_request_cap_reached') {
        return { allowed: false, reason, dailyRequestCount: Number(raw[2]) || 0 };
      }
      return { allowed: false, reason: 'daily_cap_reached', dailyCount: Number(raw[2]) || 0 };
    },
    isKillSwitchActive: async (): Promise<{ readonly active: boolean; readonly value: string | null }> => {
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_KILL_SWITCH_READ_SCRIPT,
          1,
          this.crawlTier2Keys.killSwitch,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 kill switch unavailable');
      }
      if (!Array.isArray(raw) || raw.length !== 2) {
        throw invalidProtocolResponse('Redis tier2 kill switch response invalid');
      }
      const active = raw[0] === 1;
      const value = active && typeof raw[1] === 'string' && raw[1] ? raw[1] : null;
      return { active, value };
    },
    acquireSlot: async (signal?: AbortSignal): Promise<() => Promise<void>> => {
      const spec = this.specs.get(CRAWL_TIER2_RATE_LIMIT_BUCKET_ID) ?? {
        rps: this.crawlTier2Config.globalRps,
        concurrency: this.crawlTier2Config.globalConcurrency,
      };
      return this.acquireBucket(
        this.namespace,
        CRAWL_TIER2_RATE_LIMIT_BUCKET_ID,
        spec,
        this.now(),
        'global',
        undefined,
        signal,
      );
    },
    claimAdmission: async (registrableDomain: string, nowMs?: number): Promise<CrawlTier2ClaimResult> => {
      const domain = normalizeTier2RegistrableDomain(registrableDomain);
      if (!domain) {
        return { admitted: false, reason: 'domain_cooldown' };
      }
      const utcDate = formatTier2UtcDateBucket(nowMs ?? this.now());
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_CLAIM_ADMISSION_SCRIPT,
          4,
          this.crawlTier2Keys.killSwitch,
          this.crawlTier2Keys.domain(domain),
          this.crawlTier2Keys.daily(utcDate),
          this.crawlTier2Keys.dailyRequests(utcDate),
          this.crawlTier2Config.domainCooldownMs,
          this.crawlTier2Config.dailyMaxDomains,
          TIER2_DAILY_KEY_TTL_MS,
          this.crawlTier2Config.dailyMaxRequests,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 admission unavailable');
      }
      if (!Array.isArray(raw) || raw.length !== 3 || typeof raw[0] !== 'string') {
        throw invalidProtocolResponse('Redis tier2 admission response invalid');
      }
      if (raw[0] === 'admitted') {
        return { admitted: true, dailyCount: Number(raw[2]) || 0 };
      }
      const reason = raw[1] as CrawlTier2ClaimResult['reason'];
      if (reason === 'kill_switch_active') {
        return { admitted: false, reason, killSwitchValue: String(raw[2] ?? '') };
      }
      if (reason === 'domain_cooldown') {
        return { admitted: false, reason };
      }
      if (reason === 'daily_request_cap_reached') {
        return { admitted: false, reason, dailyRequestCount: Number(raw[2]) || 0 };
      }
      return { admitted: false, reason: 'daily_cap_reached', dailyCount: Number(raw[2]) || 0 };
    },
    consumePhysicalRequest: async (nowMs?: number): Promise<CrawlTier2PhysicalRequestGateResult> => {
      const utcDate = formatTier2UtcDateBucket(nowMs ?? this.now());
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_CONSUME_PHYSICAL_REQUEST_SCRIPT,
          2,
          this.crawlTier2Keys.killSwitch,
          this.crawlTier2Keys.dailyRequests(utcDate),
          this.crawlTier2Config.dailyMaxRequests,
          TIER2_DAILY_KEY_TTL_MS,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 physical request gate unavailable');
      }
      if (!Array.isArray(raw) || raw.length !== 3 || typeof raw[0] !== 'string') {
        throw invalidProtocolResponse('Redis tier2 physical request gate response invalid');
      }
      if (raw[0] === 'allowed') {
        return { allowed: true, dailyRequestCount: Number(raw[2]) || 0 };
      }
      const reason = raw[1] as CrawlTier2PhysicalRequestGateResult['reason'];
      if (reason === 'kill_switch_active') {
        return { allowed: false, reason, killSwitchValue: String(raw[2] ?? '') };
      }
      return {
        allowed: false,
        reason: 'daily_request_cap_reached',
        dailyRequestCount: Number(raw[2]) || 0,
      };
    },
    extendSecondaryBlockCooldown: async (registrableDomain: string): Promise<void> => {
      const domain = normalizeTier2RegistrableDomain(registrableDomain);
      if (!domain) return;
      try {
        await this.client.eval(
          TIER2_EXTEND_COOLDOWN_SCRIPT,
          1,
          this.crawlTier2Keys.domain(domain),
          this.crawlTier2Config.secondaryBlockCooldownMs,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 cooldown extension unavailable');
      }
    },
    recordHonestEgressOutcome: async (input): Promise<CrawlTier2CircuitEvaluation> => {
      const domain = normalizeTier2RegistrableDomain(input.registrableDomain);
      const effectiveNow = input.nowMs ?? this.now();
      if (!domain) {
        const snapshot = await this.crawlTier2Store.getHealthSnapshot();
        return { tripped: false, newlyTripped: false, snapshot };
      }
      const k = this.crawlTier2Keys;
      const cfg = this.crawlTier2Config;
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_RECORD_HONEST_OUTCOME_SCRIPT,
          13,
          k.killSwitch,
          k.healthSeq,
          k.baselineAllOrder,
          k.baselineAllStatus,
          k.windowAllOrder,
          k.windowAllStatus,
          k.baselineWafOrder,
          k.baselineWafStatus,
          k.windowWafOrder,
          k.windowWafStatus,
          k.liveRevisitOrder,
          k.liveRevisitStatus,
          k.statsDomains,
          hashTier2DomainKey(domain),
          input.blocked ? '1' : '0',
          input.majorWafVendor ? '1' : '0',
          input.wasPreviouslyLive ? '1' : '0',
          input.tier2Enabled ? '1' : '0',
          cfg.egressBaselineMaxDomains,
          cfg.egressBaselineMinDomains,
          cfg.egressWindowSize,
          cfg.egressAnchorBaselineBlockRate,
          cfg.egressMaxDeltaPp,
          cfg.liveRevisitMinBlockedCount,
          cfg.liveRevisitBlockRatePct,
          TIER2_HEALTH_RETENTION_MS,
          new Date(effectiveNow).toISOString(),
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 honest health update unavailable');
      }
      return this.parseTier2CircuitEvaluation(raw);
    },
    recordTier2DomainOutcome: async (input): Promise<CrawlTier2CircuitEvaluation> => {
      const domain = normalizeTier2RegistrableDomain(input.registrableDomain);
      const effectiveNow = input.nowMs ?? this.now();
      if (!domain) {
        const snapshot = await this.crawlTier2Store.getHealthSnapshot();
        return { tripped: false, newlyTripped: false, snapshot };
      }
      const k = this.crawlTier2Keys;
      const cfg = this.crawlTier2Config;
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_RECORD_TIER2_OUTCOME_SCRIPT,
          7,
          k.killSwitch,
          k.statsDomains,
          k.baselineAllStatus,
          k.windowAllStatus,
          k.baselineWafStatus,
          k.windowWafStatus,
          k.liveRevisitStatus,
          hashTier2DomainKey(domain),
          input.secondaryBlocked ? '1' : '0',
          cfg.secondaryMinDomains,
          cfg.secondaryBlockRatePct,
          TIER2_STATS_RETENTION_MS,
          cfg.egressBaselineMinDomains,
          cfg.egressAnchorBaselineBlockRate,
          new Date(effectiveNow).toISOString(),
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 outcome update unavailable');
      }
      return this.parseTier2CircuitEvaluation(raw);
    },
    getHealthSnapshot: async (): Promise<CrawlTier2HealthSnapshot> => {
      const k = this.crawlTier2Keys;
      const cfg = this.crawlTier2Config;
      let raw: unknown;
      try {
        raw = await this.client.eval(
          TIER2_GET_SNAPSHOT_SCRIPT,
          7,
          k.killSwitch,
          k.baselineAllStatus,
          k.windowAllStatus,
          k.baselineWafStatus,
          k.windowWafStatus,
          k.liveRevisitStatus,
          k.statsDomains,
          cfg.egressBaselineMinDomains,
          cfg.egressAnchorBaselineBlockRate,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 health snapshot unavailable');
      }
      if (typeof raw !== 'string') {
        throw invalidProtocolResponse('Redis tier2 snapshot response invalid');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw invalidProtocolResponse('Redis tier2 snapshot JSON invalid');
      }
      return this.parseTier2HealthSnapshot(parsed);
    },
    tripKillSwitch: async (value: string): Promise<void> => {
      const normalized = value.trim() || 'manual_stop';
      try {
        await this.client.eval(
          TIER2_KILL_SWITCH_SET_SCRIPT,
          1,
          this.crawlTier2Keys.killSwitch,
          normalized,
        );
      } catch {
        throw new RateLimitStoreUnavailableError('Redis tier2 kill switch write unavailable');
      }
    },
    };
  }

  /** One run across API, workers and retries. Reserve the worst case before the wire. */
  async reservePdfVision(workspaceId: string, runId: string): Promise<boolean> {
    if (!workspaceId || !runId) return false;
    const digest = createHash('sha256').update(JSON.stringify([workspaceId, runId])).digest('hex');
    try {
      const allowed = await this.client.eval(`
        local attempts = redis.call('INCR', KEYS[1])
        redis.call('EXPIRE', KEYS[1], 604800)
        if attempts <= 3 then return 1 end
        return 0
      `, 1, `${this.namespace}:pdf-vision:${digest}`);
      return allowed === 1;
    } catch {
      // Unknown admission cannot authorize a paid retry. The text layer remains usable.
      return false;
    }
  }

  async tryDomainRequest(domain: string, delayMs: number) {
    const key = `${this.namespace}:domain:${normalizedDomain(domain)}`;
    const token = String(8_000_000_000_000_000 + Number.parseInt(randomUUID().replaceAll('-', '').slice(0, 12), 16));
    const run = async (operation: 'begin' | 'finish', ms: number) => {
      try {
        const result = await this.client.eval(DOMAIN_REQUEST_SCRIPT, 1, key, operation, token, ms);
        if (typeof result === 'number' && Number.isSafeInteger(result) && result >= 0) return result;
      } catch { /* fail closed without leaking Redis diagnostics */ }
      throw new RateLimitStoreUnavailableError('Redis domain request lease unavailable');
    };
    const remaining = await run('begin', delayMs);
    if (remaining) return remaining;
    return async (cooldown: number) => { await run('finish', cooldown); };
  }

  async respectDomainDelay(domain: string, delayMs: number, _nowMs?: number, signal?: AbortSignal): Promise<void> {
    if (!delayMs) return;
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new TypeError('delayMs must be a non-negative integer');
    const normalized = normalizedDomain(domain);
    let wait: unknown;
    try {
      wait = await this.client.eval(
        DOMAIN_DELAY_SCRIPT,
        1,
        `${this.namespace}:domain:${normalized}`,
        delayMs,
        this.maxDomainDelayWaitMs,
      );
    } catch {
      throw new RateLimitStoreUnavailableError('Redis domain-delay reservation unavailable');
    }
    const waitMs = normalizeTimerDelay(wait);
    if (waitMs > this.maxDomainDelayWaitMs) {
      throw new RateLimitAcquireTimeoutError(`domain:${normalized}`, 'domain');
    }
    if (waitMs > 0) await this.sleep(waitMs, signal);
  }
}

function normalizedDomain(domain: string): string {
  const value = domain.trim().toLowerCase();
  if (!value || value.length > 253 || !/^[a-z0-9.-]+$/u.test(value)) {
    throw new TypeError('invalid rate-limit domain');
  }
  return value;
}
