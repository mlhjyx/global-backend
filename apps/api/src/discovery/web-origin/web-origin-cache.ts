import { registrableSiteDomain } from '../../adapters/same-site-redirect';
import {
  isWebOriginEntryFresh,
  isWebOriginEntryShareable,
  sanitizeWebOriginEntry,
} from './web-origin-contract';
import type { WebOriginEntry } from './web-origin-types';

const SHARED_CACHE_KEY_PREFIX = 'web-origin:v1:';
const DEFAULT_MAX_SHARED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000; // 7d cap in Redis; DB holds full TTL
const DEFAULT_MAX_MEMORY_ENTRIES = 5_000;

export interface WebOriginRedisLike {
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
  set(registrableDomain: string, entry: WebOriginEntry, nowMs?: number): Promise<void>;
  delete?(registrableDomain: string): Promise<void>;
  close?(): Promise<void>;
}

function normalizeSharedDomainKey(domain: string): string | null {
  const clean = domain.trim().toLowerCase().replace(/\.+$/u, '');
  if (!clean) return null;
  const reg = registrableSiteDomain(clean);
  return reg && reg === clean ? reg : null;
}

function sanitizeSharedEntry(
  registrableDomain: string,
  entry: unknown,
  nowMs: number,
): WebOriginEntry | null {
  const clean = sanitizeWebOriginEntry(entry, {
    requiredKind: 'primary',
    expectedSiteDomain: registrableDomain,
  });
  if (!clean) return null;
  if (!isWebOriginEntryShareable(clean)) return null;
  // 跨空间缓存仅限标准无路径裸域公网探测结果，禁止租户私有子域或自定义路径串入。
  if (clean.seedUrl !== `https://${registrableDomain}/`) return null;
  if (!isWebOriginEntryFresh(clean, nowMs)) return null;
  return clean;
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
    const clean = sanitizeSharedEntry(key, raw, nowMs);
    if (!clean) {
      this.entries.delete(key);
      return null;
    }
    return clean;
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
      return sanitizeSharedEntry(key, parsed, nowMs);
    } catch {
      return null;
    }
  }

  async set(registrableDomain: string, entry: WebOriginEntry, nowMs = Date.now()): Promise<void> {
    const key = normalizeSharedDomainKey(registrableDomain);
    if (!key) return;
    const clean = sanitizeSharedEntry(key, entry, nowMs);
    if (!clean) return;
    const remainingMs = Date.parse(clean.expiresAt) - nowMs;
    if (!Number.isFinite(remainingMs) || remainingMs <= 1_000) return;
    const ttlMs = Math.min(Math.trunc(remainingMs), this.maxSharedTtlMs);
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
    if (this.redis.quit) {
      await this.redis.quit().catch(() => {
        this.redis.disconnect?.();
      });
    } else {
      this.redis.disconnect?.();
    }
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
