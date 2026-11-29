import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import type { PlanQueryShape } from '../discovery/icp-to-cpv';
import {
  applyAdaptivePostPlanning,
  loadAdaptiveQueryPlanSignals,
  resolveAdaptiveBanditPlan,
} from './icp-query-plan-adaptive';

describe('icp-query-plan-adaptive (streaming Bandit & Query Coverage wiring)', () => {
  it('activates Bandit and Coverage Ledger end-to-end on a multi-country streaming-only ICP', async () => {
    const planQueries: PlanQueryShape[] = [
      {
        source_class: 'industry_data',
        filters: { source_hint: 'google_places', country: 'DE', industry: 'solar pv' },
        keywords: ['Photovoltaik Großhandel', 'Solarteur'],
        rationale: 'DE Google Places',
        priority: 1,
      },
      {
        source_class: 'public_intelligence',
        filters: { source_hint: 'public_web', country: 'DE', industry: 'solar pv' },
        keywords: ['Solarmodule Fachgroßhandel', 'PV EPC'],
        rationale: 'DE Public Web',
        priority: 2,
      },
    ];

    // Mock tx.$queryRaw for the 4 parallel calls:
    // 1. loadBanditSourceYieldArms v3 -> []
    // 2. loadQueryCoverageHistory v3 -> []
    // 3. loadBanditSourceYieldArms streaming -> run + outcomes
    // 4. loadQueryCoverageHistory streaming -> repeated exhausted runs
    const queryRaw = vi.fn(async (sql: { strings?: readonly string[] }) => {
      const text = sql?.strings?.join(' ') ?? '';
      if (text.includes('FROM source_yield_ledger') && !text.includes('streaming_runs')) {
        return [];
      }
      if (text.includes('FROM discovery_query_receipt r')) {
        return [];
      }
      if (text.includes('streaming_runs')) {
        return [
          {
            row_kind: 'streaming_run',
            run_id: 'run-5',
            include_attempts: true,
            stats: {
              perQuery: {
                q_gp: { queryOrdinal: 0, providers: ['google_places'], accepted: 38, rejected: 2, quarantined: 0, duplicate: 0, costCents: 12 },
                q_pw: { queryOrdinal: 1, providers: ['public_web'], accepted: 15, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
                q_cc1: { queryOrdinal: 2, providers: ['channel_catalog'], accepted: 0, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
                q_cc2: { queryOrdinal: 3, providers: ['channel_catalog'], accepted: 0, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
                q_cc3: { queryOrdinal: 4, providers: ['channel_catalog'], accepted: 0, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
                q_cc4: { queryOrdinal: 5, providers: ['channel_catalog'], accepted: 0, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
                q_cc5: { queryOrdinal: 6, providers: ['channel_catalog'], accepted: 0, rejected: 0, quarantined: 0, duplicate: 0, costCents: 0 },
              },
            },
            provider_key: null,
            provider_status: null,
            circuit_status: null,
            matched_companies: 0n,
            valid_email_contacts: 0n,
          },
          {
            row_kind: 'streaming_outcome',
            run_id: null,
            include_attempts: false,
            stats: null,
            provider_key: 'google_places',
            provider_status: 'ENABLED',
            circuit_status: 'CLOSED',
            matched_companies: 24n,
            valid_email_contacts: 7n,
          },
          {
            row_kind: 'streaming_outcome',
            run_id: null,
            include_attempts: false,
            stats: null,
            provider_key: 'public_web',
            provider_status: 'ENABLED',
            circuit_status: 'CLOSED',
            matched_companies: 8n,
            valid_email_contacts: 5n,
          },
          {
            row_kind: 'streaming_outcome',
            run_id: null,
            include_attempts: false,
            stats: null,
            provider_key: 'channel_catalog',
            provider_status: 'ENABLED',
            circuit_status: 'CLOSED',
            matched_companies: 0n,
            valid_email_contacts: 0n,
          },
        ];
      }
      if (text.includes('candidate_runs')) {
        return [
          {
            run_id: 'run-1',
            queries: planQueries,
            stats: { perQuery: { q0: { queryOrdinal: 0, providers: ['google_places'], accepted: 40, duplicate: 0, costCents: 12 } } },
            provider_outcomes: { google_places: { netNew: 35, existingDup: 5, linkedTotal: 40 } },
            created_at: new Date('2026-11-28T01:00:00Z'),
          },
          {
            run_id: 'run-2',
            queries: planQueries,
            stats: { perQuery: { q0: { queryOrdinal: 0, providers: ['google_places'], accepted: 38, duplicate: 0, costCents: 12 } } },
            provider_outcomes: { google_places: { netNew: 0, existingDup: 38, linkedTotal: 38 } },
            created_at: new Date('2026-11-29T01:00:00Z'),
          },
        ];
      }
      return [];
    });

    const signals = await loadAdaptiveQueryPlanSignals(
      { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient,
      {
        workspaceId: '06832e39-fc47-4a2b-a2de-9743ede0c2f7',
        icpId: '59d03eea-bcb1-4fa9-b2da-ab749ed0263a',
        icp: {
          targetMarkets: ['DE', 'GB', 'NL'],
          companyAttributes: { industry: ['Solar PV distribution'] },
        },
        providerKeys: ['google_places', 'public_web', 'channel_catalog'],
      },
    );

    expect(signals.targetCountryIso2s).toEqual(['DE', 'GB', 'NL']);
    expect(signals.banditArms.length).toBeGreaterThanOrEqual(3);
    expect(signals.coverageHistory.length).toBe(1);

    const { banditPlan, sourceBudgets, promptNotes } = resolveAdaptiveBanditPlan(
      signals,
      { google_places: 10, channel_catalog: 10 },
      3,
    );

    expect(banditPlan).toBeDefined();
    expect(banditPlan!.country).toBe('GLOBAL');
    expect(sourceBudgets.channel_catalog).toBe(0);
    expect(sourceBudgets.google_places).toBeGreaterThan(0);
    expect(promptNotes).toContain('¥');
    expect(promptNotes).not.toContain('$');
    expect(promptNotes).toContain('历史查询覆盖账本');

    const postPlanned = applyAdaptivePostPlanning(planQueries, signals, banditPlan);
    const joinedRationales = postPlanned.map((q) => q.rationale ?? '').join('\n');
    expect(joinedRationales).toContain('[bandit_allocator]');
    expect(joinedRationales).toContain('[coverage_ledger]');
    expect(joinedRationales).toContain('¥');
    expect(joinedRationales).not.toContain('$');
  });

  it('preserves single-country stratum code when ICP targets one market', async () => {
    const queryRaw = vi.fn(async () => []);
    const signals = await loadAdaptiveQueryPlanSignals(
      { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient,
      {
        workspaceId: '10000000-0000-4000-8000-000000000001',
        icpId: '20000000-0000-4000-8000-000000000001',
        icp: {
          targetMarkets: ['DE'],
          companyAttributes: { industry: 'Solar PV' },
        },
        providerKeys: ['public_web'],
      },
    );
    expect(signals.targetCountryIso2s).toEqual(['DE']);
    expect(signals.banditArms[0]?.country).toBe('DE');
  });
});
