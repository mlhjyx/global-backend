import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { BudgetStore } from '../tools/budget-store';
import type { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import {
  DomainCooldownService,
  InMemoryDomainCooldownBackend,
  InMemoryEntityGraphRepository,
  InMemorySharedFactRepository,
  SharedGreenFactStore,
} from '../shared-facts';
import { SharedFactsStreamingHook } from '../discovery/streaming/shared-facts-hook';
import { FitIcpCache, InMemoryFitIcpCacheBackend } from '../discovery/streaming/fit-icp-cache';
import { CrawlSingleflight } from '../discovery/streaming/crawl-singleflight';
import { createInitialStreamingProgress } from '../discovery/streaming/streaming-progress';
import { createStreamingDiscoveryActivities } from './discovery.streaming.activities';

vi.mock(import('../discovery/providers/passive-dns'), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectPassiveDns: vi.fn(async () => null),
}));

const WS_1 = '10000000-0000-4000-8000-000000000011';
const WS_2 = '10000000-0000-4000-8000-000000000022';
const RUN_1 = '20000000-0000-4000-8000-000000000011';
const RUN_2 = '20000000-0000-4000-8000-000000000022';
const ICP_1 = '40000000-0000-4000-8000-000000000011';
const ICP_2 = '40000000-0000-4000-8000-000000000022';
const REQ_SHA_1 = '1'.repeat(64);
const REQ_SHA_2 = '2'.repeat(64);

function makeAuthority(workspaceId: string, runId: string, requestSha256: string) {
  return {
    workspaceId,
    executionContractVersion: 2 as const,
    executionBudget: {
      authorityId: '60000000-0000-4000-8000-000000000006',
      replay: false,
      scopeKey: workspaceId,
      accountKey: `discovery.run:discovery_run:${runId}:${requestSha256}`,
      purpose: 'discovery.run',
      subjectType: 'discovery_run',
      subjectId: runId,
      requestSha256,
    },
  };
}

