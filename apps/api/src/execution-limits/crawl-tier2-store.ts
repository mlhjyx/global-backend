import { createHash } from 'node:crypto';
import { registrableSiteDomain } from '../adapters/same-site-redirect';

/**
 * 第二档（窄范围静态 403 浏览器身份单次兜底）Redis 限频、冷却与双自动熔断契约（规格 §2.5）：
 * - 环境变量开关 `CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED` 默认关闭（仅 `'true'` / `'1'` 开启）；
 * - Redis 急停键 `crawl:tier2:kill_switch` 每次准入前必读，Redis 不可用时严格 Fail-Closed；
 * - 硬帽：单可注册域 7 天 1 次、最多 2 页、页间隔 `max(5s, Crawl-delay)`、
 *   全局并发 `<=2` / `<=0.2 RPS` / 每日 `<=200` 域、二次受阻 `14 天` 冷却；
 * - 停手线 1（常规 GlobalBot 拦截率恶化 >+1.0pp 或已确认 LIVE 复访新变拦截 >=3% 且 >=3 家）与
 *   停手线 2（第二档满 20 域后二次被封率 >50%）任一触线自动写入 `crawl:tier2:kill_switch`。
 */

export const CRAWL_TIER2_ENABLED_ENV = 'CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED' as const;
export const CRAWL_TIER2_EXCLUDED_DOMAINS_ENV = 'CRAWL_TIER2_EXCLUDED_DOMAINS' as const;

export const CRAWL_TIER2_RATE_LIMIT_BUCKET_ID = 'tier2.browser_http' as const;
export const CRAWL_TIER2_KILL_SWITCH_KEY = 'crawl:tier2:kill_switch' as const;
export const CRAWL_TIER2_DOMAIN_KEY_PREFIX = 'crawl:tier2:domain:' as const;
export const CRAWL_TIER2_DAILY_KEY_PREFIX = 'crawl:tier2:daily:' as const;
export const CRAWL_TIER2_DAILY_REQUESTS_KEY_PREFIX = 'crawl:tier2:daily_requests:' as const;
export const CRAWL_TIER2_HEALTH_KEY_PREFIX = 'crawl:tier2:health:' as const;
export const CRAWL_TIER2_STATS_DOMAINS_KEY = 'crawl:tier2:stats:domains' as const;

const MS_PER_HOUR = 60 * 60 * 1_000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

export const TIER2_DOMAIN_COOLDOWN_MS = 7 * MS_PER_DAY;
export const TIER2_SECONDARY_BLOCK_COOLDOWN_MS = 14 * MS_PER_DAY;
export const TIER2_DAILY_KEY_TTL_MS = 48 * MS_PER_HOUR;
export const TIER2_HEALTH_RETENTION_MS = 14 * MS_PER_DAY;
export const TIER2_STATS_RETENTION_MS = 30 * MS_PER_DAY;

export const TIER2_MIN_PAGE_GAP_MS = 5_000;
export const TIER2_MAX_PAGES_PER_DOMAIN = 2 as const;
export const TIER2_GLOBAL_CONCURRENCY = 2 as const;
export const TIER2_GLOBAL_RPS = 0.2 as const;
export const TIER2_DAILY_MAX_DOMAINS = 200 as const;
/** 每日物理请求硬上限（含第 1/2 页、同站跳转每一跳及第二档期间未缓存 robots 物理请求；默认 200 域 × 2 页 = 400）。 */
export const TIER2_DAILY_MAX_REQUESTS = 400 as const;

/** 无前置 >=200 域动态基线时，锚定 R3 1,000 域实测基线拦截率 5.20%。 */
export const TIER2_EGRESS_ANCHOR_BASELINE_BLOCK_RATE = 0.052;
export const TIER2_EGRESS_BASELINE_MIN_DOMAINS = 200;
export const TIER2_EGRESS_BASELINE_MAX_DOMAINS = 500;
export const TIER2_EGRESS_WINDOW_SIZE = 100;
export const TIER2_EGRESS_MAX_DELTA_PP = 0.01;
export const TIER2_LIVE_REVISIT_MIN_BLOCKED_COUNT = 3;
export const TIER2_LIVE_REVISIT_BLOCK_RATE_PCT = 3;
export const TIER2_SECONDARY_MIN_DOMAINS = 20;
export const TIER2_SECONDARY_BLOCK_RATE_PCT = 50;

