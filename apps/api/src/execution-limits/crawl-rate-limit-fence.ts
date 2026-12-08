import { registrableSiteDomain } from '../adapters/same-site-redirect';

/**
 * 第一档 ① 真限流退避栅栏（规格 §2.2）：
 * - 区分 `Retry-After`（秒 / HTTP-date）与无头指数退避阶梯 `1m → 5m → 30m`（最多 3 次退避，第 4 次终止）；
 * - `Retry-After <= 1h`：保底 1 分钟（`max(minWaitMs, retryAfterMs, crawlDelayMs)`）+ 0~10% 正向抖动；
 * - `Retry-After > 1h`：不进短队列，按 `min(retryAfterMs, 72h)`（下限 6h）转长冷却；
 * - Redis 键：`crawl-ratelimit:v1:<registrableDomain>`；Redis 不可读时调用侧必须 fail-closed（不发请求）。
 */
export const CRAWL_RATELIMIT_KEY_PREFIX = 'crawl-ratelimit:v1:';
export const DEFAULT_CRAWL_RATELIMIT_LADDER_MS = [
  60_000,
  300_000,
  1_800_000,
] as const;
export const DEFAULT_CRAWL_RATELIMIT_MIN_WAIT_MS = 60_000;
export const CRAWL_RATELIMIT_SHORT_RETRY_AFTER_CAP_MS = 60 * 60 * 1_000;
export const CRAWL_RATELIMIT_LONG_COOLDOWN_MIN_MS = 6 * 60 * 60 * 1_000;
export const CRAWL_RATELIMIT_LONG_COOLDOWN_MAX_MS = 72 * 60 * 60 * 1_000;
export const CRAWL_RATELIMIT_ATTEMPT_RETENTION_EXTRA_MS = 60 * 60 * 1_000;
export const CRAWL_RATELIMIT_EXHAUSTED_503_TTL_MS = 24 * 60 * 60 * 1_000;
export const CRAWL_RATELIMIT_MAX_JITTER_RATIO = 0.1;

export interface CrawlRateLimitFenceConfig {
  readonly ladderMs?: readonly number[];
  readonly minWaitMs?: number;
  readonly attemptRetentionExtraMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}

export interface CrawlRateLimitFenceState {
  readonly active: boolean;
  readonly domain: string;
  readonly nextRetryAtMs: number;
  readonly attempt: number;
  readonly httpStatus: number;
}

export type CrawlRateLimitDecision =
  | {
      readonly kind: 'defer';
      readonly domain: string;
      readonly attempt: number;
      readonly waitMs: number;
      readonly nextRetryAtMs: number;
      readonly httpStatus: number;
      readonly retryAfterMs?: number;
      readonly source: 'retry_after' | 'ladder' | 'existing_fence';
    }
  | {
      readonly kind: 'long_cooldown';
      readonly domain: string;
      readonly attempt: number;
      readonly cooldownMs: number;
      readonly expiresAtMs: number;
      readonly httpStatus: number;
      readonly retryAfterMs: number;
      readonly terminalStatus: 'HTTP_BLOCKED' | 'UNREACHABLE';
      readonly terminalDetail: 'rate_limit_long_cooldown';
    }
  | {
      readonly kind: 'exhausted';
      readonly domain: string;
      readonly attempt: number;
      readonly httpStatus: number;
      readonly terminalStatus: 'HTTP_BLOCKED' | 'UNREACHABLE';
      readonly terminalDetail: 'rate_limit_429_exhausted' | 'rate_limit_503_exhausted';
      readonly terminalTtlMs?: number;
    };

export interface CrawlRateLimitRecordInput {
  readonly httpStatus: number;
  readonly retryAfterMs?: number;
  readonly crawlDelayMs?: number;
  readonly nowMs?: number;
}

export interface CrawlRateLimitFence {
  check(domainOrUrl: string, nowMs?: number): Promise<CrawlRateLimitFenceState>;
  recordRateLimit(
    domainOrUrl: string,
    input: CrawlRateLimitRecordInput,
  ): Promise<CrawlRateLimitDecision>;
  clearOnSuccess(domainOrUrl: string, nowMs?: number): Promise<void>;
}

