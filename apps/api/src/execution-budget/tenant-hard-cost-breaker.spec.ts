import { describe, expect, it, vi } from 'vitest';
import { isExecutionControlError } from './execution-control-error';
import { TenantDailyCostBreaker } from '../model-gateway/tenant-daily-cost-breaker';
import {
  DEFAULT_TENANT_HARD_DAILY_USD_CAP,
  DEFAULT_TENANT_HARD_HOURLY_USD_CAP,
  InMemoryTenantCostCounterStore,
  isTenantTechnicalCostCapError,
  RedisTenantCostCounterStore,
  resolveTenantHardCostCapConfig,
  TenantHardCostBreaker,
  TenantTechnicalCostCapExceededError,
  type TenantHardCostAlertEvent,
  type TenantHardCostRedisLike,
} from './tenant-hard-cost-breaker';

function createFakeRedis(): TenantHardCostRedisLike & { store: Map<string, number> } {
  const store = new Map<string, number>();
  return {
    store,
    mget: vi.fn(async (...keys: string[]) =>
      keys.map((k) => (store.has(k) ? String(store.get(k)) : null)),
    ),
    incrby: vi.fn(async (key: string, inc: number) => {
      const next = (store.get(key) ?? 0) + inc;
      store.set(key, next);
      return next;
    }),
    expire: vi.fn(async () => 1),
  };
}