export type MajorWafVendor = 'cloudflare' | 'akamai' | 'cloudfront' | 'azure';

export type CrawlTier2KillSwitchReason =
  | 'egress_block_rate_degraded'
  | 'egress_major_waf_block_rate_degraded'
  | 'egress_live_revisit_blocked'
  | 'tier2_secondary_block_rate_exceeded';

export interface CrawlTier2StoreConfig {
  /** 单域默认冷却时长（默认 7 天；本地验证可注入短值模拟）。 */
  readonly domainCooldownMs?: number;
  /** 二次受阻冷却时长（默认 14 天；本地验证可注入短值模拟）。 */
  readonly secondaryBlockCooldownMs?: number;
  /** 页间最小间隔（默认 5,000 ms；本地验证可注入短值模拟）。 */
  readonly minPageGapMs?: number;
  /** 每日最多域名数（默认且硬上限 200；不可通过配置放宽超过 200）。 */
  readonly dailyMaxDomains?: number;
  /** 每日最多物理请求数（默认且硬上限 400，含每跳跳转与第二档期间 robots 请求；不可通过配置放宽超过 400）。 */
  readonly dailyMaxRequests?: number;
  /** 全局最大并发（默认且硬上限 2；不可放宽超过 2）。 */
  readonly globalConcurrency?: number;
  /** 全局最大速率（默认且硬上限 0.2 RPS；非生产测试可注入更快速率以便快速跑完 200 域验证）。 */
  readonly globalRps?: number;
  /** 出口基线最少独立域名数（默认 200）。 */
  readonly egressBaselineMinDomains?: number;
  /** 出口基线窗口最大保留独立域名数（默认 500）。 */
  readonly egressBaselineMaxDomains?: number;
  /** 出口滑动窗口大小（默认 100）。 */
  readonly egressWindowSize?: number;
  /** 无动态基线时的锚定拦截率（默认 0.052）。 */
  readonly egressAnchorBaselineBlockRate?: number;
  /** 出口拦截率恶化阈值（默认 0.01，即 +1.0 个百分点）。 */
  readonly egressMaxDeltaPp?: number;
  /** LIVE 复访新变拦截最少家数（默认 3）。 */
  readonly liveRevisitMinBlockedCount?: number;
  /** LIVE 复访新变拦截比例百分比阈值（默认 3，即 >=3%）。 */
  readonly liveRevisitBlockRatePct?: number;
  /** 停手线 2 触发评估的最少独立域名数（默认 20）。 */
  readonly secondaryMinDomains?: number;
  /** 停手线 2 二次被封率百分比阈值（默认 50，即严格 >50%）。 */
  readonly secondaryBlockRatePct?: number;
  /** 可选 Redis 键前缀（默认 `crawl:tier2:`；仅用于隔离验证，不改变默认生产键名）。 */
  readonly keyPrefix?: string;
}

export interface ResolvedCrawlTier2StoreConfig {
  readonly domainCooldownMs: number;
  readonly secondaryBlockCooldownMs: number;
  readonly minPageGapMs: number;
  readonly dailyMaxDomains: number;
  readonly dailyMaxRequests: number;
  readonly globalConcurrency: number;
  readonly globalRps: number;
  readonly egressBaselineMinDomains: number;
  readonly egressBaselineMaxDomains: number;
  readonly egressWindowSize: number;
  readonly egressAnchorBaselineBlockRate: number;
  readonly egressMaxDeltaPp: number;
  readonly liveRevisitMinBlockedCount: number;
  readonly liveRevisitBlockRatePct: number;
  readonly secondaryMinDomains: number;
  readonly secondaryBlockRatePct: number;
  readonly keyPrefix: string;
}

export interface CrawlTier2PreflightResult {
  readonly allowed: boolean;
  readonly reason?:
    | 'kill_switch_active'
    | 'domain_cooldown'
    | 'daily_cap_reached'
    | 'daily_request_cap_reached';
  readonly killSwitchValue?: string;
  readonly domainCooldownRemainingMs?: number;
  readonly dailyCount?: number;
  readonly dailyRequestCount?: number;
}

