/**
 * 公开页面的 Disallow 默认记录，可配置为拦截。访问控制、限速、网络错误独立处理。
 *
 * 安全边界：目标 URL 与 robots redirect 每跳均过公网解析；连接固定到已校验 IP，
 * 响应体有 100 KiB 硬上限。安全拒绝 fail-closed，普通网络不可达保持历史降级语义。
 *
 * 只解析 `User-agent: *` 段的 Disallow 前缀（够用于「首页是否可抓」判断）；
 * 复杂 robots（Allow 覆盖、按 UA 细分）从严处理为不可抓。结果带 TTL 缓存。
 */

import { DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS, RateLimitAcquireTimeoutError } from '../execution-limits/redis-rate-limit-store';
import type {
  CrawlRateLimitDecision,
  CrawlRateLimitFence,
} from '../execution-limits/crawl-rate-limit-fence';
import { DeferredDomainWait, HOMEPAGE_DEFER_THRESHOLD_MS, MAX_DEFERRED_HOMEPAGE_DELAY_MS } from '../execution-limits/seller-homepage-delay';
import { envFlagEnabled } from '../discovery/public-source-policy';
import { remainingFetchBudget } from '../discovery/streaming/fetch-deadline';
import {
  EgressBlockedError,
  ExternalHttpActionDeniedError,
  isExternalHttpPhysicalWireDeniedError,
  requestPublicHttp,
  type DispatchPhysicalWire,
} from './guarded-http';
import { resolvePublicHttpUrl, type PublicUrlResolver } from './url-guard';
import {
  PLATFORM_ROBOTS_REDIRECT_MAX,
  PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
} from '../platform-authority/platform-execution-contract';

import {
  classifyAntiBotResponse,
  type AntiBotKind,
} from './anti-bot-classifier';
import { directoryRobotsPathDecision, directoryRobotsPolicy, type DirectoryRobotsCooldown, type DirectoryRobotsDecision } from './directory-robots-policy';
import {
  matchedRobotsExceptionDomain,
  recordRobotsExceptionSkip,
  robotsExceptionDomainDelayMs,
} from './robots-allowlist';
import {
  getEgressBlockedDnsErrorKind,
  type DnsErrorKind,
} from './egress-blocked-error';
import {
  isAdmissibleSameSiteRedirect,
  isCompanyWebsiteEvidenceUrl,
  isLocalOrNonPublicHostName,
  registrableSiteDomain,
  rewriteSameSiteHttpRedirectToHttps,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from './same-site-redirect';

type RobotsRuleBlockReason =
  | 'http_denied'
  | 'rate_limited'
  | 'redirect_or_dns_error'
  | 'egress_blocked'
  | 'transport_error'
  | 'upstream_5xx';

const TECHNICAL_REDIRECT_OR_DNS_EGRESS_CODES = new Set([
  'robots_cross_origin',
  'too_many_redirects',
  'invalid_redirect',
  'dns_lookup_failed',
  'no_address',
]);

export type RobotsDenyReason =
  | 'disallow'
  | 'http_denied'
  | 'rate_limited'
  | 'redirect_or_dns_error'
  | 'egress_blocked'
  | 'transport_error'
  | 'upstream_5xx'
  | 'crawl_delay'
  | 'action_denied'
  | 'directory_denied';

export interface RobotsAccessDecision {
  readonly allowed: boolean;
  readonly reason: 'allowed' | RobotsDenyReason;
  readonly httpStatus?: number;
  readonly antiBotKind?: AntiBotKind;
  readonly antiBotReason?: string;
  readonly wafVendorHint?: string;
  readonly retryAfterMs?: number;
  /** 若 robots 阶段触发真限流且已接入退避栅栏，透出单次写入结果供调用方复用，避免重复记次。 */
  readonly rateLimitDecision?: CrawlRateLimitDecision;
  /** True only when robots.txt returned explicit 200 (non-challenge) or 404/410 and allowed the path for both `*` and `GlobalBot`. */
  readonly robotsExplicitlyAllowed?: boolean;
  /** Explicit robots basis for Tier-2 admission & audit (`200_allowed` non-HTML 200 OK, or `404_absent` explicit 404/410). */
  readonly robotsBasis?: '200_allowed' | '404_absent';
  readonly egressCode?: string;
  readonly dnsErrorKind?: DnsErrorKind;
  /** True when robots.txt fetch failed with connection/TLS/timeout error (homepageOnly degraded state). */
  readonly transportError?: boolean;
  /** Machine-readable transport/TLS error code when `transportError` is true. */
  readonly transportErrorCode?: string;
  readonly finalOrigin?: string;
  readonly homepageOnly?: boolean;
  readonly crawlDelayMs?: number;
  readonly sitemaps?: readonly string[];
  /** Populated when robots.txt redirected to a different public PSL registrable domain. */
  readonly crossSiteTargetDomain?: string;
}

/**
 * 判断 robots 拒绝原因是否属于允许改试另一主机形态（裸域 ⇄ www.）的**技术性原因**：
 * 仅允许跳转出错（too_many_redirects / invalid_redirect）、伪主机坏跳转（非真实跨站目标）、
 * 以及 DNS 失败（dns_lookup_failed / no_address）。
 * robots 明确 Disallow、401/403/429、Crawl-delay、策略/抑制拒绝、真实跨站跳转或 SSRF 私网地址一律不改试。
 */
export function isTechnicalWwwRetryableRobotsDenial(
  decision: RobotsAccessDecision,
): boolean {
  return (
    !decision.allowed &&
    decision.reason === 'redirect_or_dns_error' &&
    !decision.crossSiteTargetDomain &&
    decision.dnsErrorKind !== 'temporary'
  );
}

interface RobotsRule {
  sitemaps?: string[];
  crawlDelayMs?: number;
  disallow: string[];
  allow?: string[];
  globalBotDisallow?: string[];
  globalBotAllow?: string[];
  known?: boolean;
  robotsBasis?: '200_allowed' | '404_absent';
  homepageOnly: boolean;
  fetchedAt: number;
  /** 单条缓存有效期（毫秒）；缺省为 `TTL_MS`（1 小时），真限流按退避窗口短 TTL 缓存（≥60s）。 */
  ttlMs?: number;
  blockReason?: RobotsRuleBlockReason;
  httpStatus?: number;
  antiBotKind?: AntiBotKind;
  antiBotReason?: string;
  wafVendorHint?: string;
  retryAfterMs?: number;
  egressCode?: string;
  dnsErrorKind?: DnsErrorKind;
  transportErrorCode?: string;
  finalOrigin?: string;
  crossSiteTargetDomain?: string;
}

const cache = new Map<string, RobotsRule>();
const avatarCacheKey = (origin: string) => `avatar:${origin}`;
const TTL_MS = 60 * 60 * 1000; // 1h（生产可对齐 SourcePolicy）
export const MAX_ROBOTS_CACHE_ENTRIES = 2_000;

/** 清理进程内 robots 缓存（供隔时复测或测试场景绕过陈旧缓存）。 */
export function clearRobotsCache(origin?: string): void {
  if (origin) {
    cache.delete(origin);
    cache.delete(avatarCacheKey(origin));
    return;
  }
  cache.clear();
}

function writeRobotsCache(origin: string, rule: RobotsRule, avatarImage = false): void {
  // A header-only 404 is never evidence for general crawls. Likewise, an
  // oversized response can have different outcomes for the two readers.
  if (avatarImage && (rule.robotsBasis === '404_absent' || rule.egressCode === 'response_too_large')) {
    origin = avatarCacheKey(origin);
  } else {
    cache.delete(avatarCacheKey(origin));
  }
  if (cache.has(origin)) cache.delete(origin);
  while (cache.size >= MAX_ROBOTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(origin, rule);
}

export interface RobotsDependencies {
  /** Private contact photo reads only. Never taken from tool input. */
  avatarImage?: boolean;
  /** Internal seller homepage only. No permission to skip path checks or the shared reservation. */
  deferredSellerHomepage?: boolean;
  scope?: import('./public-http-pool').PublicHttpScope;
  onDirectoryDecision?: (decision: DirectoryRobotsDecision) => void;
  directoryCooldown?: DirectoryRobotsCooldown;
  admitDirectoryRedirect?: (url: string) => Promise<boolean>;
  reserveDelay?: (url: string, milliseconds: number, ruleFetchedAt: number) => Promise<void>;
  throwOnGuardFailure?: boolean;
  onSitemaps?: (urls: readonly string[]) => void;
  signal?: AbortSignal;
  request?: typeof requestPublicHttp;
  resolve?: PublicUrlResolver;
  authorizeExternalAction?: () => Promise<boolean>;
  beforePhysicalWire?: () => Promise<void>;
  dispatchPhysicalWire?: DispatchPhysicalWire;
  /** 可选调用方策略准入钩子（如 ToolBroker source_policy）；robots 跳转前调用，抛出时原样透传且不写缓存。 */
  admitUrl?: (url: string) => Promise<void>;
  /** 可注入时钟，便于模拟时间推进后重新评估 robots 缓存与 Retry-After。 */
  now?: () => number;
  /** 为 true 时跳过本进程 robots 缓存直接重新探测（用于强制刷新或到期单次复测）。 */
  bypassCache?: boolean;
  /** 可选真限流退避栅栏：robots 返回 429/503 时统一写入域级退避并在退避窗口内短路。 */
  crawlRateLimitFence?: CrawlRateLimitFence;
}

function extractTransportErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } };
  const raw =
    typeof err.code === 'string' && err.code
      ? err.code
      : typeof err.cause?.code === 'string' && err.cause.code
        ? err.cause.code
        : typeof err.message === 'string' && err.message
          ? err.message
          : undefined;
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase().replace(/[^a-z0-9._:-]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 80);
  return normalized || undefined;
}

