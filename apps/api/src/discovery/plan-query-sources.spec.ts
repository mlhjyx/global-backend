import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModelGateway } from '../model-gateway/model-gateway';
import {
  MAX_DISCOVERY_PLAN_QUERIES,
  MAX_DISCOVERY_PROVIDER_RECORDS,
  MAX_QUERY_PLANNER_QUERIES,
} from './execution-envelope';
import { DiscoveryProviderRegistry } from './provider.registry';
import {
  PLANNER_SOURCE_GUIDE,
  SYSTEM_PLANNED_SOURCE_KEYS,
  applyBanditSourceBudgets,
  cheapFirstMode,
  countLineageGatedColdPaths,
  hasPlannableSource,
  icpMatchesRegisteredFairs,
  isSourceRunnable,
  planQueryRoutes,
  planQuerySkipReason,
  planQuerySourceHints,
  plannerSourcePrompt,
  plannerVisibleSources,
  loadRegistryFrameCountries,
  normalizePlanQueryCountries,
  routePlannerQueries,
  scaleEstimatedVolume,
  sourceQueryBudgetConfig,
  sourceQueryBudgets,
  withBanditAllocationNote,
  withCheapFirstShadowNote,
  withDroppedQueryNote,
  withSourceCoverage,
  type CompanyDiscoverySource,
} from './plan-query-sources';
import { allocateBanditSourceQuotas } from './source-yield-allocator';

/**
 * What a registry built with a model gateway registers, in registration order.
 * Only public_web, directory and trade_fair declare governed company lineage;
 * registry_frame is registered but lineage-less by design until the local_query
 * contract extension is approved (docs/superpowers/plans/2026-11-09-registry-frame-local-lineage.md).
 */
const REGISTERED: readonly CompanyDiscoverySource[] = Object.freeze([
  { sourceClass: 'public_intelligence', providerKey: 'public_web', hasCompanyLineage: true },
  { sourceClass: 'industry_data', providerKey: 'public_web', hasCompanyLineage: true },
  { sourceClass: 'industry_data', providerKey: 'directory', hasCompanyLineage: true },
  { sourceClass: 'company_registry', providerKey: 'wikidata', hasCompanyLineage: false },
  { sourceClass: 'industry_data', providerKey: 'wikidata', hasCompanyLineage: false },
  { sourceClass: 'industry_data', providerKey: 'openstreetmap', hasCompanyLineage: false },
  { sourceClass: 'industry_data', providerKey: 'trade_fair', hasCompanyLineage: true },
  { sourceClass: 'public_intelligence', providerKey: 'ted', hasCompanyLineage: false },
  { sourceClass: 'public_intelligence', providerKey: 'openfda', hasCompanyLineage: false },
  // T3-09：本地 frame 枚举注册为 company_registry 源；血缘声明获批前恒被闸门排除。
  { sourceClass: 'company_registry', providerKey: 'registry_frame', hasCompanyLineage: false },
]);
const only = (...keys: string[]) =>
  REGISTERED.filter((source) => keys.includes(source.providerKey));
/** The registered sources as they would be once `keys` declared governed lineage too. */
const withLineage = (...keys: string[]): CompanyDiscoverySource[] =>
  REGISTERED.map((source) =>
    keys.includes(source.providerKey) ? { ...source, hasCompanyLineage: true } : source);
const LINEAGE_LESS = ['wikidata', 'openstreetmap', 'ted', 'openfda'] as const;

function query(
  sourceClass: string,
  filters: Record<string, unknown> = {},
  priority = 2,
) {
  return {
    source_class: sourceClass,
    filters,
    keywords: ['Kreiselpumpen'],
    rationale: 'synthetic',
    priority,
  };
}

describe('plan query source hints', () => {
  it.each([
    [undefined, []],
    [null, []],
    ['', []],
    ['   ', []],
    [' Public_Web ', ['public_web']],
    [['wikidata', 'TED', 'wikidata'], ['wikidata', 'ted']],
    [[], []],
  ])('reads %j as %j', (hint, expected) => {
    expect(planQuerySourceHints({ source_hint: hint })).toEqual(expected);
  });

  it.each([42, true, { key: 'public_web' }, ['public_web', 7]])(
    'treats an unusable hint %j as naming no source at all',
    (hint) => {
      expect(planQuerySourceHints({ source_hint: hint })).toBeNull();
    },
  );

  it('reads no hint from missing or non-object filters', () => {
    expect(planQuerySourceHints(undefined)).toEqual([]);
    expect(planQuerySourceHints(null)).toEqual([]);
  });
});

