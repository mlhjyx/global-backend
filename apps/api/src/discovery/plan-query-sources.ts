import {
  filtersForCountries, marketRestricted, requestedMarkets, resolveSourceMarkets, type SourceCoverageDeps,
} from './source-market-coverage';
export { loadRegistryFrameCountries, resolveSourceMarkets, type SourceCoverageDeps } from './source-market-coverage';
import { productSearchAnchors, productTopics, readProductIntent, withProductIntent, type ProductIntent } from './product-intent';
import {
  MAX_QUERY_PLANNER_QUERIES,
  MAX_DISCOVERY_PROVIDER_RECORDS,
  MAX_DISCOVERY_PLAN_QUERIES,
  ambientProcessEnv,
  discoveryUncappedEnabled,
} from './execution-envelope';
import type { DiscoveryQuerySkipReason } from './discovery-query-skip';
import { boundedTargetCountries, splitTerms, type PlanQueryShape } from './icp-to-cpv';
import type { SourceClass } from './provider-contract';
import {
  searchLanguageFor,
  searchableTerms,
  stripMarketQualifier,
  targetCountryCodes,
} from './search-localization';
import { allocateBuyerSegments, coverageBuyerRole } from './buyer-segments';
import { prepareBuyerScenarioQueries, readBuyerProcurementScenario } from './buyer-procurement-scenarios';
import { resolveGooglePlacesCoverageFill } from './providers/google-places-grid';
import {
  formatBanditAllocationNote,
  type BanditSourceAllocationPlan,
} from './source-yield-allocator';
import { selectFairs } from './trade-fairs';
import { lookupIndustryOsmTags } from './vocab';

/**
 * Which data source a discovery plan query runs on (BI-30).
 *
 * The executor routes a query by `source_class` plus the optional
 * `filters.source_hint`: every ENABLED company discovery provider of that
 * class whose key the hint names. The planner and the executor share these
 * functions, so a plan written at planning time routes the same way when it
 * runs, and both read the same kill switch (`data_provider.status`).
 *
 * Lineage gate: a source runs only if its provider also declares the governed
 * company lineage that materialization requires (`hasCompanyLineage`). A query
 * on a source without it is never planned or routed, even while ENABLED, and is
 * counted SOURCE_LINEAGE_UNAVAILABLE: running it would stall the run at
 * materialization.
 */

/** One provider a plan query can run on, under one of the provider's source classes. */
export interface CompanyDiscoverySource {
  readonly sourceClass: SourceClass;
  readonly providerKey: string;
  /**
   * Whether the provider's adapter declares the governed company lineage that
   * materialization requires (`declaresDiscoveryCompanyLineage`).
   */
  readonly hasCompanyLineage: boolean;
}

/** The two plan query fields that route it. */
export interface PlanQueryRouting {
  readonly source_class?: unknown;
  readonly filters?: unknown;
}

/**
 * Sources whose plan queries only the system writes, from the deterministic
 * ICP cold path: TED needs CPV codes and buyer countries, openFDA needs FDA
 * product codes. The planner model must not invent codes, and without them
 * both providers return nothing, so the model never writes these queries.
 */
export const SYSTEM_PLANNED_SOURCE_KEYS: ReadonlySet<string> = new Set(['ted', 'openfda']);

/**
 * Q33②（cheap-first）：默认路由顺序的结构化源优先级，数值越小越先保留。
 * 超出查询帽裁剪时先丢 public_web 副本（最贵：抓取 + LLM 抽取），结构化源副本优先；
 * 未列出的源取中间档 50。仅影响「裁剪时谁先留下」，不改变扇出语义（召回不降）。
 */
const SOURCE_ROUTE_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  // 本地注册库 frame 枚举：零出网零成本，裁剪时最先保留（ch03 T3-09）。
  registry_frame: 5,
  // 本地已审渠道库（source_channel_record）：零出网零成本，紧随 registry_frame 优先保留。
  channel_catalog: 6,
  wikidata: 10,
  // OpenCorporates 注册库聚合（获客 vNext W4）：结构化源，与 wikidata 同档。
  opencorporates: 10,
  // Companies House 官方注册处（GB；获客 vNext W4 第二源）：结构化源，与 wikidata 同档。
  companies_house_registry: 10,
  openstreetmap: 15,
  ted: 20,
  openfda: 20,
  directory: 30,
  trade_fair: 35,
  google_places: 38,
  structured_harvest: 40,
  digital_footprint: 45,
  // 模型联网搜索：几轮 flash 模型调用 + 免费搜索，贵于结构化源、廉于 public_web 抓取。
  model_web_search: 60,
  public_web: 90,
});

/** 源键的路由优先级；非字符串或未登记取中间档 50。 */
function sourceRoutePriority(providerKey: unknown): number {
  return typeof providerKey === 'string' ? (SOURCE_ROUTE_PRIORITY[providerKey] ?? 50) : 50;
}

/** Q33② 开关：off 恢复旧行为；shadow（默认）保持旧行为但报告将替换量；enforce 应用结构化源优先裁剪。 */
export type CheapFirstMode = 'off' | 'shadow' | 'enforce';

export function cheapFirstMode(
  raw: string | undefined = process.env.DISCOVERY_CHEAP_FIRST,
): CheapFirstMode {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'off' || value === 'enforce' ? value : 'shadow';
}

/** Q33② 预算配置（env 可调）：结构化源每轮公司帽、新源试跑次数与每轮公司帽。 */
export interface SourceQueryBudgetConfig {
  readonly structuredRunCap: number;
  readonly trialMaxCompanies: number;
  readonly trialMaxRuns: number;
}

/**
 * 去帽模式（DISCOVERY_UNCAPPED=on）下试跑计数上限：试跑期不再作为产品配额，
 * 留作防爆界的独大值（计数来自 raw_source_record，纯观察，无额外成本）。
 */
const UNCAPPED_TRIAL_MAX_RUNS = 1_000_000;

/**
 * 去帽模式下每源每轮公司帽的默认值 = 全部计划查询（含冷路径注入）× 每查询每源
 * 记录安全界，换算回查询预算恰好 `MAX_DISCOVERY_PLAN_QUERIES` 条——等于单源最大
 * 副本数，预算永不先于余额收紧。显式 env 仍然生效（运营者自选的更紧预算）。
 */
function uncappedCompaniesPerSource(): number {
  return MAX_DISCOVERY_PLAN_QUERIES * MAX_DISCOVERY_PROVIDER_RECORDS;
}

