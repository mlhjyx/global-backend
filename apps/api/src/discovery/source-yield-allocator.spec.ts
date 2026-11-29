import { describe, expect, it, vi } from 'vitest';
import {
  allocateBanditSourceQuotas,
  allocateSourceQueryQuotas,
  computeSourceYieldMetrics,
  createSeededPrng,
  formatBanditAllocationNote,
  formatSourceYieldAllocationNote,
  loadBanditSourceYieldArms,
  normalizeBanditStratum,
  sampleBetaDistribution,
  type BanditSourceArmInput,
  type SourceYieldInput,
} from './source-yield-allocator';

describe('source-yield-allocator (final Lead yield alignment & dynamic quota)', () => {
  it('computes finalQualifiedLeads / recalledCandidates and costPerQualifiedLeadUsd cleanly', () => {
    const metrics = computeSourceYieldMetrics([
      { providerKey: 'public_web', recalledCandidates: 40, finalQualifiedLeads: 10, costMicrousd: 5_000_000 },
      { providerKey: 'wikidata', recalledCandidates: 50, finalQualifiedLeads: 0, costMicrousd: 0 },
      { providerKey: 'trade_fair', recalledCandidates: 0, finalQualifiedLeads: 0, costMicrousd: 0 },
    ]);

    expect(metrics).toEqual([
      expect.objectContaining({
        providerKey: 'public_web',
        qualifiedRate: 0.25,
        costPerQualifiedLeadUsd: 0.5,
      }),
      expect.objectContaining({
        providerKey: 'wikidata',
        qualifiedRate: 0,
        costPerQualifiedLeadUsd: null,
      }),
      expect.objectContaining({
        providerKey: 'trade_fair',
        qualifiedRate: 0,
        costPerQualifiedLeadUsd: null,
      }),
    ]);
  });

  it('boosts high-yield sources and aggressively down-weights zero-yield noise sources while keeping exploration floor', () => {
    const sources: SourceYieldInput[] = [
      { providerKey: 'public_web', recalledCandidates: 40, finalQualifiedLeads: 16 }, // 40% qualified rate
      { providerKey: 'channel_catalog', recalledCandidates: 25, finalQualifiedLeads: 5 }, // 20% qualified rate
      { providerKey: 'wikidata', recalledCandidates: 80, finalQualifiedLeads: 0 }, // 0% noise source
    ];

    const plan = allocateSourceQueryQuotas({
      sources,
      totalQuota: 20,
      minExplorationShare: 0.1,
    });

    const byKey = new Map(plan.allocations.map((a) => [a.providerKey, a]));
    const totalAllocated = plan.allocations.reduce((sum, a) => sum + a.allocatedQuota, 0);
    expect(totalAllocated).toBe(20);

    // High-yield public_web gets the largest share, channel_catalog second, 0-yield wikidata gets minimal floor only
    expect(byKey.get('public_web')!.allocatedQuota).toBeGreaterThan(byKey.get('channel_catalog')!.allocatedQuota);
    expect(byKey.get('channel_catalog')!.allocatedQuota).toBeGreaterThan(byKey.get('wikidata')!.allocatedQuota);
    expect(byKey.get('wikidata')!.allocatedQuota).toBeGreaterThanOrEqual(1);
    expect(byKey.get('wikidata')!.allocatedQuota).toBeLessThanOrEqual(2);
    expect(byKey.get('wikidata')!.tier).toBe('low_yield_noise');
    expect(byKey.get('public_web')!.tier).toBe('high_yield');
  });

  it('protects cold-start untested channels from starvation with at least exploration floor', () => {
    const sources: SourceYieldInput[] = [
      { providerKey: 'public_web', recalledCandidates: 50, finalQualifiedLeads: 20 },
      { providerKey: 'ted', recalledCandidates: 0, finalQualifiedLeads: 0 },
      { providerKey: 'directory', recalledCandidates: 2, finalQualifiedLeads: 0 },
    ];

    const plan = allocateSourceQueryQuotas({
      sources,
      totalQuota: 15,
      minExplorationShare: 0.15,
    });

    const byKey = new Map(plan.allocations.map((a) => [a.providerKey, a]));
    expect(plan.allocations.reduce((s, a) => s + a.allocatedQuota, 0)).toBe(15);
    expect(byKey.get('ted')!.allocatedQuota).toBeGreaterThanOrEqual(1);
    expect(byKey.get('ted')!.tier).toBe('cold_start');
    expect(byKey.get('directory')!.allocatedQuota).toBeGreaterThanOrEqual(1);
    expect(byKey.get('directory')!.tier).toBe('cold_start');
  });

  it('handles empty sources or zero quota gracefully and formats a readable planner note', () => {
    expect(allocateSourceQueryQuotas({ sources: [], totalQuota: 10 }).allocations).toEqual([]);
    const plan = allocateSourceQueryQuotas({
      sources: [
        { providerKey: 'public_web', recalledCandidates: 20, finalQualifiedLeads: 6 },
        { providerKey: 'wikidata', recalledCandidates: 30, finalQualifiedLeads: 0 },
      ],
      totalQuota: 10,
    });
    const note = formatSourceYieldAllocationNote(plan);
    expect(note).toContain('public_web');
    expect(note).toContain('wikidata');
    expect(note).toContain('30.0%');
    expect(note).toContain('0.0%');
  });
});