describe('plan query routing (the executor rule)', () => {
  it('routes a query without a hint to every source of its class, in registry order', () => {
    expect(planQueryRoutes(query('industry_data'), REGISTERED).map((s) => s.providerKey)).toEqual([
      'public_web', 'directory', 'wikidata', 'openstreetmap', 'trade_fair',
    ]);
  });

  it('narrows to the named source, exactly or by a legacy partial hint', () => {
    expect(planQueryRoutes(query('company_registry', { source_hint: 'wikidata' }), REGISTERED))
      .toEqual([{ sourceClass: 'company_registry', providerKey: 'wikidata', hasCompanyLineage: false }]);
    expect(planQueryRoutes(query('industry_data', { source_hint: 'wiki' }), REGISTERED))
      .toEqual([{ sourceClass: 'industry_data', providerKey: 'wikidata', hasCompanyLineage: false }]);
  });

  it('routes a company_registry query to both registered sources and pins registry_frame as lineage-gated (T3-09)', () => {
    expect(planQueryRoutes(query('company_registry'), REGISTERED).map((s) => s.providerKey)).toEqual([
      'wikidata', 'registry_frame',
    ]);
    expect(planQueryRoutes(query('company_registry', { source_hint: 'registry_frame' }), REGISTERED))
      .toEqual([{ sourceClass: 'company_registry', providerKey: 'registry_frame', hasCompanyLineage: false }]);
    // 当前治理下这是**预期**行为（零出网无 durable 回执）；执行面等 local_query 变体获批。
    expect(planQuerySkipReason(query('company_registry', { source_hint: 'registry_frame' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
  });

  it('never routes across source classes or for an unusable hint', () => {
    expect(planQueryRoutes(query('company_registry', { source_hint: 'public_web' }), REGISTERED)).toEqual([]);
    expect(planQueryRoutes(query('trade_data'), REGISTERED)).toEqual([]);
    expect(planQueryRoutes(query('public_intelligence', { source_hint: 3 }), REGISTERED)).toEqual([]);
  });

  it('names a registered but unavailable source DISABLED and anything else UNKNOWN', () => {
    expect(planQuerySkipReason(query('industry_data', { source_hint: 'directory' }), REGISTERED))
      .toBe('SOURCE_DISABLED');
    expect(planQuerySkipReason(query('public_intelligence'), REGISTERED)).toBe('SOURCE_DISABLED');
    expect(planQuerySkipReason(query('trade_data'), REGISTERED)).toBe('SOURCE_UNKNOWN');
    expect(planQuerySkipReason(query('b2b_company_person'), REGISTERED)).toBe('SOURCE_UNKNOWN');
    expect(planQuerySkipReason(query('public_intelligence', { source_hint: 'missing' }), REGISTERED))
      .toBe('SOURCE_UNKNOWN');
    expect(planQuerySkipReason(query('public_intelligence', { source_hint: [1] }), REGISTERED))
      .toBe('SOURCE_UNKNOWN');
  });

  it('names a source without governed lineage LINEAGE_UNAVAILABLE, ENABLED or not', () => {
    expect(planQuerySkipReason(query('company_registry', { source_hint: 'wikidata' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
    expect(planQuerySkipReason(query('industry_data', { source_hint: 'openstreetmap' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
    expect(planQuerySkipReason(query('public_intelligence', { source_hint: 'ted' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
    expect(planQuerySkipReason(query('public_intelligence', { source_hint: 'openfda' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
    // A class only lineage-less sources serve, and a legacy partial hint naming one of them.
    expect(planQuerySkipReason(query('company_registry'), REGISTERED)).toBe('SOURCE_LINEAGE_UNAVAILABLE');
    expect(planQuerySkipReason(query('industry_data', { source_hint: 'wiki' }), REGISTERED))
      .toBe('SOURCE_LINEAGE_UNAVAILABLE');
    // Once a source declares lineage, an unrouted query on it is DISABLED again.
    expect(planQuerySkipReason(query('company_registry', { source_hint: 'wikidata' }), withLineage('wikidata')))
      .toBe('SOURCE_DISABLED');
  });

  it('counts each ENABLED cold-path source the lineage gate keeps out of the plan', () => {
    const ted = { sourceClass: 'public_intelligence' as const, providerKey: 'ted' };
    const fda = { sourceClass: 'public_intelligence' as const, providerKey: 'openfda' };
    const dropped = Object.freeze({ SOURCE_DISABLED: 1 });

    expect(countLineageGatedColdPaths(dropped, only('public_web', 'ted', 'openfda'), [ted, fda]))
      .toEqual({ SOURCE_DISABLED: 1, SOURCE_LINEAGE_UNAVAILABLE: 2 });
    // A switched-off cold-path source is not gated, and one with lineage runs.
    expect(countLineageGatedColdPaths(dropped, only('public_web'), [ted, fda])).toBe(dropped);
    expect(countLineageGatedColdPaths(
      { SOURCE_LINEAGE_UNAVAILABLE: 1 },
      withLineage('ted').filter((source) => ['ted', 'openfda'].includes(source.providerKey)),
      [ted, fda],
    )).toEqual({ SOURCE_LINEAGE_UNAVAILABLE: 2 });
  });

  it('runs a cold-path source only while it is ENABLED and declares governed lineage', () => {
    const ted = { sourceClass: 'public_intelligence' as const, providerKey: 'ted' };
    const enabledWithLineage = withLineage('ted')
      .filter((source) => ['public_web', 'ted'].includes(source.providerKey));
    expect(isSourceRunnable(only('public_web', 'ted'), ted)).toBe(false);
    expect(isSourceRunnable(enabledWithLineage, ted)).toBe(true);
    expect(isSourceRunnable(only('public_web'), ted)).toBe(false);
  });
});

describe('planner query routing (BI-30)', () => {
  it('keeps only queries for ENABLED sources and writes each one its exact source', () => {
    const planned = [
      query('public_intelligence'),
      query('industry_data', { industry: 'pumps', source_hint: 'directory' }),
      query('industry_data', { source_hint: 'trade_fair' }),
      query('trade_data'),
      query('b2b_company_person'),
      query('industry_data', { source_hint: 'Public_Web', country: 'DE' }),
    ];

    const routed = routePlannerQueries(planned, { enabled: only('public_web'), registered: REGISTERED });

    expect(routed.queries).toEqual([
      { ...planned[0], filters: { source_hint: 'public_web' } },
      { ...planned[5], filters: { source_hint: 'public_web', country: 'DE' } },
    ]);
    expect(routed.dropped).toEqual({ SOURCE_DISABLED: 2, SOURCE_UNKNOWN: 2 });
    expect(routed.keptModelQueries).toBe(2);
  });

  it('leaves TED and openFDA to the cold path even while they are ENABLED', () => {
    const planned = [
      query('public_intelligence', { source_hint: 'ted' }),
      query('public_intelligence', { source_hint: 'openfda' }),
      query('public_intelligence'),
    ];

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'ted', 'openfda'),
      registered: REGISTERED,
    });

    expect(routed.queries.map((q) => q.filters.source_hint)).toEqual(['public_web']);
    expect(routed.dropped).toEqual({ SOURCE_SYSTEM_PLANNED: 2 });
  });

  it('gives a query without a hint one copy per ENABLED source of its class', () => {
    const planned = [query('industry_data', { industry: 'pumps' }, 3)];

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory', 'trade_fair'),
      registered: REGISTERED,
    });

    expect(routed.queries).toEqual([
      { ...planned[0], filters: { industry: 'pumps', source_hint: 'public_web' } },
      { ...planned[0], filters: { industry: 'pumps', source_hint: 'directory' } },
      { ...planned[0], filters: { industry: 'pumps', source_hint: 'trade_fair' } },
    ]);
    expect(routed.dropped).toEqual({});
    expect(routed.keptModelQueries).toBe(1);
  });

  it('never plans an ENABLED source without governed lineage and counts why (lineage gate)', () => {
    const planned = [
      query('company_registry', { industry: 'pumps', source_hint: 'wikidata' }),
      query('industry_data', { source_hint: 'openstreetmap' }),
      query('company_registry'),
      query('industry_data', { industry: 'pumps' }),
    ];

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', ...LINEAGE_LESS),
      registered: REGISTERED,
    });

    // The hint-less industry query keeps its public_web copy and gets none for Wikidata or OSM.
    expect(routed.queries).toEqual([
      { ...planned[3], filters: { industry: 'pumps', source_hint: 'public_web' } },
    ]);
    expect(routed.dropped).toEqual({ SOURCE_LINEAGE_UNAVAILABLE: 3 });
    expect(routed.keptModelQueries).toBe(1);
  });

  it('plans a source again once it declares governed lineage', () => {
    const registered = withLineage('wikidata');

    const routed = routePlannerQueries([query('company_registry', { source_hint: 'wikidata' })], {
      enabled: registered.filter((source) => source.providerKey === 'wikidata'),
      registered,
    });

    expect(routed.queries.map((q) => q.filters.source_hint)).toEqual(['wikidata']);
    expect(routed.dropped).toEqual({});
  });

  it('keeps the most urgent copies within the planner query ceiling', () => {
    const planned = Array.from({ length: MAX_QUERY_PLANNER_QUERIES }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }, index === 0 ? 1 : 5));

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory'),
      registered: REGISTERED,
    });

    expect(routed.queries).toHaveLength(MAX_QUERY_PLANNER_QUERIES);
    expect(routed.dropped).toEqual({ PLAN_QUERY_CAP: MAX_QUERY_PLANNER_QUERIES });
    expect(routed.queries[0]).toMatchObject({ priority: 1, filters: { source_hint: 'public_web' } });
    expect(routed.queries[1]).toMatchObject({ priority: 1, filters: { source_hint: 'directory' } });
    expect(routed.queries.at(-1)).toMatchObject({ filters: { area_name: 'area-31', source_hint: 'directory' } });
    expect(routed.keptModelQueries).toBe(32);
  });

  it('never mutates the planner output', () => {
    const planned = [query('public_intelligence', { industry: 'pumps' })];
    const snapshot = structuredClone(planned);

    routePlannerQueries(planned, { enabled: only('public_web'), registered: REGISTERED });

    expect(planned).toEqual(snapshot);
  });
});

describe('cheap-first source priority (Q33②, PR-1)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('parses the switch defensively with shadow as the default', () => {
    expect(cheapFirstMode(undefined)).toBe('shadow');
    expect(cheapFirstMode(' enforce ')).toBe('enforce');
    expect(cheapFirstMode('OFF')).toBe('off');
    expect(cheapFirstMode('banana')).toBe('shadow');
  });

  it('keeps structured copies over public_web when trimming to the ceiling (enforce)', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    const planned = Array.from({ length: MAX_QUERY_PLANNER_QUERIES }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }, 5));

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory'),
      registered: REGISTERED,
    });

    expect(routed.queries).toHaveLength(MAX_QUERY_PLANNER_QUERIES);
    expect(new Set(routed.queries.map((q) => q.filters.source_hint))).toEqual(new Set(['directory']));
    expect(routed.dropped).toEqual({ PLAN_QUERY_CAP: MAX_QUERY_PLANNER_QUERIES });
    vi.unstubAllEnvs();
  });

  it('prefers the local registry_frame copy over wikidata when trimming (priority 5 < 10) (T3-09)', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    // 血缘获批后的形态：两个 company_registry 源都可路由，查询帽只容一条副本。
    const enabled = withLineage('wikidata', 'registry_frame').filter(
      (source) => source.sourceClass === 'company_registry',
    );
    const routed = routePlannerQueries(
      [query('company_registry', {}, 5)],
      { enabled, registered: REGISTERED },
      1,
    );
    expect(routed.queries.map((q) => q.filters.source_hint)).toEqual(['registry_frame']);
    vi.unstubAllEnvs();
  });

  it('keeps the legacy selection but reports what cheap-first would replace (shadow, default)', () => {
    const planned = Array.from({ length: 33 }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }, 5));

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory'),
      registered: REGISTERED,
    });

    expect(routed.queries.map((q) => q.filters.source_hint).slice(0, 2)).toEqual([
      'public_web',
      'directory',
    ]);
    expect(routed.cheapFirstShadow?.replacedCopies ?? 0).toBeGreaterThan(0);
  });

  it('leaves the plan and the shadow report untouched when the switch is off', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'off');
    const planned = Array.from({ length: 33 }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }, 5));

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory'),
      registered: REGISTERED,
    });

    expect(routed.cheapFirstShadow).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('drops copies beyond a source query budget when enforcing', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    const planned = Array.from({ length: 6 }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }, index + 1));

    const routed = routePlannerQueries(planned, {
      enabled: only('directory'),
      registered: REGISTERED,
      sourceBudgets: { directory: 2 },
    });

    expect(routed.queries.map((q) => q.filters.area_name)).toEqual(['area-0', 'area-1']);
    expect(routed.dropped).toEqual({ SOURCE_QUERY_BUDGET: 4 });
    vi.unstubAllEnvs();
  });

  it('never applies a query budget to public_web (the fallback source)', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    const planned = Array.from({ length: 6 }, (_, index) =>
      query('public_intelligence', { area_name: `area-${index}` }));

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web'),
      registered: REGISTERED,
      sourceBudgets: { public_web: 2 },
    });

    expect(routed.queries).toHaveLength(6);
    vi.unstubAllEnvs();
  });

  it('reports budget drops in shadow without applying them', () => {
    const planned = Array.from({ length: 6 }, (_, index) =>
      query('industry_data', { area_name: `area-${index}` }));

    const routed = routePlannerQueries(planned, {
      enabled: only('directory'),
      registered: REGISTERED,
      sourceBudgets: { directory: 2 },
    });

    expect(routed.queries).toHaveLength(6);
    expect(routed.cheapFirstShadow?.budgetDropped ?? 0).toBe(4);
  });

  it('computes the shadow replacement count on the post-budget copies, matching enforce', () => {
    const planned = Array.from({ length: 10 }, () => query('industry_data'));
    const sources = {
      enabled: only('public_web', 'directory', 'trade_fair'),
      registered: REGISTERED,
      sourceBudgets: { directory: 1, trade_fair: 1 },
    };

    // 10 queries × 3 sources = 30 copies; budgets drop 18, leaving 12; cap 8 then trims 4.
    // The pre-budget array would report 5 replacements that enforce never makes.
    const shadow = routePlannerQueries(planned, sources, 8);
    expect(shadow.queries).toHaveLength(8);
    expect(shadow.cheapFirstShadow).toEqual({ replacedCopies: 0, budgetDropped: 18 });

    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    const enforce = routePlannerQueries(planned, sources, 8);
    expect(enforce.queries).toHaveLength(8);
    expect(enforce.dropped).toEqual({ SOURCE_QUERY_BUDGET: 18, PLAN_QUERY_CAP: 4 });
    expect(enforce.cheapFirstShadow).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('derives budgets: structured sources capped, trial sources tighter, public_web exempt', () => {
    const config = sourceQueryBudgetConfig({} as NodeJS.ProcessEnv);
    const budgets = sourceQueryBudgets(new Set(['directory']), config, [
      'directory',
      'wikidata',
      'public_web',
    ]);

    expect(budgets.directory).toBe(1);
    expect(budgets.wikidata).toBe(4);
    expect(budgets.public_web).toBeUndefined();
  });

  it('parses the budget knobs with safe defaults and clamps', () => {
    expect(sourceQueryBudgetConfig({} as NodeJS.ProcessEnv)).toEqual({
      structuredRunCap: 100,
      trialMaxCompanies: 20,
      trialMaxRuns: 10,
    });
    expect(
      sourceQueryBudgetConfig({
        DISCOVERY_STRUCTURED_SOURCE_RUN_CAP: '50',
        DISCOVERY_TRIAL_MAX_COMPANIES: '25',
        DISCOVERY_TRIAL_MAX_RUNS: '5',
      } as NodeJS.ProcessEnv),
    ).toEqual({ structuredRunCap: 50, trialMaxCompanies: 25, trialMaxRuns: 5 });
    expect(
      sourceQueryBudgetConfig({
        DISCOVERY_STRUCTURED_SOURCE_RUN_CAP: 'banana',
        DISCOVERY_TRIAL_MAX_COMPANIES: '-3',
        DISCOVERY_TRIAL_MAX_RUNS: '0',
      } as NodeJS.ProcessEnv),
    ).toEqual({ structuredRunCap: 100, trialMaxCompanies: 20, trialMaxRuns: 10 });
    // parseInt would silently truncate these to a prefix (1e3→1, 100abc→100): malformed values
    // must fall back to the defaults instead of shrinking the budget.
    expect(
      sourceQueryBudgetConfig({
        DISCOVERY_STRUCTURED_SOURCE_RUN_CAP: '1e3',
        DISCOVERY_TRIAL_MAX_COMPANIES: '100abc',
        DISCOVERY_TRIAL_MAX_RUNS: '1_000',
      } as NodeJS.ProcessEnv),
    ).toEqual({ structuredRunCap: 100, trialMaxCompanies: 20, trialMaxRuns: 10 });
  });

  it('gives a structured source zero queries when its company cap is below one query of records', () => {
    const budgets = sourceQueryBudgets(
      new Set(),
      { structuredRunCap: 10, trialMaxCompanies: 20, trialMaxRuns: 10 },
      ['directory'],
    );

    // §11 formula floor(10 / 25) = 0: the operator asked for fewer companies than one query yields.
    expect(budgets.directory).toBe(0);
  });

  it('去帽模式（DISCOVERY_UNCAPPED=on）：默认预算换算回每源 66 条查询，永不先于余额收紧', () => {
    const on = { DISCOVERY_UNCAPPED: 'on' } as NodeJS.ProcessEnv;
    const config = sourceQueryBudgetConfig(on);

    expect(config).toEqual({
      structuredRunCap: MAX_DISCOVERY_PLAN_QUERIES * MAX_DISCOVERY_PROVIDER_RECORDS,
      trialMaxCompanies: MAX_DISCOVERY_PLAN_QUERIES * MAX_DISCOVERY_PROVIDER_RECORDS,
      trialMaxRuns: 1_000_000,
    });
    const budgets = sourceQueryBudgets(
      new Set(['directory']),
      config,
      ['directory', 'wikidata', 'public_web'],
    );
    // floor(66×records / records) = 66 = 单源最大副本数：预算不裁剪任何计划副本。
    expect(budgets.directory).toBe(MAX_DISCOVERY_PLAN_QUERIES);
    expect(budgets.wikidata).toBe(MAX_DISCOVERY_PLAN_QUERIES);
    expect(budgets.public_web).toBeUndefined();
  });

  it('去帽模式仍尊重显式 env 预算（运营者自选的更紧预算）', () => {
    const config = sourceQueryBudgetConfig({
      DISCOVERY_UNCAPPED: 'on',
      DISCOVERY_STRUCTURED_SOURCE_RUN_CAP: '50',
    } as NodeJS.ProcessEnv);

    expect(config.structuredRunCap).toBe(50);
    // 其余键独立解析：trial 缺省仍是去帽默认。
    expect(config.trialMaxCompanies).toBe(
      MAX_DISCOVERY_PLAN_QUERIES * MAX_DISCOVERY_PROVIDER_RECORDS,
    );
  });

  it('去帽模式下显式旧公司帽（400/50）按 25 家/查询换算并按目标国家数保底，零成本本地源不受试跑帽缩水', () => {
    const budgets = sourceQueryBudgets(
      new Set(['registry_frame', 'channel_catalog', 'wikidata', 'directory', 'google_places']),
      { structuredRunCap: 400, trialMaxCompanies: 50, trialMaxRuns: 1_000_000 },
      ['registry_frame', 'channel_catalog', 'wikidata', 'directory', 'google_places', 'public_web'],
      { uncapped: true, targetCountryCount: 10 },
    );

    // 零成本本地源直接用结构化帽：floor(400 / 25) = 16
    expect(budgets.registry_frame).toBe(16);
    expect(budgets.channel_catalog).toBe(16);
    // 试跑源原值 floor(50 / 25) = 2，在去帽多国场景下按 10 个目标国保底到 10（不再错算成 1）
    expect(budgets.wikidata).toBe(10);
    expect(budgets.directory).toBe(10);
    expect(budgets.google_places).toBe(10);
    expect(budgets.public_web).toBeUndefined();
  });

  it('多国查询触及单源预算时按国家轮询保底，不让单个国家占满全部配额', () => {
    vi.stubEnv('DISCOVERY_CHEAP_FIRST', 'enforce');
    const planned = [
      query('industry_data', { country: 'Germany', source_hint: 'directory' }, 1),
      query('industry_data', { country: 'DE', source_hint: 'directory' }, 2),
      query('industry_data', { country: 'Germany', source_hint: 'directory' }, 3),
      query('industry_data', { country: 'United Kingdom', source_hint: 'directory' }, 4),
      query('industry_data', { country: 'Netherlands', source_hint: 'directory' }, 5),
      query('industry_data', { country: 'Brazil', source_hint: 'directory' }, 6),
    ];

    const routed = routePlannerQueries(planned, {
      enabled: only('directory'),
      registered: REGISTERED,
      sourceBudgets: { directory: 4 },
    });

    expect(routed.queries.map((q) => q.filters.country)).toEqual([
      'Germany',
      'United Kingdom',
      'Netherlands',
      'Brazil',
    ]);
    expect(routed.dropped).toEqual({ SOURCE_QUERY_BUDGET: 2 });
    vi.unstubAllEnvs();
  });

  it('normalizePlanQueryCountries 将英文/中文单国名统一为两位 ISO 码并保留地区词', () => {
    const normalized = normalizePlanQueryCountries([
      query('company_registry', { country: 'Germany', source_hint: 'registry_frame' }, 1),
      query('company_registry', { country: 'United Kingdom', source_hint: 'companies_house_registry' }, 2),
      query('industry_data', { country: ['Germany', '德国', 'Netherlands'], source_hint: 'directory' }, 3),
      query('industry_data', { country: 'DACH', source_hint: 'directory' }, 4),
    ]);

    expect(normalized.map((q) => q.filters.country)).toEqual([
      'DE',
      'GB',
      ['DE', 'NL'],
      'DACH',
    ]);
  });

  it('writes the shadow replacement count onto the plan review note', () => {
    const queries = [query('industry_data', { source_hint: 'directory' })];
    const noted = withCheapFirstShadowNote(queries, { replacedCopies: 3, budgetDropped: 2 });

    expect(noted[0]?.rationale).toContain('[cheap-first shadow]');
    expect(noted[0]?.rationale).toContain('3');
    expect(noted[0]?.rationale).toContain('2');
  });
});

