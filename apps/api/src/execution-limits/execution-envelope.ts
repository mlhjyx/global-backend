/**
 * Product execution-shape ceilings. These are platform safety contracts used
 * by providers, workflows and technical quotes; they are not customer usage
 * limits, balances, prices or commercial entitlements.
 *
 * 获客挖掘 vNext（2026-11-10 计划 §3 W1）：`DISCOVERY_UNCAPPED` 打开时，本文件里
 * 标为「产品帽」的常量切换到更高的安全上界。
 * 时间盒与固定调用次数仍由对应阶段分别约束。
 * 限流与出口治理（ToolBroker source_policy、rate limit）不属于产品帽，不随开关变化。
 * 开关默认 off（行为与 2026-11-10 前逐字节一致），畸形值一律回退 off。
 */
export function discoveryUncappedEnabled(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): boolean {
  const value = (env.DISCOVERY_UNCAPPED ?? '').trim().toLowerCase();
  return value === 'on' || value === 'true' || value === '1';
}

/**
 * 沙箱安全的进程 env 读取：Temporal workflow bundle 里没有 `process` 全局
 * （本模块被 discovery.run2.pipeline.workflow.ts 导入，顶层读 process.env 会让
 * workflow 任务以 ReferenceError 失败）。workflow 侧拿到空 env → 常量保持产品帽，
 * 而 workflow 逻辑本身不使用这些随开关变化的常量。
 */
export function ambientProcessEnv(): NodeJS.ProcessEnv {
  return typeof process === 'undefined' || !process.env ? {} : process.env;
}

/** 防爆安全界：纯十进制正整数；畸形或超过 `maximum` 回退默认（不静默放大）。 */
function safetyBound(
  raw: string | undefined,
  fallback: number,
  maximum: number,
): number {
  const text = (raw ?? '').trim();
  if (!/^\d+$/u.test(text)) return fallback;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximum
    ? parsed
    : fallback;
}

// 12→13（google_places 独立公司发现源注册面，2026-11-27）：报价上界的适配器因子随之 +1。
export const MAX_COMPANY_DISCOVERY_ADAPTERS = 13 as const;
export const MAX_COMPANIES_HOUSE_REGISTRY_PHRASES = 4;
export const MAX_COMPANIES_HOUSE_REGISTRY_RECORDS = 25;
export const COMPANIES_HOUSE_REGISTRY_QUERY_TIMEOUT_MS = 20_000;
export const MAX_COMPANIES_HOUSE_REGISTRY_PROFILES_PER_RUN = 25;
export const COMPANIES_HOUSE_REGISTRY_PROFILE_CONCURRENCY = 2;
export const COMPANIES_HOUSE_REGISTRY_PROFILE_WINDOW_MS = 12_000;
/** `discovery.query_plan` output schema bound. */
export const MAX_QUERY_PLANNER_QUERIES = 64 as const;
/** Deterministic cold-path queries added after planning: TED and openFDA, at most one each. */
export const MAX_INJECTED_PLAN_QUERIES = 2 as const;
export const MAX_DISCOVERY_PLAN_QUERIES =
  MAX_QUERY_PLANNER_QUERIES + MAX_INJECTED_PLAN_QUERIES;
/** 去帽模式的记录安全界默认：25 的产品帽 × 40，余额先于它耗尽。 */
export const UNCAPPED_DISCOVERY_PROVIDER_RECORDS = 1_000 as const;
/** env `DISCOVERY_MAX_PROVIDER_RECORDS` 的可配置上界（防畸形配置把执行形状吹爆）。 */
export const DISCOVERY_PROVIDER_RECORDS_MAX = 100_000 as const;
/** 每查询每适配器的提供方记录上限：产品帽 25；去帽模式升为防爆界（env 可调）。 */
export function resolveMaxDiscoveryProviderRecords(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): number {
  return discoveryUncappedEnabled(env)
    ? safetyBound(
        env.DISCOVERY_MAX_PROVIDER_RECORDS,
        UNCAPPED_DISCOVERY_PROVIDER_RECORDS,
        DISCOVERY_PROVIDER_RECORDS_MAX,
      )
    : 25;
}
export const MAX_DISCOVERY_PROVIDER_RECORDS: number =
  resolveMaxDiscoveryProviderRecords();
