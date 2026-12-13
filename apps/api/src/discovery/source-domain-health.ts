import {
  classifyAntiBotResponse,
  type AntiBotKind,
} from '../adapters/anti-bot-classifier';
import { assessStaticPage } from '../adapters/static-page-evidence';
import { ToolPolicyDenied } from '../tools/tool-policy-denied';
import type { DirectoryPageFetch, DirectoryPageReceipt } from './directory-page-receipts';
import { normalizeDomain } from './identity';

export type HardDomainBlockReason =
  | 'http_401'
  | 'http_403'
  | 'http_429'
  | 'captcha'
  | 'login_wall';

export type BreakerDomainBlockReason = HardDomainBlockReason | 'waf';

export type SourceDomainBlockSignal =
  | 'none'
  | BreakerDomainBlockReason
  | 'rate_limit'
  | 'robots'
  | 'error_page'
  | 'policy_denied';

export type SourceDomainBlockCounts = {
  readonly http401: number;
  readonly http403: number;
  readonly http429: number;
  readonly captcha: number;
  readonly loginWall: number;
  readonly waf: number;
  readonly robots: number;
};

/**
 * Per-domain technical & yield telemetry summary (strictly zero PII:
 * normalized domain name + finite non-negative integer counts only).
 */
export type SourceDomainHealthLedgerEntry = {
  readonly domain: string;
  readonly attempts: number;
  readonly successes: number;
  readonly blocked: number;
  readonly blocks: SourceDomainBlockCounts;
  readonly errorPages: number;
  readonly policyDenied: number;
  readonly companies: number;
  readonly contacts: number;
  /** Present when Scheme B degraded one or more pages on this domain back to the legacy path. */
  readonly degradedPages?: number;
  readonly degradedPageRate?: number;
};

export interface SourceDomainAttemptOutcome {
  readonly succeeded: boolean;
  readonly denied: boolean;
  readonly blockSignal: SourceDomainBlockSignal;
  readonly antiBotKind?: AntiBotKind;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly nextRetryAtMs?: number;
}

interface MutableDomainBucket {
  attempts: number;
  successes: number;
  blocked: number;
  http401: number;
  http403: number;
  http429: number;
  captcha: number;
  loginWall: number;
  waf: number;
  robots: number;
  errorPages: number;
  policyDenied: number;
  companies: number;
  contacts: number;
  degradedPages: number;
}

function emptyBucket(): MutableDomainBucket {
  return {
    attempts: 0,
    successes: 0,
    blocked: 0,
    http401: 0,
    http403: 0,
    http429: 0,
    captcha: 0,
    loginWall: 0,
    waf: 0,
    robots: 0,
    errorPages: 0,
    policyDenied: 0,
    companies: 0,
    contacts: 0,
    degradedPages: 0,
  };
}

function roundRate4(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.round(Math.min(1, numerator / denominator) * 10_000) / 10_000;
}

function toEntry(domain: string, bucket: MutableDomainBucket): SourceDomainHealthLedgerEntry {
  return {
    domain,
    attempts: bucket.attempts,
    successes: bucket.successes,
    blocked: bucket.blocked,
    blocks: {
      http401: bucket.http401,
      http403: bucket.http403,
      http429: bucket.http429,
      captcha: bucket.captcha,
      loginWall: bucket.loginWall,
      waf: bucket.waf,
      robots: bucket.robots,
    },
    errorPages: bucket.errorPages,
    policyDenied: bucket.policyDenied,
    companies: bucket.companies,
    contacts: bucket.contacts,
    ...(bucket.degradedPages > 0
      ? {
          degradedPages: bucket.degradedPages,
          degradedPageRate: roundRate4(bucket.degradedPages, Math.max(bucket.attempts, bucket.degradedPages)),
        }
      : {}),
  };
}

function normalizeHealthDomain(urlOrDomain: string | null | undefined): string | null {
  if (!urlOrDomain) return null;
  const domain = normalizeDomain(urlOrDomain);
  return domain && /^[a-z0-9.-]+$/u.test(domain) ? domain : null;
}

function nonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/**
 * Whether a denied block signal trips the same-query / same-company per-domain
 * circuit breaker (hard technical block: 401/403/429/captcha/login_wall/waf).
 * `robots` is path-scoped and enforced by robots.txt checks per URL.
 */
export function isBreakerDomainBlockSignal(
  signal: SourceDomainBlockSignal | undefined,
): signal is BreakerDomainBlockReason {
  return (
    signal === 'http_401' ||
    signal === 'http_403' ||
    signal === 'http_429' ||
    signal === 'captcha' ||
    signal === 'login_wall' ||
    signal === 'waf'
  );
}

export function outcomeFromBlockSignal(signal: SourceDomainBlockSignal): SourceDomainAttemptOutcome {
  return {
    succeeded: false,
    denied: isBreakerDomainBlockSignal(signal) || signal === 'robots',
    blockSignal: signal,
  };
}

/**
 * Map a `DirectoryPageFetch` observation into an attempt outcome for health
 * counting and per-domain circuit breaking.
 *
 * Important (PR #1329 B1): an observe-only `blockSignal` attached to a
 * succeeded static page (`status === 'page'`) is NEVER treated as a denial and
 * never trips the per-domain circuit breaker.
 */
export function classifyFetchHealthOutcome(
  fetch: Pick<DirectoryPageFetch, 'status' | 'reason' | 'httpStatus' | 'blockSignal'>,
): SourceDomainAttemptOutcome {
  if (fetch.reason === 'domain_blocked' || fetch.reason === 'not_dispatched') {
    return { succeeded: false, denied: false, blockSignal: 'none' };
  }
  if (fetch.status === 'error' && fetch.reason === 'rate_limit') {
    if (typeof fetch.httpStatus === 'number') {
      return {
        succeeded: false,
        denied: false,
        blockSignal: 'rate_limit',
        httpStatus: fetch.httpStatus,
      };
    }
    return { succeeded: false, denied: false, blockSignal: 'policy_denied' };
  }
  if (fetch.httpStatus === 401) {
    return { succeeded: false, denied: true, blockSignal: 'http_401' };
  }
  if (fetch.httpStatus === 403) {
    return { succeeded: false, denied: true, blockSignal: 'http_403' };
  }
  if (fetch.httpStatus === 429) {
    return { succeeded: false, denied: true, blockSignal: 'http_429' };
  }
  if (fetch.status === 'denied') {
    if (fetch.reason === 'robots') {
      return { succeeded: false, denied: true, blockSignal: 'robots' };
    }
    if (fetch.reason === 'error_page') {
      return { succeeded: false, denied: false, blockSignal: 'error_page' };
    }
    if (
      fetch.reason === 'policy' ||
      fetch.reason === 'egress_blocked' ||
      fetch.reason === 'redirect_scope' ||
      fetch.reason === 'invalid_url' ||
      fetch.reason === 'artifact_subject_hold'
    ) {
      return { succeeded: false, denied: false, blockSignal: 'policy_denied' };
    }
    if (fetch.blockSignal === 'captcha' || fetch.blockSignal === 'login_wall' || fetch.blockSignal === 'waf') {
      return { succeeded: false, denied: true, blockSignal: fetch.blockSignal };
    }
    if (fetch.reason === 'waf') {
      return { succeeded: false, denied: true, blockSignal: 'waf' };
    }
    return { succeeded: false, denied: false, blockSignal: 'none' };
  }
  if (fetch.status === 'error' && fetch.reason === 'upstream_5xx') {
    return { succeeded: false, denied: false, blockSignal: 'error_page' };
  }
  if (fetch.status === 'error' && fetch.reason === 'rate_limit') {
    return { succeeded: false, denied: false, blockSignal: 'policy_denied' };
  }
  if (
    fetch.status === 'empty' &&
    (fetch.blockSignal === 'captcha' || fetch.blockSignal === 'login_wall' || fetch.blockSignal === 'waf')
  ) {
    return { succeeded: false, denied: true, blockSignal: fetch.blockSignal };
  }
  if (fetch.status === 'page') {
    return { succeeded: true, denied: false, blockSignal: 'none' };
  }
  return { succeeded: false, denied: false, blockSignal: 'none' };
}