export function sourceQueryBudgetConfig(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): SourceQueryBudgetConfig {
  const uncapped = discoveryUncappedEnabled(env);
  const positive = (raw: string | undefined, fallback: number): number => {
    const text = (raw ?? '').trim();
    // 只接受纯十进制数字串：parseInt 会把 '1e3'/'100abc' 截成前缀，畸形值必须回退默认而不是静默缩水。
    if (!/^\d+$/.test(text)) return fallback;
    const parsed = Number.parseInt(text, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  };
  const companies = uncappedCompaniesPerSource();
  return {
    structuredRunCap: positive(
      env.DISCOVERY_STRUCTURED_SOURCE_RUN_CAP,
      uncapped ? companies : 100,
    ),
    trialMaxCompanies: positive(
      env.DISCOVERY_TRIAL_MAX_COMPANIES,
      uncapped ? companies : 20,
    ),
    trialMaxRuns: positive(
      env.DISCOVERY_TRIAL_MAX_RUNS,
      uncapped ? UNCAPPED_TRIAL_MAX_RUNS : 10,
    ),
  };
}

/**
 * 换算公司帽 → 查询预算时的单查询名义记录数（产品帽口径）。
 * 去帽模式下 MAX_DISCOVERY_PROVIDER_RECORDS 会升至防爆界 1000，不能直接拿 1000 去除
 * 运营者显式配置的公司帽（如 400 / 50），否则会把成熟源算成 0 条、试跑源算成 1 条，
 * 导致多国目标市场被一刀切剩 1 个国家。
 */
const BUDGET_RECORDS_PER_QUERY = 25;

/** 零出网零成本本地库：不受新源试跑帽（trialMaxCompanies）节流，直接按结构化源预算放行。 */
const LOCAL_ZERO_COST_SOURCES: ReadonlySet<string> = new Set([
  'registry_frame',
  'channel_catalog',
]);

export interface SourceQueryBudgetOptions {
  /** 是否开启去帽模式（缺省读环境 DISCOVERY_UNCAPPED）。 */
  readonly uncapped?: boolean;
  /** ICP 显式选定的目标国家数；去帽模式下每源非零预算至少保底覆盖全部目标国家。 */
  readonly targetCountryCount?: number;
}

/**
 * 每个源的每轮查询预算：结构化源 = min(MAX_DISCOVERY_PLAN_QUERIES, floor(公司帽 / 25))
 * （off 默认 100/25 = 4 条；公司帽 <25 时为 0 条，即一轮不跑该源）；
 * 试跑源按 §11 收紧为 min(MAX_DISCOVERY_PLAN_QUERIES, max(1, floor(20/25))) = 1 条（≤25 条）；
 * 零成本本地库（registry_frame / channel_catalog）不进试跑缩水。
 * 去帽模式（DISCOVERY_UNCAPPED=on）下默认换算回 66 条 = 全部计划查询数，且当存在旧的显式
 * 静态公司帽时，对非零预算按目标市场数保底（不超过 66），确保多国寻源不被砍剩单国。
 * public_web 是兜底源，不设查询预算（其总量由下游公司池约束，见设计 §11 更正）。
 */
export function sourceQueryBudgets(
  trialProviders: ReadonlySet<string>,
  config: SourceQueryBudgetConfig,
  providerKeys: readonly string[],
  options: SourceQueryBudgetOptions = {},
): Record<string, number | undefined> {
  const uncapped = options.uncapped ?? discoveryUncappedEnabled();
  const marketFloor =
    uncapped &&
    typeof options.targetCountryCount === 'number' &&
    Number.isFinite(options.targetCountryCount) &&
    options.targetCountryCount > 1
      ? Math.min(MAX_DISCOVERY_PLAN_QUERIES, Math.floor(options.targetCountryCount))
      : 0;
  const budgets: Record<string, number | undefined> = {};
  for (const key of providerKeys) {
    if (key === 'public_web') continue;
    const trial = !LOCAL_ZERO_COST_SOURCES.has(key) && trialProviders.has(key);
    const cap = trial ? config.trialMaxCompanies : config.structuredRunCap;
    const raw = Math.floor(cap / BUDGET_RECORDS_PER_QUERY);
    const base = Math.min(MAX_DISCOVERY_PLAN_QUERIES, trial ? Math.max(1, raw) : raw);
    budgets[key] =
      base > 0 && marketFloor > 0
        ? Math.min(MAX_DISCOVERY_PLAN_QUERIES, Math.max(base, marketFloor))
        : base;
  }
  return budgets;
}

/**
 * Wave 4 Pillar 5.1：用 Thompson Sampling Bandit 分配计划自适应调整每源查询预算。
 * - `public_web` 维持兜底源语义（不设静态预算帽，除非已被显式标记停用/熔断）；
 * - 故障/停用/熔断源自动降权至 `0`；
 * - 健康源按 Bandit `allocatedQuota` 分配，并保留多国目标市场的最低国家保底（`targetCountryCount`）。
 */
export function applyBanditSourceBudgets(
  baseBudgets: Readonly<Record<string, number | undefined>>,
  banditPlan: BanditSourceAllocationPlan | undefined,
  options: { readonly targetCountryCount?: number } = {},
): Record<string, number | undefined> {
  const next: Record<string, number | undefined> = { ...baseBudgets };
  if (!banditPlan || banditPlan.allocations.length === 0) return next;
  const marketFloor =
    typeof options.targetCountryCount === 'number' &&
    Number.isFinite(options.targetCountryCount) &&
    options.targetCountryCount > 1
      ? Math.min(MAX_DISCOVERY_PLAN_QUERIES, Math.floor(options.targetCountryCount))
      : 0;

  for (const arm of banditPlan.allocations) {
    if (!arm.healthy) {
      next[arm.sourceKey] = 0;
      continue;
    }
    if (arm.sourceKey === 'public_web') continue;
    if (arm.banditTier === 'deprioritized_failing') {
      const current = baseBudgets[arm.sourceKey];
      next[arm.sourceKey] =
        current !== undefined ? Math.min(current, arm.allocatedQuota) : arm.allocatedQuota;
      continue;
    }
    const target = Math.min(
      MAX_DISCOVERY_PLAN_QUERIES,
      Math.max(arm.allocatedQuota, marketFloor > 0 && arm.allocatedQuota > 0 ? marketFloor : 0),
    );
    next[arm.sourceKey] = target;
  }
  return next;
}

/** What the planner model is told about each source it may write queries for. */
export const PLANNER_SOURCE_GUIDE: Readonly<Record<string, string>> = Object.freeze({
  public_web:
    '关键词搜索企业官网（SearXNG）。keywords 优先写当地买家常用的品类大词和短产品名，检索串会加角色词',
  directory:
    '名录页抽取，按 filters.industry、keywords 与 country/region 检索行业名录、协会会员与展会参展商列表页',
  wikidata: 'Wikidata 公司库，按 filters.industry + country 零爬取查公司、官网与员工数',
  opencorporates:
    'OpenCorporates 公司注册库聚合（各国官方注册处）：按 country（或 filters.jurisdiction_code，美国须给州级如 us_de）与 keywords 检索注册实体，返回公司名/注册号/状态/注册地址',
  companies_house_registry:
    'Companies House 官方注册处（仅英国 GB）：按 keywords 检索 GB 注册实体，返回公司名/注册号/状态；country 必须含英国才路由',
  registry_frame:
    '本地注册库 frame 枚举（零出网零成本）：按 country/scheme/nace_prefix/employee_band/legal_form/status/postal_prefix 过滤已装载的官方注册实体',
  channel_catalog:
    '本地已审渠道库（source_channel_record，零出网零成本）：按 country、filters.industry 与 keywords 检索已通过审核的展会参展商与协会名录企业',
  openstreetmap:
    'OpenStreetMap，按 filters.industry（映射成工业标签）+ country/region/area_name 枚举工厂',
  trade_fair:
    '展会参展商名录，按 filters.industry、keywords 与 region 匹配已登记的展会，取结构化参展商列表',
  google_places:
    'Google Maps Places API 企业地点发现：按 filters.country（与可选 filters.cities）重点城市 × 多语种行业类目（如空压机经销商、光伏安装商）发现带官网的商家实体，keywords 写简短品类名，只留存 place_id 并将官网交下游核验，严禁查个人或评论',
  model_web_search:
    '模型联网搜索：模型自行规划检索词经受治理搜索工具（SearXNG/DeepSeek）检索公开网页，只保留搜索结果中出现且带 https 证据 URL 的公司；按 keywords 与 country 描述目标画像，给常用品类大词，也可附简短细分产品词',
});

function filtersRecord(filters: unknown): Readonly<Record<string, unknown>> {
  return filters !== null && typeof filters === 'object' && !Array.isArray(filters)
    ? (filters as Record<string, unknown>)
    : {};
}

/**
 * The source hints a plan query names, trimmed and lowercased: [] when it
 * names none (its whole source class runs), null when the value is unusable
 * (a number, an object, a list with a non-string), which routes nowhere.
 */
export function planQuerySourceHints(filters: unknown): readonly string[] | null {
  const raw = filtersRecord(filters).source_hint;
  if (raw === undefined || raw === null) return [];
  const values: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
  const hints: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') return null;
    const hint = value.trim().toLowerCase();
    if (hint && !hints.includes(hint)) hints.push(hint);
  }
  return hints;
}