describe('planner source prompt (BI-30)', () => {
  it('lists only the ENABLED sources the planner may write, with their classes', () => {
    const prompt = plannerSourcePrompt(only('public_web'));

    expect(prompt).toContain('source_hint=public_web');
    expect(prompt).toContain('public_intelligence 或 industry_data');
    expect(prompt).toContain(PLANNER_SOURCE_GUIDE.public_web);
    for (const absent of ['wikidata', 'openstreetmap', 'directory', 'trade_fair', 'ted', 'openfda']) {
      expect(prompt).not.toContain(absent);
    }
  });

  it('states the cheap-first priority and quota guidance without naming absent sources', () => {
    const prompt = plannerSourcePrompt(only('public_web', 'directory'));

    expect(prompt).toContain('结构化源优先');
    expect(prompt).toContain('public_web 仅作兜底');
    expect(prompt).toContain('≤100');
    expect(prompt).toContain('500');
    expect(prompt.indexOf('source_hint=directory')).toBeLessThan(
      prompt.indexOf('source_hint=public_web'),
    );
  });

  it('去帽模式：配额话术改为余额准入语义，不再声称产品配额', () => {
    const prompt = plannerSourcePrompt(only('public_web', 'directory'), {
      DISCOVERY_UNCAPPED: 'on',
    } as NodeJS.ProcessEnv);

    expect(prompt).toContain('余额');
    expect(prompt).toContain('min(估算包络, 余额)');
    expect(prompt).not.toContain('≤100');
    expect(prompt).not.toContain('500');
    // 路由优先级（质量/成本效率提示，不是配额）保持不变。
    expect(prompt).toContain('结构化源优先');
    expect(prompt).toContain('source_hint=directory');
  });

  it('tells the planner the system writes TED and openFDA queries only when they can run', () => {
    const prompt = plannerSourcePrompt(
      withLineage('wikidata', 'ted').filter((source) =>
        ['public_web', 'wikidata', 'ted'].includes(source.providerKey)),
    );

    expect(prompt).toContain('source_hint=wikidata（source_class：company_registry 或 industry_data）');
    expect(prompt).toContain('ted 的查询由系统按 ICP 确定性生成，不要自己写');
    expect(prompt).not.toContain('source_hint=ted');
    expect(prompt).not.toContain('openfda');
  });

  it('never offers an ENABLED source without governed lineage to the planner (lineage gate)', () => {
    const prompt = plannerSourcePrompt(REGISTERED);

    for (const key of ['public_web', 'directory', 'trade_fair']) {
      expect(prompt).toContain(`source_hint=${key}`);
    }
    for (const absent of LINEAGE_LESS) {
      expect(prompt).not.toContain(absent);
    }
  });

  it('finds no plannable source when only cold-path or lineage-less sources are ENABLED', () => {
    expect(hasPlannableSource(only('ted', 'openfda'))).toBe(false);
    expect(hasPlannableSource([])).toBe(false);
    expect(hasPlannableSource(only(...LINEAGE_LESS))).toBe(false);
    expect(hasPlannableSource(only('directory'))).toBe(true);
    expect(hasPlannableSource(withLineage('wikidata').filter((s) => s.providerKey === 'wikidata')))
      .toBe(true);
  });

  it('has guidance for every registered planner source and no hint ambiguity between keys', () => {
    const registered = new DiscoveryProviderRegistry({ gateway: {} as ModelGateway })
      .companyDiscoverySources();
    const keys = [...new Set(registered.map((source) => source.providerKey))];

    for (const key of keys) {
      expect(
        SYSTEM_PLANNED_SOURCE_KEYS.has(key) || Object.hasOwn(PLANNER_SOURCE_GUIDE, key),
        key,
      ).toBe(true);
    }
    // An exact hint must route to exactly one source: no key may contain another.
    for (const key of keys) {
      expect(keys.filter((other) => other !== key && other.includes(key)), key).toEqual([]);
    }
  });
});