describe('Wave 4 Pillar 5.1 — Platform-Level Source-Yield Thompson Sampling Bandit', () => {
  it('normalizes zero-PII (country, industryCode, sourceKey) strata and strips emails', () => {
    const stratum = normalizeBanditStratum({
      country: ' de ',
      industryCode: 'Solar PV Wholesale alice@example.de',
      sourceKey: 'Public_Web',
    });
    expect(stratum.country).toBe('DE');
    expect(stratum.sourceKey).toBe('public_web');
    expect(stratum.industryCode).not.toContain('@');
    expect(stratum.industryCode).not.toContain('alice');
  });

  it('produces deterministic Beta draws with a fixed seed and higher draws for stronger posteriors', () => {
    const rngA = createSeededPrng(20261129);
    const rngB = createSeededPrng(20261129);
    const drawA = sampleBetaDistribution(20, 4, rngA);
    const drawB = sampleBetaDistribution(20, 4, rngB);
    expect(drawA).toBe(drawB);
    expect(drawA).toBeGreaterThan(0);
    expect(drawA).toBeLessThan(1);

    const rngMean = createSeededPrng(42);
    let strongSum = 0;
    let weakSum = 0;
    for (let i = 0; i < 60; i += 1) {
      strongSum += sampleBetaDistribution(30, 5, rngMean);
      weakSum += sampleBetaDistribution(3, 30, rngMean);
    }
    expect(strongSum / 60).toBeGreaterThan(0.75);
    expect(weakSum / 60).toBeLessThan(0.2);
  });

  it('allocates 85% exploit to high-ROI sources and 15% explore to under-sampled sources with floor/ceiling bounds and RMB ¥ note', () => {
    const arms: BanditSourceArmInput[] = [
      {
        country: 'DE',
        industryCode: 'solar_pv',
        sourceKey: 'public_web',
        totalAttempts: 40,
        recalledCandidates: 120,
        matchedCompanies: 48,
        validEmailContacts: 30,
        failedAttempts: 1,
        costMicrousd: 880_000,
      },
      {
        country: 'DE',
        industryCode: 'solar_pv',
        sourceKey: 'google_places',
        totalAttempts: 35,
        recalledCandidates: 90,
        matchedCompanies: 20,
        validEmailContacts: 8,
        failedAttempts: 2,
        costMicrousd: 2_465_000,
      },
      {
        country: 'DE',
        industryCode: 'solar_pv',
        sourceKey: 'directory',
        totalAttempts: 1, // under-sampled -> explore candidate
        recalledCandidates: 2,
        matchedCompanies: 0,
        validEmailContacts: 0,
        failedAttempts: 0,
        costMicrousd: 15_000,
      },
      {
        country: 'DE',
        industryCode: 'solar_pv',
        sourceKey: 'model_web_search',
        totalAttempts: 25,
        recalledCandidates: 4,
        matchedCompanies: 0,
        validEmailContacts: 0,
        failedAttempts: 22, // high failure rate -> deprioritized
        costMicrousd: 1_640_000,
      },
      {
        country: 'DE',
        industryCode: 'solar_pv',
        sourceKey: 'trade_fair',
        totalAttempts: 10,
        recalledCandidates: 10,
        matchedCompanies: 5,
        validEmailContacts: 3,
        failedAttempts: 0,
        costMicrousd: 0,
        enabled: false,
      },
    ];

    const planA = allocateBanditSourceQuotas({
      arms,
      totalQuota: 20,
      country: 'DE',
      industryCode: 'solar_pv',
      exploitShare: 0.85,
      exploreShare: 0.15,
      seed: 'wave4-seed-de-solar',
    });
    const planB = allocateBanditSourceQuotas({
      arms,
      totalQuota: 20,
      country: 'DE',
      industryCode: 'solar_pv',
      exploitShare: 0.85,
      exploreShare: 0.15,
      seed: 'wave4-seed-de-solar',
    });
    expect(planA).toEqual(planB);
    expect(planA.exploitSlots).toBe(17);
    expect(planA.exploreSlots).toBe(3);

    const totalAllocated = planA.allocations.reduce((sum, a) => sum + a.allocatedQuota, 0);
    expect(totalAllocated).toBe(20);

    const byKey = new Map(planA.allocations.map((a) => [a.sourceKey, a]));
    // Disabled arm receives 0
    expect(byKey.get('trade_fair')!.allocatedQuota).toBe(0);
    expect(byKey.get('trade_fair')!.banditTier).toBe('disabled_excluded');
    // High-ROI public_web leads while respecting ceiling (<= 65% of 20 = 13)
    expect(byKey.get('public_web')!.allocatedQuota).toBeGreaterThan(byKey.get('google_places')!.allocatedQuota);
    expect(byKey.get('public_web')!.allocatedQuota).toBeLessThanOrEqual(13);
    // Under-sampled directory receives exploration quota so it never starves
    expect(byKey.get('directory')!.allocatedQuota).toBeGreaterThanOrEqual(1);
    expect(byKey.get('directory')!.banditTier).toBe('explore_undersampled');
    // High-failure-rate arm is auto-deprioritized
    expect(byKey.get('model_web_search')!.banditTier).toBe('deprioritized_failing');
    expect(byKey.get('model_web_search')!.allocatedQuota).toBeLessThanOrEqual(2);

    const note = formatBanditAllocationNote(planA);
    expect(note).toContain('¥');
    expect(note).not.toContain('$');
    expect(note).toContain('public_web');
  });

  it('loads zero-PII source yield arms safely from SQL and includes cold-start providers', async () => {
    const queryRaw = vi.fn(async () => [
      {
        provider_key: 'public_web',
        provider_status: 'ENABLED',
        circuit_status: 'CLOSED',
        recalled_candidates: 40n,
        matched_companies: 18n,
        valid_email_contacts: 9n,
        cost_microusd: 1_000_000n,
        total_attempts: 12n,
        failed_attempts: 1n,
      },
    ]);
    const arms = await loadBanditSourceYieldArms(
      { $queryRaw: queryRaw } as never,
      {
        workspaceId: '10000000-0000-4000-8000-000000000001',
        country: 'DE',
        industryCode: 'solar',
        providerKeys: ['public_web', 'directory'],
      },
    );
    expect(arms).toHaveLength(2);
    expect(arms.find((a) => a.sourceKey === 'public_web')).toMatchObject({
      totalAttempts: 12,
      recalledCandidates: 40,
      matchedCompanies: 18,
      validEmailContacts: 9,
      enabled: true,
    });
    // Cold-start source included with 0 attempts so Bandit can explore it
    expect(arms.find((a) => a.sourceKey === 'directory')).toMatchObject({
      totalAttempts: 0,
      recalledCandidates: 0,
    });
  });
});