export interface CrawlTier2ClaimResult {
  readonly admitted: boolean;
  readonly reason?:
    | 'kill_switch_active'
    | 'domain_cooldown'
    | 'daily_cap_reached'
    | 'daily_request_cap_reached';
  readonly killSwitchValue?: string;
  readonly dailyCount?: number;
  readonly dailyRequestCount?: number;
}

export interface CrawlTier2PhysicalRequestGateResult {
  readonly allowed: boolean;
  readonly reason?: 'kill_switch_active' | 'daily_request_cap_reached';
  readonly killSwitchValue?: string;
  readonly dailyRequestCount?: number;
}

export interface CrawlTier2HealthSnapshot {
  readonly killSwitchActive: boolean;
  readonly killSwitchValue: string | null;
  readonly egressBaselineBlockRate: number;
  readonly egressBaselineDomains: number;
  readonly egressWindowBlockRate: number | null;
  readonly egressWindowDomains: number;
  readonly majorWafBaselineBlockRate: number | null;
  readonly majorWafBaselineDomains: number;
  readonly majorWafWindowBlockRate: number | null;
  readonly majorWafWindowDomains: number;
  readonly liveRevisitBlockedCount: number;
  readonly liveRevisitTotal: number;
  readonly tier2TotalDomains: number;
  readonly tier2SecondaryBlockedDomains: number;
  readonly tier2SecondaryBlockRate: number | null;
}

export interface CrawlTier2CircuitEvaluation {
  readonly tripped: boolean;
  readonly newlyTripped: boolean;
  readonly tripReason?: CrawlTier2KillSwitchReason;
  readonly snapshot: CrawlTier2HealthSnapshot;
}

export interface CrawlTier2Store {
  readonly config: ResolvedCrawlTier2StoreConfig;
  preflight(registrableDomain: string, nowMs?: number): Promise<CrawlTier2PreflightResult>;
  isKillSwitchActive(): Promise<{ readonly active: boolean; readonly value: string | null }>;
  acquireSlot(signal?: AbortSignal): Promise<() => Promise<void>>;
  claimAdmission(registrableDomain: string, nowMs?: number): Promise<CrawlTier2ClaimResult>;
  /** 拿到全局并发槽之后、每次物理发包之前原子复核急停键并扣减每日物理请求上限（含跳转每一跳与 robots）。 */
  consumePhysicalRequest(nowMs?: number): Promise<CrawlTier2PhysicalRequestGateResult>;
  extendSecondaryBlockCooldown(registrableDomain: string): Promise<void>;
  recordHonestEgressOutcome(input: {
    readonly registrableDomain: string;
    readonly blocked: boolean;
    readonly majorWafVendor?: MajorWafVendor | null;
    readonly wasPreviouslyLive?: boolean;
    readonly tier2Enabled: boolean;
    readonly nowMs?: number;
  }): Promise<CrawlTier2CircuitEvaluation>;
  recordTier2DomainOutcome(input: {
    readonly registrableDomain: string;
    readonly secondaryBlocked: boolean;
    readonly nowMs?: number;
  }): Promise<CrawlTier2CircuitEvaluation>;
  getHealthSnapshot(): Promise<CrawlTier2HealthSnapshot>;
  tripKillSwitch(value: string): Promise<void>;
}

/**
 * 环境变量开关：仅显式配置为 `'true'` 或 `'1'` 时允许进入第二档准入判定；
 * 缺省或其他任意值一律关闭。
 */
export function isCrawlBrowserIdentityFallbackEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[CRAWL_TIER2_ENABLED_ENV]?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function resolveCrawlTier2ExcludedDomains(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env[CRAWL_TIER2_EXCLUDED_DOMAINS_ENV]?.trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/^www\./u, '').replace(/\/.*$/u, ''))
    .filter(Boolean);
}

function clampPositiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function resolveCrawlTier2StoreConfig(
  override: CrawlTier2StoreConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCrawlTier2StoreConfig {
  const isProd = env.NODE_ENV === 'production';
  const maxAllowedRps = isProd ? TIER2_GLOBAL_RPS : 50;
  const globalRps =
    typeof override.globalRps === 'number' && Number.isFinite(override.globalRps) && override.globalRps > 0
      ? Math.min(maxAllowedRps, override.globalRps)
      : TIER2_GLOBAL_RPS;

  const domainCooldownMs = clampPositiveInt(
    override.domainCooldownMs,
    TIER2_DOMAIN_COOLDOWN_MS,
    isProd ? TIER2_DOMAIN_COOLDOWN_MS : 100,
    TIER2_DOMAIN_COOLDOWN_MS,
  );
  const secondaryBlockCooldownMs = clampPositiveInt(
    override.secondaryBlockCooldownMs,
    TIER2_SECONDARY_BLOCK_COOLDOWN_MS,
    isProd ? TIER2_SECONDARY_BLOCK_COOLDOWN_MS : 200,
    TIER2_SECONDARY_BLOCK_COOLDOWN_MS,
  );
  const minPageGapMs = clampPositiveInt(
    override.minPageGapMs,
    TIER2_MIN_PAGE_GAP_MS,
    isProd ? TIER2_MIN_PAGE_GAP_MS : 50,
    60_000,
  );
  const egressBaselineMinDomains = clampPositiveInt(
    override.egressBaselineMinDomains,
    TIER2_EGRESS_BASELINE_MIN_DOMAINS,
    isProd ? TIER2_EGRESS_BASELINE_MIN_DOMAINS : 1,
    10_000,
  );
  const egressBaselineMaxDomains = Math.max(
    egressBaselineMinDomains,
    clampPositiveInt(
      override.egressBaselineMaxDomains,
      TIER2_EGRESS_BASELINE_MAX_DOMAINS,
      egressBaselineMinDomains,
      10_000,
    ),
  );
  const keyPrefix =
    override.keyPrefix && /^[a-z0-9:_-]+$/iu.test(override.keyPrefix)
      ? (override.keyPrefix.endsWith(':') ? override.keyPrefix : `${override.keyPrefix}:`)
      : 'crawl:tier2:';

  return {
    domainCooldownMs,
    secondaryBlockCooldownMs,
    minPageGapMs,
    dailyMaxDomains: clampPositiveInt(
      override.dailyMaxDomains,
      TIER2_DAILY_MAX_DOMAINS,
      1,
      TIER2_DAILY_MAX_DOMAINS,
    ),
    dailyMaxRequests: clampPositiveInt(
      override.dailyMaxRequests,
      TIER2_DAILY_MAX_REQUESTS,
      1,
      TIER2_DAILY_MAX_REQUESTS,
    ),
    globalConcurrency: clampPositiveInt(
      override.globalConcurrency,
      TIER2_GLOBAL_CONCURRENCY,
      1,
      TIER2_GLOBAL_CONCURRENCY,
    ),
    globalRps,
    egressBaselineMinDomains,
    egressBaselineMaxDomains,
    egressWindowSize: clampPositiveInt(
      override.egressWindowSize,
      TIER2_EGRESS_WINDOW_SIZE,
      isProd ? TIER2_EGRESS_WINDOW_SIZE : 5,
      1_000,
    ),
    egressAnchorBaselineBlockRate:
      typeof override.egressAnchorBaselineBlockRate === 'number' &&
      Number.isFinite(override.egressAnchorBaselineBlockRate) &&
      override.egressAnchorBaselineBlockRate >= 0 &&
      override.egressAnchorBaselineBlockRate <= 1
        ? override.egressAnchorBaselineBlockRate
        : TIER2_EGRESS_ANCHOR_BASELINE_BLOCK_RATE,
    egressMaxDeltaPp:
      typeof override.egressMaxDeltaPp === 'number' &&
      Number.isFinite(override.egressMaxDeltaPp) &&
      override.egressMaxDeltaPp > 0 &&
      override.egressMaxDeltaPp <= 0.5
        ? override.egressMaxDeltaPp
        : TIER2_EGRESS_MAX_DELTA_PP,
    liveRevisitMinBlockedCount: clampPositiveInt(
      override.liveRevisitMinBlockedCount,
      TIER2_LIVE_REVISIT_MIN_BLOCKED_COUNT,
      1,
      100,
    ),
    liveRevisitBlockRatePct: clampPositiveInt(
      override.liveRevisitBlockRatePct,
      TIER2_LIVE_REVISIT_BLOCK_RATE_PCT,
      1,
      100,
    ),
    secondaryMinDomains: clampPositiveInt(
      override.secondaryMinDomains,
      TIER2_SECONDARY_MIN_DOMAINS,
      isProd ? TIER2_SECONDARY_MIN_DOMAINS : 2,
      1_000,
    ),
    secondaryBlockRatePct: clampPositiveInt(
      override.secondaryBlockRatePct,
      TIER2_SECONDARY_BLOCK_RATE_PCT,
      1,
      100,
    ),
    keyPrefix,
  };
}

export function normalizeTier2RegistrableDomain(domainOrUrl: string): string | null {
  const trimmed = domainOrUrl.trim().toLowerCase();
  if (!trimmed) return null;
  const parsed = trimmed.includes('://') ? URL.parse(trimmed) : URL.parse(`https://${trimmed}`);
  if (!parsed || !parsed.hostname) return null;
  const registrable = registrableSiteDomain(parsed);
  if (!registrable || registrable.length > 253 || !/^[a-z0-9.-]+$/u.test(registrable)) {
    return null;
  }
  return registrable;
}

export function hashTier2DomainKey(registrableDomain: string): string {
  return createHash('sha256').update(registrableDomain.toLowerCase()).digest('hex').slice(0, 16);
}

export function formatTier2UtcDateBucket(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function buildTier2RedisKeys(keyPrefix = 'crawl:tier2:') {
  const prefix = keyPrefix.endsWith(':') ? keyPrefix : `${keyPrefix}:`;
  return {
    killSwitch: `${prefix}kill_switch`,
    domain: (registrableDomain: string) => `${prefix}domain:${registrableDomain}`,
    daily: (utcDate: string) => `${prefix}daily:${utcDate}`,
    dailyRequests: (utcDate: string) => `${prefix}daily_requests:${utcDate}`,
    healthSeq: `${prefix}health:seq`,
    baselineAllOrder: `${prefix}health:baseline:all:order`,
    baselineAllStatus: `${prefix}health:baseline:all:status`,
    windowAllOrder: `${prefix}health:window:all:order`,
    windowAllStatus: `${prefix}health:window:all:status`,
    baselineWafOrder: `${prefix}health:baseline:major_waf:order`,
    baselineWafStatus: `${prefix}health:baseline:major_waf:status`,
    windowWafOrder: `${prefix}health:window:major_waf:order`,
    windowWafStatus: `${prefix}health:window:major_waf:status`,
    liveRevisitOrder: `${prefix}health:live_revisit:order`,
    liveRevisitStatus: `${prefix}health:live_revisit:status`,
    statsDomains: `${prefix}stats:domains`,
  } as const;
}

/** 只读预检：检查急停键、单域冷却、当日 200 域上限与当日物理请求上限，绝不消耗限流令牌或写锁。 */
export const TIER2_PREFLIGHT_SCRIPT = `
local ks = redis.call('GET', KEYS[1])
if ks and ks ~= '' then
  return {'denied', 'kill_switch_active', ks}
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  local pttl = tonumber(redis.call('PTTL', KEYS[2])) or 0
  return {'denied', 'domain_cooldown', tostring(math.max(0, pttl))}
end
local daily_max = tonumber(ARGV[1]) or 200
local cur_daily = tonumber(redis.call('GET', KEYS[3]) or '0') or 0
if cur_daily >= daily_max then
  return {'denied', 'daily_cap_reached', tostring(cur_daily)}
end
local daily_req_max = tonumber(ARGV[2]) or 400
local cur_req = tonumber(redis.call('GET', KEYS[4]) or '0') or 0
if cur_req >= daily_req_max then
  return {'denied', 'daily_request_cap_reached', tostring(cur_req)}
end
return {'allowed', '', tostring(cur_daily)}
`;

/** 仅读急停键（第 2 页前复查）。 */
export const TIER2_KILL_SWITCH_READ_SCRIPT = `
local ks = redis.call('GET', KEYS[1])
if ks and ks ~= '' then
  return {1, ks}
end
return {0, ''}
`;

/** 写入急停键。 */
export const TIER2_KILL_SWITCH_SET_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1])
return 1
`;

/** 原子准入：同时验证急停键、单域 7 天互斥锁、当日 200 域硬帽与当日物理请求硬帽，通过后原子占位。 */
export const TIER2_CLAIM_ADMISSION_SCRIPT = `
local ks = redis.call('GET', KEYS[1])
if ks and ks ~= '' then
  return {'denied', 'kill_switch_active', ks}
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  local pttl = tonumber(redis.call('PTTL', KEYS[2])) or 0
  return {'denied', 'domain_cooldown', tostring(math.max(0, pttl))}