const RATE_LIMIT_ROBOTS_MIN_CACHE_TTL_MS = 60_000;

function isLikelyHtmlRobotsResponse(contentType: string | undefined, body: string): boolean {
  if (contentType && /\b(?:text\/html|application\/xhtml\+xml)\b/iu.test(contentType)) {
    return true;
  }
  const head = body.slice(0, 512).trimStart();
  return /^<(?:!doctype\s+html|html\b|head\b|body\b)/iu.test(head);
}

async function loadRobots(
  origin: string,
  request: typeof requestPublicHttp,
  physicalWireFailed: () => boolean = () => false,
  throwOnGuardFailure = false,
  readCrossSiteTarget?: () => string | undefined,
  admitUrlFailed: () => boolean = () => false,
  nowFn: () => number = Date.now,
  bypassCache = false,
  avatarImage = false,
): Promise<{ readonly rule: RobotsRule; readonly fromCache: boolean }> {
  const nowMs = nowFn();
  if (!bypassCache) {
    const cached = cachedRobotsRule(origin, nowMs, avatarImage);
    if (cached) {
      return { rule: cached, fromCache: true };
    }
  }
  let known = false;
  let robotsBasis: '200_allowed' | '404_absent' | undefined;
  let disallow: string[] = [];
  let allow: string[] = [];
  let globalBotDisallow: string[] = [];
  let globalBotAllow: string[] = [];
  let homepageOnly = false;
  let sitemaps: string[] = [];
  let crawlDelayMs = 0;
  let blockReason: RobotsRuleBlockReason | undefined;
  let httpStatus: number | undefined;
  let antiBotKind: AntiBotKind | undefined;
  let antiBotReason: string | undefined;
  let wafVendorHint: string | undefined;
  let retryAfterMs: number | undefined;
  let egressCode: string | undefined;
  let dnsErrorKind: DnsErrorKind | undefined;
  let transportErrorCode: string | undefined;
  let finalOrigin: string | undefined;
  let finalPath: string | undefined;
  let crossSiteTargetDomain: string | undefined;
  try {
    const res = await request(`${origin}/robots.txt`, {
      timeoutMs: 10_000,
      maxBytes: PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
      maxRedirects: SAME_SITE_REDIRECT_MAX_HOPS,
      ...(avatarImage ? { skipRobots404Body: true } : {}),
      headers: { 'User-Agent': 'GlobalBot/1.0' },
    });
    const parsedFinal = URL.parse(res.finalUrl);
    finalOrigin = parsedFinal?.origin;
    finalPath = parsedFinal?.pathname;
    const antiBot = classifyAntiBotResponse({
      status: res.status,
      headers: res.headers,
      body: res.text,
      url: res.finalUrl,
      isRobotsTxt: true,
      nowMs,
    });
    if (
      antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL' ||
      antiBot.kind === 'JS_CHALLENGE' ||
      antiBot.kind === 'STATIC_403'
    ) {
      // 堵住 Cloudflare/Vercel 假 200 挑战 robots 漏洞及 401/403/407/429/451/503 挑战拦截
      known = false;
      disallow = ['/'];
      blockReason = 'http_denied';
      httpStatus = res.status;
      antiBotKind = antiBot.kind;
      antiBotReason = antiBot.reason;
      wafVendorHint = antiBot.wafVendorHint;
      retryAfterMs = antiBot.retryAfterMs;
    } else if (antiBot.kind === 'TRUE_RATE_LIMIT') {
      // M2：真限流（429 或瞬时过载 503）当场停手不越过 robots 抓首页，
      // 并按退避下限（max(60s, Retry-After)，封顶 1h）写入进程缓存，防止同一公司多个组件连续撞击 robots.txt。
      known = false;
      disallow = ['/'];
      homepageOnly = false;
      blockReason = 'rate_limited';
      httpStatus = res.status;
      antiBotKind = antiBot.kind;
      antiBotReason = antiBot.reason;
      wafVendorHint = antiBot.wafVendorHint;
      retryAfterMs = antiBot.retryAfterMs;
    } else if (res.ok) {
      known = true;
      if (res.status === 200 && !isLikelyHtmlRobotsResponse(res.headers['content-type'], res.text)) {
        robotsBasis = '200_allowed';
      }
      ({ disallow, allow, globalBotDisallow, globalBotAllow, crawlDelayMs } = parseBotRules(res.text));
      sitemaps = advertisedSitemaps(finalOrigin ?? origin, res.text);
    } else if (res.status === 404 || res.status === 410) {
      known = true;
      robotsBasis = '404_absent';
    } else if (res.status >= 500) {
      homepageOnly = true;
      blockReason = 'upstream_5xx';
      httpStatus = res.status;
    }
    // 其他非拦截 4xx（如 400/405）保持历史 RFC 惯例
  } catch (error) {
    // A wrapped transport or durable ACK failure is request-local UNKNOWN, not
    // a robots fact. Never swallow it as network-unreachable allow or cache it.
    if (physicalWireFailed() || admitUrlFailed()) throw error;
    if (isExternalHttpPhysicalWireDeniedError(error)) throw error;
    const workspaceActionDenied =
      error instanceof ExternalHttpActionDeniedError ||
      (error instanceof Error && error.name === 'ExternalHttpActionDeniedError');
    if (workspaceActionDenied) {
      if (throwOnGuardFailure) throw error;
      // A suppression decision belongs to the current workspace/request. It is
      // fail-closed for this call, but must never become a one-hour global
      // origin fact that blocks unrelated workspaces.
      return {
        rule: { disallow: ['/'], homepageOnly: false, fetchedAt: nowFn(), blockReason: 'egress_blocked', egressCode: 'suppression_action_gate' },
        fromCache: false,
      };
    }
    if (error instanceof EgressBlockedError || (error instanceof Error && error.name === 'EgressBlockedError')) {
      if (throwOnGuardFailure) throw error;
      // redirect 到私网、超限或其他安全拒绝不得降级成 allow。
      disallow = ['/'];
      const egressErr = error as { code?: unknown };
      egressCode = typeof egressErr.code === 'string' ? egressErr.code : 'egress_blocked';
      dnsErrorKind = getEgressBlockedDnsErrorKind(error);
      crossSiteTargetDomain = readCrossSiteTarget?.();
      blockReason = TECHNICAL_REDIRECT_OR_DNS_EGRESS_CODES.has(egressCode)
        ? 'redirect_or_dns_error'
        : 'egress_blocked';
    } else {
      // 未取得规则只放行首页；缓存必须保留这一状态，不能视为空规则。
      homepageOnly = true;
      blockReason = 'transport_error';
      transportErrorCode = extractTransportErrorCode(error);
    }
  }
  const rateLimitCacheTtlMs =
    blockReason === 'rate_limited'
      ? Math.min(TTL_MS, Math.max(RATE_LIMIT_ROBOTS_MIN_CACHE_TTL_MS, retryAfterMs ?? RATE_LIMIT_ROBOTS_MIN_CACHE_TTL_MS))
      : undefined;
  const rule: RobotsRule = {
    known,
    ...(robotsBasis ? { robotsBasis } : {}),
    disallow,
    ...(allow.length > 0 ? { allow } : {}),
    ...(globalBotDisallow.length > 0 ? { globalBotDisallow } : {}),
    ...(globalBotAllow.length > 0 ? { globalBotAllow } : {}),
    sitemaps,
    crawlDelayMs,
    homepageOnly,
    fetchedAt: nowFn(),
    ...(rateLimitCacheTtlMs !== undefined ? { ttlMs: rateLimitCacheTtlMs } : {}),
    ...(blockReason ? { blockReason } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(antiBotKind ? { antiBotKind } : {}),
    ...(antiBotReason ? { antiBotReason } : {}),
    ...(wafVendorHint ? { wafVendorHint } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(egressCode ? { egressCode } : {}),
    ...(dnsErrorKind ? { dnsErrorKind } : {}),
    ...(transportErrorCode ? { transportErrorCode } : {}),
    ...(finalOrigin ? { finalOrigin } : {}),
    ...(crossSiteTargetDomain ? { crossSiteTargetDomain } : {}),
  };
  // 暂时性 DNS 解析失败不写入全局缓存；真限流以短 TTL（>=60s，匹配退避窗口）写入缓存防重复请求。
  if (dnsErrorKind !== 'temporary') {
    writeRobotsCache(origin, rule, avatarImage);
    // 双键写入：仅当同站跳转最终落到最终 origin 的 `/robots.txt` 时，同时缓存最终 origin，
    // 避免紧随其后抓取最终 origin 页面时重复拉取第 3 次 `/robots.txt`，且不误把首页 HTML 当作最终 origin 的 robots 规则。
    if (
      finalOrigin &&
      finalOrigin !== origin &&
      finalPath === '/robots.txt' &&
      isAdmissibleSameSiteRedirect(origin, finalOrigin)
    ) {
      writeRobotsCache(finalOrigin, rule, avatarImage);
    }
  }
  return { rule, fromCache: false };
}

/** 解析 `User-agent: *` 与 `User-agent: GlobalBot` 段落下的 Disallow 前缀。 */
export function parseWildcardDisallow(robotsText: string): string[] {
  const parsed = parseBotRules(robotsText);
  return [...parsed.disallow, ...parsed.globalBotDisallow];
}

function parseBotRules(robotsText: string) {
  let crawlDelayMs = 0;
  const lines = robotsText.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim());
  const disallow: string[] = [];
  const allow: string[] = [];
  const globalBotDisallow: string[] = [];
  const globalBotAllow: string[] = [];
  let inStar = false;
  let inGlobalBot = false;
  let seenRuleInGroup = false;
  for (const line of lines) {
    const m = line.match(/^(user-agent|disallow|allow|crawl-delay)\s*:\s*(.*)$/i);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (seenRuleInGroup) {
        inStar = false;
        inGlobalBot = false;
        seenRuleInGroup = false;
      }
      if (value === '*') inStar = true;
      const lowerUa = value.toLowerCase();
      if (lowerUa === 'globalbot' || lowerUa.startsWith('globalbot/')) inGlobalBot = true;
    } else {
      seenRuleInGroup = true;
      if (field === 'crawl-delay' && (inStar || inGlobalBot) && value) {
        const seconds = Number(value);
        crawlDelayMs = Math.max(crawlDelayMs, Number.isFinite(seconds) && seconds >= 0 ? Math.min(DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS, Math.ceil(seconds * 1000)) : Infinity);
      }
      if (field === 'disallow' && value) {
        if (inStar) disallow.push(value);
        if (inGlobalBot) globalBotDisallow.push(value);
      }
      if (field === 'allow' && value) {
        if (inStar) allow.push(value);
        if (inGlobalBot) globalBotAllow.push(value);
      }
    }
  }
  return { disallow, allow, globalBotDisallow, globalBotAllow, crawlDelayMs };
}