interface DeferredRateLimitMetadata {
  readonly domain: string;
  readonly nextRetryAtMs: number;
  readonly attempt: number;
  readonly httpStatus: number;
  readonly retryAfterMs?: number;
}

/**
 * 限流延迟异常：仅保留 Error 原生字段（name / message / code / stack），
 * 元数据放在私有字段中，避免被 `isExecutionControlError` 误判为致命执行控制错误。
 */
export class CrawlRateLimitDeferredError extends Error {
  readonly code = 'CRAWL_RATE_LIMIT_DEFERRED';
  readonly #meta: DeferredRateLimitMetadata;

  constructor(meta: DeferredRateLimitMetadata) {
    super(
      `crawl_rate_limit_deferred:${meta.domain}:attempt=${meta.attempt}:next=${meta.nextRetryAtMs}`,
    );
    this.name = 'CrawlRateLimitDeferredError';
    this.#meta = { ...meta };
  }

  get domain(): string {
    return this.#meta.domain;
  }

  get nextRetryAtMs(): number {
    return this.#meta.nextRetryAtMs;
  }

  get attempt(): number {
    return this.#meta.attempt;
  }

  get httpStatus(): number {
    return this.#meta.httpStatus;
  }

  get retryAfterMs(): number | undefined {
    return this.#meta.retryAfterMs;
  }
}

export function isCrawlRateLimitDeferredError(
  error: unknown,
): error is CrawlRateLimitDeferredError {
  return error instanceof CrawlRateLimitDeferredError;
}

export function normalizeCrawlRateLimitDomain(domainOrUrl: string): string | null {
  const trimmed = domainOrUrl.trim().toLowerCase();
  if (!trimmed) return null;
  const parsed = trimmed.includes('://') ? URL.parse(trimmed) : URL.parse(`https://${trimmed}`);
  if (!parsed || !parsed.hostname) return null;
  const registrable = registrableSiteDomain(parsed);
  const candidate = (registrable ?? parsed.hostname.replace(/^www\./u, '')).toLowerCase();
  if (!candidate || candidate.length > 253 || !/^[a-z0-9.-]+$/u.test(candidate)) {
    return null;
  }
  return candidate;
}

export function resolveCrawlRateLimitLadderMs(
  override?: readonly number[],
  env: NodeJS.ProcessEnv = process.env,
): readonly number[] {
  if (override && override.length > 0 && override.every((n) => Number.isFinite(n) && n > 0)) {
    return override.map((n) => Math.trunc(n));
  }
  const raw = env.CRAWL_RATELIMIT_LADDER_MS?.trim();
  if (raw) {
    const parts = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 10 && n <= DEFAULT_CRAWL_RATELIMIT_LADDER_MS[2]);
    if (parts.length >= 1 && parts.length <= 3) {
      return parts.map((n) => Math.trunc(n));
    }
  }
  return DEFAULT_CRAWL_RATELIMIT_LADDER_MS;
}

export function resolveCrawlRateLimitMinWaitMs(
  override?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.trunc(override);
  }
  const raw = env.CRAWL_RATELIMIT_MIN_WAIT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (
      Number.isFinite(parsed) &&
      parsed >= 10 &&
      parsed <= DEFAULT_CRAWL_RATELIMIT_MIN_WAIT_MS
    ) {
      return Math.trunc(parsed);
    }
  }
  return DEFAULT_CRAWL_RATELIMIT_MIN_WAIT_MS;
}

