export const WEB_ORIGINS_SCHEMA_VERSION = 'web-origins/v1' as const;
export const CURRENT_ORIGIN_RESOLVER_VERSION = 'origin-resolver/v1' as const;

export const MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS = 6 as const;
export const MAX_WEB_ORIGIN_ALTERNATES = 5 as const;
export const MAX_WEB_ORIGIN_SITEMAPS = 2 as const;
export const MAX_WEB_ORIGIN_URL_LENGTH = 512 as const;
export const MAX_WEB_ORIGIN_STATUS_DETAIL_LENGTH = 120 as const;

const MS_PER_MINUTE = 60 * 1_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * 分级正负缓存有效期（依据规格 §2.4 与 RFC 9520，且按 2026-12-08 决定只认 HTTPS，无明文 HTTP 回退）。
 */
export const WEB_ORIGIN_TTL_MS = Object.freeze({
  LIVE_HTTPS: 30 * MS_PER_DAY,
  ROBOTS_DISALLOWED: 14 * MS_PER_DAY,
  CROSS_SITE_REDIRECT: 14 * MS_PER_DAY,
  DNS_OR_TLS_INITIAL: 7 * MS_PER_DAY,
  DNS_OR_TLS_BACKOFF: 30 * MS_PER_DAY,
  /** 第一档 ②：首次 HTTP_BLOCKED (consecutiveFailures === 1) 采用 6–24 小时均匀抖动冷却窗口。 */
  HTTP_BLOCKED_STAGE1_MIN: 6 * MS_PER_HOUR,
  HTTP_BLOCKED_STAGE1_MAX: 24 * MS_PER_HOUR,
  /** 第一档 ②：隔时单次重试仍失败 (consecutiveFailures >= 2) 锁死 72 小时冷却，不再排重试。 */
  HTTP_BLOCKED: 3 * MS_PER_DAY,
  /** 第二档成功救回（最多 2 页）后的 7 天单域冷却，防止 L2 或同周期再次撞击该静态 403 站。 */
  HTTP_BLOCKED_TIER2_RESCUED: 7 * MS_PER_DAY,
  /** 第二档第 1 页或第 2 页遭遇二次受阻后的 14 天惩罚冷却（规格 §2.5（4））。 */
  HTTP_BLOCKED_TIER2_SECONDARY: 14 * MS_PER_DAY,
  /** 真限流 Retry-After > 1h 时的长冷却上限（72 小时）。 */
  HTTP_BLOCKED_LONG_COOLDOWN_MAX: 3 * MS_PER_DAY,
  /** Redis 跨空间共享缓存非 LIVE 记录的物理保留缓冲（逻辑到期后多留 48h，防失败计数归零）。 */
  SHARED_CACHE_FAILURE_HISTORY_EXTRA: 48 * MS_PER_HOUR,
  /** 本空间子页拦截计数保留窗口（7 天内首页恢复 LIVE 不清零，二次被拦锁 72h；超时后自然过期）。 */
  SUBPAGE_BLOCK_HISTORY_WINDOW: 7 * MS_PER_DAY,
  /** UNREACHABLE 中 timeout / 5xx / error_page 首次失败冷却 15 分钟；连续 >=2 次升至 24 小时。 */
  TRANSIENT_INITIAL: 15 * MS_PER_MINUTE,
  TRANSIENT_FAILURE: 1 * MS_PER_DAY,
  /** RFC 9520：暂时性 DNS 解析失败仅分钟级短缓存（5 分钟），且不进跨空间缓存。 */
  DNS_TEMPORARY: 5 * MS_PER_MINUTE,
} as const);

export const WEB_ORIGIN_UNREACHABLE_BACKOFF_THRESHOLD = 2 as const;

/** 允许写入跨空间共享缓存的客观终态白名单（调用方策略/瞬时不可达一律不入共享缓存）。 */
export const WEB_ORIGIN_SHARED_CACHE_STATUSES = [
  'LIVE',
  'ROBOTS_DISALLOWED',
  'HTTP_BLOCKED',
  'CROSS_SITE_REDIRECT',
  'DNS_FAILED',
  'TLS_INVALID',
] as const;

export const WEB_ORIGIN_DNS_TLS_BACKOFF_THRESHOLD = 3 as const;

export const WEB_ORIGIN_SITE_KINDS = [
  'primary',
  'shop',
  'regional',
  'portal',
] as const;

export type WebOriginSiteKind = (typeof WEB_ORIGIN_SITE_KINDS)[number];

export const WEB_ORIGIN_RESOLUTION_STATUSES = [
  'LIVE',
  'ROBOTS_DISALLOWED',
  'HTTP_BLOCKED',
  'CROSS_SITE_REDIRECT',
  'TOO_MANY_REDIRECTS',
  'INVALID_REDIRECT',
  'TLS_INVALID',
  'DNS_FAILED',
  'UNREACHABLE',
] as const;

export type WebOriginResolutionStatus =
  (typeof WEB_ORIGIN_RESOLUTION_STATUSES)[number];

export interface WebOriginRedirectHop {
  /** 剥除 query 与 hash 后的单跳 URL（无凭据、≤512 字符、禁含 PII）。 */
  readonly url: string;
  /** 该跳响应状态码（如 301/302/307/308/200/403；网络层错误记 0）。 */
  readonly status: number;
  /** 该跳是否触发了「同站 http:// 跳转原地改写为 https://（不发任何明文请求）」。 */
  readonly upgradedToHttps?: boolean;
}

