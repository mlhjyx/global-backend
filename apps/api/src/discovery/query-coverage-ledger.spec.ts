import { describe, expect, it, vi } from 'vitest';
import type { PlanQueryShape } from './icp-to-cpv';
import {
  applyQueryCoverageLedger,
  buildStreamingCoverageEvents,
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

  it('loads saturated coverage history from streaming-only discovery runs (0 v3 rows) and triggers drill-down', async () => {
    const planQueries: PlanQueryShape[] = [
      makeQuery({
        source_class: 'industry_data',
        filters: { source_hint: 'google_places', country: 'Germany', industry: 'solar pv' },
        keywords: ['Photovoltaik Großhandel', 'Solarteur'],
        priority: 1,
      }),
      makeQuery({
        source_class: 'public_intelligence',
        filters: { source_hint: 'public_web', country: 'DE', industry: 'solar pv' },
        keywords: ['Solarmodule Händler', 'Photovoltaik EPC'],
        priority: 2,
      }),
    ];

    const queryRaw = vi
      .fn()
      // 1st call: v3 discovery_query_receipt returns 0 rows
      .mockResolvedValueOnce([])
      // 2nd call: v2 streaming discovery_run supplement across 4 runs with diminishing net-new companies
      .mockResolvedValueOnce([
        {
          run_id: 'run-1',
          queries: planQueries,
          stats: {
            pipelineMode: 'streaming',
            perQuery: {
              k0: { queryOrdinal: 0, providers: ['google_places'], accepted: 44, rejected: 2, quarantined: 0, duplicate: 0, costCents: 12 },
              k1: { queryOrdinal: 1, providers: ['public_web'], accepted: 10, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
            },
          },
          provider_outcomes: {
            google_places: { netNew: 44, existingDup: 0, linkedTotal: 44 },
            public_web: { netNew: 10, existingDup: 0, linkedTotal: 10 },
          },
          created_at: new Date('2026-11-27T20:00:00Z'),
        },
        {
          run_id: 'run-2',
          queries: planQueries,
          stats: {
            perQuery: {
              k0: { queryOrdinal: 0, providers: ['google_places'], accepted: 38, rejected: 2, quarantined: 0, duplicate: 0, costCents: 12 },
              k1: { queryOrdinal: 1, providers: ['public_web'], accepted: 9, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
            },
          },
          provider_outcomes: {
            google_places: { netNew: 6, existingDup: 32, linkedTotal: 38 },
            public_web: { netNew: 2, existingDup: 7, linkedTotal: 9 },
          },
          created_at: new Date('2026-11-28T15:00:00Z'),
        },
        {
          run_id: 'run-3',
          queries: planQueries,
          stats: {
            perQuery: {
              k0: { queryOrdinal: 0, providers: ['google_places'], accepted: 38, rejected: 2, quarantined: 0, duplicate: 0, costCents: 12 },
              k1: { queryOrdinal: 1, providers: ['public_web'], accepted: 8, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
            },
          },
          provider_outcomes: {
            google_places: { netNew: 1, existingDup: 37, linkedTotal: 38 },
            public_web: { netNew: 0, existingDup: 8, linkedTotal: 8 },
          },
          created_at: new Date('2026-11-29T04:00:00Z'),
        },
        {
          run_id: 'run-4',
          queries: planQueries,
          stats: {
            // Also verify array-shaped perQuery works seamlessly
            perQuery: [
              { queryOrdinal: 0, providers: ['google_places'], accepted: 38, rejected: 2, quarantined: 0, duplicate: 0, costCents: 12 },
              { queryOrdinal: 1, providers: ['public_web'], accepted: 7, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
            ],
          },
          provider_outcomes: {
            google_places: { netNew: 0, existingDup: 38, linkedTotal: 38 },
            public_web: { netNew: 0, existingDup: 7, linkedTotal: 7 },
          },
          created_at: new Date('2026-11-29T17:00:00Z'),
        },
      ]);

    const cache = new InMemoryQueryCoverageCache(60_000);
    const observations = await loadQueryCoverageHistory(
      { $queryRaw: queryRaw } as never,
      {
        workspaceId: '06832e39-fc47-4a2b-a2de-9743ede0c2f7',
        icpId: '59d03eea-bcb1-4fa9-b2da-ab749ed0263a',
        cache,
      },
    );

    expect(observations).toHaveLength(2);
    const gpObs = observations.find((o) => o.sourceKey === 'google_places')!;
    const pwObs = observations.find((o) => o.sourceKey === 'public_web')!;
    expect(gpObs).toMatchObject({
      runCount: 4,
      totalRecords: 166,
      totalNetNewCompanies: 51,
      recentRunNetNew: [44, 6, 1, 0],
      costCents: 48,
      countryCode: 'DE',
    });
    expect(pwObs).toMatchObject({
      runCount: 4,
      totalNetNewCompanies: 12,
      recentRunNetNew: [10, 2, 0, 0],
    });
    expect(scoreQuerySaturation(gpObs).status).toBe('exhausted');
    expect(scoreQuerySaturation(pwObs).status).toBe('exhausted');

    // Applying coverage ledger skips exhausted repeated queries, drills down, and emits [coverage_ledger]
    const planResult = applyQueryCoverageLedger(planQueries, observations, { cap: 8 });
    expect(planResult.skippedCount).toBe(2);
    expect(planResult.drillDownCount).toBeGreaterThanOrEqual(2);
    expect(planResult.queries.some((q) => (q.rationale ?? '').includes('[coverage_ledger]'))).toBe(true);

    // Planner prompt note is non-empty and recommends uncovered DE sub-regions
    const note = formatQueryCoveragePlannerNote(observations, ['DE']);
    expect(note).toContain('历史查询覆盖账本');
    expect(note).toContain('DE');

    // Verify parameterized SQL checks NOT EXISTS discovery_query_receipt
    const streamingSql = queryRaw.mock.calls[1]?.[0] as { strings?: readonly string[] } | undefined;
    const sqlText = streamingSql?.strings?.join(' ') ?? '';
    expect(sqlText).toContain('NOT EXISTS');
    expect(sqlText).toContain('discovery_query_receipt');
  });

  it('deduplicates overlapping v3 and streaming runs by run_id and keeps chronological order', async () => {
    const planQueries: PlanQueryShape[] = [makeQuery()];
    const queryRaw = vi
      .fn()
      // v3 row for run-v3-1
      .mockResolvedValueOnce([
        {
          run_id: 'run-v3-1',
          query_ordinal: 0,
          queries: planQueries,
          record_count: 30n,
          accepted_count: 30n,
          duplicate_count: 0n,
          cost_cents: 10n,
          net_new_companies: 20n,
          linked_companies: 10n,
          created_at: new Date('2026-11-28T10:00:00Z'),
        },
      ])
      // streaming supplement includes BOTH duplicate run-v3-1 (must be ignored!) and new run-stream-2
      .mockResolvedValueOnce([
        {
          run_id: 'run-v3-1',
          queries: planQueries,
          stats: { perQuery: { q0: { queryOrdinal: 0, providers: ['public_web'], accepted: 30, duplicate: 0, costCents: 10 } } },
          provider_outcomes: { public_web: { netNew: 20, existingDup: 10, linkedTotal: 30 } },
          created_at: new Date('2026-11-28T10:00:00Z'),
        },
        {
          run_id: 'run-stream-2',
          queries: planQueries,
          stats: { perQuery: { q0: { queryOrdinal: 0, providers: ['public_web'], accepted: 25, duplicate: 0, costCents: 5 } } },
          provider_outcomes: { public_web: { netNew: 3, existingDup: 22, linkedTotal: 25 } },
          created_at: new Date('2026-11-29T10:00:00Z'),
        },
      ]);

    const observations = await loadQueryCoverageHistory(
      { $queryRaw: queryRaw } as never,
      { workspaceId: '10000000-0000-4000-8000-000000000001', icpId: '20000000-0000-4000-8000-000000000001' },
    );

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      runCount: 2,
      totalRecords: 55,
      totalNetNewCompanies: 23,
      duplicateCompanies: 32,
      recentRunNetNew: [20, 3],
      costCents: 15,
    });
  });

  it('fails open safely on null/malformed streaming stats and fallback SQL errors', async () => {
    const events = buildStreamingCoverageEvents([
      { run_id: 'r-null', queries: [], stats: null, provider_outcomes: null, created_at: new Date() },
      { run_id: 'r-str', queries: [], stats: 'not-an-object', provider_outcomes: 'bad', created_at: new Date() },
      {
        run_id: 'r-corrupt-entry',
        queries: 'not-an-array',
        stats: { perQuery: { a: null, b: 42, c: { queryOrdinal: 99, providers: [] } } },
        provider_outcomes: {},
        created_at: new Date(),
      },
    ]);
    expect(events).toEqual([]);

    const failingFallback = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('temporary pg error'));
    const loaded = await loadQueryCoverageHistory(
      { $queryRaw: failingFallback } as never,
      { workspaceId: '10000000-0000-4000-8000-000000000001', icpId: '20000000-0000-4000-8000-000000000001' },
    );
    expect(loaded).toEqual([]);
  });
});
