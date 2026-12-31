/**
 * 退避与重试（章节 §6.3.5，AWS Builders' Library 原则）：
 * 只重试瞬时错误（429/5xx/超时/网络），有尝试上限（3 次）、累计等待上限（60s）、
 * 指数退避 + 抖动；429 优先 Retry-After（秒或 HTTP date）。不叠加多层重试。
 */

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly totalWaitCapMs: number;
  readonly respectRetryAfter: boolean;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  maxAttempts: 3,
  totalWaitCapMs: 60_000,
  respectRetryAfter: true,
});

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function parseRetryAfterMs(value: string | undefined, nowMs: number): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  // RFC 9110 §10.2.3 has no digit limit. Even an overflowing value must defer.
  if (/^\d+$/u.test(trimmed)) return Math.min(Number(trimmed) * 1000, Number.MAX_SAFE_INTEGER);
  // Normalize obsolete HTTP-date forms to IMF-fixdate, then round-trip in UTC.
  // Date.parse alone accepts signed/fractional seconds and even rolls Feb 31 into March.
  let httpDate = trimmed;
  const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/u.exec(trimmed);
  const rfc850 = /^([A-Z][a-z]{5,8}), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/u.exec(trimmed);
  if (asctime) {
    const [, day, month, num, time, year] = asctime;
    httpDate = `${day}, ${num!.replace(' ', '0')} ${month} ${year} ${time} GMT`;
  } else if (rfc850) {
    const [, day, num, month, shortYear, time] = rfc850;
    const latestYear = new Date(nowMs).getUTCFullYear() + 50;
    const year = latestYear - ((latestYear - Number(shortYear)) % 100);
    httpDate = `${day!.slice(0, 3)}, ${num} ${month} ${year} ${time} GMT`;
  } else if (trimmed.length !== 29) return null;
  const date = Date.parse(httpDate);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== httpDate) return null;
  if (rfc850 && new Date(date).toLocaleString('en-US', { weekday: 'long', timeZone: 'UTC' }) !== rfc850[1]) return null;
  return Math.max(0, date - nowMs);
}

export interface BackoffOptions {
  readonly random?: () => number;
  readonly baseMs?: number;
  readonly capMs?: number;
}

export function backoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? 1000;
  const cap = options.capMs ?? 30_000;
  const exponential = Math.min(base * 2 ** Math.max(0, attempt - 1), cap);
  const jitter = Math.floor((options.random ?? Math.random)() * 250);
  return exponential + jitter;
}

export interface RunWithRetriesOptions<T> {
  readonly policy?: RetryPolicy;
  readonly isRetryable: (result: T) => boolean;
  readonly retryAfterOf?: (result: T) => number | null;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
}

/**
 * 对「结果」做有界重试；抛出的异常由调用方先转成结果再进入。
 * 等待预算耗尽后返回最后一次结果（由调用方按失败分类）。
 */
export async function runWithRetries<T>(
  run: (attempt: number) => Promise<T>,
  options: RunWithRetriesOptions<T>,
): Promise<T> {
  const policy = options.policy ?? DEFAULT_RETRY_POLICY;
  let waitedMs = 0;
  let last: T | null = null;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    last = await run(attempt);
    if (!options.isRetryable(last) || attempt === policy.maxAttempts) return last;
    const retryAfter = options.retryAfterOf?.(last) ?? null;
    const serverDelay = retryAfter !== null && Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : null;
    // Opting out of server-directed sleeps may defer a request, never send it early.
    if (!policy.respectRetryAfter && serverDelay !== null && serverDelay > 0) return last;
    const delay = serverDelay ?? backoffDelayMs(attempt, { random: options.random });
    if (waitedMs + delay > policy.totalWaitCapMs) return last;
    waitedMs += delay;
    await options.sleep(delay);
  }
  return last as T;
}
