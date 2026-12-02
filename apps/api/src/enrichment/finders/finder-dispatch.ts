import { redisRateLimitRuntime } from '../../execution-limits/rate-limit-runtime';
import { RateLimitAcquireTimeoutError } from '../../execution-limits/redis-rate-limit-store';
import { CIRCUIT_QUOTA_OPEN_MS } from '../waterfall/circuit-breaker';
import type { EmailEnrichmentAdapter, FindEmailInput, FindEmailOutcome } from './email-enrichment-provider';

export interface FinderStop {
  reason: 'insufficient_credits' | 'temporarily_unavailable' | 'plan_restricted' | 'unknown';
  until: string | null;
}
export function finderStopReason(detail: string): FinderStop['reason'] {
  if (detail === 'apollo_free_plan_api_inaccessible') return 'plan_restricted';
  return /insufficient_credits|quota|usage_limit|credit_limit/iu.test(detail)
    ? 'insufficient_credits' : 'temporarily_unavailable';
}
export type FinderDispatchBlock = 'provider_unavailable' | 'rate_limited' | 'limiter_unavailable';
export type FinderDispatch = (
  finder: EmailEnrichmentAdapter, input: FindEmailInput,
) => Promise<{ outcome: FindEmailOutcome; stop?: FinderStop } | { blocked: FinderDispatchBlock; stop?: FinderStop }>;

/** Serialize these providers across API and workers so queued requests recheck the stop before dispatch. */
export function createFinderDispatch(
  prospeoIntervalMs: number,
  getRuntime = redisRateLimitRuntime,
): FinderDispatch {
  const localStops = new Map<string, FinderStop & { expires: number }>();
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
    const stopped = async (): Promise<FinderStop | null> => {
      if (!key) return null;
      const local = localStops.get(key);
      if (local && Date.now() < local.expires) return { reason: local.reason, until: local.until };
      const value = await redis.get(key);
      if (!value) return null;
      const [reason, millis] = value.split('|');
      if ((reason === 'insufficient_credits' || reason === 'temporarily_unavailable' || reason === 'plan_restricted') &&
          Number.isFinite(new Date(Number(millis)).getTime())) {
        return { reason, until: new Date(Number(millis)).toISOString() };
      }
      // Older workers stored only '1'. The marker still blocks dispatch.
      const ttl = await redis.pttl(key).catch(() => -1);
      return { reason: 'unknown', until: ttl > 0 ? new Date(Date.now() + ttl).toISOString() : null };
    };
    let release: (() => Promise<void>) | undefined;
    try {
      let stop = await stopped();
      if (stop) return { blocked: 'provider_unavailable', stop };
      store.configure(toolId, finder.key === 'prospeo' ? 2 : 5, 1);
      release = await store.acquire(toolId);
      stop = await stopped();
      if (stop) return { blocked: 'provider_unavailable', stop };
      if (finder.key === 'prospeo') await store.respectDomainDelay(finder.domain, prospeoIntervalMs);
      const outcome = await finder.findEmail(input);
      if (key && outcome.status === 'error' && outcome.errorCode === 'provider_unavailable') {
        const now = Date.now();
        const ttl = finder.key === 'prospeo' ? CIRCUIT_QUOTA_OPEN_MS : 24 * 60 * 60_000;
        for (const [cachedKey, expires] of localStops) {
          if (expires.expires <= now) localStops.delete(cachedKey);
        }
        const reason = finderStopReason(outcome.detail);
        stop = { reason, until: new Date(now + ttl).toISOString() };
        localStops.set(key, { ...stop, expires: now + ttl });
        try {
          await redis.set(key, `${reason}|${now + ttl}`, 'PX', ttl);
        } catch {
          console.warn('[contact-enrichment] failed to share provider unavailability');
        }
      }
      return { outcome, ...(stop ? { stop } : {}) };
    } catch (error) {
      return { blocked: error instanceof RateLimitAcquireTimeoutError ? 'rate_limited' : 'limiter_unavailable' };
    } finally {
      await release?.().catch(() => console.warn('[contact-enrichment] failed to release finder lease'));
    }
  };
}