/**
 * The executor's hint rule: the provider key itself, or a key that contains
 * the hint, which plans written before BI-30 relied on ("wiki" → wikidata).
 * No registered key contains another (a unit test holds this), so an exact
 * key names exactly one source.
 */
export function sourceHintMatches(providerKey: string, hint: string): boolean {
  return providerKey === hint || providerKey.includes(hint);
}

/** `candidates` narrowed by the query's source hints, in their given order. */
export function narrowBySourceHints<T>(
  filters: unknown,
  candidates: readonly T[],
  keyOf: (candidate: T) => string,
): T[] {
  const hints = planQuerySourceHints(filters);
  if (hints === null) return [];
  if (hints.length === 0) return [...candidates];
  return candidates.filter((candidate) =>
    hints.some((hint) => sourceHintMatches(keyOf(candidate), hint)),
  );
}

/** The sources among `sources` a plan query routes to: its class, narrowed by its hints. */
export function planQueryRoutes(
  query: PlanQueryRouting,
  sources: readonly CompanyDiscoverySource[],
): CompanyDiscoverySource[] {
  const routed = narrowBySourceHints(
    query.filters,
    sources.filter((source) => source.sourceClass === query.source_class),
    (source) => source.providerKey,
  );
  return isInvalidOpenStreetMapQuery(query)
    ? routed.filter((source) => source.providerKey !== 'openstreetmap')
    : routed;
}

function hasOpenStreetMapTags(filters: unknown): boolean {
  const record = filtersRecord(filters);
  const explicit = record._osmTags;
  if (Array.isArray(explicit) && explicit.length > 0) return true;
  const terms = [
    ...productSearchAnchors({ filters: record }),
    ...[record.industry, record.sub_industry].filter(
      (value): value is string => typeof value === 'string',
    ),
  ];
  return terms.some((term) => Boolean(lookupIndustryOsmTags(term)));
}

function isInvalidOpenStreetMapQuery(query: PlanQueryRouting): boolean {
  if (query.source_class !== 'industry_data' || hasOpenStreetMapTags(query.filters)) return false;
  const hints = planQuerySourceHints(query.filters);
  return hints !== null && (hints.length === 0 || hints.some((hint) => sourceHintMatches('openstreetmap', hint)));
}

/** The sources among `sources` whose provider declares governed company lineage. */
function withCompanyLineage(sources: readonly CompanyDiscoverySource[]): CompanyDiscoverySource[] {
  return sources.filter((source) => source.hasCompanyLineage);
}

/**
 * Why a query whose registered routes include no runnable source runs on
 * nothing: a source with governed lineage is only switched off, one without it
 * never runs. Null when the query routes to no registered source at all.
 */
function unroutedReason(
  routes: readonly CompanyDiscoverySource[],
): 'SOURCE_DISABLED' | 'SOURCE_LINEAGE_UNAVAILABLE' | null {
  if (routes.some((source) => source.hasCompanyLineage)) return 'SOURCE_DISABLED';
  return routes.length > 0 ? 'SOURCE_LINEAGE_UNAVAILABLE' : null;
}

/** Why a query that routes to no runnable source is skipped, judged against every registered source. */
export function planQuerySkipReason(
  query: PlanQueryRouting,
  registered: readonly CompanyDiscoverySource[],
): DiscoveryQuerySkipReason {
  const routes = planQueryRoutes(query, registered);
  if (routes.length === 0 && isInvalidOpenStreetMapQuery(query)) return 'FILTERS_INVALID';
  return unroutedReason(routes) ?? 'SOURCE_UNKNOWN';
}

/**
 * Whether a query naming exactly this source would run: on an ENABLED provider
 * that declares governed company lineage.
 */
export function isSourceRunnable(
  enabled: readonly CompanyDiscoverySource[],
  source: Readonly<{ sourceClass: SourceClass; providerKey: string }>,
): boolean {
  return (
    planQueryRoutes(
      { source_class: source.sourceClass, filters: { source_hint: source.providerKey } },
      withCompanyLineage(enabled),
    ).length > 0
  );
}

function plannable(sources: readonly CompanyDiscoverySource[]): CompanyDiscoverySource[] {
  return sources.filter((source) => !SYSTEM_PLANNED_SOURCE_KEYS.has(source.providerKey));
}

