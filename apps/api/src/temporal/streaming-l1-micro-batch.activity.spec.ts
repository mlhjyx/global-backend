import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { ExecutionBroker } from '../tools/tool-contract';
import {
  DomainCooldownService,
  InMemoryDomainCooldownBackend,
  InMemoryEntityGraphRepository,
  InMemorySharedFactRepository,
  SharedGreenFactStore,
} from '../shared-facts';
import { SharedFactsStreamingHook } from '../discovery/streaming/shared-facts-hook';
import { createInitialStreamingProgress } from '../discovery/streaming/streaming-progress';
import {
  AsyncConcurrencyGate,
  DEFAULT_L1_FETCH_CONCURRENCY,
  MAX_L1_FETCH_CONCURRENCY,
  processStreamingL1MicroBatchHelper,
  resolveL1FetchConcurrency,
} from './streaming-l1-micro-batch.activity';

vi.mock(import('../discovery/providers/passive-dns'), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectPassiveDns: vi.fn(async () => null),
}));

const WS_ID = '10000000-0000-4000-8000-000000000001';
const RUN_ID = '20000000-0000-4000-8000-000000000002';
const ICP_ID = '40000000-0000-4000-8000-000000000004';
const RUN_ACCOUNT_KEY = `discovery.run:discovery_run:${RUN_ID}:${'a'.repeat(64)}`;

interface MockCompany {
  id: string;
  workspaceId: string;
  name: string;
  domain: string;
  country: string;
  industry: string;
  status: string;
  attributes: Record<string, unknown>;
}