/** Capped-mode deep fit ceiling: matches Run 2 QUICK_SCAN_POOL_LIMIT_CAPPED (500) so quotes do not multiply 66×11×25 into an $8k+ wall. */
export const CAPPED_DISCOVERY_FIT_COMPANIES = 500 as const;
/**
 * 流式 L1 每轮最多提取判分的公司数。 受控去帽模式与完整 fit 集合共用
 * 同一个有限安全界，避免 L0 先把第 501 家静默丢掉。
 */
export const MAX_STREAMING_L1_COMPANIES: number =
  resolveMaxDiscoveryFitCompanies();
export function resolveMaxDiscoveryFitCompanies(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): number {
  const productBound =
    MAX_DISCOVERY_PLAN_QUERIES *
    MAX_COMPANY_DISCOVERY_ADAPTERS *
    resolveMaxDiscoveryProviderRecords(env);
  return discoveryUncappedEnabled(env)
    ? productBound
    : Math.min(CAPPED_DISCOVERY_FIT_COMPANIES, productBound);
}
export const MAX_DISCOVERY_FIT_COMPANIES: number =
  resolveMaxDiscoveryFitCompanies();

/**
 * Post-discovery stages use bounded continuation activities.  The old 50/25
 * values are activity batch defaults, not a business delivery ceiling.  When
 * the controlled uncapped mode is enabled, allow the workflow to continue
 * through the persisted candidate set while retaining a finite safety bound.
 * An explicit environment value can lower the bound for an isolated run.
 */
export const UNCAPPED_DISCOVERY_POST_STAGE_COMPANIES = 1_000 as const;
export const DISCOVERY_POST_STAGE_COMPANIES_MAX = 10_000 as const;
export function resolveDiscoveryPostStageCompanies(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
  capped: number,
): number {
  return discoveryUncappedEnabled(env)
    ? safetyBound(
        env.DISCOVERY_MAX_POST_STAGE_COMPANIES,
        UNCAPPED_DISCOVERY_POST_STAGE_COMPANIES,
        DISCOVERY_POST_STAGE_COMPANIES_MAX,
      )
    : capped;
}

// Per plan query, before the provider fan-out: taxonomy terms sent to the
// `taxonomy.normalize` cold path (one model call per unresolved term).
export const MAX_QUERY_TAXONOMY_INDUSTRY_TERMS = 4 as const;
export const MAX_QUERY_TAXONOMY_COUNTRY_TERMS = 2 as const;

// Per plan query, per company discovery adapter.
export const MAX_PUBLIC_WEB_SEARCHES_PER_QUERY = 3 as const;
export const MAX_PUBLIC_WEB_DOMAINS_PER_QUERY = 14 as const;
export const MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY = 3 as const;
export const MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY = 3 as const;
/** 计划已有独立 google_places 源时，将 public_web 省下的 Places 配额转入 google_places 的单查询硬上限。 */
export const MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER = 6 as const;
export const MAX_DIRECTORY_SEARCHES_PER_QUERY = 4 as const;
export const MAX_DIRECTORY_LISTING_PAGES = 8 as const;
export const MAX_DIRECTORY_PAGINATION = 3 as const;
export const DIRECTORY_GROUP_TIMEOUT_MS = 45_000;
export const DIRECTORY_SEARCH_TIMEOUT_MS = 10_000;
export const DIRECTORY_PAGE_TIMEOUT_MS = 15_000;
export const DIRECTORY_SKIP_CODES = [
  'DIRECTORY_LISTING_IRRELEVANT',
  'DIRECTORY_SEARCH_TIMEOUT',
  'DIRECTORY_PAGE_TIMEOUT',
  'DIRECTORY_GROUP_TIMEOUT',
] as const;
export type DirectorySkipCode = typeof DIRECTORY_SKIP_CODES[number];
/** wikidata, osm, ted and openfda issue one search wire per query. */
export const MAX_SINGLE_SEARCH_WIRES_PER_QUERY = 1 as const;

