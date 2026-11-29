import { describe, expect, it, vi } from 'vitest';
import { TenantTechnicalCostCapExceededError } from '../../execution-budget/tenant-hard-cost-breaker';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import type { FitV3IcpContext } from './fit-v3';
import { FitIcpCache, InMemoryFitIcpCacheBackend } from './fit-icp-cache';
import {
  buildMicroBatchFitSystemPrompt,
  isBorderlineFastJudgment,
  runMicroBatchStreamingFit,
  type MicroBatchFitCandidate,
} from './micro-batch-fit';
import {
  computeObjectiveFactVersionHash,
  type ObjectiveCompanyProfile,
} from './shared-pool-recall.port';

const ICP: FitV3IcpContext = {
  name: 'European Solar Distributors',
  targetMarkets: ['DE', 'IT'],
  exclusions: ['residential end users'],
  companyAttributes: {
    buyer_spec: {
      industry: 'Solar PV',
      roles: ['distributor', 'wholesaler'],
    },
    peer_exclusions: {
      excluded_domains: ['rival-factory.example'],
    },
  },
};

function makeCandidate(index: number, overrides: Partial<ObjectiveCompanyProfile> = {}): MicroBatchFitCandidate {
  const domain = overrides.domain ?? `buyer-${index}.example`;
  const base = {
    domain,
    legalName: overrides.legalName ?? `Buyer ${index} GmbH`,
    country: overrides.country ?? 'DE',
    tradeRole: overrides.tradeRole ?? ('distributor' as const),
    summary: overrides.summary ?? 'B2B solar photovoltaic wholesaler in Europe.',
    productTags: overrides.productTags ?? ['PV modules', 'Inverters'],
    certifications: overrides.certifications ?? ['ISO 9001'],
    partnerBrands: overrides.partnerBrands ?? ['SMA'],
    roleEmails: overrides.roleEmails ?? [`procurement@${domain}`],
    supplierPortalUrl: overrides.supplierPortalUrl ?? null,
  };
  const factVersionHash = overrides.factVersionHash ?? computeObjectiveFactVersionHash(base);
  return {
    companyId: `comp-${index}`,
    profile: {
      ...base,
      homepageUrl: `https://${domain}/`,
      preferredFetchStrategy: 'raw_http',
      sourceTrustTier: 'T2',
      freshnessTier: 'hot',
      factVersionHash,
      cooldownFlagged: false,
      ...overrides,
    },
  };
}