function makeCompanies(count: number, prefix = 'co'): MockCompany[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx + 1}`,
    workspaceId: WS_ID,
    name: `Solar Buyer ${prefix.toUpperCase()} ${idx + 1} GmbH`,
    domain: `${prefix}-${idx + 1}.example.de`,
    country: 'DE',
    industry: 'Solar Energy',
    status: 'NEW',
    attributes: {},
  }));
}

function makeHarness(companies: readonly MockCompany[], options?: {
  readonly onHttpGet?: (url: string) => Promise<void>;
  readonly sharedFacts?: SharedFactsStreamingHook;
}) {
  const companyMap = new Map(companies.map((c) => [c.id, c]));
  const jobUpdates: Array<{ where: unknown; data: Record<string, unknown> }> = [];
  const leadsUpserted: Array<{ companyId: string; verdict: string }> = [];
  const run = {
    id: RUN_ID,
    status: 'RUNNING',
    createdAt: new Date('2026-11-29T00:00:00.000Z'),
    completedAt: null,
    stats: { streaming: createInitialStreamingProgress(RUN_ID, { now: '2026-11-29T00:00:00.000Z' }) },
    phases: {},
  };

  const prisma = {
    withWorkspace: vi.fn(async (_ws: string, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        icpDefinition: {
          findUnique: vi.fn(async () => ({
            id: ICP_ID,
            name: 'DE Solar Wholesalers',
            targetMarkets: ['DE'],
            exclusions: [],
            companyAttributes: {
              buyer_spec: {
                industry: 'Solar PV',
                roles: ['distributor', 'wholesaler'],
                products: ['PV Modules', 'Inverters'],
              },
            },
          })),
        },
        canonicalCompany: {
          findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } }) => {
            const ids = where?.id?.in ?? [];
            return ids.map((id) => companyMap.get(id)).filter(Boolean);
          }),
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) => companyMap.get(where.id) ?? null),
        },
        suppressionRecord: {
          findMany: vi.fn(async () => []),
          findFirst: vi.fn(async () => null),
        },
        sourcePolicy: { findUnique: vi.fn(async () => null) },
        discoveryCompanyJob: {
          updateMany: vi.fn(async (args: { where: unknown; data: Record<string, unknown> }) => {
            jobUpdates.push(args);
            return { count: 1 };
          }),
        },
        discoveryRun: {
          findUnique: vi.fn(async () => run),
          update: vi.fn(async ({ data }: { data: { stats?: Record<string, unknown> } }) => {
            if (data.stats) run.stats = data.stats as typeof run.stats;
            return {};
          }),
        },
        runEvent: {
          aggregate: vi.fn(async () => ({ _max: { seq: 1n } })),
          create: vi.fn(async () => ({})),
        },
        lead: {
          findUnique: vi.fn(async () => null),
          upsert: vi.fn(async ({ create }: { create: { canonicalCompanyId: string; fitVerdict: string } }) => {
            leadsUpserted.push({ companyId: create.canonicalCompanyId, verdict: create.fitVerdict });
            return { id: `lead-${leadsUpserted.length}` };
          }),
        },
        $queryRaw: vi.fn(async () => [{ id: RUN_ID }]),
      }),
    ),
  } as unknown as PrismaService;

  const invoke = vi.fn(async (toolId: string, input: { url?: string }) => {
    const target = input.url ?? 'https://unknown.example.de/';
    if (toolId === 'http.get' && options?.onHttpGet) {
      await options.onHttpGet(target);
    }
    const parsed = new URL(target);
    if (parsed.pathname === '/robots.txt') {
      return {
        data: { ok: true, status: 200, finalUrl: target, text: 'User-agent: *\nAllow: /\n', contentType: 'text/plain' },
        costCents: 0,
      };
    }
    return {
      data: {
        ok: true,
        status: 200,
        finalUrl: target,
        text: `<html><head><title>${parsed.hostname}</title></head><body><main>${parsed.hostname} is a German B2B solar PV distributor and wholesaler supplying PV Modules, hybrid inverters, and battery storage systems across Germany. Contact einkauf@${parsed.hostname}.</main></body></html>`,
        contentType: 'text/html',
      },
      costCents: 0,
    };
  });
  const broker = { invoke, call: invoke } as unknown as ExecutionBroker;

  const generateStructured = vi.fn(async (req: { task: string; prompt: string }) => {
    if (req.task === 'discovery.classify_trade_role') {
      return {
        data: {
          legal_name: 'Solar Buyer GmbH',
          industry: 'Solar PV Distribution',
          trade_role: 'distributor',
          confidence: 0.92,
          own_manufacturing: false,
          company_summary: 'German B2B solar distributor supplying PV Modules and hybrid inverters.',
          product_tags: ['PV Modules', 'Inverters'],
          certifications: ['ISO 9001'],
          partner_brands: ['SMA'],
          application_segments: ['Commercial Rooftop'],
          end_markets: ['Germany'],
        },
        provider: 'new-api',
        model: 'deepseek-flash',
        usage: { inputTokens: 200, outputTokens: 80 },
        costUsd: 0.0001,
        latencyMs: 5,
      };
    }
    const match = req.prompt.match(/共 (\d+) 家/u);
    const count = Number(match?.[1] ?? 1);
    return {
      data: {
        judgments: Array.from({ length: count }, (_, index) => ({
          index,
          verdict: 'match',
          score: 90,
          industry_track_pass: true,
          buyer_role_pass: true,
          peer_exclusion_hit: false,
          reason: 'Matched German solar distributor',
        })),
      },
      provider: 'new-api',
      model: 'deepseek-flash',
      usage: { inputTokens: 200, outputTokens: 80 },
      costUsd: 0.0001,
      latencyMs: 5,
    };
  });
  const gateway = { generateStructured } as unknown as ModelGateway;

  const sharedFacts =
    options?.sharedFacts ??
    new SharedFactsStreamingHook({
      mode: 'on',
      backendKind: 'memory',
      factStore: new SharedGreenFactStore(new InMemorySharedFactRepository()),
      cooldownService: new DomainCooldownService({
        backend: new InMemoryDomainCooldownBackend(),
        fallbackBackend: new InMemoryDomainCooldownBackend(),
        maxDistinctWorkspaces30d: 3,
        pepper: 'test-pepper',
      }),
      entityGraphRepo: new InMemoryEntityGraphRepository(),
    });

  return { prisma, broker, gateway, sharedFacts, jobUpdates, leadsUpserted };
}

describe('streaming-l1-micro-batch resilience & concurrency', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does not trip L1_TIMEOUT or discard extracted buyers when emitObjectiveProfileToSharedFacts hangs or rejects', async () => {
    const companies = makeCompanies(2, 'slowwb');
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectHangingWriteback!: (err: Error) => void;
    let writebackCalls = 0;

    try {
      const harness = makeHarness(companies);
      const rawWritebackSpy = vi.spyOn(harness.sharedFacts, 'writeBackFromStreamingExtraction');
      vi.spyOn(harness.sharedFacts, 'writeBackFromObjectiveProfile').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            writebackCalls += 1;
            if (writebackCalls === 1) {
              rejectHangingWriteback = reject;
            }
          }),
      );

      const startedAt = Date.now();
      const out = await processStreamingL1MicroBatchHelper(
        {
          prisma: harness.prisma,
          gateway: harness.gateway,
          broker: harness.broker,
          sharedFacts: harness.sharedFacts,
          detectImportedBuyer: async () => false,
          persistExtractionFacts: async () => undefined,
          throwIfCancelled: () => undefined,
          companyTimeoutMs: 120,
          writebackDrainTimeoutMs: 50,
          fetchConcurrencyGate: new AsyncConcurrencyGate(4),
        },
        {
          workspaceId: WS_ID,
          runId: RUN_ID,
          icpId: ICP_ID,
          runAccountKey: RUN_ACCOUNT_KEY,
          companyIds: companies.map((c) => c.id),
        },
      );
      const elapsedMs = Date.now() - startedAt;

      // Both extracted buyers must survive with verdict='match' and zero L1_TIMEOUT skips.
      expect(out.failedCount).toBe(0);
      expect(out.results).toHaveLength(2);
      expect(out.results.every((r) => r.verdict === 'match' && r.fetchMethod === 'raw_http')).toBe(true);
      expect(harness.leadsUpserted).toHaveLength(2);
      expect(
        harness.jobUpdates.some((u) => u.data.lastErrorCode === 'L1_TIMEOUT'),
      ).toBe(false);
      // Duplicate synchronous raw writeback inside resolveL1ExtractionWithSharedFacts must be deferred.
      expect(rawWritebackSpy).not.toHaveBeenCalled();
      expect(writebackCalls).toBe(2);
      // Drain timeout bounded completion cleanly despite forever-pending writebacks.
      expect(elapsedMs).toBeLessThan(1_500);

      // Even if a lingering background writeback rejects after the activity returns, zero unhandled rejections escape.
      rejectHangingWriteback(new Error('shared-facts pg writer timed out'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandledRejections).toEqual([]);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('bounds concurrent L1 website HTTP fetches via semaphore without burning queued companies timeout budget', async () => {
    const companies = makeCompanies(10, 'sem');
    const fetchLimit = 3;
    let inFlightHttp = 0;
    let peakHttp = 0;

    const harness = makeHarness(companies, {
      onHttpGet: async (url) => {
        inFlightHttp += 1;
        peakHttp = Math.max(peakHttp, inFlightHttp);
        try {
          // Each non-robots homepage fetch takes ~25ms; 10 companies at concurrency 3 = 4 waves (~100ms total),
          // exceeding the 80ms per-company timeout if queue wait were erroneously charged against L1_TIMEOUT.
          const delayMs = url.endsWith('/robots.txt') ? 5 : 25;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        } finally {
          inFlightHttp -= 1;
        }
      },
    });

    const out = await processStreamingL1MicroBatchHelper(
      {
        prisma: harness.prisma,
        gateway: harness.gateway,
        broker: harness.broker,
        sharedFacts: harness.sharedFacts,
        detectImportedBuyer: async () => false,
        persistExtractionFacts: async () => undefined,
        throwIfCancelled: () => undefined,
        companyTimeoutMs: 80,
        writebackDrainTimeoutMs: 500,
        fetchConcurrencyGate: new AsyncConcurrencyGate(fetchLimit),
      },
      {
        workspaceId: WS_ID,
        runId: RUN_ID,
        icpId: ICP_ID,
        runAccountKey: RUN_ACCOUNT_KEY,
        companyIds: companies.map((c) => c.id),
      },
    );

    expect(peakHttp).toBeGreaterThan(1);
    expect(peakHttp).toBeLessThanOrEqual(fetchLimit);
    expect(out.failedCount).toBe(0);
    expect(out.results).toHaveLength(10);
    expect(out.results.every((r) => r.verdict === 'match')).toBe(true);
    expect(harness.jobUpdates.some((u) => u.data.lastErrorCode === 'L1_TIMEOUT')).toBe(false);
  });

  it('caps total concurrent HTTP fetches across multiple parallel L1 micro-batches via the shared worker gate', async () => {
    vi.stubEnv('STREAMING_L1_FETCH_CONCURRENCY', '4');
    const companies = makeCompanies(16, 'wave');
    let inFlightHttp = 0;
    let peakHttp = 0;

    const harness = makeHarness(companies, {
      onHttpGet: async () => {
        inFlightHttp += 1;
        peakHttp = Math.max(peakHttp, inFlightHttp);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
        } finally {
          inFlightHttp -= 1;
        }
      },
    });

    // Simulate 4 concurrent L1 micro-batch activities running in the same worker process.
    const waves = [0, 4, 8, 12].map((start) =>
      processStreamingL1MicroBatchHelper(
        {
          prisma: harness.prisma,
          gateway: harness.gateway,
          broker: harness.broker,
          sharedFacts: harness.sharedFacts,
          detectImportedBuyer: async () => false,
          persistExtractionFacts: async () => undefined,
          throwIfCancelled: () => undefined,
          writebackDrainTimeoutMs: 500,
        },
        {
          workspaceId: WS_ID,
          runId: RUN_ID,
          icpId: ICP_ID,
          runAccountKey: RUN_ACCOUNT_KEY,
          companyIds: companies.slice(start, start + 4).map((c) => c.id),
        },
      ),
    );

    const settled = await Promise.all(waves);
    expect(peakHttp).toBeGreaterThan(1);
    expect(peakHttp).toBeLessThanOrEqual(4);
    expect(settled.reduce((sum, batch) => sum + batch.results.length, 0)).toBe(16);
  });

  it('enforces strict FIFO concurrency cap and idempotent release on AsyncConcurrencyGate and env bounds', async () => {
    expect(resolveL1FetchConcurrency({})).toBe(DEFAULT_L1_FETCH_CONCURRENCY);
    expect(resolveL1FetchConcurrency({ STREAMING_L1_FETCH_CONCURRENCY: '0' })).toBe(DEFAULT_L1_FETCH_CONCURRENCY);
    expect(resolveL1FetchConcurrency({ STREAMING_L1_FETCH_CONCURRENCY: '99' })).toBe(MAX_L1_FETCH_CONCURRENCY);
    expect(resolveL1FetchConcurrency({ STREAMING_L1_FETCH_CONCURRENCY: '6' })).toBe(6);

    const gate = new AsyncConcurrencyGate(1);
    const releaseA = await gate.acquire();
    const order: string[] = [];
    const acquireB = gate.acquire().then((rel) => {
      order.push('B');
      return rel;
    });
    // Release A, then synchronously attempt C before B's microtask runs: C must queue behind B!
    releaseA();
    releaseA(); // Idempotent double-release must not corrupt permit count.
    const acquireC = gate.acquire().then((rel) => {
      order.push('C');
      return rel;
    });

    const releaseB = await acquireB;
    expect(order).toEqual(['B']);
    releaseB();
    const releaseC = await acquireC;
    expect(order).toEqual(['B', 'C']);
    releaseC();
  });
});