end
local daily_max = tonumber(ARGV[2]) or 200
local cur_daily = tonumber(redis.call('GET', KEYS[3]) or '0') or 0
if cur_daily >= daily_max then
  return {'denied', 'daily_cap_reached', tostring(cur_daily)}
end
local daily_req_max = tonumber(ARGV[4]) or 400
local cur_req = tonumber(redis.call('GET', KEYS[4]) or '0') or 0
if cur_req >= daily_req_max then
  return {'denied', 'daily_request_cap_reached', tostring(cur_req)}
end
local cooldown_ms = math.max(100, tonumber(ARGV[1]) or 604800000)
local daily_ttl_ms = math.max(1000, tonumber(ARGV[3]) or 172800000)
redis.call('SET', KEYS[2], '1', 'PX', cooldown_ms)
local next_daily = redis.call('INCR', KEYS[3])
local daily_pttl = tonumber(redis.call('PTTL', KEYS[3])) or -1
if next_daily == 1 or daily_pttl < 0 then
  redis.call('PEXPIRE', KEYS[3], daily_ttl_ms)
end
return {'admitted', '', tostring(next_daily)}
`;

/** 拿槽后、每次物理发包前原子校验急停键与当日物理请求硬帽，并扣减 1 次物理请求额度。 */
export const TIER2_CONSUME_PHYSICAL_REQUEST_SCRIPT = `
local ks = redis.call('GET', KEYS[1])
if ks and ks ~= '' then
  return {'denied', 'kill_switch_active', ks}
