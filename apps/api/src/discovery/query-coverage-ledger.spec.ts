import { describe, expect, it, vi } from 'vitest';
import type { PlanQueryShape } from './icp-to-cpv';
import {
  applyQueryCoverageLedger,
  formatQueryCoveragePlannerNote,
  InMemoryQueryCoverageCache,
  loadQueryCoverageHistory,
  normalizeCoverageQuery,
  RedisQueryCoverageCache,
  scoreQuerySaturation,
  suggestLocalDrillDowns,
  type QueryCoverageCacheRedisLike,
  type QueryCoverageObservation,
} from './query-coverage-ledger';

function makeQuery(overrides: Partial<PlanQueryShape> = {}): PlanQueryShape {
  return {
    source_class: 'public_intelligence',
    filters: { source_hint: 'public_web', country: 'DE', industry: 'solar pv' },
    keywords: ['Photovoltaik Großhandel', 'Solarmodule'],
    rationale: 'DE solar wholesalers',
    priority: 1,
    ...overrides,
  };
}

describe('query-coverage-ledger (Wave 4 Pillar 5.2)', () => {
  it('normalizes queries deterministically regardless of case, punctuation, token order, and strips emails', () => {
    const a = normalizeCoverageQuery(
      makeQuery({
        filters: { source_hint: 'Public_Web', country: 'Germany', industry: 'Solar PV' },
        keywords: ['Solarmodule', 'Photovoltaik Großhandel'],
      }),
    );
    const b = normalizeCoverageQuery(
      makeQuery({
        filters: { source_hint: 'public_web', country: 'DE', industry: 'solar pv' },
        keywords: ['photovoltaik großhandel!', 'solarmodule   '],
      }),
    );
    expect(a.normalizedQueryKey).toBe(b.normalizedQueryKey);
    expect(a.normalizedQuery).toBe(b.normalizedQuery);
    expect(a.normalizedQuery).toContain('src=public_web|cc=DE');

    const scrubbed = normalizeCoverageQuery(
      makeQuery({
        keywords: ['solar', 'contact alice@example.de distributor'],
      }),
    );
    expect(scrubbed.normalizedQuery).not.toContain('alice@example.de');
    expect(scrubbed.normalizedQuery).not.toContain('@');
  });

  it('scores fresh, cooling, saturated, and exhausted query saturation histories accurately', () => {
    const norm = normalizeCoverageQuery(makeQuery());
    const fresh = scoreQuerySaturation(undefined, norm);
    expect(fresh.status).toBe('fresh');
    expect(fresh.saturationScore).toBe(0);

    const cooling = scoreQuerySaturation(
      {
        normalizedQuery: norm.normalizedQuery,
        normalizedQueryKey: norm.normalizedQueryKey,
        sourceKey: 'public_web',
        countryCode: 'DE',
        coveredLocations: [],
        runCount: 2,
        totalRecords: 50,
        totalNetNewCompanies: 6,
        duplicateCompanies: 20,
        recentRunNetNew: [4, 2],
      },
      norm,
    );
    expect(cooling.status).toBe('cooling');
    expect(cooling.saturationScore).toBeGreaterThanOrEqual(0.45);

    const saturated = scoreQuerySaturation(
      {
        normalizedQuery: norm.normalizedQuery,
        normalizedQueryKey: norm.normalizedQueryKey,
        sourceKey: 'public_web',
        countryCode: 'DE',
        coveredLocations: [],
        runCount: 3,
        totalRecords: 90,
        totalNetNewCompanies: 12,
        duplicateCompanies: 45,
        recentRunNetNew: [10, 2, 0],
      },
      norm,
    );
    expect(['saturated', 'exhausted']).toContain(saturated.status);
    expect(saturated.saturationScore).toBeGreaterThanOrEqual(0.6);

    const exhausted = scoreQuerySaturation(
      {
        normalizedQuery: norm.normalizedQuery,
        normalizedQueryKey: norm.normalizedQueryKey,
        sourceKey: 'public_web',
        countryCode: 'DE',
        coveredLocations: [],
        runCount: 4,
        totalRecords: 120,
        totalNetNewCompanies: 6,
        duplicateCompanies: 80,
        recentRunNetNew: [6, 0, 0, 0],
      },
      norm,
    );
    expect(exhausted.status).toBe('exhausted');
    expect(exhausted.saturationScore).toBeGreaterThanOrEqual(0.8);
  });

  it('suggests uncovered local cities/sub-regions and localized synonyms from Market Pack', () => {
    const q = makeQuery({ keywords: ['Photovoltaik Großhandel'] });
    const normalized = normalizeCoverageQuery(q);
    const suggestions = suggestLocalDrillDowns({
      query: q,
      normalized,
      coveredLocations: new Set<string>(['munchen', 'münchen']),
      coveredKeywords: new Set<string>(['photovoltaik großhandel']),
      maxSuggestions: 3,
    });

    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.length).toBeLessThanOrEqual(3);
    expect(suggestions.every((s) => s.location?.toLowerCase() !== 'münchen')).toBe(true);
    expect(suggestions.some((s) => s.kind === 'sub_region' && Boolean(s.location))).toBe(true);
  });

  it('skips exhausted queries, down-ranks saturated queries, and injects local drill-down replacements', () => {
    const exhaustedQuery = makeQuery({
      keywords: ['Photovoltaik Großhandel'],
      priority: 1,
    });
    const freshQuery = makeQuery({
      keywords: ['Wechselrichter Fachhändler'],
      priority: 2,
    });
    const exhaustedNorm = normalizeCoverageQuery(exhaustedQuery);
    const observations: QueryCoverageObservation[] = [
      {
        normalizedQuery: exhaustedNorm.normalizedQuery,
        normalizedQueryKey: exhaustedNorm.normalizedQueryKey,
        sourceKey: 'public_web',
        countryCode: 'DE',
        coveredLocations: ['München'],
        runCount: 4,
        totalRecords: 160,
        totalNetNewCompanies: 5,
        duplicateCompanies: 95,
        recentRunNetNew: [5, 0, 0, 0],
      },
    ];

    const result = applyQueryCoverageLedger([exhaustedQuery, freshQuery], observations, { cap: 6 });

    expect(result.skippedCount).toBe(1);
    expect(result.drillDownCount).toBeGreaterThanOrEqual(1);
    expect(
      result.queries.some((q) => normalizeCoverageQuery(q).normalizedQueryKey === exhaustedNorm.normalizedQueryKey),
    ).toBe(false);
    expect(result.queries.some((q) => q.keywords?.includes('Wechselrichter Fachhändler'))).toBe(true);

    const note = formatQueryCoveragePlannerNote(observations, ['DE']);
    expect(note).toContain('查询覆盖账本');
    expect(note).toContain('DE');
  });

  it('supports InMemory & Redis coverage caches with safe fail-open on Redis outages and SQL loader', async () => {
    const norm = normalizeCoverageQuery(makeQuery());
    const obs: QueryCoverageObservation = {
      normalizedQuery: norm.normalizedQuery,
      normalizedQueryKey: norm.normalizedQueryKey,
      sourceKey: 'public_web',
      countryCode: 'DE',
      coveredLocations: ['Berlin'],
      runCount: 2,
      totalRecords: 20,
      totalNetNewCompanies: 5,
      duplicateCompanies: 8,
      recentRunNetNew: [4, 1],
    };

    const mem = new InMemoryQueryCoverageCache(60_000);
    await mem.set('ws-1', 'icp-1', obs);
    const hit = await mem.get('ws-1', 'icp-1', norm.normalizedQueryKey);
    expect(hit).toEqual(obs);

    const failingRedis: QueryCoverageCacheRedisLike = {
      get: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
      set: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    };
    const redisCache = new RedisQueryCoverageCache(failingRedis);
    await expect(redisCache.set('ws-1', 'icp-1', obs)).resolves.toBeUndefined();
    await expect(redisCache.get('ws-1', 'icp-1', norm.normalizedQueryKey)).resolves.toBeNull();

    const loaded = await loadQueryCoverageHistory(
      { $queryRaw: vi.fn(async () => []) } as never,
      { workspaceId: '10000000-0000-4000-8000-000000000001', icpId: '20000000-0000-4000-8000-000000000001' },
    );
    expect(loaded).toEqual([]);
  });
});
