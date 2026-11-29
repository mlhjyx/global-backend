import { describe, expect, it, vi } from 'vitest';
import type { FitV3IcpContext, FitV3Result } from './fit-v3';
import {
  buildFitIcpCacheKey,
  classifyProfileSummaryRichness,
  computeIcpVersionHash,
  FitIcpCache,
  InMemoryFitIcpCacheBackend,
  RedisFitIcpCacheBackend,
  type FitIcpCacheRedisLike,
} from './fit-icp-cache';

const BASE_ICP: FitV3IcpContext = {
  name: 'European PV Distributors',
  targetMarkets: ['DE', 'IT'],
  exclusions: ['residential homeowners'],
  companyAttributes: {
    buyer_spec: {
      industry: 'Solar PV',
      roles: ['distributor', 'wholesaler'],
    },
    peer_exclusions: {
      excluded_domains: ['peer-maker.example'],
    },
  },
};

const SAMPLE_RESULT: FitV3Result = {
  rubricVersion: 'fit-v3',
  verdict: 'match',
  score: 88,
  fitReasons: {
    material: 'pass',
    role: 'pass',
    process: 'not_applicable',
    business_model: 'pass',
    reasons: ['Strong B2B solar wholesaler in DE'],
  },
};

describe('fit-icp-cache (Wave 2 Track B)', () => {
  it('computes identical icpVersionHash for semantically identical ICPs with reordered object keys', () => {
    const reordered: FitV3IcpContext = {
      name: '  European PV Distributors  ',
      targetMarkets: ['DE', 'IT'],
      exclusions: ['residential homeowners'],
      companyAttributes: {
        peer_exclusions: {
          excluded_domains: ['peer-maker.example'],
        },
        buyer_spec: {
          roles: ['distributor', 'wholesaler'],
          industry: 'Solar PV',
        },
      },
    };
    expect(computeIcpVersionHash(BASE_ICP)).toBe(computeIcpVersionHash(reordered));
  });

  it('auto-invalidates cache key when ANY ICP criterion or company factVersionHash changes', async () => {
    const cache = new FitIcpCache(new InMemoryFitIcpCacheBackend(), { ttlMs: 60_000 });
    const icpHash1 = computeIcpVersionHash(BASE_ICP);
    const icpHash2 = computeIcpVersionHash({
      ...BASE_ICP,
      exclusions: ['residential homeowners', 'epc contractors'],
    });
    expect(icpHash1).not.toBe(icpHash2);

    await cache.set(
      {
        workspaceId: 'ws-1',
        icpVersionHash: icpHash1,
        entityKey: 'https://www.Acme-Solar.DE/about',
        factVersionHash: 'fact-v1-aaaaaaaaaaaaaaaa',
      },
      { result: SAMPLE_RESULT, tier: 'fast' },
      1_000,
    );

    // Same ICP + normalized domain + same fact hash -> cache hit
    const hit = await cache.get(
      {
        workspaceId: 'ws-1',
        icpVersionHash: icpHash1,
        entityKey: 'acme-solar.de',
        factVersionHash: 'fact-v1-aaaaaaaaaaaaaaaa',
      },
      2_000,
    );
    expect(hit?.result).toEqual(SAMPLE_RESULT);
    expect(hit?.tier).toBe('fast');

    // Different ICP hash -> miss
    const missIcp = await cache.get(
      {
        workspaceId: 'ws-1',
        icpVersionHash: icpHash2,
        entityKey: 'acme-solar.de',
        factVersionHash: 'fact-v1-aaaaaaaaaaaaaaaa',
      },
      2_000,
    );
    expect(missIcp).toBeNull();

    // Updated company factVersionHash -> miss
    const missFact = await cache.get(
      {
        workspaceId: 'ws-1',
        icpVersionHash: icpHash1,
        entityKey: 'acme-solar.de',
        factVersionHash: 'fact-v2-bbbbbbbbbbbbbbbb',
      },
      2_000,
    );
    expect(missFact).toBeNull();

    // Cross-tenant isolation -> miss
    const missTenant = await cache.get(
      {
        workspaceId: 'ws-2',
        icpVersionHash: icpHash1,
        entityKey: 'acme-solar.de',
        factVersionHash: 'fact-v1-aaaaaaaaaaaaaaaa',
      },
      2_000,
    );
    expect(missTenant).toBeNull();

    // TTL expiry -> miss
    const expired = await cache.get(
      {
        workspaceId: 'ws-1',
        icpVersionHash: icpHash1,
        entityKey: 'acme-solar.de',
        factVersionHash: 'fact-v1-aaaaaaaaaaaaaaaa',
      },
      61_001,
    );
    expect(expired).toBeNull();
  });

  it('falls back safely to in-memory cache when Redis is unavailable and ignores corrupt entries', async () => {
    const failingRedis: FitIcpCacheRedisLike = {
      get: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
      set: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    const fallback = new InMemoryFitIcpCacheBackend();
    const cache = new FitIcpCache(new RedisFitIcpCacheBackend(failingRedis), {
      ttlMs: 60_000,
      fallback,
    });
    const parts = {
      workspaceId: 'ws-1',
      icpVersionHash: computeIcpVersionHash(BASE_ICP),
      entityKey: 'acme.de',
      factVersionHash: 'fact-1',
    };

    await cache.set(parts, { result: SAMPLE_RESULT, tier: 'escalated' }, 10_000);
    const hit = await cache.get(parts, 11_000);
    expect(hit?.result).toEqual(SAMPLE_RESULT);
    expect(hit?.tier).toBe('escalated');

    // Corrupt entry returns null safely instead of throwing
    const key = buildFitIcpCacheKey(parts);
    await fallback.set(key, '{bad-json', 60_000, 11_000);
    await expect(cache.get(parts, 12_000)).resolves.toBeNull();
  });

  it('Run 6 Tail #4 regression: refuses to store/serve thin-unclassified mismatch entries and separates thin vs rich cache keys', async () => {
    expect(
      classifyProfileSummaryRichness({
        summary: 'ABO Energy — Wind & Solar',
        tradeRole: 'unknown',
        productTags: [],
        partnerBrands: [],
      }),
    ).toEqual({ tier: 'thin', isWafOrStub: false, isThinUnclassified: true });

    expect(
      classifyProfileSummaryRichness({
        summary: 'Just a moment... Checking your browser before accessing solarclarity.com',
        tradeRole: 'distributor',
        productTags: ['PV'],
      }),
    ).toEqual({ tier: 'thin', isWafOrStub: true, isThinUnclassified: true });

    expect(
      classifyProfileSummaryRichness({
        summary:
          'ABO Energy GmbH & Co. KGaA develops, builds, and operates utility-scale solar photovoltaic parks, wind farms, and battery storage systems across Germany and Europe.',
        tradeRole: 'installer_epc',
        productTags: ['solar parks', 'battery storage'],
      }),
    ).toEqual({ tier: 'rich', isWafOrStub: false, isThinUnclassified: false });

    const backend = new InMemoryFitIcpCacheBackend();
    const cache = new FitIcpCache(backend, { ttlMs: 60_000 });
    const icpVersionHash = computeIcpVersionHash(BASE_ICP);
    const mismatchResult: FitV3Result = {
      ...SAMPLE_RESULT,
      verdict: 'mismatch',
      score: 12,
    };

    // Thin-unclassified mismatch is refused on write
    const thinParts = {
      workspaceId: 'ws-1',
      icpVersionHash,
      entityKey: 'aboenergy.com',
      factVersionHash: 'same-hash',
      summaryRichnessTier: 'thin' as const,
    };
    await cache.set(
      thinParts,
      { result: mismatchResult, tier: 'fast', summaryRichnessTier: 'thin', thinUnclassified: true },
      1_000,
    );
    await expect(cache.get(thinParts, 2_000)).resolves.toBeNull();

    // Even if an older thin-unclassified mismatch exists in raw storage, get() ignores it
    await backend.set(
      buildFitIcpCacheKey(thinParts),
      JSON.stringify({
        schemaVersion: 'fit-icp-cache/v1',
        result: mismatchResult,
        tier: 'fast',
        summaryRichnessTier: 'thin',
        thinUnclassified: true,
        cachedAt: new Date(1_000).toISOString(),
      }),
      60_000,
      1_000,
    );
    await expect(cache.get(thinParts, 2_000)).resolves.toBeNull();

    // Thin vs rich cache keys are strictly distinct even if factVersionHash were unchanged
    expect(buildFitIcpCacheKey(thinParts)).not.toBe(
      buildFitIcpCacheKey({ ...thinParts, summaryRichnessTier: 'rich' }),
    );
  });
});