describe('trade_fair visibility follows the registered fairs (2026-11-02)', () => {
  it('matches an ICP whose industry terms or keywords hit a registered fair', () => {
    expect(icpMatchesRegisteredFairs({ industry: 'sheet metal working' })).toBe(true);
    expect(icpMatchesRegisteredFairs({ industry: ['生命科学研究'], keywords: ['激光切割'] })).toBe(true);
    expect(icpMatchesRegisteredFairs({ keywords: ['钣金'] })).toBe(true);
  });

  it('matches nothing for an ICP the only registered fair does not serve', () => {
    expect(
      icpMatchesRegisteredFairs({ industry: ['生命科学研究', '生物医药'], keywords: ['神经退行性疾病'] }),
    ).toBe(false);
    expect(icpMatchesRegisteredFairs({})).toBe(false);
    expect(icpMatchesRegisteredFairs(null)).toBe(false);
  });

  it('leaves trade_fair out of the planner sources when no registered fair matches', () => {
    expect(plannerVisibleSources(only('public_web', 'trade_fair'), false).map((s) => s.providerKey))
      .toEqual(['public_web', 'public_web']);
    expect(plannerVisibleSources(only('public_web', 'trade_fair'), true).map((s) => s.providerKey))
      .toEqual(['public_web', 'public_web', 'trade_fair']);
  });

  it('reports no plannable source when trade_fair would be the only one and nothing matches', () => {
    expect(hasPlannableSource(plannerVisibleSources(only('trade_fair'), false))).toBe(false);
    expect(hasPlannableSource(plannerVisibleSources(only('trade_fair'), true))).toBe(true);
  });
});