function isPathDisallowedInGroup(
  disallowPatterns: readonly string[],
  allowPatterns: readonly string[] | undefined,
  path: string,
  ignoreAllow: boolean,
): boolean {
  let longestDisallow = -1;
  for (const pattern of disallowPatterns) {
    if (disallowsPath(pattern, path)) {
      const octets = Buffer.byteLength(pattern, 'utf8');
      if (octets > longestDisallow) longestDisallow = octets;
    }
  }
  if (longestDisallow < 0) return false;
  if (ignoreAllow) return true;
  let longestAllow = -1;
  for (const pattern of allowPatterns ?? []) {
    if (disallowsPath(pattern, path)) {
      const octets = Buffer.byteLength(pattern, 'utf8');
      if (octets > longestAllow) longestAllow = octets;
    }
  }
  return longestDisallow > longestAllow;
}

/** 严格联合校验：`*` 与 `GlobalBot` 任一组禁止即拒绝（防 `*` 的 `Allow: /` 覆盖 `GlobalBot` 的 `Disallow: /`）；合成拦截规则始终拒绝。 */
function enforceDisallow(): boolean {
  return envFlagEnabled(process.env.ROBOTS_DISALLOW_ENFORCED);
}

function observeDisallow(url: URL): boolean {
  const enforced = enforceDisallow();
  // Do not log query strings, path segments or credentials.
  console.info('[robots] disallow', { host: url.hostname, enforced });
  return enforced;
}

