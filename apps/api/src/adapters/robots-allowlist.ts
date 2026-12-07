/**
 * 商业名录直抓 robots.txt 例外白名单（按注册域生效）。
 *
 * 负责人 2026-12-07 批准：
 * - Europages、WLW、CPHI 这 3 个商业名录站点的 robots.txt 对通配 UA 写了全站 Disallow，
 *   批准作为点名例外直接抓取；其余所有站点照常遵守 robots.txt。
 * - 总开关由环境变量 `ROBOTS_EXCEPTION_ALLOWLIST_ENABLED` 控制，默认开启，设成 off 立刻恢复遵守 robots。
 * - 技术底线不变：不伪装 UA、不换 IP、不绕过 401/403/429/验证码/Cloudflare/DataDome/登录墙；
 *   同域请求间隔不少于 5 秒（可通过 `ROBOTS_EXCEPTION_DOMAIN_DELAY_MS` 上调）。
 */
import { getDomain } from 'tldts';
import { normalizeDomain } from '../discovery/identity';
import type { BreakerDomainBlockReason, SourceDomainHealthTracker } from '../discovery/source-domain-health';

export type B2bDirectorySite = 'europages' | 'wlw' | 'cphi';

/**
 * 负责人 2026-12-07 批准：点名例外的商业名录注册域常量白名单。
 * 仅对这 3 个站点的注册域生效，绝不扩展到其他站点。
 */
export const ROBOTS_EXCEPTION_EUROPAGES_DOMAINS: readonly string[] = Object.freeze([
  'europages.com',
  'europages.co.uk',
  'europages.de',
  'europages.fr',
  'europages.it',
  'europages.es',
]);

export const ROBOTS_EXCEPTION_WLW_DOMAINS: readonly string[] = Object.freeze([
  'wlw.de',
  'wlw.at',
  'wlw.ch',
  'wlw.com',
]);

/** CPHI 展商名录实际宿主为 exhibitors.cphi.com，其注册域为 cphi.com（robots.txt 全站 Disallow）。 */
export const ROBOTS_EXCEPTION_CPHI_DOMAINS: readonly string[] = Object.freeze([
  'cphi.com',
]);

/** 负责人 2026-12-07 批准的完整 robots 例外注册域白名单。 */
export const ROBOTS_EXCEPTION_REGISTERED_DOMAINS: readonly string[] = Object.freeze([
  ...ROBOTS_EXCEPTION_EUROPAGES_DOMAINS,
  ...ROBOTS_EXCEPTION_WLW_DOMAINS,
  ...ROBOTS_EXCEPTION_CPHI_DOMAINS,
]);

const EUROPAGES_SET: ReadonlySet<string> = new Set(ROBOTS_EXCEPTION_EUROPAGES_DOMAINS);
const WLW_SET: ReadonlySet<string> = new Set(ROBOTS_EXCEPTION_WLW_DOMAINS);
const CPHI_SET: ReadonlySet<string> = new Set(ROBOTS_EXCEPTION_CPHI_DOMAINS);
const ROBOTS_EXCEPTION_SET: ReadonlySet<string> = new Set(ROBOTS_EXCEPTION_REGISTERED_DOMAINS);

/** 总开关环境变量：默认开启；设为 off / false / 0 / no / disabled / disable / n / f 立即恢复遵守 robots.txt。 */
export const ROBOTS_EXCEPTION_SWITCH_ENV = 'ROBOTS_EXCEPTION_ALLOWLIST_ENABLED';
const SWITCH_OFF_VALUES = new Set(['off', 'false', '0', 'no', 'disabled', 'disable', 'n', 'f']);

/** 同域限速环境变量（毫秒）：默认 5000ms，最低下限 5000ms，上限 60000ms。 */
export const ROBOTS_EXCEPTION_DELAY_ENV = 'ROBOTS_EXCEPTION_DOMAIN_DELAY_MS';
export const MIN_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS = 5_000;
export const DEFAULT_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS = 5_000;
export const MAX_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS = 60_000;

const skipCounts = new Map<string, number>();

export function isRobotsExceptionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[ROBOTS_EXCEPTION_SWITCH_ENV]?.trim().toLowerCase();
  if (!raw) return true;
  return !SWITCH_OFF_VALUES.has(raw);
}

export function robotsExceptionDomainDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[ROBOTS_EXCEPTION_DELAY_ENV]?.trim();
  if (!raw) return DEFAULT_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS;
  return Math.min(
    MAX_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS,
    Math.max(MIN_ROBOTS_EXCEPTION_DOMAIN_DELAY_MS, Math.trunc(parsed)),
  );
}