describe('plan scale shown before confirmation (BI-30)', () => {
  it.each([
    [500, 5, 5, 500],
    [500, 5, 1, 100],
    [600, 21, 10, 286],
    [2.6, 1, 1, 3],
    [40, 0, 0, 40],
  ])('scales an estimate of %d over %d planned queries to %d kept → %d', (estimate, planned, kept, expected) => {
    expect(scaleEstimatedVolume(estimate, planned, kept)).toBe(expected);
  });

  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, '500'])(
    'keeps a missing or non-finite estimate %j as null',
    (estimate) => {
      expect(scaleEstimatedVolume(estimate, 3, 1)).toBeNull();
    },
  );

  it('reports no scale when none of the planned queries will run', () => {
    // Only cold-path queries are left, and nobody estimated those.
    expect(scaleEstimatedVolume(500, 5, 0)).toBeNull();
  });

  it('notes how many planner queries were left out, by reason, on the first query', () => {
    const queries = [query('public_intelligence', { source_hint: 'public_web' }), query('industry_data')];

    const noted = withDroppedQueryNote(queries, { SOURCE_DISABLED: 2, SOURCE_UNKNOWN: 1 });

    expect(noted[0]!.rationale).toBe(
      'synthetic\n[source_filter] 已移出 3 条规划查询：SOURCE_DISABLED 2 条、SOURCE_UNKNOWN 1 条',
    );
    expect(noted[1]).toBe(queries[1]);
    expect(queries[0]!.rationale).toBe('synthetic');
    expect(withDroppedQueryNote(queries, {})).toBe(queries);
  });

  it('names the lineage gate in the note, right after the switched-off sources', () => {
    const queries = [query('public_intelligence', { source_hint: 'public_web' })];

    const noted = withDroppedQueryNote(queries, { SOURCE_LINEAGE_UNAVAILABLE: 2, SOURCE_DISABLED: 1 });

    expect(noted[0]!.rationale).toBe(
      'synthetic\n[source_filter] 已移出 3 条规划查询：SOURCE_DISABLED 1 条、SOURCE_LINEAGE_UNAVAILABLE 2 条',
    );
  });
});