function clampUnitRandom(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function computeCrawlRateLimitBackoff(input: {
  readonly domain: string;
  readonly previousAttempt: number;
  readonly httpStatus: number;
  readonly retryAfterMs?: number;
  readonly crawlDelayMs?: number;
  readonly nowMs?: number;
  readonly random?: () => number;
  readonly ladderMs?: readonly number[];
  readonly minWaitMs?: number;
}): CrawlRateLimitDecision {
  const nowMs = input.nowMs ?? Date.now();
  const ladder = resolveCrawlRateLimitLadderMs(input.ladderMs);
  const minWaitMs = resolveCrawlRateLimitMinWaitMs(input.minWaitMs);
  const crawlDelayMs =
    typeof input.crawlDelayMs === 'number' && Number.isFinite(input.crawlDelayMs) && input.crawlDelayMs > 0
      ? Math.trunc(input.crawlDelayMs)
      : 0;
  const retryAfterMs =
    typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs) && input.retryAfterMs >= 0
      ? Math.trunc(input.retryAfterMs)
      : undefined;
  const nextAttempt = Math.max(0, Math.trunc(input.previousAttempt)) + 1;

  // Retry-After > 1h：尊重源站长冷却要求，不进分钟级短队列，按 6h–72h 转长冷却
  if (retryAfterMs !== undefined && retryAfterMs > CRAWL_RATELIMIT_SHORT_RETRY_AFTER_CAP_MS) {
    const cooldownMs = Math.min(
      CRAWL_RATELIMIT_LONG_COOLDOWN_MAX_MS,
      Math.max(CRAWL_RATELIMIT_LONG_COOLDOWN_MIN_MS, retryAfterMs),
    );
    return {
      kind: 'long_cooldown',
      domain: input.domain,
      attempt: nextAttempt,
      cooldownMs,
      expiresAtMs: nowMs + cooldownMs,
      httpStatus: input.httpStatus,
      retryAfterMs,
      terminalStatus: input.httpStatus === 429 ? 'HTTP_BLOCKED' : 'UNREACHABLE',
      terminalDetail: 'rate_limit_long_cooldown',
    };
  }

  // 满 3 次退避后第 4 次仍遇真限流：终止分钟级重试
  if (nextAttempt > ladder.length) {
    const is429 = input.httpStatus === 429;
    return {
      kind: 'exhausted',
      domain: input.domain,
      attempt: nextAttempt,
      httpStatus: input.httpStatus,
      terminalStatus: is429 ? 'HTTP_BLOCKED' : 'UNREACHABLE',
      terminalDetail: is429 ? 'rate_limit_429_exhausted' : 'rate_limit_503_exhausted',
      ...(!is429 ? { terminalTtlMs: CRAWL_RATELIMIT_EXHAUSTED_503_TTL_MS } : {}),
    };
  }

  const rand = clampUnitRandom((input.random ?? Math.random)());
  const source: 'retry_after' | 'ladder' =
    retryAfterMs !== undefined ? 'retry_after' : 'ladder';
  const baseWaitMs =
    retryAfterMs !== undefined
      ? Math.max(minWaitMs, retryAfterMs, crawlDelayMs)
      : Math.max(ladder[nextAttempt - 1] ?? ladder[ladder.length - 1], crawlDelayMs);
  const jitterMs = Math.floor(baseWaitMs * CRAWL_RATELIMIT_MAX_JITTER_RATIO * rand);
  const waitMs = baseWaitMs + jitterMs;

  return {
    kind: 'defer',
    domain: input.domain,
    attempt: nextAttempt,
    waitMs,
    nextRetryAtMs: nowMs + waitMs,
    httpStatus: input.httpStatus,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    source,
  };
}

interface InMemoryFenceEntry {
  nextRetryAtMs: number;
  attempt: number;
  httpStatus: number;
  retentionExpiresAtMs: number;
}

/** 进程内真限流退避栅栏（供单测与本地 RateLimiter 使用，与 Redis Lua 语义同构）。 */
export class InMemoryCrawlRateLimitFence implements CrawlRateLimitFence {
  private readonly entries = new Map<string, InMemoryFenceEntry>();
  private readonly ladderMs?: readonly number[];
  private readonly minWaitMs?: number;
  private readonly attemptRetentionExtraMs: number;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(config: CrawlRateLimitFenceConfig = {}) {
    this.ladderMs = config.ladderMs;
    this.minWaitMs = config.minWaitMs;
    this.attemptRetentionExtraMs =
      config.attemptRetentionExtraMs ?? CRAWL_RATELIMIT_ATTEMPT_RETENTION_EXTRA_MS;
    this.random = config.random ?? Math.random;
    this.now = config.now ?? Date.now;
  }