export interface WebOriginRobotsSummary {
  readonly homepageAllowed: boolean;
  /** false 表示 robots 返回 5xx/不可达处于 homepageOnly 降级态，或规则禁止常见内页。 */
  readonly subpagesAllowed: boolean;
  readonly crawlDelayMs: number;
  /** 最终 origin robots.txt 声明的同 origin Sitemap（最多保留 2 条合法 HTTPS URL）。 */
  readonly sitemapUrls?: readonly string[];
}

export interface WebOriginEntry {
  readonly kind: WebOriginSiteKind;
  /** 仅 kind === 'regional' 时可选，如 "DE"、"EN-GB"。 */
  readonly regionTag?: string;
  /** 本次解析使用的起始规范种子 URL（https://...，剥除 query/hash）。 */
  readonly seedUrl: string;
  /**
   * 规范 Origin（严格为 `https://<host>`，小写 ASCII/punycode，无尾斜杠、无默认端口）。
   * 仅 status === 'LIVE' 时非 null；其余状态一律为 null。
   */
  readonly canonicalOrigin: string | null;
  /**
   * 默认首页落点 URL（仅 status === 'LIVE' 时非 null）。
   * 必须同时通过 `PERSISTED_SANITIZED_URL` 契约（https、小写主机与路径、无 query/hash、总数字位数 < 9，
   * 且仅限 `/` 或短语种根路径如 `/en/`、`/en-gb`）；不满足时退回 `${canonicalOrigin}/`。
   */
  readonly entryUrl: string | null;
  /** 有界跳转链（初始种子 + 最多 5 跳 = 最多 6 项）。 */
  readonly redirectChain: readonly WebOriginRedirectHop[];
  readonly status: WebOriginResolutionStatus;
  /** 机器可读细分原因（如 "http_403"、"waf_captcha"、"nxdomain"、"parked_domain"，≤120 字符，禁含 PII）。 */
  readonly statusDetail?: string;
  /** 仅 status === 'CROSS_SITE_REDIRECT' 时记录目标可注册域（如 "avnet.com"），绝不自动跨站抓。 */
  readonly crossSiteTargetDomain?: string;
  readonly robotsSummary?: WebOriginRobotsSummary;
  /** 解析完成时间（ISO-8601 UTC）。 */
  readonly resolvedAt: string;
  /** 有效期截止时间（ISO-8601 UTC，按分级 TTL 计算）。 */
  readonly expiresAt: string;
  /** 连续非 LIVE 失败次数（LIVE 时重置为 0）。 */
  readonly consecutiveFailures: number;
  /** 本空间子页拦截累计次数（M4：首页 LIVE 时保留，二次拦截升级 72h 锁定；仅留本空间，绝不写入共享缓存）。 */
  readonly subpageBlockFailures?: number;
  /** 最近一次子页拦截时间（ISO-8601 UTC，仅留本空间，绝不写入共享缓存）。 */
  readonly lastSubpageBlockedAt?: string;
  readonly resolverVersion: string;
}

export interface CompanyWebOriginsAttribute {
  readonly schemaVersion: typeof WEB_ORIGINS_SCHEMA_VERSION;
  readonly primary: WebOriginEntry;
  /** 同一 PSL 可注册域下的附加业务站点（按 kind + canonicalOrigin 去重，上限 5 条）。 */
  readonly alternates?: readonly WebOriginEntry[];
}

export interface PrefetchedHomepageResult {
  readonly html: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly fetchedAt: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** 仅限同次运行内存消费的第二档救回页面（最多 2 页：首页 + 1 个联系/法务页），绝不落库或进入跨空间缓存。 */
export interface Tier2RescuedPagesResult {
  readonly homepage: PrefetchedHomepageResult;
  readonly contactLegal?: PrefetchedHomepageResult;
  readonly secondaryBlockedOnPage2?: boolean;
}

export type EnsureCompanyWebOriginSource =
  | 'persisted_cache'
  | 'shared_cache'
  | 'live_probe';

export type EnsureCompanyWebOriginResult =
  | {
      readonly kind: 'resolved';
      readonly entry: WebOriginEntry;
      readonly webOrigins: CompanyWebOriginsAttribute;
      readonly source: EnsureCompanyWebOriginSource;
      readonly prefetchedHomepage?: PrefetchedHomepageResult;
      readonly tier2RescuedPages?: Tier2RescuedPagesResult;
    }
  | {
      readonly kind: 'suppressed';
      readonly reason: 'suppression_action_gate';
    };

export interface CompanyWebOriginReadView {
  readonly entry: WebOriginEntry;
  readonly webOrigins: CompanyWebOriginsAttribute;
  readonly fresh: boolean;
  readonly usable: boolean;
  readonly canonicalOrigin: string | null;
  readonly entryUrl: string | null;
  readonly verifiedOrigins: readonly string[];
}

export type PassiveReResolveTriggerKind =
  | 'connection_error'
  | 'dns_error'
  | 'tls_error'
  | 'http_404'
  | 'http_410'
  | 'cross_origin_permanent_redirect'
  | 'http_401'
  | 'http_403'
  | 'http_429'
  | 'waf_blocked'
  | 'robots_disallowed'
  | 'suppressed';

export interface PassiveReResolveTrigger {
  readonly kind: PassiveReResolveTriggerKind;
  readonly httpStatus?: number;
  readonly detail?: string;
  /**
   * 拦截观测作用域：
   * - `'homepage'`（默认）：首页或 `/robots.txt` 层面拦截，可按规则写本空间与共享缓存；
   * - `'subpage'`：子页上观测到的 401/403/429 或 WAF/挑战页，只写本空间，绝不进跨空间共享缓存。
   */
  readonly scope?: 'homepage' | 'subpage';
}