// Post-discovery stages of one run, and their per-company wires.
/** Website profile (G3 5.4b): before fit, homepage + Impressum + at most one first-party project page, one model call. */
export const MAX_DISCOVERY_PROFILE_COMPANIES: number =
  resolveDiscoveryPostStageCompanies(ambientProcessEnv(), 50);
export const MAX_WEBSITE_PROFILE_FETCHES_PER_COMPANY = 3 as const;
/** BI-14 contact paths (switch company_contact): the linked contact page, rendered to look for a form. */
export const MAX_WEBSITE_PROFILE_RENDERS_PER_COMPANY = 1 as const;
export const MAX_DISCOVERY_ENRICH_COMPANIES: number =
  resolveDiscoveryPostStageCompanies(ambientProcessEnv(), 50);
/** GLEIF: country search, name-only retry, direct and ultimate parent. */
export const MAX_GLEIF_FETCHES_PER_COMPANY = 4 as const;
/** EU VIES: one VAT verification call per company with a validated EU VAT ID. */
export const MAX_VIES_CHECKS_PER_COMPANY = 1 as const;
/** Wikidata: entity search, candidate claims, referenced labels. */
export const MAX_WIKIDATA_ENTITY_READS_PER_COMPANY = 3 as const;
export const MAX_DISCOVERY_SIGNAL_COMPANIES = 12 as const;
export const MAX_DISCOVERY_WATCH_COMPANIES = 12 as const;

// Contact stage: `discoverRunContacts` runs inside the 30-minute start-to-close
// activity window (discovery.workflow.ts signalActs). Two companies are in
// flight at a time and the soft deadline stops claiming new ones so the pair
// in flight can finish inside the window. The company count is a separate bound.
export const CONTACT_DISCOVERY_COMPANY_CONCURRENCY = 2 as const;
export const MAX_CONTACT_DISCOVERY_COMPANIES: number =
  resolveDiscoveryPostStageCompanies(ambientProcessEnv(), 25);
/**
 * 18 minutes: the two companies still in flight at the deadline finish inside the
 * 30-minute window even at the 10-minute worst-case unit (18 + 10 < 30).
 */
export const CONTACT_DISCOVERY_SOFT_DEADLINE_MS = 1_080_000 as const;
export const MAX_SITEMAP_ROOTS = 4 as const;
export const MAX_CHILD_SITEMAPS = 3 as const;
/** robots.txt, then the sitemap roots and index children. */
export const MAX_SITEMAP_HTTP_GETS = 1 + MAX_SITEMAP_ROOTS + MAX_CHILD_SITEMAPS;
export const CAREERS_PROBE_PATHS = Object.freeze([
  '/careers', '/en/careers', '/career', '/jobs', '/karriere', '/company/careers',
] as const);
/** Sitemap reads, careers HEAD probes, and one ATS board read. */
export const MAX_STRUCTURED_HARVEST_HTTP_GETS =
  MAX_SITEMAP_HTTP_GETS + CAREERS_PROBE_PATHS.length + 1;
export const MAX_STRUCTURED_HARVEST_RENDERS = 1 as const;
export const MAX_DIGITAL_FOOTPRINT_RENDERS = 1 as const;

// Seller understanding (POST /companies): homepage plus selected subpages.
export const MAX_UNDERSTANDING_SUBPAGES = 6 as const;