function isPathDisallowedByRule(rule: RobotsRule, path: string): boolean {
  const synthetic = Boolean(rule.blockReason);
  if (isPathDisallowedInGroup(rule.disallow, rule.allow, path, synthetic)) return true;
  if (rule.globalBotDisallow?.length) {
    return isPathDisallowedInGroup(rule.globalBotDisallow, rule.globalBotAllow, path, synthetic);
  }
  return false;
}

/** Advertised same-origin roots only, never guessed or implicitly traversed. */
export function advertisedSitemaps(origin: string, text: string): string[] {
  const roots = new Set<string>();
  for (const match of text.matchAll(/^\s*sitemap:\s*(\S+)/gim)) {
    try {
      const url = new URL(match[1]);
      if (url.origin === origin && !url.username && !url.password) roots.add(url.href);
    } catch { /* malformed advertisement */ }
    if (roots.size >= 2) break;
  }
  return [...roots];
}

export function cachedRobotsRule(origin: string, nowMs = Date.now(), avatarImage = false) {
  const current = (key: string) => {
    const rule = cache.get(key);
    return rule && nowMs - rule.fetchedAt < (rule.ttlMs ?? TTL_MS) ? rule : undefined;
  };
  const shared = current(origin);
  // Always respect shared rules and denials. A size error alone says nothing
  // about the HTTP status, so a photo read must still obtain its own decision.
  return avatarImage && (!shared || shared.egressCode === 'response_too_large')
    ? current(avatarCacheKey(origin)) : shared;
}

