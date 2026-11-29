import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import {
  InMemoryProviderHealthCacheStore,
  LayeredProviderHealthCacheStore,
  type ProviderHealthRedisLike,
} from './provider-health-cache';
import {
  mapResultSchemaToProviderKey,
  ProviderHealthInputError,
  ProviderHealthSweepService,
} from './provider-health-sweep.service';

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000042';
const NOW = new Date('2026-11-29T12:00:00.000Z');

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMockPrisma(input?: {
  dataProviders?: Array<{
    key: string;
    class: string;
    status: string;
    costPerCallCents: number;
    config: unknown;
  }>;
  sanctionsSources?: Array<{
    key: string;
    label: string;
    status: string;
    publishDate: Date | null;
    recordCount: number | null;
    lastRefreshedAt: Date | null;
    lastFetchStatus: string | null;
  }>;
  enrichRows?: unknown[];
  verifyRows?: unknown[];
  aiTraceRows?: unknown[];
  toolOpRows?: unknown[];
}): PrismaService {
  const queryRaw = vi
    .fn()
    .mockResolvedValueOnce(input?.enrichRows ?? [])
    .mockResolvedValueOnce(input?.verifyRows ?? [])
    .mockResolvedValueOnce(input?.aiTraceRows ?? [])
    .mockResolvedValueOnce(input?.toolOpRows ?? []);

  return {
    dataProvider: {
      findMany: vi.fn().mockResolvedValue(input?.dataProviders ?? []),
    },
    sanctionsSource: {
      findMany: vi.fn().mockResolvedValue(input?.sanctionsSources ?? []),
    },
    withWorkspace: vi.fn(async (_ws: string, fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $queryRaw: queryRaw }),
    ),
  } as unknown as PrismaService;
}