/** Whether the planner model has any runnable source (ENABLED, with governed lineage) to write queries for. */
export function hasPlannableSource(enabled: readonly CompanyDiscoverySource[]): boolean {
  return plannable(withCompanyLineage(enabled)).length > 0;
}

/**
 * The planner prompt's list of sources: only runnable ones (ENABLED, with
 * governed lineage), so the model does not spend output on queries that cannot run.
 */
export function plannerSourcePrompt(
  enabled: readonly CompanyDiscoverySource[],
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): string {
  const runnable = withCompanyLineage(enabled);
  const classesByKey = new Map<string, string[]>();
  for (const source of plannable(runnable)) {
    classesByKey.set(source.providerKey, [
      ...(classesByKey.get(source.providerKey) ?? []),
      source.sourceClass,
    ]);
  }
  const rows = [...classesByKey]
    .sort(([left], [right]) => sourceRoutePriority(left) - sourceRoutePriority(right))
    .map(
      ([key, classes]) =>
        `- source_hint=${key}（source_class：${classes.join(' 或 ')}）：${PLANNER_SOURCE_GUIDE[key] ?? '按 filters 检索'}`,
    );
  const systemPlanned = [
    ...new Set(
      runnable
        .map((source) => source.providerKey)
        .filter((key) => SYSTEM_PLANNED_SOURCE_KEYS.has(key)),
    ),
  ];
  const quota = discoveryUncappedEnabled(env)
    ? '请优先覆盖不同目标，避免重复检索同一目标。'
    : '配额：结构化源每轮各约 ≤100 家公司；public_web 把公司池补到 500；新源前 10 次运行限量试跑。';
  return [
    '可用数据源（当前已启用）。每条查询的 source_class 与 filters.source_hint 必须取下表同一行，不要为表外的数据源出查询，系统会丢弃：',
    '路由优先级：结构化源优先（公司库 → 名录/展会 → 官方采购/认证源），public_web 仅作兜底——只用于结构化源覆盖不到的行业、地区或角色。',
    quota,
    ...rows,
    ...(systemPlanned.length
      ? [`${systemPlanned.join('、')} 的查询由系统按 ICP 确定性生成，不要自己写。`]
      : []),
  ].join('\n');
}

/**
 * Whether the ICP's own terms match any registered trade-fair template. The
 * trade-fair provider selects fairs with `selectFairs` from the query's
 * industry terms and keywords; an ICP matching none would only get trade_fair
 * queries that run on nothing and return zero records without an error
 * (2026-11-02: run 3212f6f3 ran eight such queries, all empty).
 */
export function icpMatchesRegisteredFairs(attributes: unknown): boolean {
  const record =
    attributes !== null && typeof attributes === 'object' && !Array.isArray(attributes)
      ? (attributes as Record<string, unknown>)
      : {};
  const strings = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value]).filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  const intent = readProductIntent(record);
  return (
    selectFairs({
      industryTerms: intent.confirmed_products.length ? [] : [...strings(record.industry), ...strings(record.sub_industry)],
      keywords: intent.confirmed_products.length ? productTopics(intent) : strings(record.keywords),
      region: '',
    }).length > 0
  );
}

/**
 * Offer trade fairs and local catalog sources only when they cover this ICP.
 * Use the same list for the prompt and routing.
 */
export function plannerVisibleSources(
  enabled: readonly CompanyDiscoverySource[],
  tradeFairMatches: boolean,
  channelCatalogCountries: ReadonlySet<string> | null | undefined,
  markets?: { targets: readonly string[]; registryFrameCountries?: ReadonlySet<string> | null },
): CompanyDiscoverySource[] {
  return enabled.filter(({ providerKey }) => {
    if (providerKey === 'trade_fair') return tradeFairMatches;
    if (!markets) return providerKey !== 'channel_catalog' || Boolean(channelCatalogCountries?.size);
    return resolveSourceMarkets(providerKey, { country: markets.targets }, {
      registryFrameCountries: markets.registryFrameCountries, channelCatalogCountries,
    }).status === 'supported';
  });
}

export function channelCatalogCoversQuery(
  query: PlanQueryRouting,
  countries: ReadonlySet<string> | undefined,
): boolean {
  return resolveSourceMarkets('channel_catalog', filtersRecord(query.filters), {
    channelCatalogCountries: countries,
  }).status === 'supported';
}

/** Why the planner left a model query (or, for PLAN_QUERY_CAP, a source copy of one) out of the plan. */
export const PLANNER_DROP_REASONS = Object.freeze([
  'SOURCE_DISABLED',
  /** The query's registered sources have no governed company lineage (lineage gate). */
  'SOURCE_LINEAGE_UNAVAILABLE',
  'SOURCE_UNKNOWN',
  'SOURCE_MARKET_UNSUPPORTED',
  'SOURCE_INVENTORY_UNKNOWN',
  /** The query names TED or openFDA, whose queries only the cold path writes. */
  'SOURCE_SYSTEM_PLANNED',
  /** More source copies than the planner query ceiling; the least urgent are left out. */
  'PLAN_QUERY_CAP',
  /** More copies for one source than its per-run query budget (Q33② cheap-first). */
  'SOURCE_QUERY_BUDGET',
] as const);

export type PlannerDropReason = (typeof PLANNER_DROP_REASONS)[number];
export type PlannerDropCounts = Readonly<Partial<Record<PlannerDropReason, number>>>;

export interface PlannerQueryRouting<Q> {
  /** Runnable planner queries, each naming the exact key of the one source it runs on. */
  readonly queries: Q[];
  readonly dropped: PlannerDropCounts;
  /** How many model queries kept at least one runnable copy. */
  readonly keptModelQueries: number;
  /** cheap-first shadow（默认）下：按结构化源优先裁剪会替换掉的副本数与每源预算将移出数；off/enforce 时缺省。 */
  readonly cheapFirstShadow?: Readonly<{ replacedCopies: number; budgetDropped: number }>;
}

/**
 * The planner's drop counts plus one SOURCE_LINEAGE_UNAVAILABLE for each
 * cold-path source (TED, openFDA) that is ENABLED but has no governed lineage:
 * the lineage gate keeps out the query it would have injected, and the plan
 * review should see that in the [source_filter] note.
 */
export function countLineageGatedColdPaths(
  dropped: PlannerDropCounts,
  enabled: readonly CompanyDiscoverySource[],
  coldPathSources: readonly Readonly<{ sourceClass: SourceClass; providerKey: string }>[],
): PlannerDropCounts {
  const gated = coldPathSources.filter((source) =>
    planQueryRoutes(
      { source_class: source.sourceClass, filters: { source_hint: source.providerKey } },
      enabled,
    ).length > 0 && !isSourceRunnable(enabled, source),
  ).length;
  return gated === 0
    ? dropped
    : {
        ...dropped,
        SOURCE_LINEAGE_UNAVAILABLE: (dropped.SOURCE_LINEAGE_UNAVAILABLE ?? 0) + gated,
      };
}