describe('TenantHardCostBreaker (I5 — Wave 2 Track B)', () => {
  it('resolves safe defaults ($25/h, $100/d, hard mode) and fails closed on invalid mode', () => {
    const defaults = resolveTenantHardCostCapConfig({});
    expect(defaults).toEqual({
      hourlyCapMicrousd: DEFAULT_TENANT_HARD_HOURLY_USD_CAP * 1_000_000,
      dailyCapMicrousd: DEFAULT_TENANT_HARD_DAILY_USD_CAP * 1_000_000,
      mode: 'hard',
    });

    const invalidMode = resolveTenantHardCostCapConfig({
      TENANT_HARD_HOURLY_USD_CAP: '5',
      TENANT_HARD_DAILY_USD_CAP: '20',
      TENANT_HARD_COST_BREAKER_MODE: 'off', // cannot disable hard cap!
    });
    expect(invalidMode).toEqual({
      hourlyCapMicrousd: 5_000_000,
      dailyCapMicrousd: 20_000_000,
      mode: 'hard',
    });

    const soft = resolveTenantHardCostCapConfig({
      TENANT_HARD_HOURLY_MICROUSD_CAP: '500000',
      TENANT_HARD_DAILY_MICROUSD_CAP: '2000000',
      TENANT_HARD_COST_BREAKER_MODE: 'soft_warn',
    });
    expect(soft).toEqual({
      hourlyCapMicrousd: 500_000,
      dailyCapMicrousd: 2_000_000,
      mode: 'soft_warn',
    });
  });

  it('trips hourly and daily ceilings with TENANT_TECHNICAL_COST_CAP_EXCEEDED even when wallet/discovery caps are off', async () => {
    const now = new Date('2026-11-28T10:15:00.000Z');
    const alerts: TenantHardCostAlertEvent[] = [];
    const breaker = new TenantHardCostBreaker({
      config: {
        hourlyCapMicrousd: 1_000_000, // $1/h
        dailyCapMicrousd: 2_000_000, // $2/d
        mode: 'hard',
      },
      now: () => now,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    await breaker.recordSpend({ workspaceId: 'ws-a', observedMicrousd: 900_000, operation: 'llm' });
    // Still within $1/h
    const ok = await breaker.assertAllowed({
      workspaceId: 'ws-a',
      estimatedMicrousd: 50_000,
      operation: 'llm:quick_judge',
    });
    expect(ok.allowed).toBe(true);

    // Pushing over $1/h -> hard trip!
    await expect(
      breaker.assertAllowed({
        workspaceId: 'ws-a',
        estimatedMicrousd: 200_000,
        operation: 'llm:qualify_fit',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(TenantTechnicalCostCapExceededError);
      expect(isTenantTechnicalCostCapError(err)).toBe(true);
      expect(isExecutionControlError(err)).toBe(true);
      expect((err as TenantTechnicalCostCapExceededError).code).toBe(
        'TENANT_TECHNICAL_COST_CAP_EXCEEDED',
      );
      expect((err as TenantTechnicalCostCapExceededError).statusCode).toBe(429);
      expect((err as TenantTechnicalCostCapExceededError).window).toBe('hourly');
      return true;
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED',
      window: 'hourly',
      workspaceId: 'ws-a',
    });

    // Other tenant & platform remain unaffected
    await expect(
      breaker.assertAllowed({ workspaceId: 'ws-b', estimatedMicrousd: 500_000, operation: 'llm' }),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      breaker.assertAllowed({ workspaceId: 'platform', estimatedMicrousd: 99_000_000, operation: 'llm' }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('enforces daily ceiling across separate UTC hours', async () => {
    let current = new Date('2026-11-28T10:00:00.000Z');
    const breaker = new TenantHardCostBreaker({
      config: {
        hourlyCapMicrousd: 1_000_000,
        dailyCapMicrousd: 1_500_000,
        mode: 'hard',
      },
      now: () => current,
    });

    await breaker.recordSpend({ workspaceId: 'ws-day', observedMicrousd: 900_000 });
    current = new Date('2026-11-28T11:00:00.000Z');
    await breaker.recordSpend({ workspaceId: 'ws-day', observedMicrousd: 700_000 });

    // Hourly bucket in hour 11 is 700k (< 1M), but daily bucket is 1.6M (>= 1.5M) -> daily trip!
    await expect(
      breaker.assertAllowed({ workspaceId: 'ws-day', estimatedMicrousd: 10_000, operation: 'llm' }),
    ).rejects.toMatchObject({
      code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED',
      window: 'daily',
    });
  });

  it('shares counters via Redis across multiple worker instances and never fails open on Redis outage', async () => {
    const redis = createFakeRedis();
    const now = new Date('2026-11-28T12:00:00.000Z');
    const worker1 = new TenantHardCostBreaker({
      config: { hourlyCapMicrousd: 1_000_000, dailyCapMicrousd: 5_000_000, mode: 'hard' },
      store: new RedisTenantCostCounterStore(redis),
      now: () => now,
    });
    const worker2 = new TenantHardCostBreaker({
      config: { hourlyCapMicrousd: 1_000_000, dailyCapMicrousd: 5_000_000, mode: 'hard' },
      store: new RedisTenantCostCounterStore(redis),
      now: () => now,
    });

    await worker1.recordSpend({ workspaceId: 'ws-shared', observedMicrousd: 1_100_000 });
    await expect(
      worker2.assertAllowed({ workspaceId: 'ws-shared', estimatedMicrousd: 10_000, operation: 'tool' }),
    ).rejects.toMatchObject({ code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED' });

    // Redis outage -> local shadow store STILL prevents runaway loops!
    const brokenRedis: TenantHardCostRedisLike = {
      mget: vi.fn(async () => {
        throw new Error('Redis down');
      }),
      incrby: vi.fn(async () => {
        throw new Error('Redis down');
      }),
      expire: vi.fn(async () => {
        throw new Error('Redis down');
      }),
    };
    const shadow = new InMemoryTenantCostCounterStore();
    const outageBreaker = new TenantHardCostBreaker({
      config: { hourlyCapMicrousd: 500_000, dailyCapMicrousd: 1_000_000, mode: 'hard' },
      store: new RedisTenantCostCounterStore(brokenRedis),
      shadowStore: shadow,
      now: () => now,
    });
    await outageBreaker.recordSpend({ workspaceId: 'ws-loop', observedMicrousd: 600_000 });
    await expect(
      outageBreaker.assertAllowed({ workspaceId: 'ws-loop', estimatedMicrousd: 10_000, operation: 'llm' }),
    ).rejects.toMatchObject({ code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED' });
  });

  it('supports soft_warn mode without blocking while emitting structured alert', async () => {
    const alerts: TenantHardCostAlertEvent[] = [];
    const breaker = new TenantHardCostBreaker({
      config: { hourlyCapMicrousd: 100_000, dailyCapMicrousd: 200_000, mode: 'soft_warn' },
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });
    await breaker.recordSpend({ workspaceId: 'ws-soft', observedMicrousd: 150_000 });
    const res = await breaker.assertAllowed({
      workspaceId: 'ws-soft',
      estimatedMicrousd: 10_000,
      operation: 'llm',
    });
    expect(res.allowed).toBe(true);
    expect(res.exceededWindow).toBe('hourly');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.mode).toBe('soft_warn');
  });

  it('stays active inside TenantDailyCostBreaker even when legacy anomaly thresholdUsd is disabled (null)', async () => {
    const hardBreaker = new TenantHardCostBreaker({
      config: { hourlyCapMicrousd: 500_000, dailyCapMicrousd: 1_000_000, mode: 'hard' },
    });
    const dailyBreaker = new TenantDailyCostBreaker({
      reader: { readDailySpendUsd: async () => 0 },
      thresholdUsd: null, // TENANT_DAILY_COST_ANOMALY_USD=off / WALLET_BILLING_ENABLED=false / DISCOVERY_UNCAPPED=on
      hardCostBreaker: hardBreaker,
    });

    dailyBreaker.recordObservedSpend('ws-uncapped', 0.6); // $0.60 -> 600,000 microusd > $0.50 hourly hard cap
    await new Promise((r) => setTimeout(r, 10));
    await expect(
      dailyBreaker.assertAllowed('ws-uncapped', { task: 'llm:test' }),
    ).rejects.toMatchObject({
      code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED',
    });
  });
});