/** Additional restriction for personal images. Never grants permission on its
 * own: callers must also pass the normal broker and evaluateRobotsAccess gates.
 * Explicit disallows still apply when general website discovery only observes them. */
export function cachedExplicitRobotsPermission(url: URL, avatarImage = false): boolean {
  const rule = cachedRobotsRule(url.origin, Date.now(), avatarImage);
  return !!rule?.known && !!rule.robotsBasis && !rule.homepageOnly && !rule.blockReason &&
    !matchedRobotsExceptionDomain(url.hostname) && !rule.crossSiteTargetDomain &&
    !isPathDisallowedByRule(rule, url.pathname + url.search);
}

/** Scheduling hint only. The actual request must still pass evaluateRobotsAccess. */
export function cachedAllowedDelay(url: URL): number | undefined {
  const rule = cachedRobotsRule(url.origin);
  if (!rule?.known || rule.robotsBasis !== '200_allowed' || rule.homepageOnly ||
      (enforceDisallow() && isPathDisallowedByRule(rule, url.pathname + url.search))) return undefined;
  return rule.crawlDelayMs;
}

export function cachedSitemaps(origin: string): readonly string[] {
  return cachedRobotsRule(origin)?.sitemaps ?? [];
}

/** The render service may read same-origin assets only under a fresh, delay-free policy. */
export function renderRobotsHeader(url: string): Record<string, string> {
  const parsed = new URL(url);
  if (matchedRobotsExceptionDomain(parsed.hostname)) return {};
  const rule = cachedRobotsRule(parsed.origin);
  if (!rule?.known || rule.homepageOnly || rule.crawlDelayMs) return {};
  const combinedDisallow = enforceDisallow() ? [...rule.disallow, ...(rule.globalBotDisallow ?? [])] : [];
  const hasAllowOverrides =
    combinedDisallow.length > 0 &&
    ((rule.allow && rule.allow.length > 0) || (rule.globalBotAllow && rule.globalBotAllow.length > 0));
  if (hasAllowOverrides) return {};
  const value = Buffer.from(JSON.stringify(combinedDisallow)).toString('base64url');
  return value.length <= 6000 ? { 'X-Engine-Render-Robots': value } : {};
}

