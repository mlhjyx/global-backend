/**
 * 轻量 robots.txt 检查（DAT-011 / 10.7.3）：抓取任意公开来源前，确认目标路径
 * 未被该域名的 robots.txt 对通配 UA 禁止。这是我方侧的第一道合规闸门——
 * 红线是「不绕过访问控制」，被 Disallow 的路径直接放弃，不换 UA 硬闯。
 *
 * 安全边界：目标 URL 与 robots redirect 每跳均过公网解析；连接固定到已校验 IP，
 * 响应体有 100 KiB 硬上限。安全拒绝 fail-closed，普通网络不可达保持历史降级语义。
 *
 * 只解析 `User-agent: *` 段的 Disallow 前缀（够用于「首页是否可抓」判断）；
 * 复杂 robots（Allow 覆盖、按 UA 细分）从严处理为不可抓。结果带 TTL 缓存。
 */

import { DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS, RateLimitAcquireTimeoutError } from '../execution-limits/redis-rate-limit-store';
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

import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { directoryRobotsPathDecision, directoryRobotsPolicy, type DirectoryRobotsCooldown, type DirectoryRobotsDecision } from './directory-robots-policy';
import {
  matchedRobotsExceptionDomain,
  recordRobotsExceptionSkip,
  robotsExceptionDomainDelayMs,
} from './robots-allowlist';
import {
  isAdmissibleSameSiteRedirect,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from './same-site-redirect';

interface RobotsRule {
  sitemaps?: string[];
  crawlDelayMs?: number;
  disallow: string[];
  known?: boolean;
  homepageOnly: boolean;
  fetchedAt: number;
}

const cache = new Map<string, RobotsRule>();
const TTL_MS = 60 * 60 * 1000; // 1h（生产可对齐 SourcePolicy）
export const MAX_ROBOTS_CACHE_ENTRIES = 2_000;

function writeRobotsCache(origin: string, rule: RobotsRule): void {
  if (cache.has(origin)) cache.delete(origin);
  while (cache.size >= MAX_ROBOTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(origin, rule);
}

export interface RobotsDependencies {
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
}

async function loadRobots(
  origin: string,
  request: typeof requestPublicHttp,
  physicalWireFailed: () => boolean = () => false, throwOnGuardFailure = false): Promise<RobotsRule> {
  const cached = cache.get(origin);
  if (cached && Date.now() - cached.fetchedAt < TTL_MS) return cached;
  let known = false;
  let disallow: string[] = [];
  let homepageOnly = false;
  let sitemaps: string[] = [];
  let crawlDelayMs = 0;
  try {
    const res = await request(`${origin}/robots.txt`, {
      timeoutMs: 10_000,
      maxBytes: PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
      maxRedirects: SAME_SITE_REDIRECT_MAX_HOPS,
      headers: { 'User-Agent': 'GlobalBot/1.0' },
    });
    known = res.ok || res.status === 404 || res.status === 410;
    if (res.ok) {
      ({ disallow, crawlDelayMs } = parseBotRules(res.text));
      sitemaps = advertisedSitemaps(origin, res.text);
    } else if ([401, 403, 429].includes(res.status)) {
      disallow = ['/'];
    } else if (res.status >= 500) {
      homepageOnly = true;
    }
    // 4xx/无 robots → 视为无限制（RFC 惯例）
  } catch (error) {
    // A wrapped transport or durable ACK failure is request-local UNKNOWN, not
    // a robots fact. Never swallow it as network-unreachable allow or cache it.
    if (physicalWireFailed()) throw error;
    if (isExternalHttpPhysicalWireDeniedError(error)) throw error;
    const workspaceActionDenied =
      error instanceof ExternalHttpActionDeniedError ||
      (error instanceof Error && error.name === 'ExternalHttpActionDeniedError');
    if (workspaceActionDenied) {
      if (throwOnGuardFailure) throw error;
      // A suppression decision belongs to the current workspace/request. It is
      // fail-closed for this call, but must never become a one-hour global
      // origin fact that blocks unrelated workspaces.
      return { disallow: ['/'], homepageOnly: false, fetchedAt: Date.now() };
    }
    if (error instanceof EgressBlockedError || (error instanceof Error && error.name === 'EgressBlockedError')) {
      if (throwOnGuardFailure) throw error;
      // redirect 到私网、超限或其他安全拒绝不得降级成 allow。
      disallow = ['/'];
    } else {
      // 未取得规则只放行首页；缓存必须保留这一状态，不能视为空规则。
      homepageOnly = true;
    }
  }
  const rule = { known, disallow, sitemaps, crawlDelayMs, homepageOnly, fetchedAt: Date.now() };
  writeRobotsCache(origin, rule);
  return rule;
}

/** 解析 `User-agent: *` 段落下的 Disallow 前缀（遵循 RFC 9309 多 User-agent 合并组规则）。 */
export function parseWildcardDisallow(robotsText: string): string[] {
  return parseBotRules(robotsText).disallow;
}

function parseBotRules(robotsText: string) {
  let crawlDelayMs = 0;
  const lines = robotsText.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim());
  const disallow: string[] = [];
  let inStar = false;
  let seenRuleInGroup = false;
  for (const line of lines) {
    const m = line.match(/^(user-agent|disallow|allow|crawl-delay)\s*:\s*(.*)$/i);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (seenRuleInGroup) {
        inStar = false;
        seenRuleInGroup = false;
      }
      if (value === '*' || value.toLowerCase() === 'globalbot') inStar = true;
    } else {
      seenRuleInGroup = true;
      if (field === 'crawl-delay' && inStar && value) {
        const seconds = Number(value);
        crawlDelayMs = Math.max(crawlDelayMs, Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : Infinity);
      }
      if (field === 'disallow' && inStar && value) {
        disallow.push(value);
      }
    }
  }
  return { disallow, crawlDelayMs };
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

export function cachedRobotsRule(origin: string) {
  const rule = cache.get(origin);
  return rule && Date.now() - rule.fetchedAt < TTL_MS ? rule : undefined;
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
  const value = Buffer.from(JSON.stringify(rule.disallow)).toString('base64url');
  return value.length <= 6000 ? { 'X-Engine-Render-Robots': value } : {};
}

/** 目标 URL 是否允许抓取（通配 UA 视角）。 */
export async function isAllowedByRobots(url: string, dependencies: RobotsDependencies = {}): Promise<boolean> {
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
    return false;
  }
  let physicalWireFailed = false;
  const dispatchPhysicalWire: DispatchPhysicalWire | undefined = dependencies.dispatchPhysicalWire
    ? async <T>(execute: () => Promise<T>): Promise<T> => {
        try { return await dependencies.dispatchPhysicalWire!(execute); }
        catch (error) { physicalWireFailed = true; throw error; }
      }
    : undefined;
  const request = (raw: string, options: Parameters<typeof requestPublicHttp>[1]) => {
    let robotsHttps = u.protocol === 'https:';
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
          if (!sameOriginWithoutDowngrade && !isAdmissibleSameSiteRedirect(u, target)) {
            throw new EgressBlockedError('robots_cross_origin');
          }
          robotsHttps ||= target.protocol === 'https:';
          return;
        }
        if ((robotsHttps && target.protocol !== 'https:') ||
            (target.origin !== u.origin && (u.port || !dependencies.admitDirectoryRedirect ||
              !isCompanyWebsitePageUrl(next, u.hostname) || !await dependencies.admitDirectoryRedirect(next)))) {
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
    const decision = directoryRobotsPathDecision(policy, path, disallowsPath);
    dependencies.onDirectoryDecision({ ...decision, cache, ...(policy.httpStatus ? { httpStatus: policy.httpStatus } : {}) });
    if (decision.decision !== 'allowed') return false;
    delay = policy.rules?.crawlDelayMs ?? 0;
    fetchedAt = policy.fetchedAt;
  } else {
    const rule = await loadRobots(u.origin, request, requestFailed, dependencies.throwOnGuardFailure);
    dependencies.signal?.throwIfAborted();
    dependencies.onSitemaps?.(rule.sitemaps ?? []);
    if (rule.homepageOnly && path !== '/') return false;
    if (rule.disallow.some(pattern => disallowsPath(pattern, path))) return false;
    delay = rule.crawlDelayMs ?? 0;
    fetchedAt = rule.fetchedAt;
  }
  if ((delay || dependencies.onDirectoryDecision) && dependencies.reserveDelay) {
    const ceiling = remainingFetchBudget(dependencies.signal, DEFAULT_MAX_DOMAIN_DELAY_WAIT_MS);
    if (delay > ceiling) {
      console.info('[robots] denied reason=crawl_delay_budget');
      return false;
    }
    try {
      await dependencies.reserveDelay(u.href, delay, fetchedAt);
    } catch (error) {
      if (!(error instanceof RateLimitAcquireTimeoutError && error.scope === 'domain')) throw error;
      console.info('[robots] denied reason=crawl_delay_queue');
      return false;
    }
  }
  return true;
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