/** The order a plan runs in (loadPlanQueries): a missing priority runs last. */
function planPriority(priority: unknown): number {
  return typeof priority === 'number' && Number.isFinite(priority) ? priority : 99;
}

function firstPerMarket<T extends { market: string | undefined }>(ranked: readonly T[]): T[] {
  const seen = new Set<string>();
  const first: T[] = [];
  const rest: T[] = [];
  for (const entry of ranked) {
    if (!entry.market || seen.has(entry.market)) rest.push(entry);
    else {
      seen.add(entry.market);
      first.push(entry);
    }
  }
  return [...first, ...rest];
}

/**
 * Route the planner model's queries at planning time (BI-30). A query that
 * routes to no runnable source (ENABLED, with governed lineage) is left out and
 * counted; every other query is written once per runnable source it routes to,
 * with `filters.source_hint` set to that source's exact key, so each stored
 * query states its one source. A query without a hint therefore keeps the
 * fan-out it had before, as explicit copies, but never onto a source without
 * governed lineage. Copies beyond the planner query ceiling are left out, least urgent
 * first, so the plan stays within the quoted run envelope.
 */
export function routePlannerQueries<Q extends PlanQueryShape>(
  queries: readonly Q[],
  sources: Readonly<SourceCoverageDeps & {
    enabled: readonly CompanyDiscoverySource[];
    registered: readonly CompanyDiscoverySource[];
    targetCountries?: readonly string[];
    /** Q33②：每源每轮查询预算（provider 键 → 预算条数；public_web 不在表内=不设预算）。 */
    sourceBudgets?: Readonly<Record<string, number | undefined>>;
    /** Wave 4 Pillar 5.1：Thompson Sampling Bandit 源收益分配计划（自适应调整预算与排序）。 */
    banditPlan?: BanditSourceAllocationPlan;
  }>,
  cap: number = MAX_QUERY_PLANNER_QUERIES,
): PlannerQueryRouting<Q> {
  const enabled = plannable(withCompanyLineage(sources.enabled));
  const registered = plannable(sources.registered);
  const dropped: Partial<Record<PlannerDropReason, number>> = {};
  const count = (reason: PlannerDropReason, by = 1): void => {
    dropped[reason] = (dropped[reason] ?? 0) + by;
  };
  const copies: Array<Readonly<{ origin: number; query: Q }>> = [];
  const alternatives: typeof copies = [];
  queries.forEach((query, origin) => {
    const routes = planQueryRoutes(query, enabled);
    if (!routes.length) {
      count(
        unroutedReason(planQueryRoutes(query, registered)) ??
          (planQueryRoutes(query, sources.registered).length > 0
            ? 'SOURCE_SYSTEM_PLANNED'
            : 'SOURCE_UNKNOWN'),
      );
      return;
    }
    const filters = filtersRecord(query.filters);
    const requested = requestedMarkets(filters);
    const targets = sources.targetCountries;
    const countries = requested.length ? requested : targets ?? [];
    const add = (key: string, narrowed: Readonly<Record<string, unknown>>) => {
      copies.push({ origin, query: { ...query, filters: { ...narrowed, source_hint: key } } });
    };
    const missing = new Set<string>();
    const covered = new Set<string>();
    for (const { providerKey } of routes) {
      if (!marketRestricted(providerKey)) {
        const allowed = targets?.length ? countries.filter(country => targets.includes(country)) : countries;
        if (allowed.length < countries.length) count('SOURCE_MARKET_UNSUPPORTED', countries.length - allowed.length);
        if (countries.length && !allowed.length) continue;
        add(providerKey, targets?.length ? filtersForCountries(filters, allowed) : filters);
        allowed.forEach(country => covered.add(country));
        continue;
      }
      const scope = countries.length ? { ...filters, country: countries } : filters;
      const decision = resolveSourceMarkets(providerKey, scope, sources);
      if (!countries.length && decision.status === 'supported') add(providerKey, filters);
      if (!countries.length && decision.status !== 'supported') {
        count(decision.status === 'unknown' ? 'SOURCE_INVENTORY_UNKNOWN' : 'SOURCE_MARKET_UNSUPPORTED');
      }
      for (const country of countries) {
        if (!decision.countries.includes(country) || (targets?.length && !targets.includes(country))) {
          count(decision.status === 'unknown' ? 'SOURCE_INVENTORY_UNKNOWN' : 'SOURCE_MARKET_UNSUPPORTED');
          missing.add(country);
          continue;
        }
        covered.add(country);
        add(providerKey, filtersForCountries(filters, [country]));
      }
    }
    // A new plan may use a different enabled source of the same class. Never
    // silently substitute one when replaying an already approved query.
    for (const country of missing) {
      if (covered.has(country) || (targets?.length && !targets.includes(country))) continue;
      const narrowed = filtersForCountries(filters, [country]);
      const fallback = enabled.find(source => source.sourceClass === query.source_class &&
        !routes.includes(source) && sources.sourceBudgets?.[source.providerKey] !== 0 &&
        !COVERAGE_EXCLUDED_SOURCE_KEYS.has(source.providerKey) &&
        resolveSourceMarkets(source.providerKey, narrowed, sources).status === 'supported');
      if (fallback) alternatives.push({
        origin, query: { ...query, filters: { ...narrowed, source_hint: fallback.providerKey } },
      });
    }
  });
  const signature = ({ query }: (typeof copies)[number]) =>
    JSON.stringify([query.source_class, query.filters, query.keywords]);
  const planned = new Set(copies.map(signature));
  for (const alternative of alternatives) {
    const id = signature(alternative);
    if (planned.has(id)) continue;
    copies.push(alternative);
    planned.add(id);
  }
  const mode = cheapFirstMode();
  const hasBandit = Boolean(sources.banditPlan && sources.banditPlan.allocations.length > 0);
  // Already resolved with the market floor by resolveAdaptiveBanditPlan.
  const effectiveSourceBudgets = sources.sourceBudgets;
  const banditRankBySource = new Map<string, number>();
  if (hasBandit && sources.banditPlan) {
    sources.banditPlan.allocations.forEach((arm, idx) => {
      banditRankBySource.set(arm.sourceKey, arm.healthy ? idx : 1_000 + idx);
    });
  }
  // Q33② 每源查询预算：超出预算的副本按 query priority（再原序号）裁掉，enforce 或显式传入
  // Bandit 分配计划时实际移除；shadow（无 Bandit）只统计将移出量；public_web 除非被 Bandit 标记不健康否则豁免。
  let budgetDropped = 0;
  let underBudget = copies;
  let budgetApplied = copies;
  if ((mode !== 'off' || hasBandit) && effectiveSourceBudgets) {
    const keep = sourceBudgetIndices(copies.map(copy => copy.query), effectiveSourceBudgets);
    underBudget = copies.filter((_, index) => keep.has(index));
    budgetDropped = copies.length - underBudget.length;
    if (mode === 'enforce' || hasBandit) {
      budgetApplied = underBudget;
      if (budgetDropped > 0) count('SOURCE_QUERY_BUDGET', budgetDropped);
    }
  }
  // 两套排序只在「同 priority 时谁先保留」上不同：legacy 按原序号；cheap-first 先结构化源
  // （SOURCE_ROUTE_PRIORITY），public_web 副本最后保留；存在 Bandit 计划时优先按 Bandit ROI 排序。
  const keepWithinCap = (
    input: typeof copies,
    withSourcePriority: boolean,
  ): ReadonlySet<number> =>
    new Set(firstPerMarket(input.map((copy, index) => {
      const hint = copy.query.filters.source_hint;
      return {
        index,
        market: requestedMarkets(copy.query.filters)[0],
        priority: planPriority(copy.query.priority),
        bandit: typeof hint === 'string' ? banditRankBySource.get(hint) ?? 500 : 500,
        source: withSourcePriority ? sourceRoutePriority(hint) : 0,
      };
    }).sort((left, right) =>
      left.priority - right.priority ||
      left.bandit - right.bandit ||
      left.source - right.source ||
      left.index - right.index,
    )).slice(0, cap).map(entry => entry.index));
  // shadow 的「将替换」必须与 enforce 同口径：在预算移除后的副本上计算，否则灰度注记会高估影响。
  const replacedWithinCap = (input: typeof copies): number => {
    if (input.length <= cap) return 0;
    const legacy = keepWithinCap(input, false);
    const cheap = keepWithinCap(input, true);
    return [...cheap].filter((index) => !legacy.has(index)).length;
  };
  let kept = budgetApplied;
  let cheapFirstShadow: { replacedCopies: number; budgetDropped: number } | undefined;
  if (kept.length > cap) {
    const keep = mode === 'enforce' ? keepWithinCap(kept, true) : keepWithinCap(kept, false);
    if (mode === 'shadow') {
      cheapFirstShadow = { replacedCopies: replacedWithinCap(underBudget), budgetDropped };
    }
    const withinCap = kept;
    kept = withinCap.filter((_, index) => keep.has(index));
    count('PLAN_QUERY_CAP', withinCap.length - kept.length);
  } else if (mode === 'shadow') {
    cheapFirstShadow = { replacedCopies: replacedWithinCap(underBudget), budgetDropped };
  }
  return {
    queries: kept.map((copy) => copy.query),
    dropped,
    keptModelQueries: new Set(kept.map((copy) => copy.origin)).size,
    ...(cheapFirstShadow ? { cheapFirstShadow } : {}),
  };
}