describe('source coverage fill (vNext W4)', () => {
  /** 全部可规划源都启用且声明血缘——覆盖补齐只面对这类源。 */
  const COVERAGE_ENABLED: readonly CompanyDiscoverySource[] = Object.freeze([
    { sourceClass: 'public_intelligence', providerKey: 'public_web', hasCompanyLineage: true },
    { sourceClass: 'industry_data', providerKey: 'public_web', hasCompanyLineage: true },
    { sourceClass: 'industry_data', providerKey: 'directory', hasCompanyLineage: true },
    { sourceClass: 'company_registry', providerKey: 'wikidata', hasCompanyLineage: true },
    { sourceClass: 'industry_data', providerKey: 'wikidata', hasCompanyLineage: true },
    { sourceClass: 'industry_data', providerKey: 'openstreetmap', hasCompanyLineage: true },
    { sourceClass: 'industry_data', providerKey: 'trade_fair', hasCompanyLineage: true },
    { sourceClass: 'public_intelligence', providerKey: 'ted', hasCompanyLineage: true },
    { sourceClass: 'public_intelligence', providerKey: 'openfda', hasCompanyLineage: true },
    { sourceClass: 'company_registry', providerKey: 'registry_frame', hasCompanyLineage: true },
    { sourceClass: 'public_intelligence', providerKey: 'model_web_search', hasCompanyLineage: true },
  ]);
  const ICP = Object.freeze({
    targetMarkets: ['德国'],
    companyAttributes: { industry: '泵及泵设备' } as unknown,
  });
  const enabledOnly = (...keys: string[]) =>
    COVERAGE_ENABLED.filter((source) => keys.includes(source.providerKey));
  const hintsOf = (queries: readonly { filters?: Record<string, unknown> }[]) =>
    queries.map((q) => q.filters?.source_hint);

  it('adds a deterministic fallback query for every plannable ENABLED source the plan missed', () => {
    const queries = [
      query('public_intelligence', { source_hint: 'public_web' }),
      query('industry_data', { source_hint: 'directory' }),
    ];

    const filled = withSourceCoverage(queries, ICP, COVERAGE_ENABLED, {
      registryFrameCountries: new Set(['DE']),
    });

    // 原查询原样保留在前，补查询按源路由优先级（结构化源优先）追加在后。
    expect(filled.slice(0, 2)).toEqual(queries);
    expect(filled.slice(2)).toEqual([
      {
        source_class: 'company_registry',
        filters: { source_hint: 'registry_frame', country: 'DE', industry: '泵及泵设备' },
        keywords: ['Kreiselpumpen'],
        rationale: '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充',
        priority: 3,
      },
      {
        source_class: 'company_registry',
        filters: { source_hint: 'wikidata', country: '德国', industry: '泵及泵设备' },
        keywords: ['Kreiselpumpen'],
        rationale: '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充',
        priority: 3,
      },
      {
        source_class: 'industry_data',
        filters: { source_hint: 'openstreetmap', country: '德国', industry: '泵及泵设备' },
        keywords: ['Kreiselpumpen'],
        rationale: '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充',
        priority: 3,
      },
      {
        source_class: 'public_intelligence',
        filters: { source_hint: 'model_web_search', country: '德国', industry: '泵及泵设备' },
        keywords: ['Kreiselpumpen'],
        rationale: '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充',
        priority: 3,
      },
    ]);
  });

  it('carries the ICP trade role into every coverage-fill query', () => {
    const queries = [query('public_intelligence', { source_hint: 'public_web' })];
    const filled = withSourceCoverage(
      queries,
      {
        ...ICP,
        companyAttributes: { industry: '泵及泵设备', trade_side: 'distributor' },
      },
      COVERAGE_ENABLED,
      { registryFrameCountries: new Set(['DE']) },
    );

    const additions = filled.slice(1);
    expect(additions.length).toBeGreaterThan(0);
    expect(additions.every((item) => item.filters?.trade_side === 'distributor')).toBe(true);
  });

  it('leaves a plan alone when every plannable ENABLED source already has a query', () => {
    const queries = [
      query('public_intelligence', { source_hint: 'public_web' }),
      query('industry_data', { source_hint: 'directory' }),
      query('company_registry', { source_hint: 'wikidata' }),
      query('company_registry', { source_hint: 'registry_frame' }),
      query('industry_data', { source_hint: 'openstreetmap' }),
      query('public_intelligence', { source_hint: 'model_web_search' }),
    ];

    expect(
      withSourceCoverage(queries, ICP, COVERAGE_ENABLED, { registryFrameCountries: new Set(['DE']) }),
    ).toBe(queries);
  });

  it('counts a class-wide query (no source_hint) as covering every ENABLED source of its class', () => {
    const queries = [
      query('company_registry'),
      query('industry_data'),
      query('public_intelligence', { source_hint: 'model_web_search' }),
    ];

    expect(
      withSourceCoverage(queries, ICP, COVERAGE_ENABLED, { registryFrameCountries: new Set(['DE']) }),
    ).toBe(queries);
  });

  it('never blind-fills trade_fair, TED or openFDA (2026-11-02 空跑教训；冷路径由注入负责)', () => {
    const queries = [query('public_intelligence', { source_hint: 'public_web' })];

    expect(
      withSourceCoverage(queries, ICP, enabledOnly('public_web', 'trade_fair', 'ted', 'openfda'), {
        registryFrameCountries: new Set(['DE']),
      }),
    ).toBe(queries);
  });

  it('fills registry_frame only when the first target country already has a loaded frame', () => {
    const queries = [query('company_registry', { source_hint: 'wikidata' })];
    const enabled = enabledOnly('wikidata', 'registry_frame');
    const parts = { ...ICP, targetMarkets: ['DE'] };

    // 目标国 DE 已有装载 → 补一条国家=ISO2 的 registry_frame 查询。
    const loaded = withSourceCoverage(queries, parts, enabled, {
      registryFrameCountries: new Set(['DE']),
    });
    expect(hintsOf(loaded)).toEqual(['wikidata', 'registry_frame']);
    expect(loaded[1]!.filters).toMatchObject({ country: 'DE' });

    // 目标国没有装载 → 不补（补了也只会空跑）。
    expect(
      withSourceCoverage(queries, parts, enabled, { registryFrameCountries: new Set(['FR']) }),
    ).toBe(queries);

    // 装载状态未知（未传）→ 仍补，但在 rationale 里标注「注册库未装载」warning 供计划 review。
    const unknown = withSourceCoverage(queries, parts, enabled, {});
    expect(hintsOf(unknown)).toEqual(['wikidata', 'registry_frame']);
    expect(unknown[1]!.rationale).toContain('注册库未装载');

    // 目标国解析不出 ISO2 → registry_frame 查询必然空跑，不补。
    expect(
      withSourceCoverage(queries, { ...ICP, targetMarkets: ['火星'] }, enabled, {}),
    ).toBe(queries);
  });

  it('omits country and industry filters when the ICP has none', () => {
    const filled = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web' })],
      { targetMarkets: [], companyAttributes: {} },
      enabledOnly('public_web', 'model_web_search'),
      { registryFrameCountries: new Set() },
    );

    expect(filled[1]).toEqual({
      source_class: 'public_intelligence',
      filters: { source_hint: 'model_web_search' },
      keywords: ['Kreiselpumpen'],
      rationale: '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充',
      priority: 3,
    });
  });

  it('names the first target country, not every market, in the fallback query', () => {
    const filled = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web' })],
      { targetMarkets: ['法国', '德国'], companyAttributes: {} },
      enabledOnly('public_web', 'model_web_search'),
      { registryFrameCountries: new Set() },
    );

    expect(filled[1]!.filters).toMatchObject({ source_hint: 'model_web_search', country: '法国' });
    expect(filled[1]!.filters).not.toHaveProperty('industry');
  });

  it('strips the market qualifier before naming the first target country', () => {
    // 2026-11-10 run 97a4fa1b：ICP targetMarkets 是「意大利（IT）」，尾注让国家识别与
    // ISO2 解析全部落空（registry_frame 补不出来，public_web 语言回退 en → 空检索串）。
    const queries = [query('company_registry', { source_hint: 'wikidata' })];
    const filled = withSourceCoverage(
      queries,
      { targetMarkets: ['意大利（IT）'], companyAttributes: { industry: '太阳能光伏' } },
      enabledOnly('wikidata', 'registry_frame'),
      { registryFrameCountries: new Set(['IT']) },
    );

    expect(hintsOf(filled)).toEqual(['wikidata', 'registry_frame']);
    expect(filled[1]!.filters).toMatchObject({ country: 'IT' });
  });

  it('borrows market-language keywords from the planned queries, never the ICP raw terms', () => {
    // 规划器已把 ICP 词翻译成市场语言；补齐查询借用它，否则只认市场语言的源（public_web）
    // 会因中文行业词被整体剥离而没有检索串。借用最多 3 个、去重、跳过不可用语言。
    const planned = {
      ...query('company_registry', { source_hint: 'wikidata' }),
      keywords: ['produttori di moduli fotovoltaici', '太阳能光伏', 'sviluppatori di parchi fotovoltaici', 'imprese EPC fotovoltaico', 'produttori di moduli fotovoltaici'],
    };
    const filled = withSourceCoverage(
      [planned],
      { targetMarkets: ['意大利（IT）'], companyAttributes: { industry: '太阳能光伏' } },
      enabledOnly('wikidata', 'model_web_search'),
      { registryFrameCountries: new Set() },
    );

    expect(filled[1]).toMatchObject({
      keywords: [
        'produttori di moduli fotovoltaici',
        'sviluppatori di parchi fotovoltaici',
        'imprese EPC fotovoltaico',
      ],
    });
  });

  it('never grows the stored plan past its execution cap', () => {
    const queries = [query('public_intelligence', { source_hint: 'public_web' })];

    const filled = withSourceCoverage(
      queries,
      ICP,
      COVERAGE_ENABLED,
      { registryFrameCountries: new Set(['DE']) },
      3,
    );

    // 补查询按路由优先级补到封口为止：registry_frame、wikidata 留下，其余没有位置。
    expect(filled).toHaveLength(3);
    expect(hintsOf(filled)).toEqual(['public_web', 'registry_frame', 'wikidata']);
  });

  it('does not touch a plan that already fills its cap', () => {
    const queries = [
      query('public_intelligence', { source_hint: 'public_web' }),
      query('industry_data', { source_hint: 'directory' }),
    ];

    expect(
      withSourceCoverage(queries, ICP, COVERAGE_ENABLED, { registryFrameCountries: new Set(['DE']) }, 2),
    ).toBe(queries);
  });

  it('skips companies_house_registry coverage fill for non-UK target markets and includes it for GB', () => {
    const sourcesWithCh: readonly CompanyDiscoverySource[] = [
      ...enabledOnly('public_web'),
      { sourceClass: 'company_registry', providerKey: 'companies_house_registry', hasCompanyLineage: true },
    ];
    const italian = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web', country: '意大利' })],
      { targetMarkets: ['意大利'], companyAttributes: { industry: '太阳能光伏' } },
      sourcesWithCh,
      { registryFrameCountries: new Set() },
    );
    expect(hintsOf(italian)).not.toContain('companies_house_registry');

    const uk = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web', country: 'UK' })],
      { targetMarkets: ['英国'], companyAttributes: { industry: 'solar' } },
      sourcesWithCh,
      { registryFrameCountries: new Set() },
    );
    expect(hintsOf(uk)).toContain('companies_house_registry');
  });

  it('uses only the country from a qualified Chinese market for source coverage', () => {
    const sources: readonly CompanyDiscoverySource[] = [
      ...enabledOnly('wikidata', 'openstreetmap', 'model_web_search', 'public_web'),
      { sourceClass: 'company_registry', providerKey: 'companies_house_registry', hasCompanyLineage: true },
    ];
    const filled = withSourceCoverage(
      [{ ...query('company_registry', { source_hint: 'wikidata', country: '中国' }), keywords: ['变电设备'] }],
      { targetMarkets: ['中国大陆｜变电站及配电设施新建'], companyAttributes: { industry: '电力设备' } },
      sources,
    );
    expect(hintsOf(filled)).not.toContain('companies_house_registry');
    expect(filled.slice(1).map((planned) => planned.filters?.country)).toEqual([
      '中国大陆', '中国大陆', '中国大陆',
    ]);
    expect(filled.slice(1).every((planned) => planned.keywords?.includes('变电设备'))).toBe(true);
  });

  it('fills google_places with localized target-country key cities and solar channel category terms', () => {
    const sources: readonly CompanyDiscoverySource[] = [
      ...enabledOnly('public_web'),
      { sourceClass: 'industry_data', providerKey: 'google_places', hasCompanyLineage: true },
    ];
    const deFilled = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web', country: 'DE' })],
      { targetMarkets: ['德国'], companyAttributes: { industry: '太阳能光伏安装商与电气分销商' } },
      sources,
      { registryFrameCountries: new Set() },
    );
    const dePlaces = deFilled.find((q) => q.filters?.source_hint === 'google_places');
    expect(dePlaces).toBeDefined();
    expect(dePlaces?.source_class).toBe('industry_data');
    expect(dePlaces?.filters).toMatchObject({
      source_hint: 'google_places',
      country: '德国',
      cities: ['München', 'Frankfurt', 'Stuttgart'],
    });
    expect(dePlaces?.keywords).toEqual([
      'Elektrogroßhandel Photovoltaik',
      'Photovoltaik Installateur',
      'Photovoltaik EPC Projektentwicklung',
    ]);

    const itFilled = withSourceCoverage(
      [query('public_intelligence', { source_hint: 'public_web', country: 'IT' })],
      { targetMarkets: ['意大利（IT）'], companyAttributes: { industry: 'fotovoltaico EPC' } },
      sources,
      { registryFrameCountries: new Set() },
    );
    const itPlaces = itFilled.find((q) => q.filters?.source_hint === 'google_places');
    expect(itPlaces?.filters).toMatchObject({
      source_hint: 'google_places',
      country: '意大利',
      cities: ['Milano', 'Bologna', 'Torino'],
    });
    expect(itPlaces?.keywords).toEqual([
      'EPC fotovoltaico impianti solari',
      'installatore fotovoltaico',
      'grossista materiale elettrico fotovoltaico',
    ]);
  });
});

