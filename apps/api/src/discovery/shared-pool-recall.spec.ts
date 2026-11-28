import { describe, expect, it, vi } from 'vitest';
import {
  DomainCooldownService,
  InMemoryDomainCooldownBackend,
  InMemoryEntityGraphRepository,
  sanitizeEntityGraphFact,
  type EntityGraphRepository,
} from '../shared-facts';
import { SharedPoolRecallService } from './shared-pool-recall';

const PEPPER = 'recall-spec-secret-pepper-at-least-32chars';
const NOW = new Date('2026-11-28T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function makeUnitVec(hotIdx: number): number[] {
  const vec = Array(1024).fill(0);
  vec[hotIdx] = 1;
  return vec;
}

describe('SharedPoolRecallService (Wave 2 L0 Shared-Pool Recall & Anti-Collision Fairness)', () => {
  it('filters active/clean/matching entities, tags hot/warm/cold freshness, and down-ranks crowded domains', async () => {
    const repo = new InMemoryEntityGraphRepository();
    const cooldown = new DomainCooldownService({
      pepper: PEPPER,
      backend: new InMemoryDomainCooldownBackend(),
      maxDistinctWorkspaces30d: 2,
      windowDays: 30,
    });
    const service = new SharedPoolRecallService(repo, cooldown);

    const seed = async (input: Parameters<typeof sanitizeEntityGraphFact>[0], ageDays: number) => {
      const verifiedAt = new Date(NOW.getTime() - ageDays * DAY_MS);
      const res = sanitizeEntityGraphFact(
        { ...input, lastVerifiedAt: verifiedAt },
        { now: verifiedAt, ttlDays: 30 },
      );
      expect(res.accepted).toBe(true);
      if (res.accepted) {
        await repo.upsertEntityGraphFact(res.fact, { nowMs: NOW.getTime(), allowHistoricalWarm: true });
      }
    };

    // 1. Hot, uncrowded DE distributor (matching brands + cert + vector)
    await seed(
      {
        domain: 'alpha-solar.de',
        legalName: 'Alpha Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        websiteSummary:
          'Alpha Solar GmbH is a leading German solar photovoltaic wholesaler and inverter distributor supplying EPC installers across DACH.',
        partnerBrands: ['JinkoSolar', 'SMA'],
        certifications: ['VDE', 'ISO 9001'],
        productCategories: ['Solar Modules', 'Inverters'],
        roleEmails: ['procurement@alpha-solar.de'],
        supplierPortalUrl: 'https://alpha-solar.de/suppliers',
        sanctionsStatus: 'clear',
        sourceKind: 'public_web_streaming',
        embedding: makeUnitVec(0),
      },
      5,
    );

    // 2. Hot, CROWDED DE distributor (same profile & vector, but touched by 2 distinct workspaces!)
    await seed(
      {
        domain: 'crowded-solar.de',
        legalName: 'Crowded Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        websiteSummary:
          'Alpha Solar GmbH is a leading German solar photovoltaic wholesaler and inverter distributor supplying EPC installers across DACH.',
        partnerBrands: ['JinkoSolar', 'SMA'],
        certifications: ['VDE', 'ISO 9001'],
        productCategories: ['Solar Modules', 'Inverters'],
        roleEmails: ['procurement@crowded-solar.de'],
        supplierPortalUrl: 'https://crowded-solar.de/suppliers',
        sanctionsStatus: 'clear',
        sourceKind: 'public_web_streaming',
        embedding: makeUnitVec(0),
      },
      3,
    );
    await cooldown.recordTouch('crowded-solar.de', 'ws-secret-tenant-1', { nowMs: NOW.getTime() - DAY_MS });
    await cooldown.recordTouch('crowded-solar.de', 'ws-secret-tenant-2', { nowMs: NOW.getTime() - 1_000 });

    // 3. Warm (60d old) DE distributor -> recalled with skipCrawl=false, needsAsyncRefresh=true
    await seed(
      {
        domain: 'warm-solar.de',
        legalName: 'Warm Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar'],
        certifications: ['VDE'],
        productCategories: ['Solar Modules'],
        sanctionsStatus: 'clear',
        sourceKind: 'public_web',
        embedding: makeUnitVec(0),
      },
      60,
    );

    // 4. Cold (210d old) DE distributor -> excluded by default unless includeCold: true
    await seed(
      {
        domain: 'cold-solar.de',
        legalName: 'Cold Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar'],
        certifications: ['VDE'],
        sanctionsStatus: 'clear',
        sourceKind: 'public_directory',
      },
      210,
    );

    // 5. Sanctions hit -> MUST NEVER be recalled
    await seed(
      {
        domain: 'sanctioned-solar.de',
        legalName: 'Sanctioned Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar'],
        certifications: ['VDE'],
        sanctionsStatus: 'confirmed_hit',
        sourceKind: 'public_web',
      },
      2,
    );

    // 6. Dead domain -> MUST NEVER be recalled
    await seed(
      {
        domain: 'dead-solar.de',
        legalName: 'Dead Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar'],
        certifications: ['VDE'],
        sanctionsStatus: 'clear',
        sourceKind: 'public_web',
      },
      2,
    );
    await repo.recordHealthSignal('dead-solar.de', 'dead_domain', 'NXDOMAIN', { immediate: true, now: NOW });

    // 7. Dissolved entity -> MUST NEVER be recalled
    await seed(
      {
        domain: 'dissolved-solar.de',
        legalName: 'Dissolved Solar GmbH',
        country: 'DE',
        tradeRole: 'distributor',
        partnerBrands: ['JinkoSolar'],
        certifications: ['VDE'],
        operatingStatus: 'dissolved',
        sourceKind: 'public_registry',
      },
      2,
    );

    const res = await service.recallCandidates({
      countries: ['DE'],
      tradeRoles: ['distributor'],
      partnerBrands: ['jinkosolar'],
      certifications: ['vde'],
      queryEmbedding: makeUnitVec(0),
      nowMs: NOW.getTime(),
    });

    expect(res.degraded).toBe(false);
    expect(res.candidates.map((c) => c.profile.domain)).toEqual([
      'alpha-solar.de',
      'warm-solar.de',
      'crowded-solar.de',
    ]);
    expect(res.hotCount).toBe(2);
    expect(res.warmCount).toBe(1);
    expect(res.coldCount).toBe(0);
    expect(res.cooledDownCount).toBe(1);

    // Alpha is hot -> skipCrawl=true, low competition
    expect(res.candidates[0]).toMatchObject({
      freshnessTier: 'hot',
      skipCrawl: true,
      needsAsyncRefresh: false,
      competitionHint: 'low',
      similarityScore: 1,
    });
    expect(res.candidates[0]!.profile.cooldownFlagged).toBe(false);
    expect(res.candidates[0]!.profile.factVersionHash).toMatch(/^[0-9a-f]{64}$/);

    // Warm is warm -> skipCrawl=false, needsAsyncRefresh=true
    expect(res.candidates[1]).toMatchObject({
      freshnessTier: 'warm',
      skipCrawl: false,
      needsAsyncRefresh: true,
    });

    // Crowded is down-ranked below warm & alpha, flagged hot competition, zero tenant ID leakage
    expect(res.candidates[2]).toMatchObject({
      freshnessTier: 'hot',
      skipCrawl: true,
      competitionHint: 'hot',
    });
    expect(res.candidates[2]!.profile.cooldownFlagged).toBe(true);
    expect(res.candidates[2]!.fairnessRankScore).toBeLessThan(res.candidates[0]!.fairnessRankScore * 0.5);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('ws-secret-tenant-1');
    expect(serialized).not.toContain('ws-secret-tenant-2');

    // excludeCooledDown=true drops crowded domains completely
    const uncrowdedOnly = await service.recallCandidates({
      countries: ['DE'],
      tradeRoles: ['distributor'],
      excludeCooledDown: true,
      nowMs: NOW.getTime(),
    });
    expect(uncrowdedOnly.candidates.map((c) => c.profile.domain)).not.toContain('crowded-solar.de');

    // includeCold=true brings back >180d cold entities with needsAsyncRefresh=true
    const withCold = await service.recallCandidates({
      countries: ['DE'],
      tradeRoles: ['distributor'],
      includeCold: true,
      nowMs: NOW.getTime(),
    });
    expect(withCold.candidates.map((c) => c.profile.domain)).toContain('cold-solar.de');
    const coldItem = withCold.candidates.find((c) => c.profile.domain === 'cold-solar.de')!;
    expect(coldItem.freshnessTier).toBe('cold');
    expect(coldItem.skipCrawl).toBe(false);
    expect(coldItem.needsAsyncRefresh).toBe(true);
  });

  it('degrades gracefully without throwing when the backing repository is unavailable', async () => {
    const failingRepo: EntityGraphRepository = {
      getByDomain: vi.fn(async () => null),
      upsertEntityGraphFact: vi.fn(async () => {
        throw new Error('PG_DOWN');
      }),
      recordHealthSignal: vi.fn(async () => null),
      recallByFilters: vi.fn(async () => {
        throw new Error('PG_DOWN');
      }),
      deleteByDomain: vi.fn(async () => false),
    };
    const service = new SharedPoolRecallService(failingRepo);
    const res = await service.recallCandidates({ countries: ['DE'] });
    expect(res).toEqual({
      candidates: [],
      totalScanned: 0,
      hotCount: 0,
      warmCount: 0,
      coldCount: 0,
      cooledDownCount: 0,
      degraded: true,
    });
  });
});
