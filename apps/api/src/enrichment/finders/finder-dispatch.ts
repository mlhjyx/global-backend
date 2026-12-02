import { redisRateLimitRuntime } from '../../execution-limits/rate-limit-runtime';
import { RateLimitAcquireTimeoutError } from '../../execution-limits/redis-rate-limit-store';
import { CIRCUIT_QUOTA_OPEN_MS } from '../waterfall/circuit-breaker';
import type { EmailEnrichmentAdapter, FindEmailInput, FindEmailOutcome } from './email-enrichment-provider';

export type FinderDispatchBlock = 'provider_unavailable' | 'rate_limited' | 'limiter_unavailable';
export type FinderDispatch = (
  finder: EmailEnrichmentAdapter, input: FindEmailInput,
) => Promise<{ outcome: FindEmailOutcome } | { blocked: FinderDispatchBlock }>;

/** Serialize these providers across API and workers so queued requests recheck the stop before dispatch. */
export function createFinderDispatch(
  prospeoIntervalMs: number,
  getRuntime = redisRateLimitRuntime,
): FinderDispatch {
  const localStops = new Map<string, number>();
  return async (finder, input) => {
    if (finder.key !== 'prospeo' && finder.key !== 'hunter' && finder.key !== 'apollo') {
      return { outcome: await finder.findEmail(input) };
    }
    const toolId = `contact-email.waterfall.${finder.key}`;
    const key = finder.key === 'prospeo'
      ? `global:${toolId}:unavailable`
      : input.runId ? `global:${toolId}:unavailable:${input.runId}` : undefined;
    const runtime = getRuntime();
    if (!runtime) return { blocked: 'limiter_unavailable' };
    const { redis, store } = runtime;
    const stopped = async () => key && (
      Date.now() < (localStops.get(key) ?? 0) || await redis.get(key)
    );
    let release: (() => Promise<void>) | undefined;
    try {
      if (await stopped()) return { blocked: 'provider_unavailable' };
      store.configure(toolId, finder.key === 'prospeo' ? 2 : 5, 1);
      release = await store.acquire(toolId);
      if (await stopped()) return { blocked: 'provider_unavailable' };
      if (finder.key === 'prospeo') await store.respectDomainDelay(finder.domain, prospeoIntervalMs);
      const outcome = await finder.findEmail(input);
      if (key && outcome.status === 'error' && outcome.errorCode === 'provider_unavailable') {
        const now = Date.now();
        const ttl = finder.key === 'prospeo' ? CIRCUIT_QUOTA_OPEN_MS : 24 * 60 * 60_000;
        for (const [cachedKey, expires] of localStops) {
          if (expires <= now) localStops.delete(cachedKey);
        }
        localStops.set(key, now + ttl);
        try {
          await redis.set(key, '1', 'PX', ttl);
        } catch {
          console.warn('[contact-enrichment] failed to share provider unavailability');
        }
      }
      return { outcome };
    } catch (error) {
      return { blocked: error instanceof RateLimitAcquireTimeoutError ? 'rate_limited' : 'limiter_unavailable' };
    } finally {
      await release?.().catch(() => console.warn('[contact-enrichment] failed to release finder lease'));
    }
  };
}