describe('registry_frame loaded-country lookup (vNext W4)', () => {
  const db = (findMany: () => Promise<Array<{ country: string }>>) =>
    ({ registryFrame: { findMany: vi.fn(findMany) } });

  it('reads the countries with an ACTIVE frame carrying a PARSED snapshot, uppercased', async () => {
    const findMany = vi.fn(async () => [{ country: 'de' }, { country: 'FR' }]);

    await expect(loadRegistryFrameCountries({ registryFrame: { findMany } } as never))
      .resolves.toEqual(new Set(['DE', 'FR']));
    expect(findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', snapshots: { some: { status: 'PARSED' } } },
      select: { country: true },
      distinct: ['country'],
    });
  });

  it('reads an empty platform table as an empty set, not as unknown', async () => {
    await expect(loadRegistryFrameCountries(db(async () => []) as never))
      .resolves.toEqual(new Set());
  });

  it('reports a failed lookup as unknown (null) instead of empty, so coverage keeps the warning', async () => {
    await expect(
      loadRegistryFrameCountries(db(async () => {
        throw new Error('synthetic unavailable');
      }) as never),
    ).resolves.toBeNull();
  });
});

describe('Wave 4 Pillar 5.1 Bandit wiring into routePlannerQueries', () => {
  it('adapts source query budgets from Thompson Sampling Bandit plan and attaches RMB note', () => {
    const banditPlan = allocateBanditSourceQuotas({
      arms: [
        {
          country: 'DE',
          industryCode: 'pumps',
          sourceKey: 'public_web',
          totalAttempts: 30,
          recalledCandidates: 100,
          matchedCompanies: 50,
          validEmailContacts: 28,
          failedAttempts: 0,
          costMicrousd: 600_000,
        },
        {
          country: 'DE',
          industryCode: 'pumps',
          sourceKey: 'directory',
          totalAttempts: 30,
          recalledCandidates: 40,
          matchedCompanies: 1,
          validEmailContacts: 0,
          failedAttempts: 18,
          costMicrousd: 1_200_000,
        },
      ],
      totalQuota: 10,
      country: 'DE',
      industryCode: 'pumps',
      seed: 'plan-query-sources-bandit-test',
    });

    const adapted = applyBanditSourceBudgets(
      { directory: 5 },
      banditPlan,
    );
    expect(adapted.directory!).toBeLessThan(5);

    const planned = [
      ...Array.from({ length: 8 }, (_, idx) =>
        query('industry_data', { source_hint: 'public_web', country: 'DE', batch: idx }, 1),
      ),
      ...Array.from({ length: 6 }, (_, idx) =>
        query('industry_data', { source_hint: 'directory', country: 'DE', batch: idx }, 2),
      ),
    ];

    const routed = routePlannerQueries(planned, {
      enabled: only('public_web', 'directory'),
      registered: REGISTERED,
      banditPlan,
    });
    const publicWebCount = routed.queries.filter((q) => q.filters.source_hint === 'public_web').length;
    const directoryCount = routed.queries.filter((q) => q.filters.source_hint === 'directory').length;
    expect(publicWebCount).toBeGreaterThan(directoryCount);

    const annotated = withBanditAllocationNote(routed.queries, banditPlan);
    expect(annotated[0]!.rationale).toContain('Bandit');
    expect(annotated[0]!.rationale).toContain('¥');
    expect(annotated[0]!.rationale).not.toContain('$');
  });
});