describe('micro-batch-fit (Wave 2 Track B)', () => {
  it('produces a strictly byte-identical system prompt prefix even when ICP keys are reordered', () => {
    const reordered: FitV3IcpContext = {
      name: '  European Solar Distributors  ',
      targetMarkets: ['DE', 'IT'],
      exclusions: ['residential end users'],
      companyAttributes: {
        peer_exclusions: {
          excluded_domains: ['rival-factory.example'],
        },
        buyer_spec: {
          roles: ['distributor', 'wholesaler'],
          industry: 'Solar PV',
        },
      },
    };
    const p1 = buildMicroBatchFitSystemPrompt(ICP);
    const p2 = buildMicroBatchFitSystemPrompt(reordered);
    expect(p1).toBe(p2);
  });

  it('batches misses in groups of 10 with bounded concurrency 2..6, keeps system prefix byte-identical, and escalates ONLY borderline candidates', async () => {
    const cache = new FitIcpCache(new InMemoryFitIcpCacheBackend(), { ttlMs: 60_000 });
    const candidates: MicroBatchFitCandidate[] = [
      makeCandidate(0, { domain: 'rival-factory.example' }), // Layer-1 peer domain veto
      ...Array.from({ length: 21 }, (_, idx) => makeCandidate(idx + 1)),
    ];

    // Pre-populate cache for candidate #1 (comp-1)
    const fastSystemPrompts: string[] = [];
    let currentInFlight = 0;
    let peakInFlight = 0;
    const escalatedCompanyPrompts: string[] = [];

    const generateStructured = vi.fn(async (req: { task: string; system: string; prompt: string }) => {
      if (req.task === 'discovery.quick_judge') {
        fastSystemPrompts.push(req.system);
        currentInFlight += 1;
        peakInFlight = Math.max(peakInFlight, currentInFlight);
        await new Promise((r) => setTimeout(r, 10));
        currentInFlight -= 1;

        const match = req.prompt.match(/共 (\d+) 家/u);
        const count = Number(match?.[1] ?? 1);
        const judgments = Array.from({ length: count }, (_, localIdx) => {
          // Make ONLY index 0 of each batch borderline so ~15% escalate
          if (localIdx === 0) {
            return {
              index: localIdx,
              verdict: 'uncertain',
              score: 60,
              industry_track_pass: true,
              buyer_role_pass: true,
              peer_exclusion_hit: false,
              reason: 'Need strong model review on business model',
            };
          }
          if (localIdx === count - 1) {
            return {
              index: localIdx,
              verdict: 'mismatch',
              score: 14,
              industry_track_pass: false,
              buyer_role_pass: false,
              peer_exclusion_hit: false,
              reason: 'Unrelated industry',
            };
          }
          return {
            index: localIdx,
            verdict: 'match',
            score: 88,
            industry_track_pass: true,
            buyer_role_pass: true,
            peer_exclusion_hit: false,
            reason: 'Clear PV distributor',
          };
        });
        return {
          data: { judgments },
          provider: 'new-api',
          model: 'deepseek-flash',
          usage: { inputTokens: 200, outputTokens: 80 },
          costUsd: 0.0001,
          latencyMs: 50,
        };
      }

      // Strong-tier escalation (`discovery.qualify_fit` via judgeCompanyFitV3)
      escalatedCompanyPrompts.push(req.prompt);
      return {
        data: {
          verdict: 'match',
          material_gate: 'pass: solar PV distributor',
          role_gate: 'pass: authorized wholesaler',
          process_gate: 'not_applicable',
          business_model_gate: 'pass: B2B distribution',
          reasons: ['Strong model verified distributor'],
        },
        provider: 'new-api',
        model: 'gpt-6.2-sol',
        usage: { inputTokens: 300, outputTokens: 100 },
        costUsd: 0.002,
        latencyMs: 90,
      };
    });

    const gateway = { generateStructured } as unknown as ModelGateway;

    // First run: 1 rule veto + 21 misses -> 3 fast micro-batches (10, 10, 1) with concurrency 2
    const first = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-1',
      icp: ICP,
      candidates,
      cache,
      batchSize: 10,
      concurrency: 2,
    });

    expect(first.results).toHaveLength(22);
    expect(first.metrics.ruleVetoHits).toBe(1);
    expect(first.metrics.cacheHits).toBe(0);
    expect(first.metrics.fastBatchCalls).toBe(3);
    // Only localIdx===0 of each of the 3 batches escalated -> 3 escalated, 18 fast-resolved
    expect(first.metrics.escalatedCount).toBe(3);
    expect(first.metrics.fastResolved).toBe(18);
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(peakInFlight).toBe(2);
    // Byte-identical system prompt across every fast micro-batch -> Prompt Cache friendly
    expect(new Set(fastSystemPrompts).size).toBe(1);
    expect(escalatedCompanyPrompts).toHaveLength(3);
    expect(first.results[0]).toMatchObject({
      companyId: 'comp-0',
      source: 'rule_veto',
      result: { verdict: 'mismatch', score: 0 },
    });

    // Second run with IDENTICAL ICP + facts -> 100% cache hit for all 21 non-vetoed companies (0 LLM calls!)
    generateStructured.mockClear();
    const second = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-2',
      icp: ICP,
      candidates,
      cache,
    });
    expect(generateStructured).not.toHaveBeenCalled();
    expect(second.metrics.ruleVetoHits).toBe(1);
    expect(second.metrics.cacheHits).toBe(21);
    expect(second.metrics.fastBatchCalls).toBe(0);
    expect(second.metrics.escalatedCount).toBe(0);
  });

  it('classifies borderline fast judgments accurately', () => {
    const bounds = { minScore: 45, maxScore: 74 };
    expect(
      isBorderlineFastJudgment(
        {
          index: 0,
          verdict: 'match',
          score: 86,
          industry_track_pass: true,
          buyer_role_pass: true,
          peer_exclusion_hit: false,
          reason: 'clear match',
        },
        bounds,
      ),
    ).toBe(false);
    expect(
      isBorderlineFastJudgment(
        {
          index: 0,
          verdict: 'match',
          score: 65,
          industry_track_pass: true,
          buyer_role_pass: true,
          peer_exclusion_hit: false,
          reason: 'in borderline band',
        },
        bounds,
      ),
    ).toBe(true);
    expect(
      isBorderlineFastJudgment(
        {
          index: 0,
          verdict: 'uncertain',
          score: 80,
          industry_track_pass: true,
          buyer_role_pass: true,
          peer_exclusion_hit: false,
          reason: 'uncertain verdict',
        },
        bounds,
      ),
    ).toBe(true);
    expect(
      isBorderlineFastJudgment(
        {
          index: 0,
          verdict: 'mismatch',
          score: 55,
          industry_track_pass: true,
          buyer_role_pass: true,
          peer_exclusion_hit: true,
          reason: 'peer hit never escalates',
        },
        bounds,
      ),
    ).toBe(false);
  });

  it('propagates TenantTechnicalCostCapExceededError without falling back', async () => {
    const gateway = {
      generateStructured: vi.fn(async () => {
        throw new TenantTechnicalCostCapExceededError('ws-1', 'daily', 101_000_000, 100_000_000, 'llm');
      }),
    } as unknown as ModelGateway;

    await expect(
      runMicroBatchStreamingFit({
        gateway,
        workspaceId: 'ws-1',
        runId: 'run-cap',
        icp: ICP,
        candidates: [makeCandidate(1)],
      }),
    ).rejects.toThrow(TenantTechnicalCostCapExceededError);
  });

  it('does NOT poison FitIcpCache when escalateBorderline=false and fast batch fails or omits an item', async () => {
    const cache = new FitIcpCache(new InMemoryFitIcpCacheBackend(), { ttlMs: 60_000 });
    const setSpy = vi.spyOn(cache, 'set');
    const gateway = {
      generateStructured: vi.fn(async () => {
        throw new Error('temporary upstream 502');
      }),
    } as unknown as ModelGateway;

    const out = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-fallback',
      icp: ICP,
      candidates: [makeCandidate(1)],
      cache,
      escalateBorderline: false,
    });

    expect(out.results[0]?.result).toMatchObject({ verdict: 'weak', score: 50 });
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('Run 6 Tail #4 regression: never caches thin-summary mismatch for aboenergy.com / solarclarity.com and immediately re-judges match once summary upgrades to rich', async () => {
    const cache = new FitIcpCache(new InMemoryFitIcpCacheBackend(), { ttlMs: 24 * 60 * 60_000 });
    let callCount = 0;
    const gateway = {
      generateStructured: vi.fn(async (req: { prompt: string }) => {
        callCount += 1;
        const isRich = req.prompt.includes('utility-scale solar photovoltaic');
        return {
          data: {
            judgments: [
              {
                index: 0,
                verdict: isRich ? 'match' : 'mismatch',
                score: isRich ? 86 : 15,
                industry_track_pass: isRich,
                buyer_role_pass: isRich,
                peer_exclusion_hit: false,
                reason: isRich ? 'Rich solar EPC/developer profile' : 'Insufficient thin summary',
              },
            ],
          },
          provider: 'new-api',
          model: 'gpt-6-luna',
          usage: { inputTokens: 150, outputTokens: 50 },
          costUsd: 0.0001,
          latencyMs: 40,
        };
      }),
    } as unknown as ModelGateway;

    // 1. Thin summary (len=25, tradeRole=unknown, no tags) -> mismatch NOT cached
    const thinAbo = makeCandidate(100, {
      domain: 'aboenergy.com',
      legalName: 'ABO Energy GmbH & Co. KGaA',
      tradeRole: 'unknown',
      summary: 'ABO Energy — Wind & Solar',
      productTags: [],
      partnerBrands: [],
      certifications: [],
    });
    const first = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-thin-1',
      icp: ICP,
      candidates: [thinAbo],
      cache,
    });
    expect(first.results[0]?.result.verdict).toBe('mismatch');
    expect(first.metrics.cacheHits).toBe(0);

    // 2. Retrying thin profile STILL does not hit poisoned mismatch cache
    const second = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-thin-2',
      icp: ICP,
      candidates: [thinAbo],
      cache,
    });
    expect(second.metrics.cacheHits).toBe(0);
    expect(callCount).toBe(2);

    // 3. Upgraded rich summary (>= 80 chars) -> cache miss, re-judged match, cached under :rich
    const richAbo = makeCandidate(100, {
      domain: 'aboenergy.com',
      legalName: 'ABO Energy GmbH & Co. KGaA',
      tradeRole: 'installer_epc',
      summary:
        'ABO Energy GmbH & Co. KGaA develops, constructs, and operates utility-scale solar photovoltaic parks, wind farms, and battery storage systems across Germany and Europe.',
      productTags: ['utility-scale solar PV', 'battery storage'],
      partnerBrands: ['SMA'],
    });
    const third = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-rich-1',
      icp: ICP,
      candidates: [richAbo],
      cache,
    });
    expect(third.results[0]?.result.verdict).toBe('match');
    expect(third.metrics.cacheHits).toBe(0);
    expect(callCount).toBe(3);

    // 4. Subsequent rich run hits cache (0 LLM calls)
    const fourth = await runMicroBatchStreamingFit({
      gateway,
      workspaceId: 'ws-1',
      runId: 'run-rich-2',
      icp: ICP,
      candidates: [richAbo],
      cache,
    });
    expect(fourth.results[0]?.result.verdict).toBe('match');
    expect(fourth.metrics.cacheHits).toBe(1);
    expect(callCount).toBe(3);
  });
});