  async check(domainOrUrl: string, nowMs = this.now()): Promise<CrawlRateLimitFenceState> {
    const domain = normalizeCrawlRateLimitDomain(domainOrUrl);
    if (!domain) {
      return { active: false, domain: '', nextRetryAtMs: 0, attempt: 0, httpStatus: 0 };
    }
    const existing = this.entries.get(domain);
    if (!existing) {
      return { active: false, domain, nextRetryAtMs: 0, attempt: 0, httpStatus: 0 };
    }
    if (existing.retentionExpiresAtMs <= nowMs) {
      this.entries.delete(domain);
      return { active: false, domain, nextRetryAtMs: 0, attempt: 0, httpStatus: 0 };
    }
    return {
      active: existing.nextRetryAtMs > nowMs,
      domain,
      nextRetryAtMs: existing.nextRetryAtMs > nowMs ? existing.nextRetryAtMs : 0,
      attempt: existing.attempt,
      httpStatus: existing.httpStatus,
    };
  }

  async recordRateLimit(
    domainOrUrl: string,
    input: CrawlRateLimitRecordInput,
  ): Promise<CrawlRateLimitDecision> {
    const nowMs = input.nowMs ?? this.now();
    const domain = normalizeCrawlRateLimitDomain(domainOrUrl) ?? domainOrUrl.trim().toLowerCase();
    const existing = this.entries.get(domain);
    const activeExisting = existing && existing.retentionExpiresAtMs > nowMs ? existing : undefined;

    // 同一退避窗口内并发在途请求撞到同一限流：只增不减延长窗口，不重复消耗退避次数
    if (activeExisting && activeExisting.nextRetryAtMs > nowMs) {
      const candidate = computeCrawlRateLimitBackoff({
        domain,
        previousAttempt: Math.max(0, activeExisting.attempt - 1),
        httpStatus: input.httpStatus,
        retryAfterMs: input.retryAfterMs,
        crawlDelayMs: input.crawlDelayMs,
        nowMs,
        random: this.random,
        ladderMs: this.ladderMs,
        minWaitMs: this.minWaitMs,
      });
      if (candidate.kind === 'long_cooldown') {
        this.entries.delete(domain);
        return candidate;
      }
      const mergedNext =
        candidate.kind === 'defer'
          ? Math.max(activeExisting.nextRetryAtMs, candidate.nextRetryAtMs)
          : activeExisting.nextRetryAtMs;
      activeExisting.nextRetryAtMs = mergedNext;
      activeExisting.retentionExpiresAtMs = Math.max(
        activeExisting.retentionExpiresAtMs,
        mergedNext + this.attemptRetentionExtraMs,
      );
      return {
        kind: 'defer',
        domain,
        attempt: activeExisting.attempt,
        waitMs: Math.max(0, mergedNext - nowMs),
        nextRetryAtMs: mergedNext,
        httpStatus: input.httpStatus,
        ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
        source: 'existing_fence',
      };
    }

    const decision = computeCrawlRateLimitBackoff({
      domain,
      previousAttempt: activeExisting?.attempt ?? 0,
      httpStatus: input.httpStatus,
      retryAfterMs: input.retryAfterMs,
      crawlDelayMs: input.crawlDelayMs,
      nowMs,
      random: this.random,
      ladderMs: this.ladderMs,
      minWaitMs: this.minWaitMs,
    });
    if (decision.kind === 'defer') {
      this.entries.set(domain, {
        nextRetryAtMs: decision.nextRetryAtMs,
        attempt: decision.attempt,
        httpStatus: input.httpStatus,
        retentionExpiresAtMs: decision.nextRetryAtMs + this.attemptRetentionExtraMs,
      });
    } else {
      // 终态（长冷却或 4 次耗尽）：交由 web_origins 冷却接管，清理短限流键
      this.entries.delete(domain);
    }
    return decision;
  }

  async clearOnSuccess(domainOrUrl: string): Promise<void> {
    const domain = normalizeCrawlRateLimitDomain(domainOrUrl);
    if (!domain) return;
    this.entries.delete(domain);
  }
}