describe('ProviderHealthSweepService', () => {
  it('computes red/warn/green traffic lights, RMB values, failover hints, 24h telemetry, and sanctions health with ZERO secrets and ZERO USD $ copy', async () => {
    const prisma = createMockPrisma({
      dataProviders: [
        { key: 'millionverifier', class: 'email_verification', status: 'ENABLED', costPerCallCents: 0, config: null },
        { key: 'emailable', class: 'email_verification', status: 'ENABLED', costPerCallCents: 0, config: null },
        {
          key: 'prospeo',
          class: 'b2b_company_person',
          status: 'ENABLED',
          costPerCallCents: 0,
          config: { circuit: { status: 'OPEN', openedAt: '2026-11-29T11:30:00.000Z', windowFailures: 8, consecutiveFailures: 5 } },
        },
        { key: 'hunter', class: 'b2b_company_person', status: 'DISABLED', costPerCallCents: 0, config: null },
        { key: 'serper', class: 'public_intelligence', status: 'ENABLED', costPerCallCents: 0, config: null },
      ],
      sanctionsSources: [
        {
          key: 'ofac_sdn',
          label: 'OFAC SDN',
          status: 'ENABLED',
          publishDate: new Date('2026-11-28T00:00:00.000Z'),
          recordCount: 10144,
          lastRefreshedAt: new Date('2026-11-29T00:00:00.000Z'),
          lastFetchStatus: 'DONE',
        },
        {
          key: 'eu_fsf',
          label: 'EU FSF',
          status: 'ENABLED',
          publishDate: new Date('2026-11-20T00:00:00.000Z'),
          recordCount: 1798,
          lastRefreshedAt: new Date('2026-11-28T00:00:00.000Z'),
          lastFetchStatus: 'FAILED',
        },
        {
          key: 'ofac_consolidated',
          label: 'OFAC Consolidated',
          status: 'ENABLED',
          publishDate: new Date('2026-11-01T00:00:00.000Z'),
          recordCount: 368,
          lastRefreshedAt: new Date('2026-11-10T00:00:00.000Z'),
          lastFetchStatus: 'DONE',
        },
      ],
      enrichRows: [
        {
          provider_key: 'prospeo',
          http_402: 0,
          http_429: 12,
          http_5xx: 1,
          circuit_open: 6,
          total_errors: 13,
          total_calls: 40,
        },
      ],
      verifyRows: [
        {
          provider_key: 'millionverifier',
          http_402: 2,
          http_429: 0,
          http_5xx: 0,
          circuit_open: 0,
          total_errors: 2,
          total_calls: 25,
        },
      ],
      aiTraceRows: [
        { http_402: 0, http_429: 0, http_5xx: 0, total_errors: 0, total_calls: 145 },
      ],
      toolOpRows: [
        { result_schema: 'crawl4ai-render/v1', http_402: 0, http_429: 0, http_5xx: 0, total_errors: 0, total_calls: 30 },
      ],
    });

    const env: NodeJS.ProcessEnv = {
      CNY_PER_USD: '7.3',
      MILLIONVERIFIER_API_KEY: 'mv-secret-9001',
      EMAILABLE_API_KEY: 'em-secret-9002',
      PROSPEO_API_KEY: 'pr-secret-9003',
      SERPER_API_KEY: 'sp-secret-9004',
      MODEL_GATEWAY_URL: 'http://global-new-api:3000/v1',
      MODEL_GATEWAY_KEY: 'gw-secret-9005',
      CRAWLER_URL: 'http://crawl4ai:11235',
      CRAWLER_TOKEN: 'cr-secret-9006',
    };

    const fetchImpl = vi.fn(async (inputUrl: string | URL) => {
      const parsed = new URL(String(inputUrl));
      if (parsed.hostname === 'api.millionverifier.com') return jsonRes({ credits: 0 });
      if (parsed.hostname === 'api.emailable.com') return jsonRes({ available_credits: 1500, owner_email: 'hidden@example.com' });
      if (parsed.hostname === 'api.prospeo.io') return jsonRes({ error: false, response: { remaining_credits: 66 } });
      if (parsed.hostname === 'global-new-api') return jsonRes({ data: [{ id: 'gpt-6-luna' }] });
      if (parsed.hostname === 'crawl4ai' && parsed.pathname === '/health') return jsonRes({ status: 'ok' });
      return new Response('unexpected', { status: 404 });
    });

    const service = new ProviderHealthSweepService(prisma, {
      env,
      fetchImpl,
      now: () => NOW,
    });

    const snap = await service.refreshSnapshot({ workspaceId: WORKSPACE_ID });

    expect(snap.fromCache).toBe(false);
    expect(snap.telemetryScope).toBe('workspace');
    expect(snap.workspaceId).toBe(WORKSPACE_ID);
    expect(snap.fxRateCnyPerUsd).toBe(7.3);
    expect(snap.summary.overallSeverity).toBe('red');
    expect(snap.summary.totalHttp402Last24h).toBe(2);
    expect(snap.summary.totalHttp429Last24h).toBe(12);
    expect(snap.summary.totalCircuitOpenLast24h).toBe(6);

    // MillionVerifier: 0 credits + 402 -> RED, with automatic failover hint pointing to healthy Emailable!
    const mv = snap.providers.find((p) => p.key === 'millionverifier')!;
    expect(mv.severity).toBe('red');
    expect(mv.remainingCredits).toBe(0);
    expect(mv.failoverHint?.fallbackProviderKey).toBe('emailable');
    expect(mv.failoverHint?.fallbackAvailable).toBe(true);

    // Emailable: 1500 credits -> GREEN with RMB value (1500 * 0.0555 = ¥83.25)
    const em = snap.providers.find((p) => p.key === 'emailable')!;
    expect(em.severity).toBe('green');
    expect(em.remainingCredits).toBe(1500);
    expect(em.unitCostCny).toBe(0.0555);
    expect(em.estimatedRemainingValueCny).toBe(83.25);

    // Prospeo: circuit OPEN + 429=12 -> RED, no healthy fallback (hunter disabled, findymail disabled)
    const pr = snap.providers.find((p) => p.key === 'prospeo')!;
    expect(pr.severity).toBe('red');
    expect(pr.circuitStatus).toBe('OPEN');
    expect(pr.failoverHint?.fallbackAvailable).toBe(false);

    // Hunter: DISABLED -> skipped_disabled, green
    const hunter = snap.providers.find((p) => p.key === 'hunter')!;
    expect(hunter.enabled).toBe(false);
    expect(hunter.probeStatus).toBe('skipped_disabled');
    expect(hunter.severity).toBe('green');

    // Sanctions: ofac_sdn DONE fresh -> green; eu_fsf FAILED -> red; ofac_consolidated stale 19d -> warn
    expect(snap.sanctions.find((s) => s.key === 'ofac_sdn')?.severity).toBe('green');
    expect(snap.sanctions.find((s) => s.key === 'eu_fsf')?.severity).toBe('red');
    expect(snap.sanctions.find((s) => s.key === 'ofac_consolidated')?.severity).toBe('warn');

    // Strict security & currency guarantees: ZERO secrets, ZERO PII, ZERO raw '$' USD!
    const serialized = JSON.stringify(snap);
    for (const secret of [
      'mv-secret-9001',
      'em-secret-9002',
      'pr-secret-9003',
      'sp-secret-9004',
      'gw-secret-9005',
      'cr-secret-9006',
      'hidden@example.com',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('$');
    expect(serialized).toContain('¥');
  });

  it('caches snapshots, coalesces concurrent refreshes, and supports fail-safe Redis cache', async () => {
    const prisma = createMockPrisma();
    const redisStore = new Map<string, string>();
    const fakeRedis: ProviderHealthRedisLike = {
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      setex: vi.fn(async (k: string, _ttl: number, v: string) => {
        redisStore.set(k, v);
        return 'OK';
      }),
      quit: vi.fn(async () => 'OK'),
    };
    const cache = new LayeredProviderHealthCacheStore(new InMemoryProviderHealthCacheStore(), fakeRedis);
    const fetchImpl = vi.fn(async () => jsonRes({ status: 'ok', data: [{ id: 'm1' }] }));

    const service = new ProviderHealthSweepService(prisma, {
      env: { CRAWLER_URL: 'http://crawl4ai:11235', MODEL_GATEWAY_URL: 'http://new-api:3000/v1', MODEL_GATEWAY_KEY: 'gw-tok' },
      fetchImpl,
      cache,
      now: () => NOW,
    });

    const [a, b] = await Promise.all([service.refreshSnapshot(), service.refreshSnapshot()]);
    expect(a.checkedAt).toBe(b.checkedAt);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // new_api + crawl4ai executed ONCE despite concurrent calls
    expect(fakeRedis.setex).toHaveBeenCalledTimes(1);

    const cached = await service.getSnapshot();
    expect(cached.fromCache).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await service.onModuleDestroy();
    expect(fakeRedis.quit).toHaveBeenCalledTimes(1);
  });

  it('guards scheduler against --export-openapi and env disable, and cleans up timers on destroy', async () => {
    const prisma = createMockPrisma();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const disabledSvc = new ProviderHealthSweepService(prisma, {
      env: { PROVIDER_HEALTH_SWEEP_ENABLED: 'false' },
    });
    disabledSvc.onModuleInit();
    await disabledSvc.onModuleDestroy();
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    const exportSvc = new ProviderHealthSweepService(prisma, {
      env: { PROVIDER_HEALTH_SWEEP_ENABLED: 'true' },
      argv: ['node', 'dist/main.js', '--export-openapi'],
    });
    exportSvc.onModuleInit();
    await exportSvc.onModuleDestroy();
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    const activeSvc = new ProviderHealthSweepService(prisma, {
      env: { PROVIDER_HEALTH_SWEEP_ENABLED: 'true', PROVIDER_HEALTH_SWEEP_INTERVAL_MS: '60000' },
      argv: ['node', 'dist/main.js'],
    });
    activeSvc.onModuleInit();
    await activeSvc.onModuleDestroy();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(clearIntervalSpy).toHaveBeenCalled();

    clearTimeoutSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it('reports platform_circuit_only with open circuit counted within 24h when workspaceId is omitted', async () => {
    const prisma = createMockPrisma({
      dataProviders: [
        {
          key: 'prospeo',
          class: 'b2b_company_person',
          status: 'ENABLED',
          costPerCallCents: 0,
          config: {
            circuit: {
              status: 'OPEN',
              openedAt: '2026-11-29T10:00:00.000Z',
              windowFailures: 5,
              consecutiveFailures: 5,
            },
          },
        },
      ],
    });
    const service = new ProviderHealthSweepService(prisma, {
      env: { PROSPEO_API_KEY: 'pr-demo-platform' },
      fetchImpl: vi.fn(async () => jsonRes({ error: false, response: { remaining_credits: 500 } })),
      now: () => NOW,
    });
    const snap = await service.refreshSnapshot();
    expect(snap.telemetryScope).toBe('platform_circuit_only');
    expect(snap.workspaceId).toBeNull();
    const pr = snap.providers.find((p) => p.key === 'prospeo')!;
    expect(pr.severity).toBe('red');
    expect(pr.circuitStatus).toBe('OPEN');
    expect(pr.telemetry24h.circuitOpenCount).toBe(1);
    expect(snap.summary.totalCircuitOpenLast24h).toBe(1);
  });

  it('derives enabled state for search executors without data_provider rows, maps social-search schemas, and never queries invalid FAILED enum on tool_budget_operation', async () => {
    expect(mapResultSchemaToProviderKey('social-search-serper/v1')).toBe('serper');
    expect(mapResultSchemaToProviderKey('social-search-exa-people/v1')).toBe('exa');
    expect(mapResultSchemaToProviderKey('crawl4ai-render/v1')).toBe('crawl4ai');
    expect(mapResultSchemaToProviderKey('brave-search/v1')).toBe('brave');
    expect(mapResultSchemaToProviderKey('contact-email-find/v1')).toBeNull();
    expect(mapResultSchemaToProviderKey('millionverifier-verify/v1')).toBeNull();

    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          result_schema: 'social-search-exa-people/v1',
          http_402: 1,
          http_429: 4,
          http_5xx: 0,
          total_errors: 5,
          total_calls: 20,
        },
        {
          result_schema: 'social-search-serper/v1',
          http_402: 0,
          http_429: 0,
          http_5xx: 0,
          total_errors: 0,
          total_calls: 30,
        },
      ]);

    const prisma = {
      dataProvider: { findMany: vi.fn().mockResolvedValue([]) },
      sanctionsSource: { findMany: vi.fn().mockResolvedValue([]) },
      withWorkspace: vi.fn(async (_ws: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({ $queryRaw: queryRaw }),
      ),
    } as unknown as PrismaService;

    const service = new ProviderHealthSweepService(prisma, {
      env: {
        SERPER_API_KEY: 'serper-live-demo',
        EXA_API_KEY: 'exa-live-demo',
        CRAWL4AI_URL: 'http://crawl4ai:11235',
        MODEL_GATEWAY_URL: 'http://new-api:3000/v1',
        MODEL_GATEWAY_KEY: 'gw-live-demo',
      },
      fetchImpl: vi.fn(async () => jsonRes({ status: 'ok', data: [{ id: 'gpt-6-luna' }] })),
      now: () => NOW,
    });

    const snap = await service.refreshSnapshot({ workspaceId: WORKSPACE_ID });

    // Regression: tool_budget_operation SQL must NOT contain invalid enum literal 'FAILED'
    const toolBudgetSqlArg = queryRaw.mock.calls[3]?.[0] as { strings?: readonly string[] } | undefined;
    const toolBudgetSql = (toolBudgetSqlArg?.strings ?? []).join(' ');
    expect(toolBudgetSql).toContain('RESULT_UNKNOWN');
    expect(toolBudgetSql).not.toContain("'FAILED'");

    // Configured serper & exa enabled even without data_provider rows; unconfigured brave stays disabled
    const serper = snap.providers.find((p) => p.key === 'serper')!;
    const exa = snap.providers.find((p) => p.key === 'exa')!;
    const brave = snap.providers.find((p) => p.key === 'brave')!;

    expect(serper.enabled).toBe(true);
    expect(serper.severity).toBe('green');
    expect(serper.telemetry24h.totalCalls).toBe(30);

    expect(exa.enabled).toBe(true);
    expect(exa.severity).toBe('red');
    expect(exa.telemetry24h.http402Count).toBe(1);
    expect(exa.telemetry24h.http429Count).toBe(4);
    expect(exa.failoverHint?.fallbackProviderKey).toBe('serper');
    expect(exa.failoverHint?.fallbackAvailable).toBe(true);

    expect(brave.enabled).toBe(false);
    expect(brave.probeStatus).toBe('skipped_disabled');
    expect(brave.severity).toBe('green');
  });

  it('rejects malformed workspaceId inputs fail-closed', async () => {
    const service = new ProviderHealthSweepService(createMockPrisma());
    await expect(service.getSnapshot({ workspaceId: 'not-a-uuid' })).rejects.toBeInstanceOf(
      ProviderHealthInputError,
    );
    await expect(service.refreshSnapshot({ workspaceId: '../etc' })).rejects.toBeInstanceOf(
      ProviderHealthInputError,
    );
  });
});
