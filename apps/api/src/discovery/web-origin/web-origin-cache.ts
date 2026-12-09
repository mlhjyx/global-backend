import { domainToASCII } from 'node:url';
import Redis, { type RedisOptions } from 'ioredis';
import { registrableSiteDomain } from '../../adapters/same-site-redirect';
import {
  clampWebOriginEntryValidity,
  isWebOriginEntryFresh,
  isWebOriginEntryShareable,
  sanitizeWebOriginEntry,
  stripWorkspaceLocalWebOriginFields,
} from './web-origin-contract';
import {
  WEB_ORIGIN_TTL_MS,
  type WebOriginEntry,
} from './web-origin-types';

const SHARED_CACHE_KEY_PREFIX = 'web-origin:v1:';
const DEFAULT_MAX_SHARED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000; // 7d cap in Redis; DB holds full TTL
const DEFAULT_MAX_MEMORY_ENTRIES = 5_000;
const DEFAULT_REDIS_TIMEOUT_MS = 1_500;
const DEFAULT_REDIS_COOLDOWN_MS = 30_000;

export interface WebOriginRedisLike {
  readonly status?: string;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    pxMode: 'PX',
    ttlMs: number,
  ): Promise<string | null | unknown>;
  del?(...keys: string[]): Promise<number>;
  connect?(): Promise<void>;
  on?(event: 'error', listener: () => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

/**
 * 跨空间零 PII 客观入口缓存端口：
 * - 键必须为规范可注册域（`registrable_domain`）；
 * - 只允许缓存标准裸域 `https://<registrable_domain>/` 探测出的客观零 PII `WebOriginEntry`
 *   （`LIVE`、`ROBOTS_DISALLOWED`、服务端 `HTTP_BLOCKED`、`CROSS_SITE_REDIRECT`、确定 `DNS_FAILED`、`TLS_INVALID`）；
 * - 绝不缓存任何原始 HTML、租户自定义种子、租户禁联决定、策略错误或 `UNREACHABLE` 瞬时失败。
 */
export interface WebOriginSharedCache {
  get(registrableDomain: string, nowMs?: number): Promise<WebOriginEntry | null>;
  /**
   * 读取包含「逻辑已过期但在物理历史缓冲窗口（+48h）内」的历史失败记录，
   * 仅用于写回时准确递进 `consecutiveFailures`（防 6–24h 到期瞬间丢失失败计数）。
   */
  getHistoryEntry?(registrableDomain: string, nowMs?: number): Promise<WebOriginEntry | null>;
  set(registrableDomain: string, entry: WebOriginEntry, nowMs?: number): Promise<void>;
  delete?(registrableDomain: string): Promise<void>;
  close?(): Promise<void>;
}

function normalizeSharedDomainKey(domain: string): string | null {
  const trimmed = domain.trim().toLowerCase().replace(/\.+$/u, '');
  if (!trimmed) return null;
  const ascii = domainToASCII(trimmed).toLowerCase().replace(/\.+$/u, '');
  if (!ascii) return null;
  const reg = registrableSiteDomain(ascii);
  return reg && reg === ascii ? reg : null;
}

function isWithinHistoryRetentionWindow(entry: WebOriginEntry, nowMs: number): boolean {
  if (entry.status === 'LIVE') return isWebOriginEntryFresh(entry, nowMs);
  const expiresAtMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return false;
  return nowMs < expiresAtMs + WEB_ORIGIN_TTL_MS.SHARED_CACHE_FAILURE_HISTORY_EXTRA;
}

function sanitizeSharedEntry(
  registrableDomain: string,
  entry: unknown,
  nowMs: number,
  requireFresh = true,
): WebOriginEntry | null {
  const clean = sanitizeWebOriginEntry(entry, {
    requiredKind: 'primary',
    expectedSiteDomain: registrableDomain,
  });
  if (!clean) return null;
  const bounded = clampWebOriginEntryValidity(clean, nowMs);
  if (!bounded) return null;
  if (!isWebOriginEntryShareable(bounded)) return null;
  // 跨空间缓存仅限标准无路径裸域公网探测结果，禁止租户私有子域或自定义路径串入。
  if (bounded.seedUrl !== `https://${registrableDomain}/`) return null;
  if (requireFresh) {
    if (!isWebOriginEntryFresh(bounded, nowMs)) return null;
  } else if (!isWithinHistoryRetentionWindow(bounded, nowMs)) {
    return null;
  }
  return stripWorkspaceLocalWebOriginFields(bounded);
}

export class InMemoryWebOriginSharedCache implements WebOriginSharedCache {
  private readonly entries = new Map<string, WebOriginEntry>();
  private readonly maxEntries: number;

  constructor(options: { readonly maxEntries?: number } = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
  }

  async get(registrableDomain: string, nowMs = Date.now()): Promise<WebOriginEntry | null> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return null;
    const raw = this.entries.get(key);
    if (!raw) return null;
    const fresh = sanitizeSharedEntry(key, raw, nowMs, true);
    if (fresh) return fresh;
    // 非 LIVE 记录在逻辑过期后保留 48h 供 getHistoryEntry 读取失败计数；超过历史窗口再淘汰。
    if (!sanitizeSharedEntry(key, raw, nowMs, false)) {
      this.entries.delete(key);
    }
    return null;
  }

  async getHistoryEntry(
    registrableDomain: string,
    nowMs = Date.now(),
  ): Promise<WebOriginEntry | null> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return null;
    const raw = this.entries.get(key);
    if (!raw) return null;
    const history = sanitizeSharedEntry(key, raw, nowMs, false);
    if (!history) {
      this.entries.delete(key);
      return null;
    }
    return history;
  }

  async set(registrableDomain: string, entry: WebOriginEntry, nowMs = Date.now()): Promise<void> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return;
    const clean = sanitizeSharedEntry(key, entry, nowMs);
    if (!clean) return;
    if (this.entries.has(key)) this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, clean);
  }

  async delete(registrableDomain: string): Promise<void> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (key) this.entries.delete(key);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export class RedisWebOriginSharedCache implements WebOriginSharedCache {
  private readonly redis: WebOriginRedisLike;
  private readonly maxSharedTtlMs: number;

  constructor(
    redis: WebOriginRedisLike,
    options: { readonly maxSharedTtlMs?: number } = {},
  ) {
    this.redis = redis;
    this.maxSharedTtlMs = Math.max(
      60_000,
      options.maxSharedTtlMs ?? DEFAULT_MAX_SHARED_CACHE_TTL_MS,
    );
  }

  async get(registrableDomain: string, nowMs = Date.now()): Promise<WebOriginEntry | null> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return null;
    try {
      const raw = await this.redis.get(`${SHARED_CACHE_KEY_PREFIX}${key}`);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return sanitizeSharedEntry(key, parsed, nowMs, true);
    } catch {
      return null;
    }
  }

  async getHistoryEntry(
    registrableDomain: string,
    nowMs = Date.now(),
  ): Promise<WebOriginEntry | null> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return null;
    try {
      const raw = await this.redis.get(`${SHARED_CACHE_KEY_PREFIX}${key}`);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return sanitizeSharedEntry(key, parsed, nowMs, false);
    } catch {
      return null;
    }
  }

  async set(registrableDomain: string, entry: WebOriginEntry, nowMs = Date.now()): Promise<void> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return;
    const clean = sanitizeSharedEntry(key, entry, nowMs, true);
    if (!clean) return;
    const remainingMs = Date.parse(clean.expiresAt) - nowMs;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;
    // 规格 §2.3：非 LIVE 记录在 Redis 物理 PX 多保留 48h（上限 7d），
    // 普通 get() 仍按 expiresAt 严判新鲜度，复测写回时 getHistoryEntry() 可准确递进 consecutiveFailures。
    const physicalBaseMs =
      clean.status === 'LIVE'
        ? Math.trunc(remainingMs)
        : Math.trunc(remainingMs) + WEB_ORIGIN_TTL_MS.SHARED_CACHE_FAILURE_HISTORY_EXTRA;
    const ttlMs = Math.max(1_000, Math.min(physicalBaseMs, this.maxSharedTtlMs));
    try {
      await this.redis.set(
        `${SHARED_CACHE_KEY_PREFIX}${key}`,
        JSON.stringify(clean),
        'PX',
        ttlMs,
      );
    } catch {
      // Redis 不可用时静默降级，不阻塞解析主流程。
    }
  }

  async delete(registrableDomain: string): Promise<void> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key || !this.redis.del) return;
    try {
      await this.redis.del(`${SHARED_CACHE_KEY_PREFIX}${key}`);
    } catch {
      // Best-effort delete.
    }
  }

  async close(): Promise<void> {
    if (this.redis.quit && (this.redis.status === undefined || this.redis.status === 'ready')) {
      await this.redis.quit().catch(() => {
        this.redis.disconnect?.();
      });
    } else {
      this.redis.disconnect?.();
    }
  }
}

