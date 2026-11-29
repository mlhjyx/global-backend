import { describe, expect, it, vi } from 'vitest';
import { defaultPayloadConverter } from '@temporalio/common';
import {
  buildProductTagLikePatterns,
  DomainCooldownService,
  InMemoryDomainCooldownBackend,
  InMemoryEntityGraphRepository,
  InMemorySharedFactRepository,
  isFactCompleteForSkipCrawl,
  isWafOrStubWebsiteSummary,
  mergeEntityGraphFacts,
  sanitizeEntityGraphFact,
  sanitizeToGreenCompanyFact,
  SharedGreenFactStore,
} from '../shared-facts';
import {
  ExecutionControlError,
  isExecutionControlError,
} from '../execution-budget/execution-control-error';
import { failureConverter } from '../temporal/diagnostic-failure-converter';
import {
  DIAGNOSTIC_FAILURE_MESSAGE,
  DIAGNOSTIC_FAILURE_TYPE,
} from '../temporal/failure-boundary.contract';
import {
  ProviderOutputError,
  ProviderOutputUnresolvedError,
} from '../model-gateway/providers/provider-output-error';
import { microusdFromTokens } from '../model-gateway/model-token-cost';
import {
  executeWorkspaceBypassModelCall,
  recordTenantDailyCostObserved,
} from '../model-gateway/router-model-gateway-bypass';
import {
  createTenantHardCostBreakerFromEnv,
} from '../execution-budget/tenant-hard-cost-breaker';
import { createCrawlSingleflightFromEnv } from './streaming/crawl-singleflight';
import { createFitIcpCacheFromEnv } from './streaming/fit-icp-cache';
import {
  createSharedFactsHookFromEnv,
  SharedFactsStreamingHook,
} from './streaming/shared-facts-hook';
import {
  buildSharedPoolRecallQueryFromIcp,
  recallSharedPoolCandidatesForL0,
} from './streaming/streaming-l0-shared-recall';
import { extractCompanyWebsiteStreaming } from './streaming/raw-http-extractor';
import { rankSharedPoolCandidates } from './shared-pool-recall';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import { parseSocialResults } from './providers/social-presence.provider';
import { scoreSocialAttribution } from './providers/social-attribution';
import { companyMatchLevel } from './providers/social-role-lexicon';
import { isThirdPartyCompanyAttribution } from './providers/contact-quality-filter';
import {
  parseEmbedCliArgs,
  resolveEmbedDatabaseUrl,
  runEmbedEntityGraph,
} from '../../../../scripts/embed-platform-entity-graph.mts';
import type { ExecutionBroker, ToolResult } from '../tools/tool-contract';

const PEPPER = 'wave2-hotfix-regression-pepper-32chars-min';
const NOW = new Date('2026-11-29T00:00:00.000Z');

function unitVec(index: number): number[] {
  const vec = Array(1024).fill(0);
  vec[index] = 1;
  return vec;
}