/** 目标 URL 的结构化 robots.txt 判定（通配 UA 视角，区分明确拒绝与技术性故障）。 */
export async function evaluateRobotsAccess(
  url: string,
  dependencies: RobotsDependencies = {},
): Promise<RobotsAccessDecision> {
  let u: URL;
  try {
    if (dependencies.authorizeExternalAction && (await dependencies.authorizeExternalAction()) !== true) {
      throw new ExternalHttpActionDeniedError();
    }
    // 即便 robots 命中缓存，也先验证实际抓取目标，避免缓存绕过入口 SSRF 闸。
    u = (await (dependencies.resolve ?? resolvePublicHttpUrl)(url)).url;
  } catch (error) {
    dependencies.signal?.throwIfAborted();
    if (dependencies.throwOnGuardFailure) throw error;
    const actionDenied =
      error instanceof ExternalHttpActionDeniedError ||
      (error instanceof Error && error.name === 'ExternalHttpActionDeniedError');
    if (actionDenied) {
      return { allowed: false, reason: 'action_denied' };
    }
    if (error instanceof EgressBlockedError || (error instanceof Error && error.name === 'EgressBlockedError')) {
      const egressErr = error as { code?: unknown };
      const egressCode = typeof egressErr.code === 'string' ? egressErr.code : 'egress_blocked';
      const errDnsKind = getEgressBlockedDnsErrorKind(error);
      return {
        allowed: false,
        reason: TECHNICAL_REDIRECT_OR_DNS_EGRESS_CODES.has(egressCode)
          ? 'redirect_or_dns_error'
          : 'egress_blocked',
        egressCode,
        ...(errDnsKind ? { dnsErrorKind: errDnsKind } : {}),
      };
    }
    return { allowed: false, reason: 'egress_blocked' };
  }
  let physicalWireFailed = false;
  let admitUrlFailed = false;
  const dispatchPhysicalWire: DispatchPhysicalWire | undefined = dependencies.dispatchPhysicalWire
    ? async <T>(execute: () => Promise<T>): Promise<T> => {
        try { return await dependencies.dispatchPhysicalWire!(execute); }
        catch (error) { physicalWireFailed = true; throw error; }
      }
    : undefined;
  const runAdmitUrl = async (targetUrl: string): Promise<void> => {
    if (!dependencies.admitUrl) return;
    try {
      await dependencies.admitUrl(targetUrl);
    } catch (error) {
      admitUrlFailed = true;
      throw error;
    }
  };
  let observedCrossSiteTarget: string | undefined;
  const originSiteDomain = registrableSiteDomain(u);
  const request = (raw: string, options: Parameters<typeof requestPublicHttp>[1]) => {
    let robotsHttps = u.protocol === 'https:';
    const visited = new Set<string>([raw]);
    let currentUrl: URL = URL.parse(raw) ?? u;
    return (dependencies.request ?? requestPublicHttp)(raw, options, {
      beforeRedirect: async next => {
        const target = URL.parse(next);
        if (!target) throw new EgressBlockedError('robots_cross_origin');
        if (!dependencies.onDirectoryDecision) {
          const sameOriginWithoutDowngrade =
            target.origin === u.origin &&
            !target.username &&
            !target.password &&
            (!robotsHttps || target.protocol === 'https:');
          if (sameOriginWithoutDowngrade) {
            await runAdmitUrl(target.href);
            visited.add(target.href);
            currentUrl = target;
            robotsHttps ||= target.protocol === 'https:';
            return;
          }
          if (isLocalOrNonPublicHostName(target.hostname)) {
            throw new EgressBlockedError('non_global_address');
          }
          if (target.port) {
            throw new EgressBlockedError('non_default_port');
          }
          const targetSiteDomain = registrableSiteDomain(target);
          if (target.protocol === 'http:') {
            const rewritten = rewriteSameSiteHttpRedirectToHttps(currentUrl, target, 'robots');
            if (!rewritten || visited.has(rewritten)) {
              if (targetSiteDomain && originSiteDomain && targetSiteDomain !== originSiteDomain) {
                observedCrossSiteTarget = targetSiteDomain;
              }
              throw new EgressBlockedError('robots_cross_origin');
            }
            await runAdmitUrl(rewritten);
            visited.add(rewritten);
            currentUrl = new URL(rewritten);
            robotsHttps = true;
            return { rewriteUrl: rewritten };
          }
          if (!isAdmissibleSameSiteRedirect(currentUrl, target)) {
            if (targetSiteDomain && originSiteDomain && targetSiteDomain !== originSiteDomain) {
              observedCrossSiteTarget = targetSiteDomain;
            }
            throw new EgressBlockedError('robots_cross_origin');
          }
          await runAdmitUrl(target.href);
          visited.add(target.href);
          currentUrl = target;
          robotsHttps ||= target.protocol === 'https:';
          return;
        }
        if ((robotsHttps && target.protocol !== 'https:') ||
            (target.origin !== u.origin && (u.port || !dependencies.admitDirectoryRedirect ||
              !isCompanyWebsiteEvidenceUrl(next, u.hostname) || !await dependencies.admitDirectoryRedirect(next)))) {
          throw new EgressBlockedError('robots_cross_origin');
        }
        robotsHttps ||= target.protocol === 'https:';
      },
      scope: dependencies.scope,
      signal: dependencies.signal,
      authorizeExternalAction: dependencies.authorizeExternalAction,
      beforePhysicalWire: dependencies.beforePhysicalWire,
      dispatchPhysicalWire,
      ...(dependencies.resolve ? { resolver: dependencies.resolve } : {}),
    });
  };
  const requestFailed = () => physicalWireFailed || dependencies.signal?.aborted === true;
  const path = u.pathname + u.search;
  let fetchedAt: number;
  let delay: number;
  let transportError = false;
  let transportErrorCode: string | undefined;
  let finalOrigin: string | undefined;
  let homepageOnly = false;
  let robotsExplicitlyAllowed = false;
  let robotsBasis: '200_allowed' | '404_absent' | undefined;
  let sitemaps: readonly string[] | undefined;
  const exceptionDomain = matchedRobotsExceptionDomain(u.hostname);
  if (exceptionDomain) {
    recordRobotsExceptionSkip(exceptionDomain);
    if (dependencies.onDirectoryDecision) {
      dependencies.onDirectoryDecision({ decision: 'allowed', reason: 'allowlist_exception', cache: 'hit' });
    }
    delay = robotsExceptionDomainDelayMs();
    fetchedAt = 0;
  } else if (dependencies.onDirectoryDecision) {
    const { policy, cache } = await directoryRobotsPolicy(u.origin, () => request(`${u.origin}/robots.txt`, {
      timeoutMs: 10_000,
      maxBytes: PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
      maxRedirects: PLATFORM_ROBOTS_REDIRECT_MAX,
      headers: { 'User-Agent': 'GlobalBot/1.0' },
    }), requestFailed, dependencies.directoryCooldown);
    dependencies.signal?.throwIfAborted();
    const pathDecision = directoryRobotsPathDecision(policy, path, disallowsPath);
    const decision = pathDecision.reason === 'disallow' && !observeDisallow(u)
      ? { decision: 'allowed', reason: 'rules' } as const : pathDecision;
    dependencies.onDirectoryDecision({ ...decision, cache, ...(policy.httpStatus ? { httpStatus: policy.httpStatus } : {}) });
    if (decision.decision !== 'allowed') {
      return {
        allowed: false,
        reason: 'directory_denied',
        ...(policy.httpStatus ? { httpStatus: policy.httpStatus } : {}),
      };
    }
    delay = policy.rules?.crawlDelayMs ?? 0;
    fetchedAt = policy.fetchedAt;
  } else {
    const nowFn = dependencies.now ?? Date.now;
    const cachedBeforeLoad = !dependencies.bypassCache ? cachedRobotsRule(u.origin, nowFn(), dependencies.avatarImage) : undefined;
    if (!cachedBeforeLoad && dependencies.crawlRateLimitFence) {
      const checkNowMs = nowFn();
      const fence = await dependencies.crawlRateLimitFence.check(u.href, checkNowMs);
      if (fence.active) {
        const remainingMs = Math.max(0, fence.nextRetryAtMs - checkNowMs);
        return {
          allowed: false,
          reason: 'rate_limited',
          httpStatus: fence.httpStatus || 429,
          antiBotKind: 'TRUE_RATE_LIMIT',
          retryAfterMs: remainingMs,
          rateLimitDecision: {
            kind: 'defer',
            domain: fence.domain,
            attempt: fence.attempt,
            waitMs: remainingMs,
            nextRetryAtMs: fence.nextRetryAtMs,
            httpStatus: fence.httpStatus || 429,
            source: 'existing_fence',
          },
          homepageOnly: false,
          crawlDelayMs: 0,
        };
      }
    }
    const { rule, fromCache } = await loadRobots(
      u.origin,
      request,
      requestFailed,
      dependencies.throwOnGuardFailure,
      () => observedCrossSiteTarget,
      () => admitUrlFailed,
      dependencies.now,
      dependencies.bypassCache,
      dependencies.avatarImage,
    );
    dependencies.signal?.throwIfAborted();
    let rateLimitDecision: CrawlRateLimitDecision | undefined;
    if (rule.blockReason === 'rate_limited' && dependencies.crawlRateLimitFence) {
      const recordNowMs = nowFn();
      if (!fromCache) {
        rateLimitDecision = await dependencies.crawlRateLimitFence.recordRateLimit(u.href, {
          httpStatus: rule.httpStatus ?? 429,
          retryAfterMs: rule.retryAfterMs,
          crawlDelayMs: rule.crawlDelayMs,
          nowMs: recordNowMs,
        });
        if (rateLimitDecision.kind === 'defer') {
          rule.ttlMs = Math.min(TTL_MS, Math.max(rule.ttlMs ?? RATE_LIMIT_ROBOTS_MIN_CACHE_TTL_MS, rateLimitDecision.waitMs));
        } else if (rateLimitDecision.kind === 'long_cooldown') {
          rule.ttlMs = TTL_MS;
        }
      } else {
        const fence = await dependencies.crawlRateLimitFence.check(u.href, recordNowMs);
        if (fence.active) {
          const remainingMs = Math.max(0, fence.nextRetryAtMs - recordNowMs);
          rateLimitDecision = {
            kind: 'defer',
            domain: fence.domain,
            attempt: fence.attempt,
            waitMs: remainingMs,
            nextRetryAtMs: fence.nextRetryAtMs,
            httpStatus: fence.httpStatus || rule.httpStatus || 429,
            ...(rule.retryAfterMs !== undefined ? { retryAfterMs: rule.retryAfterMs } : {}),
            source: 'existing_fence',
          };
        }
      }
    }
    dependencies.onSitemaps?.(rule.sitemaps ?? []);
    transportError = rule.blockReason === 'transport_error';
    transportErrorCode = rule.transportErrorCode;
    finalOrigin = rule.finalOrigin;
    homepageOnly = rule.homepageOnly;
    sitemaps = rule.sitemaps;
    if (rule.homepageOnly && path !== '/') {
      return {
        allowed: false,
        reason: rule.blockReason === 'upstream_5xx' ? 'upstream_5xx' : 'transport_error',
        ...(rule.httpStatus !== undefined ? { httpStatus: rule.httpStatus } : {}),
        ...(transportError ? { transportError: true } : {}),
        ...(transportErrorCode ? { transportErrorCode } : {}),
        ...(finalOrigin ? { finalOrigin } : {}),
        homepageOnly: true,
        crawlDelayMs: rule.crawlDelayMs ?? 0,
      };
    }
    if (isPathDisallowedByRule(rule, path) && (!rule.known || rule.blockReason || observeDisallow(u))) {
      const reason: RobotsDenyReason =
        rule.egressCode === 'suppression_action_gate'
          ? 'action_denied'
          : rule.blockReason === 'rate_limited'
            ? 'rate_limited'
            : rule.blockReason === 'http_denied'
              ? 'http_denied'
              : rule.blockReason === 'redirect_or_dns_error'
                ? 'redirect_or_dns_error'
                : rule.blockReason === 'egress_blocked'
                  ? 'egress_blocked'
                  : 'disallow';
      return {
        allowed: false,
        reason,
        ...(rule.httpStatus !== undefined ? { httpStatus: rule.httpStatus } : {}),
        ...(rule.antiBotKind ? { antiBotKind: rule.antiBotKind } : {}),
        ...(rule.antiBotReason ? { antiBotReason: rule.antiBotReason } : {}),
        ...(rule.wafVendorHint ? { wafVendorHint: rule.wafVendorHint } : {}),
        ...(rule.retryAfterMs !== undefined ? { retryAfterMs: rule.retryAfterMs } : {}),
        ...(rateLimitDecision ? { rateLimitDecision } : {}),
        ...(rule.egressCode ? { egressCode: rule.egressCode } : {}),
        ...(rule.dnsErrorKind ? { dnsErrorKind: rule.dnsErrorKind } : {}),
        ...(finalOrigin ? { finalOrigin } : {}),
        ...(rule.crossSiteTargetDomain ? { crossSiteTargetDomain: rule.crossSiteTargetDomain } : {}),
        homepageOnly: rule.homepageOnly,
        crawlDelayMs: rule.crawlDelayMs ?? 0,
        ...(rule.sitemaps?.length ? { sitemaps: rule.sitemaps } : {}),
      };
    }
    robotsExplicitlyAllowed = Boolean(rule.known && !rule.homepageOnly && !rule.blockReason);
    robotsBasis = robotsExplicitlyAllowed ? rule.robotsBasis : undefined;
    delay = rule.crawlDelayMs ?? 0;
    fetchedAt = rule.fetchedAt;
  }
  if (dependencies.deferredSellerHomepage && (!dependencies.reserveDelay || !robotsExplicitlyAllowed)) {
    return { allowed: false, reason: 'disallow' };
  }
  if ((delay || dependencies.onDirectoryDecision) && dependencies.reserveDelay) {
    // Re-evaluate the current rule on the worker that will make the GET.
    // An unexpired rule is sufficient; a freshly acquired rule starts a new interval.
    const waited = dependencies.deferredSellerHomepage && !dependencies.onDirectoryDecision &&
      robotsExplicitlyAllowed && robotsBasis === '200_allowed' &&
      delay > HOMEPAGE_DEFER_THRESHOLD_MS && delay <= MAX_DEFERRED_HOMEPAGE_DELAY_MS &&
      (dependencies.now ?? Date.now)() >= fetchedAt + delay;
    const ceiling = remainingFetchBudget(dependencies.signal, DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS);
    if (dependencies.deferredSellerHomepage && !waited && delay > 0 && delay <= MAX_DEFERRED_HOMEPAGE_DELAY_MS &&
        fetchedAt + delay > (dependencies.now ?? Date.now)()) {
      throw new DeferredDomainWait(delay);
    }
    if (!waited && delay > ceiling) {
      console.info('[robots] denied reason=crawl_delay_budget');
      return { allowed: false, reason: 'crawl_delay', ...(finalOrigin ? { finalOrigin } : {}), crawlDelayMs: delay };
    }
    try {
      await dependencies.reserveDelay(u.href, delay, fetchedAt);
    } catch (error) {
      if (!(error instanceof RateLimitAcquireTimeoutError && error.scope === 'domain')) throw error;
      // A busy domain is transient. Do not turn a queue timeout into a path disallow.
      if (dependencies.throwOnGuardFailure && !dependencies.onDirectoryDecision) throw error;
      console.info('[robots] denied reason=crawl_delay_queue');
      return { allowed: false, reason: 'crawl_delay', ...(finalOrigin ? { finalOrigin } : {}), crawlDelayMs: delay };
    }
  }
  return {
    allowed: true,
    reason: 'allowed',
    ...(robotsExplicitlyAllowed ? { robotsExplicitlyAllowed: true } : {}),
    ...(robotsBasis ? { robotsBasis } : {}),
    ...(transportError ? { transportError: true } : {}),
    ...(transportErrorCode ? { transportErrorCode } : {}),
    ...(finalOrigin ? { finalOrigin } : {}),
    ...(homepageOnly ? { homepageOnly: true } : {}),
    crawlDelayMs: delay,
    ...(sitemaps?.length ? { sitemaps } : {}),
  };
}

