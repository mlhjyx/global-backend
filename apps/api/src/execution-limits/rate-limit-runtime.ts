import Redis from 'ioredis';
import type { RateLimitStore } from './rate-limiter';
import { RedisRateLimitStore, UnavailableRateLimitStore, validateRedisConnectionUrl } from './redis-rate-limit-store';

let runtime: { redis: Redis; store: RedisRateLimitStore } | undefined;

export function redisRateLimitRuntime() {
  if (runtime) return runtime;
  const url = process.env.TOOL_RATE_LIMIT_REDIS_URL ?? process.env.REDIS_URL;
  if (!url?.trim()) return undefined;
  let configured: string;
  try {
    configured = validateRedisConnectionUrl(url);
  } catch {
    return undefined;
  }
  const redis = new Redis(configured, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 3_000,
    commandTimeout: 5_000,
  });
  runtime = { redis, store: new RedisRateLimitStore(redis) };
  return runtime;
}

export function rateLimitStoreFromEnvironment(): RateLimitStore {
  return redisRateLimitRuntime()?.store ?? new UnavailableRateLimitStore();
}