end
local daily_req_max = tonumber(ARGV[1]) or 400
local cur_req = tonumber(redis.call('GET', KEYS[2]) or '0') or 0
if cur_req >= daily_req_max then
  return {'denied', 'daily_request_cap_reached', tostring(cur_req)}
end
local daily_ttl_ms = math.max(1000, tonumber(ARGV[2]) or 172800000)
local next_req = redis.call('INCR', KEYS[2])
local req_pttl = tonumber(redis.call('PTTL', KEYS[2])) or -1
if next_req == 1 or req_pttl < 0 then
  redis.call('PEXPIRE', KEYS[2], daily_ttl_ms)
end
return {'allowed', '', tostring(next_req)}
`;

/** 二次受阻时将单域冷却键只增不减延长至 14 天。 */
export const TIER2_EXTEND_COOLDOWN_SCRIPT = `
local target_ms = math.max(100, tonumber(ARGV[1]) or 1209600000)
local cur_pttl = tonumber(redis.call('PTTL', KEYS[1])) or -2
local next_ms = math.max(target_ms, cur_pttl)
redis.call('SET', KEYS[1], 'secondary_blocked_14d', 'PX', next_ms)
return next_ms
`;

const LUA_WINDOW_HELPERS = `
local function count_window(status_key)
  local vals = redis.call('HVALS', status_key)
  local total = #vals
  local blocked = 0
  for _, v in ipairs(vals) do
    if v == '1' then blocked = blocked + 1 end
  end
  return total, blocked
end