/**
 * Classify an `http.get` response (status + headers + blocked + optional HTML) for
 * website health counting and same-company homepage/subpage stopping.
 */
export function classifyHttpGetHealthOutcome(input: {
  readonly status?: number;
  readonly ok?: boolean;
  readonly blocked?: string;
  readonly html?: string;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly url: string;
}): SourceDomainAttemptOutcome {
  if (input.blocked === 'robots_disallowed') {
    return { succeeded: false, denied: true, blockSignal: 'robots' };
  }
  if (input.blocked === 'waf_captcha') {
    return {
      succeeded: false,
      denied: true,
      blockSignal: 'captcha',
      antiBotKind: 'CAPTCHA_OR_LOGIN_WALL',
      ...(typeof input.status === 'number' ? { httpStatus: input.status } : {}),
    };
  }
  if (input.blocked === 'waf_login_wall') {
    return {
      succeeded: false,
      denied: true,
      blockSignal: 'login_wall',
      antiBotKind: 'CAPTCHA_OR_LOGIN_WALL',
      ...(typeof input.status === 'number' ? { httpStatus: input.status } : {}),
    };
  }
  if (input.blocked === 'waf_js_challenge') {
    return {
      succeeded: false,
      denied: true,
      blockSignal: 'waf',
      antiBotKind: 'JS_CHALLENGE',
      ...(typeof input.status === 'number' ? { httpStatus: input.status } : {}),
    };
  }
  if (input.blocked) {
    return { succeeded: false, denied: false, blockSignal: 'policy_denied' };
  }
  if (typeof input.status === 'number') {
    const antiBot = classifyAntiBotResponse({
      status: input.status,
      headers: input.headers,
      body: input.html,
      url: input.url,
    });
    if (antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL') {
      if (input.status === 401) {
        return {
          succeeded: false,
          denied: true,
          blockSignal: 'http_401',
          antiBotKind: antiBot.kind,
          httpStatus: input.status,
        };
      }
      return {
        succeeded: false,
        denied: true,
        blockSignal: antiBot.blockSignal ?? 'captcha',
        antiBotKind: antiBot.kind,
        httpStatus: input.status,
      };
    }
    if (antiBot.kind === 'JS_CHALLENGE') {
      return {
        succeeded: false,
        denied: true,
        blockSignal: 'waf',
        antiBotKind: antiBot.kind,
        httpStatus: input.status,
      };
    }
    if (antiBot.kind === 'STATIC_403') {
      return {
        succeeded: false,
        denied: true,
        blockSignal: 'http_403',
        antiBotKind: antiBot.kind,
        httpStatus: input.status,
      };
    }
    if (antiBot.kind === 'TRUE_RATE_LIMIT') {
      return {
        succeeded: false,
        denied: false,
        blockSignal: 'rate_limit',
        antiBotKind: antiBot.kind,
        httpStatus: input.status,
        ...(antiBot.retryAfterMs !== undefined ? { retryAfterMs: antiBot.retryAfterMs } : {}),
      };
    }
    if (input.status >= 500 && input.status <= 599) {
      return {
        succeeded: false,
        denied: false,
        blockSignal: 'error_page',
        antiBotKind: antiBot.kind,
        httpStatus: input.status,
      };
    }
  }
  if (input.ok && input.html) {
    const assessed = assessStaticPage(input.html, input.url);
    if (assessed.decision === 'denied') {
      if (assessed.blockSignal) {
        return {
          succeeded: false,
          denied: true,
          blockSignal: assessed.blockSignal,
        };
      }
      return {
        succeeded: false,
        denied: false,
        blockSignal: 'error_page',
      };
    }
    return { succeeded: true, denied: false, blockSignal: 'none' };
  }
  return { succeeded: Boolean(input.ok), denied: false, blockSignal: 'none' };
}

/**
 * Classify a rendered HTML response (`crawl4ai.render`) for website health
 * counting and per-domain stopping.
 */
