/**
 * ProviderHealthSnapshot 缓存抽象：默认内存缓存 + 可选 Redis 缓存（fail-safe 降级）。
 */

import Redis from 'ioredis';
import type { ProviderHealthSnapshot } from './provider-health.types';

const REDIS_TIMEOUT_MS = 1_500;
const MAX_MEMORY_ENTRIES = 64;

export interface ProviderHealthCacheStore {
  get(key: string): Promise<ProviderHealthSnapshot | null>;
  set(key: string, snapshot: ProviderHealthSnapshot, ttlSeconds: number): Promise<void>;
  close?(): Promise<void>;
}

export class InMemoryProviderHealthCacheStore implements ProviderHealthCacheStore {
  private readonly entries = new Map<string, { snapshot: ProviderHealthSnapshot; expiresAtMs: number }>();

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  async get(key: string): Promise<ProviderHealthSnapshot | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= this.nowMs()) {
      this.entries.delete(key);
      return null;
    }
    return entry.snapshot;
  }

  async set(key: string, snapshot: ProviderHealthSnapshot, ttlSeconds: number): Promise<void> {
    if (!this.entries.has(key) && this.entries.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, {
      snapshot,
      expiresAtMs: this.nowMs() + Math.max(1, ttlSeconds) * 1_000,
    });
  }
}

export interface ProviderHealthRedisLike {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
  on?(event: 'error', listener: () => void): unknown;
}

export class LayeredProviderHealthCacheStore implements ProviderHealthCacheStore {
  constructor(
    private readonly memory: InMemoryProviderHealthCacheStore,
    private readonly redis: ProviderHealthRedisLike | null,
  ) {}

  async get(key: string): Promise<ProviderHealthSnapshot | null> {
    const local = await this.memory.get(key);
    if (local) return local;
    if (!this.redis) return null;
    try {
      const raw = await this.redis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ProviderHealthSnapshot;
      if (!parsed || typeof parsed.checkedAt !== 'string' || !Array.isArray(parsed.providers)) {
        return null;
      }
      await this.memory.set(key, parsed, Math.min(300, parsed.cacheTtlSeconds || 300));
      return parsed;
    } catch {
      return null;
    }
  }

  async set(key: string, snapshot: ProviderHealthSnapshot, ttlSeconds: number): Promise<void> {
    await this.memory.set(key, snapshot, ttlSeconds);
    if (!this.redis) return;
    try {
      await this.redis.setex(key, Math.max(1, Math.trunc(ttlSeconds)), JSON.stringify(snapshot));
    } catch {
      // Redis 不可用时静默回落内存缓存，不阻断运维巡检。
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

export function createProviderHealthCacheFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ProviderHealthCacheStore {
  const memory = new InMemoryProviderHealthCacheStore();
  const useRedis = /^(1|true|on|yes)$/iu.test((env.PROVIDER_HEALTH_REDIS_CACHE ?? '').trim());
  const redisUrl = env.REDIS_URL?.trim();
  if (!useRedis || !redisUrl) return memory;
  try {
    const parsed = new URL(redisUrl);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') return memory;
    const client = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: REDIS_TIMEOUT_MS,
      commandTimeout: REDIS_TIMEOUT_MS,
      enableOfflineQueue: false,
      ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
    });
    client.on('error', () => undefined);
    return new LayeredProviderHealthCacheStore(memory, client);
  } catch {
    return memory;
  }
}