// Execution excludes rate-limit and semaphore waits. Total elapsed time still bounds each source.
export const L2_CONTACT_SOURCE_TIMEOUT_MS = 90_000;
// One Redis admission window for optional rendering, shared across a source’s pages.
export const L2_CONTACT_RENDER_BUDGET_MS = 30_000;
export const L2_CONTACT_SOURCE_WALL_MS = 180_000;
// B2-2 / N2M: decision_maker 已定型首选 gpt-6.2-sol（单页首尝试 90s / 总时限 120s，最多 4 页并行抽取），
// 或开启 PERSON_CONTACT_MODEL_EXTRACT_ENABLED 时，放宽单源时钟至 150_000 / 210_000 以覆盖单页最长耗时加抓取时间。
export const L2_CONTACT_SOURCE_MODEL_TIMEOUT_MS = 150_000;
export const L2_CONTACT_SOURCE_MODEL_WALL_MS = 210_000;
export const L2_CONTACT_MODEL_CONCURRENCY = 4;
// 5→7（接入 openfda 官方联络人与 ted 采购方联系方式适配器，非对应来源公司零出网短路）。
export const MAX_CONTACT_DISCOVERY_ADAPTERS = 7 as const;
export const MAX_CONTACTS_PER_DISCOVERY_ADAPTER = 25 as const;
export const MAX_DECISION_MAKER_PAGES = 4 as const;
export const DECISION_MAKER_EXTRACT_CONCURRENCY = 4 as const;
/** public_web 联系人路径：首页之外最多再抓的 contact/impressum/about 页数。 */
export const MAX_PUBLIC_WEB_CONTACT_LINKED_PAGES = 4 as const; // A1：法律页固定路径变体需要多个槽位（/impressum, /kontakt, /impressum/, …）
/** social_presence 索引层：每家最多发出的社媒 dork 数（buildSocialDorks 上限）。 */
export const MAX_SOCIAL_DORKS = 4 as const;
/** social_presence 商业找人轨：每家最多 2 次 Serper LinkedIn X-Ray 与 1 次 Exa People。 */
export const MAX_SOCIAL_SERPER_QUERIES = 2 as const;
export const MAX_SOCIAL_EXA_PEOPLE_QUERIES = 1 as const;
/** social_presence 档案/直抓层：每个候选页最多 3 次抓取（Wayback availability + 档案副本 + 直抓）。 */
export const MAX_SOCIAL_FETCHES_PER_CANDIDATE = 3 as const;
/** companies_house 联系人发现：公司搜索 + officers 两次调用。 */
export const MAX_COMPANIES_HOUSE_CONTACT_CALLS = 2 as const;
/** social_presence 档案/直抓层：每家最多补抓的候选个人页数（D5 每家页数上限的社媒部分）。 */
export const MAX_SOCIAL_PROFILE_FETCHES = 4 as const;
export const MAX_EMAIL_GUESS_CONTACTS = 25 as const;
export const MAX_EMAIL_PROBE_CANDIDATES = 8 as const;
/** 发现 run 的邮箱补全：每公司 ≤6 次 SMTP 探测（D5 §六），跨该公司全部联系人共享。 */
export const MAX_RUN_EMAIL_PROBES_PER_COMPANY = 6 as const;
export const MAX_EMAIL_VERIFY_PHYSICAL_CALLS_PER_TARGET = 1 as const;

// P1-10 联系人富集（付费 finder / 验证 API）的执行形状上限——不是客户配额。
/** 每公司每轮富集最多 finder 调用（计划 §2.3.4.7；跨该公司的全部联系人共享）。 */
export const MAX_ENRICH_FINDER_CALLS_PER_COMPANY = 10 as const;
/** 单个地址的验证瀑布调用上限（计划 §2.3.5.3：≤6，含解析与仲裁）。 */
export const MAX_ENRICH_VERIFICATION_CALLS_PER_ADDRESS = 6 as const;
/** HTTP 端点单次请求最多处理的联系人（与 guess-emails 的 25 同量级、更保守）。 */
export const MAX_ENRICH_CONTACTS_PER_REQUEST = 10 as const;
/** 富集批内并发公司数（与联系人发现阶段一致：2）。 */
export const ENRICH_COMPANY_CONCURRENCY = 2 as const;
/** 每公司软截止 10 分钟（计划 §2.3.4.7）：到期不再开新联系人，在飞的可收尾。 */
export const ENRICH_SOFT_DEADLINE_MS = 600_000 as const;
/** 流式和非流式的常规找邮名额；非流式额外允许本 ICP 已人工采纳的匹配公司。 */
export const MAX_RUN_ENRICH_COMPANIES = 25 as const;