/**
 * The plan's estimated scale counts only the queries that will run: the
 * model's estimate covers every query it wrote, so it is scaled by the share
 * of its queries the plan keeps. Missing or non-finite estimates stay null,
 * and so does the scale of a plan that kept none of the model's queries (only
 * cold-path queries are left, and those were never estimated).
 */
export function scaleEstimatedVolume(
  estimate: unknown,
  plannedQueries: number,
  keptQueries: number,
): number | null {
  if (typeof estimate !== 'number' || !Number.isFinite(estimate)) return null;
  if (plannedQueries > 0 && keptQueries === 0) return null;
  const share = plannedQueries > 0 && keptQueries < plannedQueries ? keptQueries / plannedQueries : 1;
  return Math.round(estimate * share);
}

/**
 * Tell the human plan review how many planner queries were left out and why,
 * on the first query's rationale (the cold-path warnings use the same place).
 */
export function withDroppedQueryNote<Q extends PlanQueryShape>(
  queries: Q[],
  dropped: PlannerDropCounts,
): Q[] {
  const reasons = PLANNER_DROP_REASONS.filter((reason) => (dropped[reason] ?? 0) > 0);
  const [first, ...rest] = queries;
  if (!reasons.length || first === undefined) return queries;
  const total = reasons.reduce((sum, reason) => sum + (dropped[reason] ?? 0), 0);
  const note = `[source_filter] 已移出 ${total} 条规划查询：${reasons
    .map((reason) => `${reason} ${dropped[reason]} 条`)
    .join('、')}`;
  return [{ ...first, rationale: `${first.rationale ?? ''}\n${note}` }, ...rest];
}

/**
 * cheap-first shadow（默认）下把「按结构化源优先裁剪将替换多少副本」写进计划首条查询的
 * rationale（与 [source_filter] 同位置），供人工计划 review 看到影子差异；enforce/off 无此注记。
 */
export function withCheapFirstShadowNote<Q extends PlanQueryShape>(
  queries: Q[],
  shadow: Readonly<{ replacedCopies: number; budgetDropped?: number }> | undefined,
): Q[] {
  const [first, ...rest] = queries;
  const replaced = shadow?.replacedCopies ?? 0;
  const budgetDropped = shadow?.budgetDropped ?? 0;
  if (!shadow || (replaced <= 0 && budgetDropped <= 0) || first === undefined) return queries;
  const parts: string[] = [];
  if (replaced > 0) parts.push(`按结构化源优先裁剪将替换 ${replaced} 条查询副本`);
  if (budgetDropped > 0) parts.push(`按每源查询预算将移出 ${budgetDropped} 条查询`);
  const note = `[cheap-first shadow] ${parts.join('；')}（当前 DISCOVERY_CHEAP_FIRST=shadow，未实际启用）`;
  return [{ ...first, rationale: `${first.rationale ?? ''}\n${note}` }, ...rest];
}

/** Wave 4 Pillar 5.1：把 Thompson Sampling Bandit 源收益分配摘要附在计划首条查询 rationale 上。 */
export function withBanditAllocationNote<Q extends PlanQueryShape>(
  queries: Q[],
  banditPlan: BanditSourceAllocationPlan | undefined,
): Q[] {
  const [first, ...rest] = queries;
  if (!first || !banditPlan || banditPlan.allocations.length === 0) return queries;
  const formatted = formatBanditAllocationNote(banditPlan);
  if (!formatted) return queries;
  return [{ ...first, rationale: `${first.rationale ?? ''}\n[bandit_allocator]\n${formatted}`.trim() }, ...rest];
}

/** 覆盖补齐不参与盲补的源：trade_fair 无匹配展会时注定空跑（2026-11-02 run 3212f6f3 八条全空）。 */
const COVERAGE_EXCLUDED_SOURCE_KEYS: ReadonlySet<string> = new Set(['trade_fair']);