/** 提取 URL 或主机名的规范注册域（eTLD+1，小写）；非法值或 IP 返回 null。 */
export function registeredDomainForHost(urlOrHost: string | null | undefined): string | null {
  if (typeof urlOrHost !== 'string') return null;
  const trimmed = urlOrHost.trim();
  if (!trimmed) return null;
  let hostname = trimmed;
  if (trimmed.includes('://')) {
    const parsed = URL.parse(trimmed);
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return null;
    hostname = parsed.hostname;
  } else {
    hostname = trimmed.split('/')[0]!.split(':')[0]!;
  }
  const normalized = hostname.toLowerCase().replace(/\.+$/u, '');
  if (!normalized || !normalized.includes('.')) return null;
  const reg = getDomain(normalized, { allowPrivateDomains: false });
  return reg ? reg.toLowerCase() : null;
}

/** 识别 URL/主机名对应的点名 B2B 名录站（与总开关无关，供解析器路由）。 */
export function b2bDirectorySiteForUrl(urlOrHost: string | null | undefined): B2bDirectorySite | null {
  const reg = registeredDomainForHost(urlOrHost);
  if (!reg) return null;
  if (EUROPAGES_SET.has(reg)) return 'europages';
  if (WLW_SET.has(reg)) return 'wlw';
  if (CPHI_SET.has(reg)) return 'cphi';
  return null;
}

/**
 * 若总开关开启且目标属于批准的 3 站注册域之一，返回命中的注册域；否则返回 null。
 */
export function matchedRobotsExceptionDomain(
  urlOrHost: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!isRobotsExceptionEnabled(env)) return null;
  const reg = registeredDomainForHost(urlOrHost);
  if (!reg) return null;
  return ROBOTS_EXCEPTION_SET.has(reg) ? reg : null;
}

/**
 * 每次因例外跳过 robots 判定时记录一条无个人信息日志（只写注册域和计数）。
 */
export function recordRobotsExceptionSkip(registeredDomain: string): number {
  const normalized = registeredDomain.trim().toLowerCase();
  const count = (skipCounts.get(normalized) ?? 0) + 1;
  skipCounts.set(normalized, count);
  console.info(`[robots-exception] domain=${normalized} count=${count}`);
  return count;
}

export function getRobotsExceptionSkipCounts(): Readonly<Record<string, number>> {
  return Object.fromEntries(skipCounts.entries());
}

export function resetRobotsExceptionSkipCounts(): void {
  skipCounts.clear();
}

/**
 * 当 `beforePhysicalWire` 在拿到限速名额后、真正发包前检测到 `#1337` 的
 * `SourceDomainHealthTracker` 已熔断该域名时抛出，保证同域额外请求数为 0。
 */
export class DomainCircuitBlockedError extends Error {
  readonly domain: string;
  readonly reason: BreakerDomainBlockReason;

  constructor(domain: string, reason: BreakerDomainBlockReason) {
    super(`domain_circuit_blocked:${domain}:${reason}`);
    this.name = 'DomainCircuitBlockedError';
    this.domain = domain;
    this.reason = reason;
  }
}

/** 识别直接抛出或经 `ExternalHttpPhysicalWireDeniedError.cause` 包装的同域熔断错误。 */
export function findDomainCircuitBlockedError(error: unknown): DomainCircuitBlockedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof DomainCircuitBlockedError) return current;
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

/**
 * 包装 `beforePhysicalWire`：在 broker 放行限速名额后、物理发包前复查
 * `#1337` 的 `SourceDomainHealthTracker`，若域名已熔断则立即中止，零网络发包。
 */
export function composeBeforePhysicalWireWithDomainBreaker(
  domainHealth: SourceDomainHealthTracker,
  targetUrl: string,
  upstream?: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    const blockedReason = domainHealth.domainBlockReason(targetUrl);
    if (blockedReason) {
      const domain = normalizeDomain(targetUrl) ?? targetUrl;
      throw new DomainCircuitBlockedError(domain, blockedReason);
    }
    await upstream?.();
  };
}

/**
 * 同一查询内的按域名串行锁（不含熔断判定；熔断判定统一由 #1337 的 `SourceDomainHealthTracker` 负责）。
 * 域名键与 #1337 的 `normalizeDomain` 一致，覆盖列表页、详情页补抓与 CPHI JSON/门户请求。
 */
export class DomainRequestLock {
  private readonly tails = new Map<string, Promise<void>>();

  private key(urlOrHost: string): string | null {
    return normalizeDomain(urlOrHost);
  }

  async runExclusive<T>(
    urlOrHost: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const domain = this.key(urlOrHost);
    if (!domain) return work();
    const prev = this.tails.get(domain) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.tails.set(domain, tail);
    try {
      if (signal) {
        let onAbort: (() => void) | undefined;
        try {
          await Promise.race([
            prev,
            new Promise<never>((_, reject) => {
              if (signal.aborted) {
                reject(signal.reason);
                return;
              }
              onAbort = () => reject(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort);
        }
      } else {
        await prev;
      }
      signal?.throwIfAborted();
      return await work();
    } finally {
      release();
      if (this.tails.get(domain) === tail) {
        this.tails.delete(domain);
      }
    }
  }
}