export function classifyRenderedHtmlHealthOutcome(input: {
  readonly html?: string;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly robotsBlocked?: boolean;
  readonly url: string;
}): SourceDomainAttemptOutcome {
  if (input.robotsBlocked) {
    return { succeeded: false, denied: true, blockSignal: 'robots' };
  }
  if (!input.html || !input.html.trim()) {
    return { succeeded: false, denied: false, blockSignal: 'none' };
  }
  const antiBot = classifyAntiBotResponse({
    status: input.status ?? 200,
    headers: input.headers,
    body: input.html,
    url: input.url,
  });
  if (
    antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL' ||
    antiBot.kind === 'JS_CHALLENGE' ||
    antiBot.kind === 'STATIC_403'
  ) {
    return {
      succeeded: false,
      denied: true,
      blockSignal: antiBot.blockSignal ?? (antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL' ? 'captcha' : 'waf'),
      antiBotKind: antiBot.kind,
    };
  }
  const assessed = assessStaticPage(input.html, input.url);
  if (assessed.decision === 'denied') {
    if (assessed.blockSignal) {
      return {
        succeeded: false,
        denied: true,
        blockSignal: assessed.blockSignal,
      };
    }
    return {
      succeeded: false,
      denied: false,
      blockSignal: 'error_page',
    };
  }
  return { succeeded: true, denied: false, blockSignal: 'none' };
}

/**
 * Extract a block signal (401/403/429/captcha/login_wall/waf/robots/policy_denied) from a
 * provider/tool error (e.g., Algolia `algolia 403: ...` or `ToolPolicyDenied`).
 */
export function resolveBlockSignalFromError(error: unknown): SourceDomainBlockSignal {
  if (error instanceof ToolPolicyDenied) return 'policy_denied';
  if (error && typeof error === 'object') {
    const errName = (error as { name?: unknown }).name;
    if (errName === 'CrawlRateLimitDeferredError') {
      return 'rate_limit';
    }
    if (
      errName === 'ToolPolicyDenied' ||
      errName === 'EgressBlockedError' ||
      errName === 'ExternalHttpActionDeniedError' ||
      errName === 'RateLimitAcquireTimeoutError'
    ) {
      return 'policy_denied';
    }
    const maybeStatus = (error as { status?: unknown; statusCode?: unknown }).status ??
      (error as { status?: unknown; statusCode?: unknown }).statusCode;
    if (maybeStatus === 401) return 'http_401';
    if (maybeStatus === 403) return 'http_403';
    if (maybeStatus === 429) return 'http_429';
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/\bWIKIDATA_RATE_LIMITED(?:_COOLDOWN)?\b/u.test(message)) return 'http_429';
  const httpMatch =
    /(?:algolia|http|status|public_page|inpi-rne|gleif(?:\s+parent)?|wikidata(?:\s+(?:search|getentities|sparql))?|companies[_ -]house|vies|ted|openfda)[_\s:-]+(401|403|429)\b/iu.exec(
      message,
    );
  if (httpMatch) {
    if (httpMatch[1] === '401') return 'http_401';
    if (httpMatch[1] === '403') return 'http_403';
    if (httpMatch[1] === '429') return 'http_429';
  }
  if (/\bcaptcha\b/iu.test(message)) return 'captcha';
  if (/\blogin[_\s-]?wall\b|\blogin[_\s-]?required\b/iu.test(message)) return 'login_wall';
  if (/\brobots[_\s-]?disallowed\b/iu.test(message)) return 'robots';
  if (/\btool[_\s-]?policy[_\s-]?denied\b|\bsource_policy_/iu.test(message)) return 'policy_denied';
  return 'none';
}

/**
 * Process-local, query-scoped domain health tracker & same-query per-domain
 * technical circuit breaker.
 *
 * Strictly zero PII: keys are normalized domains and values are integer counts
 * plus closed ASCII block signal enums.
 */
export class SourceDomainHealthTracker {
  private readonly buckets = new Map<string, MutableDomainBucket>();
  private readonly blockedDomains = new Map<string, BreakerDomainBlockReason>();
  private readonly rateLimitedDomains = new Map<
    string,
    { nextRetryAtMs: number; httpStatus?: number; attempt?: number }
  >();

  private bucketFor(domain: string): MutableDomainBucket {
    let bucket = this.buckets.get(domain);
    if (!bucket) {
      bucket = emptyBucket();
      this.buckets.set(domain, bucket);
    }
    return bucket;
  }

  /** Record a time-bounded rate-limit pause without permanently tripping the hard breaker. */
  recordRateLimit(
    urlOrDomain: string | null | undefined,
    nextRetryAtMs: number,
    httpStatus?: number,
    attempt?: number,
  ): void {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain || !Number.isFinite(nextRetryAtMs)) return;
    const prev = this.rateLimitedDomains.get(domain);
    const mergedUntil = prev ? Math.max(prev.nextRetryAtMs, nextRetryAtMs) : nextRetryAtMs;
    this.rateLimitedDomains.set(domain, {
      nextRetryAtMs: mergedUntil,
      ...(httpStatus !== undefined ? { httpStatus } : prev?.httpStatus !== undefined ? { httpStatus: prev.httpStatus } : {}),
      ...(attempt !== undefined ? { attempt } : prev?.attempt !== undefined ? { attempt: prev.attempt } : {}),
    });
  }

  clearRateLimit(urlOrDomain: string | null | undefined): void {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return;
    this.rateLimitedDomains.delete(domain);
  }

  activeRateLimitUntil(
    urlOrDomain: string | null | undefined,
    nowMs = Date.now(),
  ): number | undefined {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return undefined;
    const entry = this.rateLimitedDomains.get(domain);
    if (!entry) return undefined;
    if (entry.nextRetryAtMs <= nowMs) {
      this.rateLimitedDomains.delete(domain);
      return undefined;
    }
    return entry.nextRetryAtMs;
  }

  /** Whether a domain has tripped a permanent hard technical block in this scope. */
  isDomainPermanentlyBlocked(urlOrDomain: string | null | undefined): boolean {
    const domain = normalizeHealthDomain(urlOrDomain);
    return domain !== null && this.blockedDomains.has(domain);
  }

  /** Whether a domain has tripped a hard technical block OR is currently inside a rate-limit backoff window. */
  isDomainBlocked(urlOrDomain: string | null | undefined, nowMs = Date.now()): boolean {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (domain === null) return false;
    return this.blockedDomains.has(domain) || this.activeRateLimitUntil(domain, nowMs) !== undefined;
  }

  /** The first permanent hard block signal for this domain (excludes temporary rate-limit pauses). */
  permanentDomainBlockReason(
    urlOrDomain: string | null | undefined,
  ): BreakerDomainBlockReason | undefined {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return undefined;
    return this.blockedDomains.get(domain);
  }

  /** The first hard block signal (or active temporary rate limit) for this domain. */
  domainBlockReason(
    urlOrDomain: string | null | undefined,
    nowMs = Date.now(),
  ): BreakerDomainBlockReason | undefined {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return undefined;
    const hard = this.blockedDomains.get(domain);
    if (hard) return hard;
    return this.activeRateLimitUntil(domain, nowMs) !== undefined ? 'http_429' : undefined;
  }

  /** Record one physical attempt against a domain and update counts + circuit breaker. */
  recordAttempt(
    urlOrDomain: string | null | undefined,
    outcome: SourceDomainAttemptOutcome,
    yields?: { readonly companies?: number; readonly contacts?: number },
  ): void {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return;
    const bucket = this.bucketFor(domain);
    bucket.attempts += 1;
    if (outcome.succeeded) {
      bucket.successes += 1;
      this.rateLimitedDomains.delete(domain);
    }
    const signal = outcome.blockSignal;
    if (signal === 'rate_limit') {
      bucket.blocked += 1;
      if (outcome.httpStatus === 429) {
        bucket.http429 += 1;
      }
      const pauseUntil =
        outcome.nextRetryAtMs ??
        Date.now() + Math.max(60_000, outcome.retryAfterMs ?? 60_000);
      this.recordRateLimit(domain, pauseUntil, outcome.httpStatus);
    } else if (signal === 'error_page') {
      bucket.errorPages += 1;
    } else if (signal === 'policy_denied') {
      bucket.policyDenied += 1;
    } else if (outcome.denied && signal !== 'none') {
      bucket.blocked += 1;
      switch (signal) {
        case 'http_401':
          bucket.http401 += 1;
          break;
        case 'http_403':
          bucket.http403 += 1;
          break;
        case 'http_429':
          bucket.http429 += 1;
          break;
        case 'captcha':
          bucket.captcha += 1;
          break;
        case 'login_wall':
          bucket.loginWall += 1;
          break;
        case 'waf':
          bucket.waf += 1;
          break;
        case 'robots':
          bucket.robots += 1;
          break;
      }
      if (isBreakerDomainBlockSignal(signal) && !this.blockedDomains.has(domain)) {
        this.blockedDomains.set(domain, signal);
      }
    }
    if (yields) {
      bucket.companies += nonNegativeInt(yields.companies);
      bucket.contacts += nonNegativeInt(yields.contacts);
    }
  }

  /** Credit produced company and/or contact counts to a domain without adding an attempt. */
  addYield(
    urlOrDomain: string | null | undefined,
    yields: { readonly companies?: number; readonly contacts?: number },
  ): void {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return;
    const companies = nonNegativeInt(yields.companies);
    const contacts = nonNegativeInt(yields.contacts);
    if (companies === 0 && contacts === 0) return;
    const bucket = this.bucketFor(domain);
    bucket.companies += companies;
    bucket.contacts += contacts;
  }

  /** Record one Scheme B page degradation back to the legacy path on this domain. */
  recordDegradedPage(urlOrDomain: string | null | undefined): void {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return;
    const bucket = this.bucketFor(domain);
    bucket.degradedPages += 1;
  }

  hasData(): boolean {
    return this.buckets.size > 0;
  }

  entryFor(urlOrDomain: string | null | undefined): SourceDomainHealthLedgerEntry | undefined {
    const domain = normalizeHealthDomain(urlOrDomain);
    if (!domain) return undefined;
    const bucket = this.buckets.get(domain);
    return bucket ? toEntry(domain, bucket) : undefined;
  }

  summarize(): SourceDomainHealthLedgerEntry[] {
    return [...this.buckets.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([domain, bucket]) => toEntry(domain, bucket));
  }
}

