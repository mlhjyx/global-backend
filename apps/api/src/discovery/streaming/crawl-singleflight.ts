import { randomUUID } from 'node:crypto';
import Redis, { type RedisOptions } from 'ioredis';

/**
 * Redis Singleflight Crawl Deduplication (Wave 2 Track B).
 *
 * Prevents concurrent tenants or discovery runs hitting the same public company domain
 * from double-crawling via HTTP / Crawl4AI:
 * - Leader acquires atomic Redis lock (`SET lockKey token NX PX lockTtlMs`), performs crawl,
 *   writes ephemeral result to `resultKey` (`SET resultKey payload PX resultTtlMs`), and
 *   releases its own lock safely via compare-and-delete Lua script.
 * - Concurrent followers observe the active lock, wait with bounded polling for `resultKey`
 *   (or early lock release), and return the coalesced result without re-crawling.
 * - Also coalesces in-process concurrent callers via an in-memory promise map.
 * - Gracefully falls back to direct crawl whenever Redis is unconfigured, unreachable, or
 *   the leader times out — NEVER blocks or fails crawling on Redis outage.
 */

export const DEFAULT_SINGLEFLIGHT_LOCK_TTL_MS = 25_000;
export const DEFAULT_SINGLEFLIGHT_RESULT_TTL_MS = 20_000;
export const DEFAULT_SINGLEFLIGHT_WAIT_TIMEOUT_MS = 12_000;
export const DEFAULT_SINGLEFLIGHT_POLL_INTERVAL_MS = 120;

const KEY_PREFIX = 'crawl:singleflight:v1';
const REDIS_TIMEOUT_MS = 1_500;
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface SingleflightRedisLike {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    pxMode: 'PX',
    ttlMs: number,
    nxMode?: 'NX',
  ): Promise<string | null | unknown>;
  exists?(key: string): Promise<number>;
  eval?(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  del?(...keys: string[]): Promise<number>;
  connect?(): Promise<void>;
  on?(event: 'error', listener: () => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface SingleflightRunOutcome<T> {
  readonly value: T;
  readonly coalesced: boolean;
  readonly leader: boolean;
  readonly fallbackReason: 'redis_unavailable' | 'wait_timeout' | 'skipped' | null;
}

export interface CrawlSingleflightOptions {
  readonly redis?: SingleflightRedisLike | null;
  readonly lockTtlMs?: number;
  readonly resultTtlMs?: number;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

function normalizeDomainKey(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, '')
    .replace(/^www\./u, '')
    .replace(/\/.*$/u, '');
}

function waitForLeader<T>(leader: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    leader.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class CrawlSingleflight {
  private readonly redis: SingleflightRedisLike | null;
  private readonly lockTtlMs: number;
  private readonly resultTtlMs: number;
  private readonly waitTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(options: CrawlSingleflightOptions = {}) {
    this.redis = options.redis ?? null;
    this.lockTtlMs = Math.max(1_000, options.lockTtlMs ?? DEFAULT_SINGLEFLIGHT_LOCK_TTL_MS);
    this.resultTtlMs = Math.max(1_000, options.resultTtlMs ?? DEFAULT_SINGLEFLIGHT_RESULT_TTL_MS);
    this.waitTimeoutMs = Math.max(200, options.waitTimeoutMs ?? DEFAULT_SINGLEFLIGHT_WAIT_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_SINGLEFLIGHT_POLL_INTERVAL_MS);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  async run<T>(
    domain: string,
    work: () => Promise<T>,
    opts: {
      readonly skip?: boolean;
      readonly signal?: AbortSignal;
      readonly workspaceId?: string;
      readonly isValidResult?: (value: unknown) => value is T;
      readonly sanitizeForRedis?: (value: T) => unknown;
      readonly hydrateFromRedis?: (value: unknown) => T | null;
    } = {},
  ): Promise<SingleflightRunOutcome<T>> {
    const host = normalizeDomainKey(domain);
    const key = opts.workspaceId ? `${opts.workspaceId}:${host}` : host;
    opts.signal?.throwIfAborted();
    if (!host || opts.skip) {
      return { value: await work(), coalesced: false, leader: true, fallbackReason: 'skipped' };
    }

    // 1. In-process singleflight coalescing (0 Redis overhead for same-worker concurrency).
    const existingLocal = this.inFlight.get(key);
    if (existingLocal) {
      try {
        const value = opts.signal
          ? await waitForLeader(existingLocal as Promise<T>, opts.signal)
          : await existingLocal as T;
        return { value, coalesced: true, leader: false, fallbackReason: null };
      } catch {
        opts.signal?.throwIfAborted();
        // Leader in-process failed -> fall through and let this caller try fresh.
      }
    }

    const execute = async (): Promise<SingleflightRunOutcome<T>> => {
      if (!this.redis) {
        return { value: await work(), coalesced: false, leader: true, fallbackReason: 'redis_unavailable' };
      }
      return this.runDistributed(
        key,
        work,
        opts.isValidResult,
        opts.signal,
        opts.sanitizeForRedis,
        opts.hydrateFromRedis,
      );
    };

    const promise = execute();
    const valuePromise = promise.then((outcome) => outcome.value);
    valuePromise.catch(() => undefined);
    this.inFlight.set(key, valuePromise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === valuePromise) {
        this.inFlight.delete(key);
      }
    }
  }

  private async runDistributed<T>(
    domainKey: string,
    work: () => Promise<T>,
    isValidResult?: (value: unknown) => value is T,
    signal?: AbortSignal,
    sanitizeForRedis?: (value: T) => unknown,
    hydrateFromRedis?: (value: unknown) => T | null,
  ): Promise<SingleflightRunOutcome<T>> {
    const redis = this.redis!;
    const lockKey = `${KEY_PREFIX}:lock:${domainKey}`;
    const resultKey = `${KEY_PREFIX}:res:${domainKey}`;
    const token = randomUUID();

    const readCached = async (): Promise<T | null> => {
      const raw = await redis.get(resultKey);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        const hydrated = hydrateFromRedis ? hydrateFromRedis(parsed) : parsed;
        if (hydrated === null || hydrated === undefined) return null;
        if (isValidResult && !isValidResult(hydrated)) return null;
        return hydrated as T;
      } catch {
        return null;
      }
    };

    // Fast path: recent leader just populated ephemeral coalescing result.
    try {
      const immediate = await readCached();
      if (immediate !== null) {
        return { value: immediate, coalesced: true, leader: false, fallbackReason: null };
      }
    } catch {
      return { value: await work(), coalesced: false, leader: true, fallbackReason: 'redis_unavailable' };
    }

    let acquired = false;
    try {
      const res = await redis.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
      acquired = res === 'OK' || res === true;
    } catch {
      return { value: await work(), coalesced: false, leader: true, fallbackReason: 'redis_unavailable' };
    }

    if (acquired) {
      try {
        const value = await work();
        try {
          const payload = sanitizeForRedis ? sanitizeForRedis(value) : value;
          if (payload !== null && payload !== undefined) {
            await redis.set(resultKey, JSON.stringify(payload), 'PX', this.resultTtlMs);
          }
        } catch {
          // Best-effort result publish; never fail the leader crawl.
        }
        return { value, coalesced: false, leader: true, fallbackReason: null };
      } finally {
        await this.releaseLockSafely(redis, lockKey, token);
      }
    }

    // Follower path: wait bounded time for leader to publish resultKey or release lock.
    const deadline = this.now() + this.waitTimeoutMs;
    while (this.now() < deadline) {
      signal?.throwIfAborted();
      await this.sleep(this.pollIntervalMs);
      signal?.throwIfAborted();
      try {
        const cached = await readCached();
        if (cached !== null) {
          return { value: cached, coalesced: true, leader: false, fallbackReason: null };
        }
        if (typeof redis.exists === 'function') {
          const lockStillHeld = await redis.exists(lockKey);
          if (lockStillHeld === 0) break;
        }
      } catch {
        return { value: await work(), coalesced: false, leader: true, fallbackReason: 'redis_unavailable' };
      }
    }

    return { value: await work(), coalesced: false, leader: true, fallbackReason: 'wait_timeout' };
  }

  private async releaseLockSafely(
    redis: SingleflightRedisLike,
    lockKey: string,
    token: string,
  ): Promise<void> {
    try {
      if (typeof redis.eval === 'function') {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
        return;
      }
      const owner = await redis.get(lockKey);
      if (owner === token && typeof redis.del === 'function') {
        await redis.del(lockKey);
      }
    } catch {
      // Lock expires via PX TTL if release fails.
    }
  }

  async close(): Promise<void> {
    if (!this.redis) return;
    if (this.redis.quit) {
      await this.redis.quit().catch(() => {
        this.redis?.disconnect?.();
      });
    } else {
      this.redis.disconnect?.();
    }
  }
}

function parseOptionalRedisUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:' ? raw : null;
  } catch {
    return null;
  }
}