local function build_snapshot(ks_key, base_all_k, win_all_k, base_waf_k, win_waf_k, revisit_k, t2_k, baseline_min, anchor_rate)
  local ks = redis.call('GET', ks_key)
  local ks_active = (ks and ks ~= '') and true or false
  local base_total, base_blocked = count_window(base_all_k)
  local eff_base_rate = (base_total >= baseline_min and base_total > 0) and (base_blocked / base_total) or anchor_rate
  local win_total, win_blocked = count_window(win_all_k)
  local waf_base_total, waf_base_blocked = count_window(base_waf_k)
  local waf_win_total, waf_win_blocked = count_window(win_waf_k)
  local rev_total, rev_blocked = count_window(revisit_k)
  local t2_total, t2_blocked = count_window(t2_k)
  return {
    killSwitchActive = ks_active,
    killSwitchValue = ks_active and ks or cjson.null,
    egressBaselineBlockRate = eff_base_rate,
    egressBaselineDomains = base_total,
    egressWindowBlockRate = (win_total > 0) and (win_blocked / win_total) or cjson.null,
    egressWindowDomains = win_total,
    majorWafBaselineBlockRate = (waf_base_total > 0) and (waf_base_blocked / waf_base_total) or cjson.null,
    majorWafBaselineDomains = waf_base_total,
    majorWafWindowBlockRate = (waf_win_total > 0) and (waf_win_blocked / waf_win_total) or cjson.null,
    majorWafWindowDomains = waf_win_total,
    liveRevisitBlockedCount = rev_blocked,
    liveRevisitTotal = rev_total,
    tier2TotalDomains = t2_total,
    tier2SecondaryBlockedDomains = t2_blocked,
    tier2SecondaryBlockRate = (t2_total > 0) and (t2_blocked / t2_total) or cjson.null,
  }
end
`;

/**
 * 停手线 1（出口 IP 健康滑动窗口与自动熔断）：
 * - 第二档关闭时仅更新前置基线窗口，绝不熔断；
 * - 第二档开启时更新活跃窗口（全量 + 四大网关池 + LIVE 复访），触线即原子写入 `crawl:tier2:kill_switch`。
 */
export const TIER2_RECORD_HONEST_OUTCOME_SCRIPT = `
${LUA_WINDOW_HELPERS}
local function push_window(order_key, status_key, member, val, max_size, seq, ttl_ms)
  redis.call('ZADD', order_key, seq, member)
  redis.call('HSET', status_key, member, val)
  local count = redis.call('ZCARD', order_key)
  if count > max_size then
    local excess = count - max_size
    local evicted = redis.call('ZRANGE', order_key, 0, excess - 1)
    for _, old_member in ipairs(evicted) do
      redis.call('ZREM', order_key, old_member)
      redis.call('HDEL', status_key, old_member)
    end
  end
  redis.call('PEXPIRE', order_key, ttl_ms)
  redis.call('PEXPIRE', status_key, ttl_ms)
end

local domain_hash = ARGV[1]
local blocked_val = ARGV[2]
local is_major_waf = ARGV[3] == '1'
local was_live = ARGV[4] == '1'
local tier2_enabled = ARGV[5] == '1'
local baseline_max = math.max(1, tonumber(ARGV[6]) or 500)
local baseline_min = math.max(1, tonumber(ARGV[7]) or 200)
local window_size = math.max(1, tonumber(ARGV[8]) or 100)
local anchor_rate = tonumber(ARGV[9]) or 0.052
local max_delta = tonumber(ARGV[10]) or 0.01
local min_rev_blocked = math.max(1, tonumber(ARGV[11]) or 3)
local rev_rate_pct = math.max(1, tonumber(ARGV[12]) or 3)
local ttl_ms = math.max(1000, tonumber(ARGV[13]) or 1209600000)
local now_iso = ARGV[14]

local seq = redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], ttl_ms)

if tier2_enabled then
  push_window(KEYS[5], KEYS[6], domain_hash, blocked_val, window_size, seq, ttl_ms)
  if is_major_waf then
    push_window(KEYS[9], KEYS[10], domain_hash, blocked_val, window_size, seq, ttl_ms)
  end
  if was_live then
    push_window(KEYS[11], KEYS[12], domain_hash, blocked_val, window_size, seq, ttl_ms)
  end
else
  push_window(KEYS[3], KEYS[4], domain_hash, blocked_val, baseline_max, seq, ttl_ms)
  if is_major_waf then
    push_window(KEYS[7], KEYS[8], domain_hash, blocked_val, baseline_max, seq, ttl_ms)
  end
end

local tripped = false
local newly_tripped = false
local trip_reason = cjson.null