describe('Wave 2 Pilot Stabilization Hotfix regressions', () => {
  describe('P0-2: WAF/stub summary gate & writeback hygiene', () => {
    it.each([
      'Just a moment...',
      'Access Denied',
      'Access Restricted',
      'Acesso Bloqueado',
      "Let's confirm you are human",
      'Sicherheitsüberprüfung / Security Check',
      'Maintenance',
      '404 Not Found',
      'Database Error',
      'Attention Required! | Cloudflare',
      'Checking your browser before accessing example.com',
      '403 Forbidden',
      'Site is currently under maintenance',
    ])('detects live WAF/error/maintenance stub: %s', (stub) => {
      expect(isWafOrStubWebsiteSummary(stub)).toBe(true);
    });

    it('does NOT falsely flag legitimate solar O&M, scheduled maintenance, or project-pipeline summaries', () => {
      const realSummaries = [
        'ENERPARC AG develops, builds, and provides operations and maintenance (O&M) for utility-scale solar photovoltaic power plants across Europe.',
        'Turnkey EPC and scheduled maintenance for C&I PV plants across Germany with 500 MW solar parks under construction.',
        'European solar wholesale distributor with new 765W bifacial photovoltaic modules coming soon for commercial installers across DACH.',
      ];
      for (const realSummary of realSummaries) {
        expect(isWafOrStubWebsiteSummary(realSummary), realSummary).toBe(false);
        expect(
          isFactCompleteForSkipCrawl({
            freshnessTier: 'hot',
            websiteSummary: realSummary,
            tradeRole: 'installer_epc',
          }),
          realSummary,
        ).toBe(true);
      }
    });

    it('forces skipCrawl=false for thin (<80 chars), WAF stub, and unknown tradeRole hot rows', async () => {
      const repo = new InMemoryEntityGraphRepository();
      const hook = new SharedFactsStreamingHook({
        mode: 'on',
        factStore: new SharedGreenFactStore(new InMemorySharedFactRepository()),
        cooldownService: new DomainCooldownService({ pepper: PEPPER }),
        entityGraphRepo: repo,
      });

      // Thin summary (like ENERPARC | ENERPARC AG) -> skipCrawl must be false
      await hook.writeBackFromObjectiveProfile({
        domain: 'enerparc.de',
        legalName: 'ENERPARC AG',
        tradeRole: 'installer_epc',
        websiteSummary: 'ENERPARC | ENERPARC AG',
        isImportedBuyer: false,
        now: NOW,
      });
      const thinLookup = await hook.lookupL1PreFetch({ domain: 'enerparc.de', nowMs: NOW.getTime() });
      expect(thinLookup.hit).toBe(false);
      expect(thinLookup.skipCrawl).toBe(false);

      // Unknown tradeRole even with >=80 char summary -> skipCrawl must be false
      await hook.writeBackFromObjectiveProfile({
        domain: 'aboenergy.com',
        legalName: 'ABO Energy GmbH',
        tradeRole: 'unknown',
        websiteSummary:
          'ABO Energy develops wind farms, solar parks, and battery energy storage systems across Europe and international renewable markets.',
        isImportedBuyer: false,
        now: NOW,
      });
      const unknownRoleLookup = await hook.lookupL1PreFetch({ domain: 'aboenergy.com', nowMs: NOW.getTime() });
      expect(unknownRoleLookup.hit).toBe(false);
      expect(unknownRoleLookup.skipCrawl).toBe(false);

      // Ranker also respects isFactCompleteForSkipCrawl
      const ranked = rankSharedPoolCandidates({
        rows: [
          { fact: (await repo.getByDomain('enerparc.de', { nowMs: NOW.getTime() }))!, similarityScore: null },
        ],
        cooldownByDomain: new Map(),
        query: { limit: 10, nowMs: NOW.getTime() },
        nowMs: NOW.getTime(),
      });
      expect(ranked.candidates[0]?.skipCrawl).toBe(false);
      expect(ranked.candidates[0]?.needsAsyncRefresh).toBe(true);
    });

    it('strips WAF stubs from writeback/backfill and lets real summaries overwrite legacy stubs on merge', () => {
      const onlyStub = sanitizeEntityGraphFact(
        {
          domain: 'neosolar.com.br',
          title: 'Just a moment...',
          websiteSummary: 'Attention Required! Cloudflare Ray ID: abc',
        },
        { now: NOW },
      );
      expect(onlyStub.accepted).toBe(false);

      const stubWithLegal = sanitizeEntityGraphFact(
        {
          domain: 'eaton.com',
          legalName: 'Eaton Corporation',
          websiteSummary: 'Access Denied',
          sourceKind: 'public_web',
        },
        { now: NOW },
      );
      expect(stubWithLegal.accepted).toBe(true);
      if (stubWithLegal.accepted) {
        expect(stubWithLegal.fact.websiteSummary).toBeNull();
      }

      const v1Stub = sanitizeToGreenCompanyFact(
        {
          domain: 'gsb-pv.de',
          legalName: 'GSB PV GmbH',
          websiteSummary: 'Maintenance',
        },
        { now: NOW },
      );
      expect(v1Stub.accepted).toBe(true);
      if (v1Stub.accepted) {
        expect(v1Stub.fact.websiteSummary).toBeNull();
      }

      // Simulate legacy DB row carrying a WAF stub overwritten by incoming real summary
      const incoming = sanitizeEntityGraphFact(
        {
          domain: 'eaton.com',
          legalName: 'Eaton Corporation',
          tradeRole: 'manufacturer',
          websiteSummary:
            'Eaton is an intelligent power management company supplying electrical distribution, inverters, and energy storage equipment worldwide.',
          sourceKind: 'public_search', // lower trust tier than public_web
        },
        { now: NOW },
      );
      expect(incoming.accepted).toBe(true);
      if (stubWithLegal.accepted && incoming.accepted) {
        const legacyPoisoned = { ...stubWithLegal.fact, websiteSummary: 'Access Denied' };
        const merged = mergeEntityGraphFacts(legacyPoisoned, incoming.fact);
        expect(merged.merged.websiteSummary).toContain('intelligent power management');
      }
    });
  });

  describe('P0-4: DOMException safe serialization & security invariants', () => {
    it('classifies native timeout DOMException as non-control and serializes without ExecutionControlError redaction', () => {
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      expect(isExecutionControlError(timeoutErr)).toBe(false);

      const proto = failureConverter.errorToFailure(timeoutErr, defaultPayloadConverter);
      expect(proto.applicationFailureInfo?.type).not.toBe(DIAGNOSTIC_FAILURE_TYPE);
      expect(proto.message).not.toBe(DIAGNOSTIC_FAILURE_MESSAGE);
      expect(proto.message).toBe('Temporal execution failed');

      const wrapped = new Error('request failed', { cause: timeoutErr });
      const wrappedProto = failureConverter.errorToFailure(wrapped, defaultPayloadConverter);
      expect(wrappedProto.applicationFailureInfo?.type).not.toBe(DIAGNOSTIC_FAILURE_TYPE);
      expect(wrappedProto.cause?.message).toBe('Temporal execution failed');
    });

    it('keeps control-token DOMException, forged prototypes, subclasses, and hostile own getters fail-closed', () => {
      const controlDom = new DOMException('budget exhausted', 'EXECUTION_BUDGET_EXCEEDED');
      expect(isExecutionControlError(controlDom)).toBe(true);

      const forged = Object.create(DOMException.prototype);
      expect(isExecutionControlError(forged)).toBe(true);
      expect(failureConverter.errorToFailure(forged, defaultPayloadConverter).applicationFailureInfo?.type).toBe(
        DIAGNOSTIC_FAILURE_TYPE,
      );

      class EvilDomException extends DOMException {}
      expect(isExecutionControlError(new EvilDomException('x', 'TimeoutError'))).toBe(true);

      const hostileOwn = new DOMException('ok', 'TimeoutError');
      Object.defineProperty(hostileOwn, 'name', {
        get() {
          throw new Error('boom');
        },
      });
      expect(isExecutionControlError(hostileOwn)).toBe(true);
      expect(
        failureConverter.errorToFailure(hostileOwn, defaultPayloadConverter).applicationFailureInfo?.type,
      ).toBe(DIAGNOSTIC_FAILURE_TYPE);
    });
  });

  describe('P1-1: microusdFromTokens, cachedInputTokens forwarding, & HardCost LLM spend', () => {
    it('forwards cachedInputTokens and records token-estimated LLM spend into TenantDailyCostBreaker on OK and billed ERROR', async () => {
      const recordedTraces: Array<Record<string, unknown>> = [];
      const observedSpend: Array<{ ws: string; usd: number }> = [];
      const breaker = {
        assertAllowed: vi.fn(async () => undefined),
        recordObservedSpend: vi.fn((ws: string, usd: number) => {
          observedSpend.push({ ws, usd });
        }),
      };

      const baseCtx = { workspaceId: 'ws-1', runId: 'run-1', correlationId: 'corr-1' };
      const provider = { id: 'new-api' } as never;

      await executeWorkspaceBypassModelCall({
        op: 'generateStructured',
        input: { task: 'discovery.quick_judge', model: 'gpt-6-luna' },
        ctx: baseCtx,
        callCtx: baseCtx,
        taskMaxOutputTokens: 2048,
        taskSignal: undefined,
        accountKey: 'acc-1',
        provider,
        substitutes: [],
        call: async () => ({
          data: { ok: true },
          provider: 'new-api',
          model: 'gpt-6-luna',
          usage: { inputTokens: 1_000, outputTokens: 200, cachedInputTokens: 800 },
        }),
        trace: { record: (entry: Record<string, unknown>) => recordedTraces.push(entry) } as never,
        dailyCostBreaker: breaker as never,
        counts: new Map(),
        maxCalls: 100,
        assertExternalActionAuthorized: async () => undefined,
        wrapSubstituteObserver: (p) => p,
        buildSubstitution: () => undefined,
      });

      expect(recordedTraces[0]).toMatchObject({
        status: 'OK',
        inputTokens: 1_000,
        outputTokens: 200,
        cachedInputTokens: 800,
      });
      // Calibrated gpt-6-luna gateway rate ($0.04/M uncached in, $0.01/M cached in, $0.12/M out):
      // 200*0.04 + 800*0.01 + 200*0.12 = 40 µUSD = $0.00004
      expect(observedSpend[0]).toEqual({ ws: 'ws-1', usd: 0.00004 });

      // Billed ProviderOutputError also forwards cachedInputTokens & updates HardCostBreaker
      await expect(
        executeWorkspaceBypassModelCall({
          op: 'generateStructured',
          input: { task: 'discovery.quick_judge', model: 'gpt-6-luna' },
          ctx: baseCtx,
          callCtx: baseCtx,
          taskMaxOutputTokens: 2048,
          taskSignal: undefined,
          accountKey: 'acc-2',
          provider,
          substitutes: [],
          call: async () => {
            throw new ProviderOutputError(
              'STRUCTURED_OUTPUT_INVALID_JSON: bad json',
              { inputTokens: 2_000, outputTokens: 500, cachedInputTokens: 1_000 },
            );
          },
          trace: { record: (entry: Record<string, unknown>) => recordedTraces.push(entry) } as never,
          dailyCostBreaker: breaker as never,
          counts: new Map(),
          maxCalls: 100,
          assertExternalActionAuthorized: async () => undefined,
          wrapSubstituteObserver: (p) => p,
          buildSubstitution: () => undefined,
        }),
      ).rejects.toBeInstanceOf(ProviderOutputError);

      expect(recordedTraces[1]).toMatchObject({
        status: 'ERROR',
        inputTokens: 2_000,
        outputTokens: 500,
        cachedInputTokens: 1_000,
      });
      // 1000*0.04 + 1000*0.01 + 500*0.12 = 110 µUSD = $0.00011
      expect(observedSpend[1]).toEqual({ ws: 'ws-1', usd: 0.00011 });

      // Explicit costUsd still wins when provider reports it
      recordTenantDailyCostObserved(breaker as never, baseCtx, {
        usage: { costUsd: 0.123, inputTokens: 10, outputTokens: 10 },
      });
      expect(observedSpend[2]).toEqual({ ws: 'ws-1', usd: 0.123 });
      expect(microusdFromTokens({ inputTokens: 100, outputTokens: 50 })).toBe(150);
    });
  });

  describe('P1-2: L0 hybrid recall, buyer_spec.target_roles, async 1024d embeddings & backfill CLI', () => {
    it('wires buyer_spec.target_roles and matches Photovoltaic systems -> photovoltaic modules + vector fallback', async () => {
      const query = buildSharedPoolRecallQueryFromIcp(
        {
          name: 'German Solar Buyers',
          targetMarkets: ['Germany'],
          companyAttributes: {
            buyer_spec: {
              target_roles: ['Photovoltaic Wholesaler', 'EPC Installer'],
              product_categories: ['Photovoltaic systems'],
            },
          },
        },
        50,
      );
      expect(query.countries).toEqual(['DE']);
      expect(query.tradeRoles).toEqual(expect.arrayContaining(['wholesaler', 'installer_epc']));
      expect(buildProductTagLikePatterns(['Photovoltaic systems'])).toEqual(
        expect.arrayContaining(['%photovoltaic%']),
      );

      const repo = new InMemoryEntityGraphRepository();
      const lexicalMatch = sanitizeEntityGraphFact(
        {
          domain: 'pv-modules-de.de',
          legalName: 'PV Modules DE GmbH',
          country: 'DE',
          tradeRole: 'wholesaler',
          productCategories: ['photovoltaic modules', 'solar pv'],
          websiteSummary:
            'PV Modules DE GmbH supplies high-efficiency photovoltaic modules and string inverters to commercial EPC installers across Germany.',
          sourceKind: 'public_web_streaming',
        },
        { now: NOW },
      );
      const vectorOnlyMatch = sanitizeEntityGraphFact(
        {
          domain: 'solarpark-bau.de',
          legalName: 'Solarpark Bau GmbH',
          country: 'DE',
          tradeRole: 'installer_epc',
          productCategories: ['wechselrichter'],
          websiteSummary:
            'Solarpark Bau GmbH errichtet gewerbliche Solaranlagen und Batteriespeicher für Industriekunden in ganz Deutschland.',
          embedding: unitVec(7),
          sourceKind: 'public_web_streaming',
        },
        { now: NOW },
      );
      expect(lexicalMatch.accepted && vectorOnlyMatch.accepted).toBe(true);
      if (lexicalMatch.accepted && vectorOnlyMatch.accepted) {
        await repo.upsertEntityGraphFact(lexicalMatch.fact, { nowMs: NOW.getTime() });
        await repo.upsertEntityGraphFact(vectorOnlyMatch.fact, { nowMs: NOW.getTime() });
      }

      const embedMock = vi.fn(async () => [unitVec(7)]);
      const hook = new SharedFactsStreamingHook({
        mode: 'on',
        factStore: new SharedGreenFactStore(new InMemorySharedFactRepository()),
        cooldownService: new DomainCooldownService({ pepper: PEPPER }),
        entityGraphRepo: repo,
        embeddings: { model: 'text-embedding-3-large', version: 'v1', embed: embedMock },
      });

      const recalled = await recallSharedPoolCandidatesForL0({
        icp: {
          name: 'German Solar Buyers',
          targetMarkets: ['DE'],
          companyAttributes: {
            buyer_spec: {
              target_roles: ['wholesaler', 'installer_epc'],
              product_categories: ['Photovoltaic systems'],
            },
          },
        },
        existingCompanies: [],
        maxTotalCompanies: 10,
        sharedFacts: hook,
      });
      expect(recalled.map((c) => c.profile.domain)).toEqual(
        expect.arrayContaining(['pv-modules-de.de', 'solarpark-bau.de']),
      );

      // Async embedding generation on live writeback populates embedding without failing writeback
      await hook.writeBackFromObjectiveProfile({
        domain: 'live-embed-solar.de',
        legalName: 'Live Embed Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        websiteSummary:
          'Live Embed Solar GmbH distributes commercial rooftop photovoltaic systems, hybrid inverters, and storage batteries across DACH.',
        isImportedBuyer: false,
        now: NOW,
      });
      await hook.close();
      const stored = await repo.getByDomain('live-embed-solar.de', { nowMs: NOW.getTime() });
      expect(stored?.embedding).toHaveLength(1024);
      expect(stored?.embedModel).toBe('text-embedding-3-large');
    });

    it('embed-platform-entity-graph CLI defaults to dry-run, rejects app_user in execute, and cleanses stubs + embeds', async () => {
      expect(parseEmbedCliArgs([])).toMatchObject({ mode: 'dry-run', cleanseStubs: false, batchSize: 32 });
      expect(parseEmbedCliArgs(['--execute', '--cleanse-stubs', '--batch-size=16', '--limit=500'])).toMatchObject({
        mode: 'execute',
        cleanseStubs: true,
        batchSize: 16,
        limit: 500,
      });
      expect(
        resolveEmbedDatabaseUrl({ DATABASE_URL: 'postgresql://app_user:pw@localhost:5432/global_dev' }, 'execute'),
      ).toBeNull();
      expect(
        resolveEmbedDatabaseUrl(
          { CUSTOMER_WORKER_OPS_DATABASE_URL: 'postgresql://customer_worker_ops_login:pw@localhost:5432/global_dev' },
          'execute',
        ),
      ).toContain('customer_worker_ops_login');

      const sampleRows = [
        {
          domain: 'stub.de',
          legal_name: 'Stub Solar GmbH',
          country: 'DE',
          trade_role: 'distributor',
          website_summary: 'Just a moment...',
          product_categories: ['solar modules'],
          tech_spec_tags: [],
          application_segments: [],
          partner_brands: [],
          certifications: [],
          end_markets: [],
          has_embedding: false,
        },
        {
          domain: 'already-embedded.de',
          legal_name: 'Embedded GmbH',
          country: 'DE',
          trade_role: 'wholesaler',
          website_summary: 'Established solar distributor with existing embedding.',
          product_categories: [],
          tech_spec_tags: [],
          application_segments: [],
          partner_brands: [],
          certifications: [],
          end_markets: [],
          has_embedding: true,
        },
      ];
      const executeRaw = vi.fn(async () => 1);
      const db = { $queryRaw: vi.fn(async () => sampleRows), $executeRaw: executeRaw };
      const embed = vi.fn(async (texts: string[]) => texts.map(() => unitVec(1)));

      const dry = await runEmbedEntityGraph({
        db: db as never,
        embeddings: { embed, model: 'text-embedding-3-large', version: 'v1' },
        options: parseEmbedCliArgs(['--cleanse-stubs']),
      });
      expect(dry).toMatchObject({
        mode: 'dry-run',
        scannedRows: 2,
        stubSummaryRowsDetected: 1,
        stubSummaryRowsCleansed: 0,
        embeddableCandidates: 1,
        embeddedCount: 0,
      });
      expect(executeRaw).not.toHaveBeenCalled();
      expect(embed).not.toHaveBeenCalled();

      const live = await runEmbedEntityGraph({
        db: db as never,
        embeddings: { embed, model: 'text-embedding-3-large', version: 'v1' },
        options: parseEmbedCliArgs(['--execute', '--cleanse-stubs']),
      });
      expect(live).toMatchObject({
        mode: 'execute',
        stubSummaryRowsDetected: 1,
        stubSummaryRowsCleansed: 1,
        embeddedCount: 1,
        errorCount: 0,
      });
      expect(embed).toHaveBeenCalledTimes(1);
      expect(executeRaw).toHaveBeenCalledTimes(2); // 1 stub cleanse + 1 vector update
    });
  });

  describe('P1-3: Wave 2 ioredis cold-start connect() race fixes', () => {
    function makeLazyGatedRedis() {
      let connected = false;
      const store = new Map<string, string>();
      const connect = vi.fn(async () => {
        await Promise.resolve();
        connected = true;
      });
      const requireConnected = () => {
        if (!connected) throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
      };
      return {
        connect,
        client: {
          connect,
          on: vi.fn(),
          quit: vi.fn(async () => 'OK'),
          disconnect: vi.fn(),
          get: vi.fn(async (k: string) => { requireConnected(); return store.get(k) ?? null; }),
          set: vi.fn(async (k: string, v: string) => { requireConnected(); store.set(k, v); return 'OK'; }),
          del: vi.fn(async (...keys: string[]) => { requireConnected(); keys.forEach((k) => store.delete(k)); return keys.length; }),
          mget: vi.fn(async (...keys: string[]) => { requireConnected(); return keys.map((k) => store.get(k) ?? null); }),
          incrby: vi.fn(async (k: string, inc: number) => {
            requireConnected();
            const next = Number(store.get(k) ?? '0') + inc;
            store.set(k, String(next));
            return next;
          }),
          expire: vi.fn(async () => { requireConnected(); return 1; }),
          eval: vi.fn(async () => { requireConnected(); return 1; }),
          zremrangebyscore: vi.fn(async () => { requireConnected(); return 0; }),
          zadd: vi.fn(async () => { requireConnected(); return 1; }),
          pexpire: vi.fn(async () => { requireConnected(); return 1; }),
          zcard: vi.fn(async () => { requireConnected(); return 0; }),
          zrange: vi.fn(async () => { requireConnected(); return []; }),
        },
      };
    }

    it('connects eagerly and avoids Stream-not-writeable cold-start failure across all 4 Redis factories', async () => {
      const env = { REDIS_URL: 'redis://127.0.0.1:6379' };

      const r1 = makeLazyGatedRedis();
      const breaker = createTenantHardCostBreakerFromEnv(env, { redisFactory: () => r1.client });
      expect(r1.connect).toHaveBeenCalledTimes(1);
      await breaker.recordSpend({ workspaceId: 'ws-1', observedMicrousd: 500 });
      expect(r1.client.incrby).toHaveBeenCalledWith(expect.any(String), 500);
      const checked = await breaker.assertAllowed({ workspaceId: 'ws-1', operation: 'test' });
      expect(checked.hourlyObservedMicrousd).toBe(500);

      const r2 = makeLazyGatedRedis();
      const sf = createCrawlSingleflightFromEnv(env, () => r2.client);
      expect(r2.connect).toHaveBeenCalledTimes(1);
      const sfRes = await sf.run('example.de', async () => ({ ok: true }));
      expect(sfRes.fallbackReason).toBeNull();

      const r3 = makeLazyGatedRedis();
      const cache = createFitIcpCacheFromEnv(env, () => r3.client);
      expect(r3.connect).toHaveBeenCalledTimes(1);
      await cache.set(
        { workspaceId: 'ws-1', icpVersionHash: 'a'.repeat(64), entityKey: 'example.de', factVersionHash: 'b'.repeat(64) },
        {
          result: { verdict: 'match', score: 90, reason: 'ok', evidenceQuotes: [], targetRoleHit: true, countryMatch: true } as never,
          tier: 'fast',
        },
        NOW.getTime(),
      );
      expect(r3.client.set).toHaveBeenCalledTimes(1);

      const r4 = makeLazyGatedRedis();
      const hook = createSharedFactsHookFromEnv(
        { ADR003_SHARED_GREEN_FACTS: 'on', REDIS_URL: 'redis://127.0.0.1:6379' },
        { redisFactory: () => r4.client },
      );
      expect(r4.connect).toHaveBeenCalledTimes(1);
      await hook.lookupL1PreFetch({ domain: 'example.de' });
      expect(r4.client.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('P1-4: LinkedIn deterministic role, testimonial exclusion, short acronym guard, & WAF Crawl4AI fallback', () => {
    it('populates seniority, department, buyingRole, and isTargetRole on LinkedIn contacts', () => {
      const contacts = parseSocialResults(
        [
          {
            url: 'https://de.linkedin.com/in/lukas-weber-solar',
            title: 'Lukas Weber - Head of Procurement at SolarGrid GmbH | LinkedIn',
            snippet: 'Responsible for PV module and inverter sourcing at SolarGrid GmbH.',
          },
        ],
        { name: 'SolarGrid GmbH', domain: 'solargrid.de', country: 'DE' },
      );
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({
        fullName: 'Lukas Weber',
        department: 'procurement',
        seniority: 'director',
        buyingRole: 'decision_maker',
        isTargetRole: true,
      });

      const salesCls = classifyContactBuyingRole('Sales Director & Business Development');
      expect(salesCls).toMatchObject({ department: 'sales', seniority: 'director', buyingRole: 'influencer' });
    });

    it('blocks third-party customer testimonial speakers while preserving own-company executives', () => {
      expect(
        isThirdPartyCompanyAttribution(
          {
            title: 'Geschäftsführer, Chalupa Solartechnik GmbH',
            evidence: 'Kundenstimme: „Mit BayWa r.e. liefern wir schneller.“',
          },
          { name: 'BayWa r.e. Solar Trade GmbH', domain: 'baywa-re.de' },
        ),
      ).toBe(true);

      expect(
        isThirdPartyCompanyAttribution(
          {
            title: 'CEO',
            evidence: 'Customer testimonial: TECHMASTER GmbH relies on BayWa r.e. logistics.',
          },
          { name: 'BayWa r.e. Solar Trade GmbH', domain: 'baywa-re.de' },
        ),
      ).toBe(true);

      expect(
        isThirdPartyCompanyAttribution(
          {
            title: 'CFO der GOLDBECK SOLAR GmbH',
            evidence: 'Management board of GOLDBECK SOLAR GmbH.',
          },
          { name: 'GOLDBECK SOLAR GmbH', domain: 'goldbecksolar.com' },
        ),
      ).toBe(false);
    });

    it('guards short acronyms (<=4 chars like EWS) against substring collisions and wrong employers', () => {
      const ews = { name: 'EWS GmbH & Co. KG', domain: 'photovoltaik.eu', country: 'DE' };
      // Substring collision ("news" / "reviews") must NOT match "ews"
      expect(companyMatchLevel('Head of Sourcing | Energy News & Reviews', ews)).toBe('none');

      // Different employer ("EWS @ Novo Nordisk") must be REJECTED
      const wrongEmployer = scoreSocialAttribution(
        {
          url: 'https://dk.linkedin.com/in/soren-jensen',
          title: 'Soren Jensen - Director EWS @ Novo Nordisk | LinkedIn',
          snippet: 'Leading Enterprise Workplace Services (EWS) at Novo Nordisk.',
        },
        ews,
      );
      expect(wrongEmployer.decision).toBe('REJECTED');

      // Corroborated ("EWS GmbH & Co. KG" / photovoltaik.eu) is ACCEPTED
      const realEws = scoreSocialAttribution(
        {
          url: 'https://de.linkedin.com/in/jan-hansen-ews',
          title: 'Jan Hansen - Einkaufsleiter bei EWS GmbH & Co. KG | LinkedIn',
          snippet: 'Photovoltaik Großhandel - photovoltaik.eu',
        },
        ews,
      );
      expect(realEws.decision).toBe('ACCEPTED');
    });

    it('triggers Crawl4AI fallback when raw_http returns empty or Cloudflare WAF stub on a real domain', async () => {
      const invoke = vi.fn(async (toolId: string, args: { url: string }): Promise<ToolResult<unknown>> => {
        if (toolId === 'http.get' && args.url.endsWith('/robots.txt')) {
          return { data: { ok: true, status: 200, text: 'User-agent: *\nAllow: /' }, costCents: 0 };
        }
        if (toolId === 'http.get') {
          return {
            data: {
              ok: true,
              status: 200,
              finalUrl: args.url,
              text:
                '<html><head><title>Just a moment...</title></head><body>' +
                'Checking if the site connection is secure. Verify you are human. '.repeat(10) +
                '</body></html>',
            },
            costCents: 0,
          };
        }
        if (toolId === 'crawl4ai.render') {
          return {
            data: {
              url: 'https://www.solarclarity.com/',
              html:
                '<html><head><title>Solarclarity B.V. - Solar Wholesaler</title>' +
                '<meta name="description" content="Solarclarity distributes Tier-1 solar panels, inverters and batteries to installers across Benelux and Europe."></head>' +
                '<body><main>' +
                'Solarclarity B.V. is a leading European solar photovoltaic distributor supplying inverters, modules, and battery storage. '.repeat(5) +
                '<a href="mailto:sales@solarclarity.com">sales@solarclarity.com</a></main></body></html>',
            },
            costCents: 0,
          };
        }
        throw new Error(`unexpected tool ${toolId}`);
      });

      const result = await extractCompanyWebsiteStreaming({
        broker: { invoke } as unknown as ExecutionBroker,
        workspaceId: 'ws-1',
        companyId: 'co-1',
        runId: 'run-1',
        domain: 'solarclarity.com',
        inspectPassiveDns: async () => null,
      });

      expect(result.fetchMethod).toBe('crawl4ai');
      expect(result.usedCrawl4aiFallback).toBe(true);
      expect(result.title).toContain('Solarclarity');
      expect(result.channels.roleEmails).toContain('sales@solarclarity.com');
    });

    it('accepts real B2B homepage with <title>Home</title> and "coming soon" hero text via raw_http without false WAF_BLOCKED', async () => {
      const invoke = vi.fn(async (toolId: string, args: { url: string }): Promise<ToolResult<unknown>> => {
        if (toolId === 'http.get' && args.url.endsWith('/robots.txt')) {
          return { data: { ok: true, status: 200, text: 'User-agent: *\nAllow: /' }, costCents: 0 };
        }
        if (toolId === 'http.get') {
          return {
            data: {
              ok: true,
              status: 200,
              finalUrl: args.url,
              text:
                '<html><head><title>Home</title>' +
                '<meta name="description" content="Commercial solar PV distributor supplying inverters, modules, and BESS across Germany."></head>' +
                '<body><main>New 765W N-type bifacial module coming soon! ' +
                'We supply Tier-1 photovoltaic modules, commercial inverters, mounting systems, and scheduled maintenance services to EPC installers. '.repeat(6) +
                '<a href="mailto:sales@realsolar.de">sales@realsolar.de</a></main></body></html>',
            },
            costCents: 0,
          };
        }
        throw new Error(`unexpected tool ${toolId} — should NOT fall back to crawl4ai`);
      });

      const result = await extractCompanyWebsiteStreaming({
        broker: { invoke } as unknown as ExecutionBroker,
        workspaceId: 'ws-1',
        companyId: 'co-2',
        runId: 'run-1',
        domain: 'realsolar.de',
        inspectPassiveDns: async () => null,
      });

      expect(result.fetchMethod).toBe('raw_http');
      expect(result.usedCrawl4aiFallback).toBe(false);
      expect(result.failureReason).toBeNull();
      expect(result.channels.roleEmails).toContain('sales@realsolar.de');
    });
  });
});