/** 覆盖补齐只读取 ICP 的这两个字段。 */
export interface SourceCoverageIcp {
  readonly targetMarkets: unknown;
  readonly companyAttributes: unknown;
}

/** 补查询的固定 rationale（计划 review 据此识别确定性补齐，而非模型规划）。 */
export const SOURCE_COVERAGE_RATIONALE = '覆盖补齐：该源本轮无模型查询，按 ICP 主画像确定性补充';

function firstTermText(value: unknown): string | undefined {
  return splitTerms(value)[0];
}

/** 应覆盖源：可规划集合内、按注册顺序去重（一个 provider 多个 source_class 取首个）。 */
function coverageEligibleSources(
  lineage: readonly CompanyDiscoverySource[],
): CompanyDiscoverySource[] {
  const eligible: CompanyDiscoverySource[] = [];
  const seen = new Set<string>();
  for (const source of lineage) {
    const key = source.providerKey;
    if (seen.has(key) || !Object.hasOwn(PLANNER_SOURCE_GUIDE, key)) continue;
    if (SYSTEM_PLANNED_SOURCE_KEYS.has(key) || COVERAGE_EXCLUDED_SOURCE_KEYS.has(key)) continue;
    seen.add(key);
    eligible.push(source);
  }
  return eligible;
}

/** 已覆盖的源键：任一条查询的 source_hint 命中即算；无 hint 的查询按其 source_class 整类扇出。 */
function coveredSourceKeys(
  queries: readonly PlanQueryShape[],
  lineage: readonly CompanyDiscoverySource[],
): Set<string> {
  const covered = new Set<string>();
  for (const query of queries) {
    const hints = planQuerySourceHints(query.filters);
    if (hints === null) continue;
    if (hints.length === 0) {
      for (const source of lineage) {
        if (source.sourceClass === query.source_class) covered.add(source.providerKey);
      }
      continue;
    }
    for (const hint of hints) {
      for (const source of lineage) {
        if (sourceHintMatches(source.providerKey, hint)) covered.add(source.providerKey);
      }
    }
  }
  return covered;
}

/** 覆盖补齐的 ICP 主画像：首个目标国（原词与其 ISO2）、行业词、借用关键词、末位 priority。 */
interface CoverageFillContext {
  readonly firstTarget: string | undefined;
  readonly firstTargetIso2: string | undefined;
  readonly industry: string | undefined;
  /** ICP 的结构化贸易角色：兜底查询不得丢失它（否则 `trade_side` 只在模型查询里存在）。 */
  readonly tradeSide: string | null;
  readonly keywords: readonly string[];
  readonly productIntent: ProductIntent;
  readonly priority: number;
  readonly attributes: Record<string, unknown>;
}

const MAX_COVERAGE_BORROWED_KEYWORDS = 3;

/**
 * 补齐查询借用的关键词：规划器负责把 ICP 词翻译成目标市场语言（它写的查询里有意大利语/
 * 英语检索词），而 ICP 原词（如中文行业词）交给只认市场语言的源（public_web）会被检索
 * 语言过滤整体剥离 → 空检索串。这里从本轮已规划查询里借用语言可用的词，不臆造新词。
 */
function borrowedMarketKeywords(
  queries: readonly PlanQueryShape[],
  firstTarget: string | undefined,
): string[] {
  const language = searchLanguageFor({ filters: firstTarget ? { country: firstTarget } : {} });
  const seen = new Set<string>();
  const borrowed: string[] = [];
  for (const query of queries) {
    for (const raw of query.keywords ?? []) {
      if (typeof raw !== 'string') continue;
      const term = raw.trim();
      if (!term || seen.has(term)) continue;
      if (searchableTerms([term], language).length === 0) continue;
      seen.add(term);
      borrowed.push(term);
      if (borrowed.length >= MAX_COVERAGE_BORROWED_KEYWORDS) return borrowed;
    }
  }
  return borrowed;
}

function coverageFillQuery(
  source: CompanyDiscoverySource,
  context: CoverageFillContext,
): PlanQueryShape {
  const filters: Record<string, unknown> = { source_hint: source.providerKey };
  if (context.firstTarget) filters.country = context.firstTarget;
  if (context.industry) filters.industry = context.industry;
  if (context.tradeSide) filters.trade_side = context.tradeSide;
  const rationale = SOURCE_COVERAGE_RATIONALE;
  if (source.providerKey === 'channel_catalog') {
    for (const key of ['industry', 'sub_industry', 'product']) {
      const value = context.attributes[key];
      if (value != null) filters[key] = value;
    }
  }
  let keywords = [...context.keywords];
  if (source.providerKey === 'google_places') {
    const fill = resolveGooglePlacesCoverageFill({
      countryIso2: context.firstTargetIso2,
      industry: context.industry,
      tradeSide: context.tradeSide,
      borrowedKeywords: context.keywords,
      productIntent: context.productIntent,
    });
    if (fill.cities.length > 0) filters.cities = [...fill.cities];
    if (fill.keywords.length > 0) keywords = [...fill.keywords];
  }
  return withProductIntent({
    source_class: source.sourceClass,
    filters,
    keywords,
    rationale,
    priority: context.priority,
  }, context.productIntent);
}

interface PlanningCoverage extends SourceCoverageDeps {
  readonly budgets?: Readonly<Record<string, number | undefined>>;
  readonly beforeFeedback?: readonly PlanQueryShape[];
  readonly bindSearchTerms?: (query: PlanQueryShape) => PlanQueryShape;
}

/** Use the same per-source selection before and after adaptive rewrites. */
function sourceBudgetIndices(
  queries: readonly PlanQueryShape[],
  budgets: PlanningCoverage['budgets'],
): Set<number> {
  const ranked = queries.map((query, index) => ({
    index, key: String(query.filters.source_hint), market: requestedMarkets(query.filters)[0],
    priority: planPriority(query.priority),
  })).sort((a, b) => a.priority - b.priority || a.index - b.index);
  const bySource = new Map<string, typeof ranked>();
  for (const item of ranked) {
    const group = bySource.get(item.key) ?? [];
    group.push(item);
    bySource.set(item.key, group);
  }
  const allowed = new Set<number>();
  for (const [key, group] of bySource) {
    const budget = budgets?.[key];
    const limit = key === 'public_web' && budget !== 0 ? group.length : budget ?? group.length;
    for (const item of firstPerMarket(group).slice(0, limit)) allowed.add(item.index);
  }
  return allowed;
}

/** Recheck rewritten markets even on a full plan. Never resurrect a disabled or
 * unavailable source during coverage fill. Restore a displaced market from the
 * original plan before synthesizing any new query. */
