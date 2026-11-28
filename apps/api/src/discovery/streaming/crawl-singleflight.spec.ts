import { describe, expect, it, vi } from 'vitest';
import {
  CrawlSingleflight,
  type SingleflightRedisLike,
} from './crawl-singleflight';

function createFakeRedis(): SingleflightRedisLike & {
  store: Map<string, string>;
  evalCalls: Array<{ key: string; token: string }>;
} {
  const store = new Map<string, string>();
  const evalCalls: Array<{ key: string; token: string }> = [];
  return {
    store,
    evalCalls,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, _px: 'PX', _ttl: number, nx?: 'NX') => {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    exists: vi.fn(async (key: string) => (store.has(key) ? 1 : 0)),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
      evalCalls.push({ key, token });
      if (store.get(key) === token) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted += 1;
      }
      return deleted;
    }),
  };
}

describe('CrawlSingleflight (Wave 2 Track B)', () => {
  it('coalesces concurrent in-process callers for the same domain into a single crawl', async () => {
    const sf = new CrawlSingleflight({ redis: null });
    let crawlCount = 0;
    const work = async () => {
      crawlCount += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { domain: 'acme.de', pages: 2 };
    };

    const [a, b, c] = await Promise.all([
      sf.run('https://www.Acme.DE/about', work),
      sf.run('acme.de', work),
      sf.run('ACME.DE/', work),
    ]);

    expect(crawlCount).toBe(1);
    expect(a.value).toEqual({ domain: 'acme.de', pages: 2 });
    expect(b.value).toEqual({ domain: 'acme.de', pages: 2 });
    expect(c.value).toEqual({ domain: 'acme.de', pages: 2 });
    expect([a.coalesced, b.coalesced, c.coalesced].filter(Boolean)).toHaveLength(2);
  });

  it('coalesces concurrent cross-worker callers via Redis SET NX PX lock + ephemeral result publish + safe token unlock', async () => {
    const redis = createFakeRedis();
    const workerA = new CrawlSingleflight({
      redis,
      pollIntervalMs: 10,
      waitTimeoutMs: 500,
    });
    const workerB = new CrawlSingleflight({
      redis,
      pollIntervalMs: 10,
      waitTimeoutMs: 500,
    });

    let crawlCountA = 0;
    let crawlCountB = 0;

    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((resolve) => {
      releaseLeader = resolve;
    });

    const pA = workerA.run('shared.example', async () => {
      crawlCountA += 1;
      await leaderGate;
      return { title: 'Shared Co' };
    });

    // Wait a tick so workerA acquires the Redis NX lock first
    await new Promise((r) => setTimeout(r, 15));

    const pB = workerB.run('shared.example', async () => {
      crawlCountB += 1;
      return { title: 'Should Not Crawl' };
    });

    await new Promise((r) => setTimeout(r, 15));
    releaseLeader();

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(crawlCountA).toBe(1);
    expect(crawlCountB).toBe(0);
    expect(resA).toEqual({
      value: { title: 'Shared Co' },
      coalesced: false,
      leader: true,
      fallbackReason: null,
    });
    expect(resB).toEqual({
      value: { title: 'Shared Co' },
      coalesced: true,
      leader: false,
      fallbackReason: null,
    });
    // Lock released via compare-and-delete Lua script
    expect(redis.evalCalls).toHaveLength(1);
    expect(redis.store.has('crawl:singleflight:v1:lock:shared.example')).toBe(false);
  });

  it('falls back gracefully to direct crawl when follower wait times out', async () => {
    const redis = createFakeRedis();
    // Simulate a stuck lock held by a dead worker
    redis.store.set('crawl:singleflight:v1:lock:stuck.example', 'dead-token');
    let nowMs = 1_000;
    const sf = new CrawlSingleflight({
      redis,
      pollIntervalMs: 50,
      waitTimeoutMs: 200,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    const outcome = await sf.run('stuck.example', async () => ({ ok: true }));
    expect(outcome).toEqual({
      value: { ok: true },
      coalesced: false,
      leader: true,
      fallbackReason: 'wait_timeout',
    });
  });

  it('falls back gracefully to direct crawl when Redis throws (outage resilient)', async () => {
    const brokenRedis: SingleflightRedisLike = {
      get: vi.fn(async () => {
        throw new Error('Redis connection closed');
      }),
      set: vi.fn(async () => {
        throw new Error('Redis connection closed');
      }),
    };
    const sf = new CrawlSingleflight({ redis: brokenRedis });
    const outcome = await sf.run('outage.example', async () => ({ fetched: true }));
    expect(outcome).toEqual({
      value: { fetched: true },
      coalesced: false,
      leader: true,
      fallbackReason: 'redis_unavailable',
    });
  });

  it('skips singleflight completely when opts.skip is true (e.g. imported_buyer)', async () => {
    const redis = createFakeRedis();
    const sf = new CrawlSingleflight({ redis });
    const outcome = await sf.run('imported.example', async () => ({ private: true }), { skip: true });
    expect(outcome.fallbackReason).toBe('skipped');
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('does not emit unhandledRejection when leader rejects with zero followers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const sf = new CrawlSingleflight({ redis: null });
      const boom = new Error('leader_failed');
      await expect(
        sf.run('gautzsch-muenchen.de', async () => {
          throw boom;
        }),
      ).rejects.toBe(boom);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('lets in-process follower retry fresh after leader rejection with zero unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const sf = new CrawlSingleflight({ redis: null });
      let rejectLeader!: (err: Error) => void;
      const leaderGate = new Promise<never>((_resolve, reject) => {
        rejectLeader = reject;
      });
      const leaderBoom = new Error('leader_reset');
      let attempts = 0;

      const leaderPromise = sf.run('retry-after-fail.de', async () => {
        attempts += 1;
        return leaderGate;
      });
      const followerPromise = sf.run('retry-after-fail.de', async () => {
        attempts += 1;
        return { recovered: true };
      });

      rejectLeader(leaderBoom);

      await expect(leaderPromise).rejects.toBe(leaderBoom);
      const followerOutcome = await followerPromise;
      expect(followerOutcome.value).toEqual({ recovered: true });
      expect(followerOutcome.coalesced).toBe(false);
      expect(followerOutcome.leader).toBe(true);
      expect(attempts).toBe(2);

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