/**
 * Pure in-memory aggregation of directory page attempts/receipts into per-domain
 * ledger summaries (attempts, successes, separated 401/403/429/captcha/login_wall
 * block counts, companies, contacts).
 */
export function aggregateDirectoryReceiptHealth(
  attempts: ReadonlyArray<
    Pick<
      DirectoryPageReceipt,
      'url' | 'canonicalUrl' | 'fetch' | 'robots' | 'returnedCount' | 'extractedCount' | 'health' | 'degradedFrom'
    >
  >,
): SourceDomainHealthLedgerEntry[] {
  const tracker = new SourceDomainHealthTracker();
  for (const row of attempts) {
    const url = row.canonicalUrl ?? row.url;
    if (!url) continue;
    // Skip non-dispatched synthetic receipts (e.g. policy pre-filter or post-block skip).
    if (
      row.fetch.reason === 'not_dispatched' ||
      row.fetch.reason === 'policy' ||
      row.fetch.reason === 'domain_blocked'
    ) {
      continue;
    }
    const outcome = classifyFetchHealthOutcome(row.fetch);
    const companies = row.returnedCount > 0 ? row.returnedCount : row.health?.cardCount ?? row.extractedCount;
    const contacts = row.health?.namedContactCount ?? 0;
    tracker.recordAttempt(url, outcome, { companies, contacts });
    if (row.degradedFrom ?? row.health?.degradedFrom) {
      tracker.recordDegradedPage(url);
    }
  }
  return tracker.summarize();
}

/**
 * Format a compact, strictly PII-free structured log line for source health
 * telemetry: only provider, optional stage, normalized domain names, and counts.
 */
export function formatSourceDomainHealthLog(
  provider: string,
  entries: readonly SourceDomainHealthLedgerEntry[],
  stage?: string,
): string {
  return `[source-health] ${JSON.stringify({
    provider,
    ...(stage ? { stage } : {}),
    domains: entries,
  })}`;
}

export function logSourceDomainHealth(
  provider: string,
  entries: readonly SourceDomainHealthLedgerEntry[],
  stage?: string,
): void {
  if (entries.length === 0) return;
  console.log(formatSourceDomainHealthLog(provider, entries, stage));
}