/** 目标 URL 是否允许抓取（通配 UA 视角）。 */
export async function isAllowedByRobots(url: string, dependencies: RobotsDependencies = {}): Promise<boolean> {
  return (await evaluateRobotsAccess(url, dependencies)).allowed;
}

function robotsCrawlDelayForUrl(u: URL): { readonly delay: number; readonly fetchedAt: number } {
  const exceptionDomain = matchedRobotsExceptionDomain(u.hostname);
  if (exceptionDomain) {
    return { delay: robotsExceptionDomainDelayMs(), fetchedAt: 0 };
  }
  const rule = cachedRobotsRule(u.origin);
  return { delay: rule?.crawlDelayMs ?? 0, fetchedAt: rule?.fetchedAt ?? 0 };
}

function remainingCrawlDelayCeiling(dependencies: {
  readonly signal?: AbortSignal;
  readonly budgetSignal?: AbortSignal;
  readonly deadline?: number;
}): number {
  const deadlineLimit =
    dependencies.deadline === undefined
      ? DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS
      : Math.min(
          DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS,
          Math.max(0, Math.floor(dependencies.deadline - performance.now())),
        );
  return remainingFetchBudget(dependencies.budgetSignal ?? dependencies.signal, deadlineLimit);
}

function sleepCrawlDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reserves one Crawl-delay interval for a request to `url` using the cached robots
 * rule (or allowlist exception delay) and the existing `reserveDelay` callback.
 * - No-op (`true`, 0 waits, 0 calls) when the origin has no Crawl-delay.
 * - Rejects (`false`) with `crawl_delay_budget` / `crawl_delay_queue` when the delay
 *   exceeds remaining budget or domain queue limits.
 * - When `previousRequestAt` is supplied for the same origin within this call, enforces
 *   a local floor so consecutive requests stay spaced by at least `delay` ms even if
 *   `reserveDelay` is absent or non-sleeping.
 */
