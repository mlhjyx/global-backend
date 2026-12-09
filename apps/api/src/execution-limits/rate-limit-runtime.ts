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

/**
 * Returns the existing process-wide Redis client ONLY if it has already been
 * initialized and is currently ready; never initiates a new Redis connection.
 */
export function peekReadyRedisRateLimitClient(): Redis | undefined {
  return runtime?.redis.status === 'ready' ? runtime.redis : undefined;
}

/**
 * Cleanly shuts down the process-wide ioredis rate-limit client so short-lived CLI
 * processes release the ref'd TCP socket (and any reconnect timer) and exit promptly.
 * Safe to call when the lazyConnect client never connected (e.g. dry-run).
 */
export async function closeRedisRateLimitRuntime(timeoutMs = 3_000): Promise<void> {
  const current = runtime;
  if (!current) return;
  runtime = undefined;
  const { redis } = current;
  if (redis.listenerCount('error') === 0) {
    redis.on('error', () => undefined);
  }
  if (redis.status === 'ready') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        redis.quit().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if ((redis.status as string) !== 'end') {
        redis.disconnect(false);
      }
    }
    return;
  }
  if (redis.status !== 'end') {
    redis.disconnect(false);
  }
}