export function withSourceCoverage(
  queries: readonly PlanQueryShape[],
  icp: SourceCoverageIcp,
  enabledSources: readonly CompanyDiscoverySource[],
  deps: PlanningCoverage = {},
  cap: number = MAX_DISCOVERY_PLAN_QUERIES,
): PlanQueryShape[] {
  const lineage = withCompanyLineage(enabledSources);
  const targets = boundedTargetCountries(icp.targetMarkets).map(stripMarketQualifier);
  const markets = requestedMarkets({ country: targets });
  const next: PlanQueryShape[] = [];
  const slots = new Set<string>();
  const dropped: Partial<Record<PlannerDropReason, number>> = {};
  const keep = (query: PlanQueryShape, restore: boolean) => {
    const key = String(query.filters.source_hint);
    const decision = resolveSourceMarkets(key, query.filters, deps);
    if (decision.status !== 'supported') {
      const reason = decision.status === 'unknown' ? 'SOURCE_INVENTORY_UNKNOWN' : 'SOURCE_MARKET_UNSUPPORTED';
      if (!restore) dropped[reason] = (dropped[reason] ?? 0) + 1;
      return;
    }
    const split = marketRestricted(key) && decision.countries.length > 0;
    for (const country of split ? decision.countries : [decision.countries[0]]) {
      if (split && markets.length && !markets.includes(country!)) continue;
      const slot = key + '/' + country;
      if (restore && (!country || !markets.includes(country) || slots.has(slot))) continue;
      slots.add(slot);
      next.push(split ? { ...query, filters: filtersForCountries(query.filters, [country!]) } : query);
    }
  };
  queries.forEach(query => keep(query, false));
  if (markets.length > 1) deps.beforeFeedback?.forEach(query => keep(query, true));
  const covered = coveredSourceKeys(next, lineage);
  const attributes = (icp.companyAttributes ?? {}) as Record<string, unknown>;
  const scenario = readBuyerProcurementScenario(attributes);
  const context = {
    industry: firstTermText(attributes.industry) ?? firstTermText(attributes.sub_industry),
    tradeSide: scenario ? (scenario === 'distribution' ? 'distributor' : null) : coverageBuyerRole(attributes),
    productIntent: readProductIntent(attributes),
    priority: next.reduce((max, query) => Math.max(max, planPriority(query.priority)), 0) + 1,
    attributes,
  };
  const eligible = coverageEligibleSources(lineage)
    .filter(source => deps.budgets?.[source.providerKey] !== 0)
    .sort((a, b) => sourceRoutePriority(a.providerKey) - sourceRoutePriority(b.providerKey));
  const fill = (source: CompanyDiscoverySource, country?: string) => {
    const decision = resolveSourceMarkets(source.providerKey, { country }, deps);
    if (decision.status !== 'supported') return false;
    const firstTargetIso2 = decision.countries[0];
    const firstTarget = firstTargetIso2 ?? country;
    const query = coverageFillQuery(source, {
      ...context, firstTarget, firstTargetIso2, keywords: borrowedMarketKeywords(queries, firstTarget),
    });
    // On the second pass, newly filled sources will not go through the main allocation again.
    const scoped = prepareBuyerScenarioQueries([query], scenario, icp.targetMarkets);
    // Bind the final market before assigning roles, just as in the first
    // pass. Only newly created slots need to go through this step.
    const bound = deps.bindSearchTerms ? scoped.map(deps.bindSearchTerms) : scoped;
    next.push(...(deps.beforeFeedback ? allocateBuyerSegments(bound, attributes) : bound));
    return true;
  };
  for (const source of eligible) {
    if (covered.has(source.providerKey) || next.length >= cap) continue;
    if (markets.length) markets.some(country => fill(source, country));
    else fill(source, targets[0]);
  }
  if (markets.length > 1) {
    const present = new Set(next.flatMap(query => requestedMarkets(query.filters)));
    for (const country of markets) {
      if (present.has(country)) continue;
      eligible.some(source => {
        const represented = new Set(next
          .filter(query => query.filters.source_hint === source.providerKey)
          .flatMap(query => requestedMarkets(query.filters)));
        const limit = deps.budgets?.[source.providerKey] ?? cap;
        // A repeated market can surrender a slot even when the source is full.
        return represented.size < limit && fill(source, country);
      });
    }
  }
  const allowed = sourceBudgetIndices(next, deps.budgets);
  if (allowed.size < next.length) dropped.SOURCE_QUERY_BUDGET = next.length - allowed.size;
  if (allowed.size > cap) {
    const ranked = next.map((query, index) => ({
      index, priority: planPriority(query.priority), market: requestedMarkets(query.filters)[0],
    })).filter(item => allowed.has(item.index)).sort((a, b) => a.priority - b.priority || a.index - b.index);
    for (const item of firstPerMarket(ranked).slice(cap)) allowed.delete(item.index);
    dropped.PLAN_QUERY_CAP = ranked.length - allowed.size;
  }
  return withDroppedQueryNote(next.filter((_, index) => allowed.has(index)), dropped);
}

/**
 * 统一将查询 filters.country 中可无歧义识别的单一国家词规范化为大写两位 ISO 码
 * （如 "Germany" / "德国" → "DE"、"United Kingdom" → "GB"），避免模型查询写英文全称而
 * 确定性补齐写 ISO 码导致前端市场栏中英文混排且重复（如 "Germany · 德国"）。
 * 无法无歧义解析为单一国家的地区词（如 "DACH"）原样保留。
 */
export function normalizePlanQueryCountries<Q extends PlanQueryShape>(queries: readonly Q[]): Q[] {
  const normalizeOne = (raw: unknown): unknown => {
    if (typeof raw !== 'string') return raw;
    const trimmed = raw.trim();
    if (!trimmed) return raw;
    const stripped = stripMarketQualifier(trimmed);
    const codes = targetCountryCodes({ filters: { country: [stripped] } });
    return codes.length === 1 ? codes[0]!.toUpperCase() : raw;
  };
  return queries.map((query) => {
    const filters = filtersRecord(query.filters);
    const country = filters.country;
    if (country === undefined || country === null) return query;
    let nextCountry: unknown;
    if (Array.isArray(country)) {
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const item of country) {
        const mapped = normalizeOne(item);
        const dedupeKey = typeof mapped === 'string' ? mapped.trim().toUpperCase() : null;
        if (dedupeKey && seen.has(dedupeKey)) continue;
        if (dedupeKey) seen.add(dedupeKey);
        out.push(mapped);
      }
      nextCountry = out;
    } else {
      nextCountry = normalizeOne(country);
    }
    return {
      ...query,
      filters: { ...filters, country: nextCountry },
    };
  });
}