export async function reserveRobotsCrawlDelay(
  url: string,
  dependencies: {
    readonly reserveDelay?: RobotsDependencies['reserveDelay'];
    readonly signal?: AbortSignal;
    readonly budgetSignal?: AbortSignal;
    readonly deadline?: number;
    readonly previousRequestAt?: number;
  } = {},
): Promise<boolean> {
  const u = URL.parse(url);
  if (!u) return false;
  const { delay, fetchedAt } = robotsCrawlDelayForUrl(u);
  if (!delay) return true;

  if (delay > remainingCrawlDelayCeiling(dependencies)) {
    console.info('[robots] denied reason=crawl_delay_budget');
    return false;
  }

  if (dependencies.reserveDelay) {
    try {
      await dependencies.reserveDelay(u.href, delay, fetchedAt);
    } catch (error) {
      if (!(error instanceof RateLimitAcquireTimeoutError && error.scope === 'domain')) throw error;
      console.info('[robots] denied reason=crawl_delay_queue');
      return false;
    }
    dependencies.signal?.throwIfAborted();
  }

  if (dependencies.previousRequestAt !== undefined) {
    const targetAt = dependencies.previousRequestAt + delay;
    while (true) {
      const remainingLocalMs = targetAt - Date.now();
      if (remainingLocalMs <= 0) break;
      if (remainingLocalMs > remainingCrawlDelayCeiling(dependencies)) {
        console.info('[robots] denied reason=crawl_delay_budget');
        return false;
      }
      await sleepCrawlDelay(remainingLocalMs, dependencies.signal);
    }
  }
  return true;
}

/** Linear substring matching of robots wildcards. No site-supplied regular expression. */
export function disallowsPath(pattern: string, path: string): boolean {
  const exact = pattern.endsWith('$');
  const parts = (exact ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts.shift() ?? '';
  if (!path.startsWith(first)) return false;
  if (!parts.length) return !exact || path === first;
  const last = parts.pop() ?? '';
  let offset = first.length;
  for (const part of parts) {
    const at = path.indexOf(part, offset);
    if (at === -1) return false;
    offset = at + part.length;
  }
  return exact ? path.length - last.length >= offset && path.endsWith(last) : path.indexOf(last, offset) >= 0;
}