function parseOptionalRedisUrl(env: NodeJS.ProcessEnv): string | null {
  if ((env.WEB_ORIGIN_SHARED_CACHE_DISABLED ?? '').trim().toLowerCase() === 'true') {
    return null;
  }
  const raw = env.REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:' ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 从环境变量 `REDIS_URL` 构造跨空间零 PII 规范入口共享缓存：
 * - 未配置、非法协议或显式 `WEB_ORIGIN_SHARED_CACHE_DISABLED=true` 时返回 `null`；
 * - 使用短超时 + `lazyConnect` + 失败 30s 冷却退避，Redis 不可用时零阻塞安全降级为无共享缓存。
 */
export function createWebOriginSharedCacheFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly redisFactory?: (url: string, opts: RedisOptions) => WebOriginRedisLike;
    readonly maxSharedTtlMs?: number;
    readonly failureCooldownMs?: number;
    readonly now?: () => number;
  } = {},
): RedisWebOriginSharedCache | null {
  const redisUrl = parseOptionalRedisUrl(env);
  if (!redisUrl) return null;
  const factory =
    options.redisFactory ?? ((url: string, opts: RedisOptions) => new Redis(url, opts));
  const cooldownMs = Math.max(0, options.failureCooldownMs ?? DEFAULT_REDIS_COOLDOWN_MS);
  const now = options.now ?? Date.now;

  const raw = factory(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: DEFAULT_REDIS_TIMEOUT_MS,
    commandTimeout: DEFAULT_REDIS_TIMEOUT_MS,
    enableOfflineQueue: false,
    retryStrategy: () => null,
    ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
  });
  raw.on?.('error', () => undefined);

  let cooldownUntilMs = 0;
  let connecting: Promise<boolean> | null = null;
  let closed = false;

  const ensureReady = async (): Promise<boolean> => {
    if (closed) return false;
    if (now() < cooldownUntilMs) return false;
    const status = raw.status;
    if (status === undefined || status === 'ready') return true;
    if (status === 'connecting' || status === 'connect') {
      if (connecting) return connecting;
      return false;
    }
    if (typeof raw.connect !== 'function') return false;
    if (!connecting) {
      connecting = Promise.resolve(raw.connect())
        .then(() => raw.status === undefined || raw.status === 'ready')
        .catch(() => {
          cooldownUntilMs = now() + cooldownMs;
          return false;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  };

  const guardedClient: WebOriginRedisLike = {
    get status() {
      return raw.status;
    },
    get: async (key) => {
      if (!(await ensureReady())) return null;
      try {
        return await raw.get(key);
      } catch {
        cooldownUntilMs = now() + cooldownMs;
        return null;
      }
    },
    set: async (key, value, pxMode, ttlMs) => {
      if (!(await ensureReady())) return null;
      try {
        return await raw.set(key, value, pxMode, ttlMs);
      } catch {
        cooldownUntilMs = now() + cooldownMs;
        return null;
      }
    },
    del: raw.del
      ? async (...keys) => {
          if (!(await ensureReady())) return 0;
          try {
            return await raw.del!(...keys);
          } catch {
            cooldownUntilMs = now() + cooldownMs;
            return 0;
          }
        }
      : undefined,
    quit: async () => {
      closed = true;
      if (raw.quit && (raw.status === undefined || raw.status === 'ready')) {
        await raw.quit().catch(() => {
          raw.disconnect?.();
        });
      } else {
        raw.disconnect?.();
      }
    },
    disconnect: () => {
      closed = true;
      raw.disconnect?.();
    },
  };

  return new RedisWebOriginSharedCache(guardedClient, {
    maxSharedTtlMs: options.maxSharedTtlMs,
  });
}

let defaultSharedCacheUrl: string | null = null;
let defaultSharedCacheInstance: RedisWebOriginSharedCache | null = null;

/**
 * 进程级默认跨空间共享缓存（复用 `REDIS_URL` 线上 Redis；未配置或禁用时返回 `null`）。
 */
export function getDefaultWebOriginSharedCache(
  env: NodeJS.ProcessEnv = process.env,
): RedisWebOriginSharedCache | null {
  const targetUrl = parseOptionalRedisUrl(env);
  if (!targetUrl) {
    if (defaultSharedCacheInstance) {
      const previous = defaultSharedCacheInstance;
      defaultSharedCacheInstance = null;
      defaultSharedCacheUrl = null;
      void previous.close().catch(() => undefined);
    }
    return null;
  }
  if (defaultSharedCacheInstance && defaultSharedCacheUrl === targetUrl) {
    return defaultSharedCacheInstance;
  }
  if (defaultSharedCacheInstance) {
    const previous = defaultSharedCacheInstance;
    void previous.close().catch(() => undefined);
  }
  defaultSharedCacheInstance = createWebOriginSharedCacheFromEnv(env);
  defaultSharedCacheUrl = defaultSharedCacheInstance ? targetUrl : null;
  return defaultSharedCacheInstance;
}

export async function closeDefaultWebOriginSharedCache(): Promise<void> {
  const current = defaultSharedCacheInstance;
  defaultSharedCacheInstance = null;
  defaultSharedCacheUrl = null;
  if (current) {
    await current.close();
  }
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export interface WebOriginSingleflightOptions<T> {
  /**
   * 仅当 leader 产出满足该谓词（客观可共享结果）时，follower 才复用结果；
   * 否则 follower 独立按自身上下文执行，绝不继承 leader 的策略/预算/瞬时故障。
   */
  readonly canCoalesceResult?: (value: T) => boolean;
}

/**
 * 进程内 Singleflight 并发合并器：
 * - 并发探测同一可注册域时，仅复用客观网络结果；
 * - 若 leader 因租户禁联、source_policy、预算、Crawl-delay 或本空间超时中止/失败，
 *   follower 绝不继承 leader 的错误，而是独立按自身上下文执行。
 */
export class WebOriginSingleflight {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  async run<T>(
    key: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
    options: WebOriginSingleflightOptions<T> = {},
  ): Promise<{ readonly value: T; readonly coalesced: boolean }> {
    signal?.throwIfAborted();
    const existing = this.inFlight.get(key);
    if (existing) {
      try {
        const value = await waitWithAbort(existing as Promise<T>, signal);
        if (!options.canCoalesceResult || options.canCoalesceResult(value)) {
          return { value, coalesced: true };
        }
      } catch {
        // 若是当前 follower 自身 signal 触发的中止，立刻抛出；
        // 否则属于 leader 侧错误（禁联/策略/预算/超时/瞬时故障），follower 独立按自身上下文执行。
        signal?.throwIfAborted();
      }
    }

    const promise = work();
    promise.catch(() => undefined);
    this.inFlight.set(key, promise);
    try {
      const value = await waitWithAbort(promise, signal);
      return { value, coalesced: false };
    } finally {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    }
  }
}