describe('Live Track A + Track B Streaming DI Integration (L0 Shared-Pool Recall + Unconditional 7-Layer Writeback)', () => {
  it('writes back 7-layer objective facts unconditionally on match & mismatch (blocking imported_buyer), then recalls via Track A L0 SharedPoolRecallService for tenant 2 with 0 crawl & 0 extraction LLM calls', async () => {
    const entityGraphRepo = new InMemoryEntityGraphRepository();
    const factStore = new SharedGreenFactStore(new InMemorySharedFactRepository());
    const cooldownService = new DomainCooldownService({
      backend: new InMemoryDomainCooldownBackend(),
      fallbackBackend: new InMemoryDomainCooldownBackend(),
      maxDistinctWorkspaces30d: 3,
      pepper: 'test-pepper',
    });
    const sharedFactsHook = new SharedFactsStreamingHook({
      mode: 'on',
      backendKind: 'memory',
      factStore,
      cooldownService,
      entityGraphRepo,
    });

    const companiesByWs = new Map<
      string,
      Array<{
        id: string;
        workspaceId: string;
        name: string;
        domain: string | null;
        country: string | null;
        industry: string | null;
        status: string;
        dedupeKey: string;
        attributes: Record<string, unknown>;
      }>
    >([
      [
        WS_1,
        [
          {
            id: 'c-match-1',
            workspaceId: WS_1,
            name: 'Helios Solar Distribuzione S.r.l.',
            domain: 'helios-solar.it',
            country: 'IT',
            industry: 'Solar Energy',
            status: 'NEW',
            dedupeKey: 'd:helios-solar.it',
            attributes: {},
          },
          {
            id: 'c-mismatch-1',
            workspaceId: WS_1,
            name: 'Alpen Beton Bau GmbH',
            domain: 'alpen-beton.de',
            country: 'DE',
            industry: 'Construction',
            status: 'NEW',
            dedupeKey: 'd:alpen-beton.de',
            attributes: {},
          },
          {
            id: 'c-imported-1',
            workspaceId: WS_1,
            name: 'Private Imported Buyer GmbH',
            domain: 'private-crm-buyer.de',
            country: 'DE',
            industry: 'Solar Energy',
            status: 'NEW',
            dedupeKey: 'd:private-crm-buyer.de',
            attributes: { source: 'imported_buyer' },
          },
          {
            id: 'c-dead-1',
            workspaceId: WS_1,
            name: 'Dead Site Solar GmbH',
            domain: 'dead-site.de',
            country: 'DE',
            industry: 'Solar Energy',
            status: 'NEW',
            dedupeKey: 'd:dead-site.de',
            attributes: {},
          },
        ],
      ],
      [WS_2, []],
      ['10000000-0000-4000-8000-000000000033', []],
    ]);

    const WS_3 = '10000000-0000-4000-8000-000000000033';
    const RUN_3 = '20000000-0000-4000-8000-000000000033';
    const REQ_SHA_3 = '3'.repeat(64);
    const suppressionsByWs = new Map<string, Array<{ type: string; value: string }>>([
      [WS_1, []],
      [WS_2, []],
      [WS_3, [{ type: 'company_name', value: 'Helios Solar Distribuzione S.r.l.' }]],
    ]);

    const icps = new Map<string, Record<string, unknown>>([
      [
        ICP_1,
        {
          id: ICP_1,
          name: 'Italian Solar Distributors',
          targetMarkets: ['IT', 'DE'],
          exclusions: ['civil construction'],
          companyAttributes: {
            buyer_spec: {
              industry: 'Solar PV',
              roles: ['distributor', 'wholesaler'],
              products: ['PV Modules', 'Hybrid Inverters'],
              certifications: ['ISO 9001'],
            },
          },
        },
      ],
      [
        ICP_2,
        {
          id: ICP_2,
          name: 'EU PV Wholesalers',
          targetMarkets: ['IT'],
          exclusions: [],
          companyAttributes: {
            buyer_spec: {
              industry: 'Solar PV',
              roles: ['distributor', 'wholesaler'],
              products: ['PV Modules'],
              certifications: ['ISO 9001'],
            },
          },
        },
      ],
    ]);

    const runs = new Map<string, { id: string; status: string; createdAt: Date; completedAt: Date | null; stats: Record<string, unknown>; phases: Record<string, unknown> }>([
      [
        RUN_1,
        {
          id: RUN_1,
          status: 'RUNNING',
          createdAt: new Date('2026-11-28T10:00:00.000Z'),
          completedAt: null,
          stats: { streaming: createInitialStreamingProgress(RUN_1, { now: '2026-11-28T10:00:00.000Z' }) },
          phases: {},
        },
      ],
      [
        RUN_2,
        {
          id: RUN_2,
          status: 'RUNNING',
          createdAt: new Date('2026-11-28T10:05:00.000Z'),
          completedAt: null,
          stats: { streaming: createInitialStreamingProgress(RUN_2, { now: '2026-11-28T10:05:00.000Z' }) },
          phases: {},
        },
      ],
      [
        RUN_3,
        {
          id: RUN_3,
          status: 'RUNNING',
          createdAt: new Date('2026-11-28T10:10:00.000Z'),
          completedAt: null,
          stats: { streaming: createInitialStreamingProgress(RUN_3, { now: '2026-11-28T10:10:00.000Z' }) },
          phases: {},
        },
      ],
    ]);

    const leadsUpserted: Array<{ workspaceId: string; canonicalCompanyId: string; fitVerdict: string }> = [];
    let upsertSeq = 0;
    let activeTxDepth = 0;
    const advisoryLocksTaken: string[] = [];

    const origRecall = sharedFactsHook.recallCandidates.bind(sharedFactsHook);
    const recallTxDepths: number[] = [];
    vi.spyOn(sharedFactsHook, 'recallCandidates').mockImplementation(async (query) => {
      recallTxDepths.push(activeTxDepth);
      return origRecall(query);
    });
    const origInspect = sharedFactsHook.inspectL0Domains.bind(sharedFactsHook);
    const inspectTxDepths: number[] = [];
    vi.spyOn(sharedFactsHook, 'inspectL0Domains').mockImplementation(async (domains, nowMs, cat) => {
      inspectTxDepths.push(activeTxDepth);
      return origInspect(domains, nowMs, cat);
    });

    const prisma = {
      withWorkspace: vi.fn(async (workspaceId: string, fn: (tx: unknown) => Promise<unknown>) => {
        activeTxDepth += 1;
        try {
          const wsCompanies = companiesByWs.get(workspaceId) ?? [];
          const wsSuppressions = suppressionsByWs.get(workspaceId) ?? [];
          const tx = {
            icpDefinition: {
              findUnique: vi.fn(async ({ where }: { where: { id: string } }) => icps.get(where.id) ?? null),
            },
            canonicalCompany: {
              findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } }) => {
                const ids = where?.id?.in;
                return ids ? wsCompanies.filter((c) => ids.includes(c.id)) : wsCompanies;
              }),
              findUnique: vi.fn(
                async ({
                  where,
                }: {
                  where: { id?: string; workspaceId_dedupeKey?: { workspaceId: string; dedupeKey: string } };
                }) => {
                  if (where.id) return wsCompanies.find((c) => c.id === where.id) ?? null;
                  if (where.workspaceId_dedupeKey) {
                    return wsCompanies.find((c) => c.dedupeKey === where.workspaceId_dedupeKey!.dedupeKey) ?? null;
                  }
                  return null;
                },
              ),
              upsert: vi.fn(
                async ({
                  where,
                  create,
                }: {
                  where: { workspaceId_dedupeKey: { workspaceId: string; dedupeKey: string } };
                  create: {
                    workspaceId: string;
                    name: string;
                    domain: string | null;
                    country: string | null;
                    dedupeKey: string;
                    status: string;
                    attributes: Record<string, unknown>;
                  };
                }) => {
                  const existing = wsCompanies.find((c) => c.dedupeKey === where.workspaceId_dedupeKey.dedupeKey);
                  if (existing) return existing;
                  upsertSeq += 1;
                  const created = {
                    id: `ws2-recalled-${upsertSeq}`,
                    industry: null,
                    ...create,
                  };
                  wsCompanies.push(created);
                  companiesByWs.set(workspaceId, wsCompanies);
                  return created;
                },
              ),
              update: vi.fn(async () => ({})),
              updateMany: vi.fn(async () => ({ count: 1 })),
            },
            importedBuyer: {
              findFirst: vi.fn(async ({ where }: { where: { canonicalCompanyId: string } }) =>
                where.canonicalCompanyId === 'c-imported-1' ? { id: 'imp-1' } : null,
              ),
            },
            rawSourceRecord: { findMany: vi.fn(async () => []) },
            identityLink: { findMany: vi.fn(async () => []) },
            suppressionRecord: {
              findMany: vi.fn(async () => wsSuppressions),
              findFirst: vi.fn(async () => null),
            },
            sourcePolicy: { findUnique: vi.fn(async () => null) },
            discoveryCompanyJob: {
              createMany: vi.fn(async () => ({ count: 1 })),
              updateMany: vi.fn(async () => ({ count: 1 })),
            },
            discoveryRun: {
              findUnique: vi.fn(async ({ where }: { where: { id: string } }) => runs.get(where.id) ?? null),
              update: vi.fn(async ({ where, data }: { where: { id: string }; data: { stats?: Record<string, unknown>; phases?: Record<string, unknown> } }) => {
                const run = runs.get(where.id);
                if (run) {
                  if (data.stats) run.stats = data.stats;
                  if (data.phases) run.phases = data.phases;
                }
                return {};
              }),
            },
            runEvent: {
              aggregate: vi.fn(async () => ({ _max: { seq: 1n } })),
              create: vi.fn(async () => ({})),
            },
            lead: {
              findUnique: vi.fn(async () => null),
              upsert: vi.fn(async ({ create }: { create: { workspaceId: string; canonicalCompanyId: string; fitVerdict: string } }) => {
                leadsUpserted.push({
                  workspaceId: create.workspaceId,
                  canonicalCompanyId: create.canonicalCompanyId,
                  fitVerdict: create.fitVerdict,
                });
                return { id: `lead-${leadsUpserted.length}` };
              }),
            },
            contactPoint: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: 'cp-1' })) },
            canonicalContact: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: 'ct-1' })) },
            $queryRaw: vi.fn(async (sql: TemplateStringsArray, ...params: unknown[]) => {
              if (sql.join('').includes('pg_advisory_xact_lock')) {
                advisoryLocksTaken.push(String(params[0] ?? ''));
              }
              return [{ locked: 'ok' }];
            }),
          };
          return await fn(tx);
        } finally {
          activeTxDepth -= 1;
        }
      }),
    } as unknown as PrismaService;

    const htmlByDomain: Record<string, string> = {
      'helios-solar.it':
        '<html><head><title>Helios Solar Distribuzione S.r.l.</title></head><body><main>Helios Solar Distribuzione S.r.l. is an authorized Italian B2B wholesaler and distributor of PV Modules, Hybrid Inverters, SMA and Sungrow systems with ISO 9001 certification. Contact procurement@helios-solar.it or visit /suppliers.</main><a href="/suppliers">Suppliers</a></body></html>',
      'alpen-beton.de':
        '<html><head><title>Alpen Beton Bau GmbH</title></head><body><main>Alpen Beton Bau GmbH supplies ready-mix concrete, gravel, and heavy civil engineering construction services across Bavaria with ISO 9001 quality management. Contact info@alpen-beton.de.</main></body></html>',
      'private-crm-buyer.de':
        '<html><head><title>Private Imported Buyer GmbH</title></head><body><main>Private CRM imported solar distributor in Munich carrying PV Modules and battery racks. Contact sales@private-crm-buyer.de.</main></body></html>',
    };

    const brokerCall = vi.fn(async (_toolId: string, input: { url?: string }) => {
      const target = input.url ?? 'https://unknown.example';
      const parsed = new URL(target);
      if (parsed.pathname === '/robots.txt') {
        return {
          data: { ok: true, status: 200, finalUrl: target, text: 'User-agent: *\nAllow: /\n', contentType: 'text/plain' },
          costCents: 0,
        };
      }
      const host = parsed.hostname.replace(/^www\./u, '');
      if (host === 'dead-site.de') {
        return {
          data: { ok: false, status: 404, finalUrl: target, text: '', contentType: 'text/html' },
          costCents: 0,
        };
      }
      const body = htmlByDomain[host] ?? '<html><body>Not found</body></html>';
      return {
        data: { ok: true, status: 200, finalUrl: target, text: body, contentType: 'text/html' },
        costCents: 0,
      };
    });
    const broker = {
      call: brokerCall,
      invoke: brokerCall,
      checkSourcePolicy: vi.fn(async () => ({ allowed: true })),
    } as unknown as ExecutionBroker;

    const llmTasksCalled: string[] = [];
    const generateStructured = vi.fn(async (req: { task: string; prompt: string }) => {
      llmTasksCalled.push(req.task);
      if (req.task === 'discovery.classify_trade_role') {
        if (req.prompt.includes('helios-solar.it')) {
          return {
            data: {
              legal_name: 'Helios Solar Distribuzione S.r.l.',
              industry: 'Solar Energy Distribution',
              trade_role: 'distributor',
              confidence: 0.94,
              own_manufacturing: false,
              company_summary: 'Italian B2B wholesaler and distributor of PV Modules and Hybrid Inverters.',
              product_tags: ['PV Modules', 'Hybrid Inverters'],
              certifications: ['ISO 9001'],
              partner_brands: ['SMA', 'Sungrow'],
              application_segments: ['Commercial Rooftop'],
              end_markets: ['Italy'],
              supplier_portal_url: 'https://helios-solar.it/suppliers',
            },
            provider: 'new-api',
            model: 'deepseek-flash',
            usage: { inputTokens: 300, outputTokens: 100 },
            costUsd: 0.0001,
            latencyMs: 30,
          };
        }
        return {
          data: {
            legal_name: req.prompt.includes('alpen-beton.de') ? 'Alpen Beton Bau GmbH' : 'Private Imported Buyer GmbH',
            industry: req.prompt.includes('alpen-beton.de') ? 'Civil Construction' : 'Solar Distribution',
            trade_role: req.prompt.includes('alpen-beton.de') ? 'service_provider' : 'distributor',
            confidence: 0.9,
            own_manufacturing: false,
            company_summary: req.prompt.includes('alpen-beton.de')
              ? 'German ready-mix concrete and civil construction contractor.'
              : 'Private solar distributor.',
            product_tags: req.prompt.includes('alpen-beton.de') ? ['Ready-mix Concrete'] : ['PV Modules'],
            certifications: ['ISO 9001'],
            partner_brands: [],
            application_segments: [],
            end_markets: ['Germany'],
          },
          provider: 'new-api',
          model: 'deepseek-flash',
          usage: { inputTokens: 300, outputTokens: 100 },
          costUsd: 0.0001,
          latencyMs: 30,
        };
      }

      // Micro-batch fast fit (`discovery.quick_judge`)
      const match = req.prompt.match(/共 (\d+) 家/u);
      const count = Number(match?.[1] ?? 1);
      const judgments = Array.from({ length: count }, (_, idx) => {
        const isBeton = count > 1 && idx === 1;
        return {
          index: idx,
          verdict: isBeton ? 'mismatch' : 'match',
          score: isBeton ? 12 : 91,
          industry_track_pass: !isBeton,
          buyer_role_pass: !isBeton,
          peer_exclusion_hit: false,
          reason: isBeton ? '水泥建材行业不匹配' : '高匹配光伏分销商',
        };
      });
      return {
        data: { judgments },
        provider: 'new-api',
        model: 'deepseek-flash',
        usage: { inputTokens: 250, outputTokens: 80 },
        costUsd: 0.0001,
        latencyMs: 25,
      };
    });
    const gateway = { generateStructured } as unknown as ModelGateway;

    const activities = createStreamingDiscoveryActivities({
      prisma,
      providers: {} as DiscoveryProviderRegistry,
      gateway,
      broker,
      budgetStore: { attestAuthorized: vi.fn(async () => undefined) } as unknown as BudgetStore,
      sharedFactsHook,
      singleflight: new CrawlSingleflight({ redis: null }),
      fitCache: new FitIcpCache(new InMemoryFitIcpCacheBackend(), { ttlMs: 60_000 }),
    });

    // ── Phase A: Tenant 1 runs L1 micro-batch on live + mismatch + imported_buyer + dead/404 companies ──
    const ws1Batch = await activities.processStreamingL1MicroBatch({
      ...makeAuthority(WS_1, RUN_1, REQ_SHA_1),
      runId: RUN_1,
      icpId: ICP_1,
      companyIds: ['c-match-1', 'c-mismatch-1', 'c-imported-1', 'c-dead-1'],
    });

    expect(ws1Batch.results).toHaveLength(4);
    expect(ws1Batch.results.find((r) => r.companyId === 'c-match-1')?.verdict).toBe('match');
    expect(ws1Batch.results.find((r) => r.companyId === 'c-mismatch-1')?.verdict).toBe('mismatch');

    // Verify Track A's real 7-layer EntityGraphRepository persisted BOTH match AND mismatch live companies!
    const storedMatch = await entityGraphRepo.getByDomain('helios-solar.it');
    expect(storedMatch).not.toBeNull();
    expect(storedMatch?.tradeRole).toBe('distributor');
    expect(storedMatch?.productCategories).toEqual(expect.arrayContaining(['PV Modules', 'Hybrid Inverters']));
    expect(storedMatch?.certifications).toEqual(expect.arrayContaining(['ISO 9001']));
    expect(storedMatch?.partnerBrands).toEqual(expect.arrayContaining(['SMA', 'Sungrow']));
    expect(storedMatch?.roleEmails).toEqual(['procurement@helios-solar.it']);
    expect(storedMatch?.supplierPortalUrl).toBe('https://helios-solar.it/suppliers');

    const storedMismatch = await entityGraphRepo.getByDomain('alpen-beton.de');
    expect(storedMismatch).not.toBeNull();
    expect(storedMismatch?.legalName).toBe('Alpen Beton Bau GmbH');

    // Verify ADR-003 strict isolation: imported_buyer NEVER entered platform_shared!
    const storedImported = await entityGraphRepo.getByDomain('private-crm-buyer.de');
    expect(storedImported).toBeNull();

    // Verify 0-page / 404 dead-site NEVER poisons platform_shared hot cache!
    const storedDead = await entityGraphRepo.getByDomain('dead-site.de');
    expect(storedDead).toBeNull();

    // ── Phase B: Tenant 2 runs L0 with 0 search records -> Track A L0 SharedPoolRecall injects helios-solar.it ──
    brokerCall.mockClear();
    llmTasksCalled.length = 0;

    const ws2L0 = await activities.recordStreamingL0Complete({
      ...makeAuthority(WS_2, RUN_2, REQ_SHA_2),
      runId: RUN_2,
      icpId: ICP_2,
      queriesTotal: 1,
      queriesCompleted: 1,
      candidatesRecalled: 0,
      canonicalUpserted: 0,
    });

    // Verify ZERO nested Prisma pool transactions during recallCandidates / inspectL0Domains!
    expect(recallTxDepths).toEqual([0]);
    expect(inspectTxDepths).toEqual([0]);
    expect(advisoryLocksTaken).toContain(`acquisition-suppression-policy:${WS_2}`);

    expect(ws2L0.companyIds).toHaveLength(1);
    const ws2RecalledCompany = companiesByWs.get(WS_2)?.[0];
    expect(ws2RecalledCompany?.domain).toBe('helios-solar.it');
    const ws2RunStats = (runs.get(RUN_2)?.stats as { streaming: { stages: { l0Recall: { sharedPoolRecalledCount?: number } } } }).streaming;
    expect(ws2RunStats.stages.l0Recall.sharedPoolRecalledCount).toBe(1);

    // ── Phase C: Tenant 2 runs L1 micro-batch on recalled hot company -> 0 HTTP crawl, 0 extraction LLM calls! ──
    const ws2Batch = await activities.processStreamingL1MicroBatch({
      ...makeAuthority(WS_2, RUN_2, REQ_SHA_2),
      runId: RUN_2,
      icpId: ICP_2,
      companyIds: ws2L0.companyIds,
    });

    expect(ws2Batch.results).toHaveLength(1);
    expect(ws2Batch.results[0]).toMatchObject({
      companyId: ws2RecalledCompany!.id,
      verdict: 'match',
      sharedFactHit: true,
      fetchMethod: 'skipped',
    });
    // Zero network crawl and zero objective-extraction LLM call for hot shared-pool hit!
    expect(brokerCall).not.toHaveBeenCalled();
    expect(llmTasksCalled).toEqual(['discovery.quick_judge']);

    // ── Phase D: Tenant 3 has company_name suppression -> blocked from shared-pool materialization & enqueue ──
    const ws3L0 = await activities.recordStreamingL0Complete({
      ...makeAuthority(WS_3, RUN_3, REQ_SHA_3),
      runId: RUN_3,
      icpId: ICP_2,
      queriesTotal: 1,
      queriesCompleted: 1,
      candidatesRecalled: 0,
      canonicalUpserted: 0,
    });
    expect(advisoryLocksTaken).toContain(`acquisition-suppression-policy:${WS_3}`);
    expect(ws3L0.companyIds).toEqual([]);
    expect(companiesByWs.get(WS_3)).toEqual([]);
  });
});