if tier2_enabled then
  local base_total, base_blocked = count_window(KEYS[4])
  local eff_base_rate = (base_total >= baseline_min and base_total > 0) and (base_blocked / base_total) or anchor_rate
  local win_total, win_blocked = count_window(KEYS[6])
  local waf_base_total, waf_base_blocked = count_window(KEYS[8])
  local waf_win_total, waf_win_blocked = count_window(KEYS[10])
  local rev_total, rev_blocked = count_window(KEYS[12])

  if win_total >= window_size and ((win_blocked / win_total) - eff_base_rate) > (max_delta + 1e-9) then
    tripped = true
    trip_reason = 'egress_block_rate_degraded'
  elseif waf_base_total >= baseline_min and waf_win_total >= window_size and ((waf_win_blocked / waf_win_total) - (waf_base_blocked / waf_base_total)) > (max_delta + 1e-9) then
    tripped = true
    trip_reason = 'egress_major_waf_block_rate_degraded'
  elseif rev_blocked >= min_rev_blocked and rev_total > 0 and (rev_blocked * 100 >= rev_total * rev_rate_pct) then
    tripped = true
    trip_reason = 'egress_live_revisit_blocked'
  end

  if tripped then
    local existing_ks = redis.call('GET', KEYS[1])
    if not existing_ks or existing_ks == '' then
      local payload = cjson.encode({
        reason = trip_reason,
        trippedAt = now_iso,
        egressBaselineBlockRate = eff_base_rate,
        egressWindowBlockRate = (win_total > 0) and (win_blocked / win_total) or 0,
        liveRevisitBlockedCount = rev_blocked,
        liveRevisitTotal = rev_total,
      })
      redis.call('SET', KEYS[1], payload)
      newly_tripped = true
    end
  end
end

local snap = build_snapshot(KEYS[1], KEYS[4], KEYS[6], KEYS[8], KEYS[10], KEYS[12], KEYS[13], baseline_min, anchor_rate)
return cjson.encode({
  tripped = tripped,
  newlyTripped = newly_tripped,
  tripReason = trip_reason,
  snapshot = snap,
})
`;

/**
 * 停手线 2（第二档满 20 域后二次被封率 >50% 自动熔断）：
 * 原子更新独立域名二次被封状态并检查比例，触线即写入 `crawl:tier2:kill_switch`。
 */
export const TIER2_RECORD_TIER2_OUTCOME_SCRIPT = `
${LUA_WINDOW_HELPERS}
local domain_hash = ARGV[1]
local blocked_val = ARGV[2]
local min_domains = math.max(1, tonumber(ARGV[3]) or 20)
local threshold_pct = math.max(1, tonumber(ARGV[4]) or 50)
local stats_ttl_ms = math.max(1000, tonumber(ARGV[5]) or 2592000000)
local baseline_min = math.max(1, tonumber(ARGV[6]) or 200)
local anchor_rate = tonumber(ARGV[7]) or 0.052
local now_iso = ARGV[8]

redis.call('HSET', KEYS[2], domain_hash, blocked_val)
redis.call('PEXPIRE', KEYS[2], stats_ttl_ms)

local t2_total, t2_blocked = count_window(KEYS[2])
local tripped = false
local newly_tripped = false
local trip_reason = cjson.null

if t2_total >= min_domains and (t2_blocked * 100 > t2_total * threshold_pct) then
  tripped = true
  trip_reason = 'tier2_secondary_block_rate_exceeded'
  local existing_ks = redis.call('GET', KEYS[1])
  if not existing_ks or existing_ks == '' then
    local payload = cjson.encode({
      reason = trip_reason,
      trippedAt = now_iso,
      tier2TotalDomains = t2_total,
      tier2SecondaryBlockedDomains = t2_blocked,
      tier2SecondaryBlockRate = t2_blocked / t2_total,
    })
    redis.call('SET', KEYS[1], payload)
    newly_tripped = true
  end
end

local snap = build_snapshot(KEYS[1], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7], KEYS[2], baseline_min, anchor_rate)
return cjson.encode({
  tripped = tripped,
  newlyTripped = newly_tripped,
  tripReason = trip_reason,
  snapshot = snap,
})
`;

/** 只读健康快照（供审计日志与运维核查）。 */
export const TIER2_GET_SNAPSHOT_SCRIPT = `
${LUA_WINDOW_HELPERS}
local baseline_min = math.max(1, tonumber(ARGV[1]) or 200)
local anchor_rate = tonumber(ARGV[2]) or 0.052
local snap = build_snapshot(KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7], baseline_min, anchor_rate)
return cjson.encode(snap)
`;