export function createCrawlSingleflightFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  redisFactory: (url: string, options: RedisOptions) => SingleflightRedisLike = (url, opts) =>
    new Redis(url, opts),
): CrawlSingleflight {
  const redisUrl = parseOptionalRedisUrl(env);
  if (!redisUrl) return new CrawlSingleflight({ redis: null });
  const raw = redisFactory(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: REDIS_TIMEOUT_MS,
    commandTimeout: REDIS_TIMEOUT_MS,
    enableOfflineQueue: false,
    ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
  });
  raw.on?.('error', () => {});
  const initialConnect =
    typeof raw.connect === 'function'
      ? Promise.resolve(raw.connect()).catch(() => undefined)
      : null;
  const client: SingleflightRedisLike = initialConnect
    ? {
        get: async (key) => { await initialConnect; return raw.get(key); },
        set: async (key, value, pxMode, ttlMs, nxMode) => {
          await initialConnect;
          return nxMode ? raw.set(key, value, pxMode, ttlMs, nxMode) : raw.set(key, value, pxMode, ttlMs);
        },
        exists: raw.exists ? async (key) => { await initialConnect; return raw.exists!(key); } : undefined,
        eval: raw.eval ? async (script, numKeys, ...args) => { await initialConnect; return raw.eval!(script, numKeys, ...args); } : undefined,
        del: raw.del ? async (...keys) => { await initialConnect; return raw.del!(...keys); } : undefined,
        connect: () => raw.connect!(),
        on: raw.on ? (event, listener) => raw.on!(event, listener) : undefined,
        quit: raw.quit ? () => raw.quit!() : undefined,
        disconnect: raw.disconnect ? () => raw.disconnect!() : undefined,
      }
    : raw;
  return new CrawlSingleflight({ redis: client });
}
