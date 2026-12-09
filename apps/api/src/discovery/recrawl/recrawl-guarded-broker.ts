import { setTimeout as delay } from 'node:timers/promises';
import {
  CrawlRateLimitDeferredError,
  isCrawlRateLimitDeferredError,
} from '../../execution-limits/crawl-rate-limit-fence';
import {
  b2bDirectorySiteForUrl,
  composeBeforePhysicalWireWithDomainBreaker,
  DomainRequestLock,
  findDomainCircuitBlockedError,
  matchedRobotsExceptionDomain,
  registeredDomainForHost,
  robotsExceptionDomainDelayMs,
} from '../../adapters/robots-allowlist';
import type {
  ExecutionBroker,
  SourcePolicyDenyReason,
  ToolContext,
  ToolResult,
} from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { normalizeDomain } from '../identity';
import {
  classifyFetchHealthOutcome,
  classifyHttpGetHealthOutcome,
  classifyRenderedHtmlHealthOutcome,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
  type SourceDomainBlockSignal,
  type SourceDomainHealthLedgerEntry,
} from '../source-domain-health';
import type { RecrawlCostTracker } from './recrawl-cost-tracker';
import {
  DEFAULT_RECRAWL_DOMAIN_DELAY_MS,
  FREE_RECRAWL_TOOL_ID_SET,
  resolveAllowedPaidToolIds,
} from './recrawl-types';

const FIXED_TOOL_POLICY_DOMAINS: Readonly<Record<string, string>> = Object.freeze({
  'companies_house.search': 'api.company-information.service.gov.uk',
  'inpi_rne.search': 'recherche-entreprises.api.gouv.fr',
  'gleif.fetch': 'api.gleif.org',
  'vies.check': 'ec.europa.eu',
  'wikidata.entity': 'www.wikidata.org',
  'wikidata.sparql': 'query.wikidata.org',
  'ted.search': 'api.ted.europa.eu',
  'openfda.search': 'api.fda.gov',
});

/** Conservative fallback per-call tariff (microUSD) if a paid tool omits `costMicrousd` / `costCents`. */
const PAID_TOOL_FALLBACK_MICROUSD: Readonly<Record<string, number>> = Object.freeze({
  'serper.search': 10_000,
  'social.search_serper': 10_000,
  'exa.search': 10_000,
  'social.search_exa_people': 10_000,
  'brave.search': 10_000,
  'google_places.search': 32_000,
  'google_places.discover': 32_000,
  'opencorporates.search': 20_000,
  'contact_email.find.hunter': 30_000,
  'contact_email.find.prospeo': 30_000,
  'contact_email.verify.millionverifier': 5_000,
  'contact_email.verify.emailable': 10_000,
  'contact_email.verify.zerobounce': 10_000,
  'contact_email.verify.truelist': 5_000,
});

const SOCIAL_ARCHIVE_DOMAINS: ReadonlySet<string> = new Set([
  'linkedin.com',
  'xing.com',
  'archive.org',
  'web.archive.org',
]);

export interface RecrawlCompanyBrokerStats {
  readonly successes: number;
  readonly failures: number;
  readonly infraFailures: number;
  readonly lastErrorCode: string | null;
}

export interface RecrawlGuardedBrokerOptions {
  readonly allowPaidSources: boolean;
  /** Explicit `--sources` list; paid tools are ONLY unlocked for paid sources named here. */
  readonly allowedSources?: readonly string[];
  readonly costTracker?: RecrawlCostTracker;
  readonly domainHealth?: SourceDomainHealthTracker;
  readonly domainLock?: DomainRequestLock;
  readonly defaultDomainDelayMs?: number;
  readonly b2bDomainDelayMs?: number;
  readonly socialDomainDelayMs?: number;
  readonly inpiDomainDelayMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly onInfraUnavailable?: (error: Error, toolId: string) => void;
}

/**
 * Returns true for any tool ID outside the explicit free/self-hosted recrawl tool allowlist
 * (fail-closed: future commercial/paid tools are blocked automatically).
 */
export function isPaidRecrawlToolId(toolId: string): boolean {
  const normalized = toolId.trim().toLowerCase();
  return !FREE_RECRAWL_TOOL_ID_SET.has(normalized);
}

export function isRecrawlInfraUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (
    rec.name === 'RateLimitStoreUnavailableError' ||
    rec.code === 'RATE_LIMIT_STORE_UNAVAILABLE'
  ) {
    return true;
  }
  return rec.cause !== undefined && isRecrawlInfraUnavailableError(rec.cause);
}

function extractTargetUrlOrDomain(toolId: string, input: unknown): string | null {
  // Always honor fixed API policy domains FIRST so company `domain` inputs never hijack API breakers.
  const fixed = FIXED_TOOL_POLICY_DOMAINS[toolId];
  if (fixed) return fixed;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    if (typeof rec.url === 'string' && rec.url.trim()) return rec.url.trim();
    if (typeof rec.seedUrl === 'string' && rec.seedUrl.trim()) return rec.seedUrl.trim();
    if (typeof rec.domain === 'string' && rec.domain.trim()) return rec.domain.trim();
  }
  return null;
}

function isUrlFetchTool(toolId: string): boolean {
  return (
    toolId === 'http.get' ||
    toolId === 'web_origin.resolve' ||
    toolId === 'crawl4ai.fetch' ||
    toolId === 'crawl4ai.render' ||
    toolId === 'social.fetch'
  );
}

function resolveOfficialApiOrBlockSignal(error: unknown): SourceDomainBlockSignal {
  const base = resolveBlockSignalFromError(error);
  if (base !== 'none') return base;
  if (!error || typeof error !== 'object') return 'none';

  const rec = error as { status?: unknown; statusCode?: unknown; message?: unknown; code?: unknown };
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : null;
  if (status === 429) return 'http_429';
  if (status === 401) return 'http_401';
  if (status === 403) return 'http_403';

  const text = `${typeof rec.code === 'string' ? rec.code : ''} ${typeof rec.message === 'string' ? rec.message : ''}`;
  if (/WIKIDATA_RATE_LIMITED/iu.test(text)) return 'http_429';
  const apiMatch =
    /\b(?:inpi[-_]?rne|gleif|wikidata(?:\s+(?:search|getentities|sparql))?|companies[_ -]?house|vies|ted|openfda)\b[^\n]{0,40}?\b(401|403|429)\b/iu.exec(
      text,
    );
  if (apiMatch?.[1] === '429') return 'http_429';
  if (apiMatch?.[1] === '401') return 'http_401';
  if (apiMatch?.[1] === '403') return 'http_403';
  return 'none';
}

function resolvePaidToolChargeMicrousd(toolId: string, res: ToolResult<unknown>): number {
  if (typeof res.costMicrousd === 'string' && /^\d+$/u.test(res.costMicrousd.trim())) {
    const parsed = Number(res.costMicrousd.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (typeof res.costCents === 'number' && Number.isFinite(res.costCents) && res.costCents > 0) {
    return Math.ceil(res.costCents * 10_000);
  }
  const normalized = toolId.trim().toLowerCase();
  return PAID_TOOL_FALLBACK_MICROUSD[normalized] ?? 10_000;
}

function extractCompanyTrackingKey(ctx: ToolContext): string | null {
  if (ctx.artifactSubject?.subjectType === 'company' && ctx.artifactSubject.subjectId) {
    return ctx.artifactSubject.subjectId;
  }
  if (ctx.correlationId) {
    const recrawlMatch = /^recrawl:[^:]+:([^:]+)/u.exec(ctx.correlationId);
    if (recrawlMatch?.[1]) return recrawlMatch[1];
    return ctx.correlationId;
  }
  return null;
}

/**
 * Guarded `ExecutionBroker` wrapper used by `CompanyRecrawlService`:
 * 1. Enforces an explicit free-tool allowlist (`FREE_RECRAWL_TOOL_ID_SET`); paid tools are
 *    ONLY unlocked when `allowPaidSources=true` AND their owning source is explicitly listed
 *    in `allowedSources` (fail-closed for future commercial tools too);
 * 2. Meters every paid external tool call into `RecrawlCostTracker` (`--max-cost-usd` &
 *    `--max-paid-cost-usd`);
 * 3. Enforces per-domain serial locking + polite minimum delays (5s B2B Europages/WLW/CPHI,
 *    3s social/archive, 1s INPI RNE, 2s default company website);
 * 4. Integrates #1337/#1339 `SourceDomainHealthTracker` circuit breaking across both web
 *    fetches AND official APIs (INPI/GLEIF/Wikidata/CH/VIES/TED/openFDA 401/403/429);
 * 5. Detects `RateLimitStoreUnavailableError` immediately so batches halt instead of marking
 *    companies completed;
 * 6. Enforces `respectRobots: true` on `http.get`.
 */
export class RecrawlGuardedBroker implements ExecutionBroker {
  readonly domainHealth: SourceDomainHealthTracker;
  private readonly domainLock: DomainRequestLock;
  private readonly allowedPaidToolIds: ReadonlySet<string>;
  private readonly lastDispatchAtByDomain = new Map<string, number>();
  private readonly blockedPaidToolCalls = new Map<string, number>();
  private readonly toolCallCounts = new Map<string, number>();
  private readonly companyStats = new Map<
    string,
    { successes: number; failures: number; infraFailures: number; lastErrorCode: string | null }
  >();
  private infraUnavailableError: Error | null = null;
  private readonly defaultDomainDelayMs: number;
  private readonly b2bDomainDelayMs: number;
  private readonly socialDomainDelayMs: number;
  private readonly inpiDomainDelayMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly inner: ExecutionBroker,
    private readonly opts: RecrawlGuardedBrokerOptions,
  ) {
    this.domainHealth = opts.domainHealth ?? new SourceDomainHealthTracker();
    this.domainLock = opts.domainLock ?? new DomainRequestLock();
    this.allowedPaidToolIds = resolveAllowedPaidToolIds(
      opts.allowedSources ?? [],
      opts.allowPaidSources,
    );
    this.env = opts.env ?? process.env;
    this.defaultDomainDelayMs = Math.max(
      0,
      Math.trunc(opts.defaultDomainDelayMs ?? DEFAULT_RECRAWL_DOMAIN_DELAY_MS),
    );
    this.b2bDomainDelayMs = Math.max(
      0,
      Math.trunc(opts.b2bDomainDelayMs ?? robotsExceptionDomainDelayMs(this.env)),
    );
    this.socialDomainDelayMs = Math.max(0, Math.trunc(opts.socialDomainDelayMs ?? 3_000));
    this.inpiDomainDelayMs = Math.max(0, Math.trunc(opts.inpiDomainDelayMs ?? 1_000));
  }

  isToolAllowed(toolId: string): boolean {
    const normalized = toolId.trim().toLowerCase();
    if (FREE_RECRAWL_TOOL_ID_SET.has(normalized)) return true;
    return this.opts.allowPaidSources && this.allowedPaidToolIds.has(normalized);
  }

  getInfraUnavailableError(): Error | null {
    return this.infraUnavailableError;
  }

  getCompanyCallStats(companyId: string): RecrawlCompanyBrokerStats {
    const stats = this.companyStats.get(companyId);
    if (!stats) {
      return { successes: 0, failures: 0, infraFailures: 0, lastErrorCode: null };
    }
    return { ...stats };
  }

  delayMsForTarget(toolId: string, targetUrlOrDomain: string | null): number {
    if (!targetUrlOrDomain) return 0;
    if (toolId === 'inpi_rne.search') return this.inpiDomainDelayMs;
    if (
      b2bDirectorySiteForUrl(targetUrlOrDomain) !== null ||
      matchedRobotsExceptionDomain(targetUrlOrDomain, this.env) !== null
    ) {
      return this.b2bDomainDelayMs;
    }
    const reg = registeredDomainForHost(targetUrlOrDomain);
    if (reg && SOCIAL_ARCHIVE_DOMAINS.has(reg)) {
      return this.socialDomainDelayMs;
    }
    if (isUrlFetchTool(toolId)) {
      return this.defaultDomainDelayMs;
    }
    return 0;
  }

  async checkSourcePolicy(
    toolId: string,
    domain: string,
    purpose?: string | string[],
  ): Promise<{ allowed: boolean; reason?: SourcePolicyDenyReason }> {
    if (!this.isToolAllowed(toolId)) {
      return { allowed: false, reason: 'purpose_not_allowed' };
    }
    const effectiveDomain = FIXED_TOOL_POLICY_DOMAINS[toolId] ?? domain;
    if (effectiveDomain && this.domainHealth.isDomainBlocked(effectiveDomain)) {
      return { allowed: false, reason: 'suspended' };
    }
    return this.inner.checkSourcePolicy(toolId, domain, purpose);
  }

  private recordCompanyCall(
    companyKey: string | null,
    outcome: 'success' | 'failure' | 'infra',
    errorCode?: string,
  ): void {
    if (!companyKey) return;
    const entry = this.companyStats.get(companyKey) ?? {
      successes: 0,
      failures: 0,
      infraFailures: 0,
      lastErrorCode: null,
    };
    if (outcome === 'success') {
      entry.successes += 1;
    } else if (outcome === 'infra') {
      entry.failures += 1;
      entry.infraFailures += 1;
      entry.lastErrorCode = errorCode ?? 'RATE_LIMIT_STORE_UNAVAILABLE';
    } else {
      entry.failures += 1;
      entry.lastErrorCode = errorCode ?? 'tool_invoke_failed';
    }
    this.companyStats.set(companyKey, entry);
  }

  async invoke<I, O>(toolId: string, input: I, ctx: ToolContext): Promise<ToolResult<O>> {
    const normalizedToolId = toolId.trim().toLowerCase();
    if (!this.isToolAllowed(normalizedToolId)) {
      this.blockedPaidToolCalls.set(toolId, (this.blockedPaidToolCalls.get(toolId) ?? 0) + 1);
      throw new ToolPolicyDenied(toolId, 'recrawl_paid_tool_blocked');
    }

    const isPaidTool = !FREE_RECRAWL_TOOL_ID_SET.has(normalizedToolId);
    if (isPaidTool) {
      this.opts.costTracker?.assertPaidToolWithinCap();
    }

    const target = extractTargetUrlOrDomain(toolId, input);
    const domainKey = target ? normalizeDomain(target) : null;
    const companyKey = extractCompanyTrackingKey(ctx);

    if (target && this.domainHealth.isDomainBlocked(target)) {
      if (!this.domainHealth.isDomainPermanentlyBlocked(target)) {
        const retryAt = this.domainHealth.activeRateLimitUntil(target);
        if (retryAt !== undefined) {
          throw new CrawlRateLimitDeferredError({
            domain: domainKey ?? target,
            nextRetryAtMs: retryAt,
            attempt: 1,
            httpStatus: 429,
          });
        }
      }
      const reason = `recrawl_domain_circuit_open:${this.domainHealth.domainBlockReason(target) ?? 'blocked'}`;
      this.recordCompanyCall(companyKey, 'failure', reason);
      throw new ToolPolicyDenied(toolId, reason);
    }

    const executeInvoke = async (): Promise<ToolResult<O>> => {
      if (target && this.domainHealth.isDomainBlocked(target)) {
        if (!this.domainHealth.isDomainPermanentlyBlocked(target)) {
          const retryAt = this.domainHealth.activeRateLimitUntil(target);
          if (retryAt !== undefined) {
            throw new CrawlRateLimitDeferredError({
              domain: domainKey ?? target,
              nextRetryAtMs: retryAt,
              attempt: 1,
              httpStatus: 429,
            });
          }
        }
        const reason = `recrawl_domain_circuit_open:${this.domainHealth.domainBlockReason(target) ?? 'blocked'}`;
        this.recordCompanyCall(companyKey, 'failure', reason);
        throw new ToolPolicyDenied(toolId, reason);
      }

      const requiredDelayMs = this.delayMsForTarget(toolId, target);
      if (domainKey && requiredDelayMs > 0) {
        const prevAt = this.lastDispatchAtByDomain.get(domainKey) ?? 0;
        const waitMs = prevAt + requiredDelayMs - Date.now();
        if (waitMs > 0) {
          await delay(waitMs, undefined, { signal: ctx.signal });
        }
        this.lastDispatchAtByDomain.set(domainKey, Date.now());
      }

      this.toolCallCounts.set(toolId, (this.toolCallCounts.get(toolId) ?? 0) + 1);

      const safeInput =
        toolId === 'http.get' && input && typeof input === 'object' && !Array.isArray(input)
          ? ({ ...(input as Record<string, unknown>), respectRobots: true } as I)
          : input;

      let observedFetch: import('../directory-page-receipts').DirectoryPageFetch | undefined;
      const wrappedCtx: ToolContext = {
        ...ctx,
        ...(target
          ? {
              beforePhysicalWire: composeBeforePhysicalWireWithDomainBreaker(
                this.domainHealth,
                target,
                ctx.beforePhysicalWire,
              ),
            }
          : {}),
        onPageFetchHealth: (fetchObs) => {
          observedFetch = fetchObs;
          ctx.onPageFetchHealth?.(fetchObs);
        },
      };

      try {
        const res = await this.inner.invoke<I, O>(toolId, safeInput, wrappedCtx);
        if (isPaidTool && this.opts.costTracker && !res.degraded) {
          const microusd = resolvePaidToolChargeMicrousd(normalizedToolId, res);
          this.opts.costTracker.recordExternalMicrousd(microusd);
        }
        if (target) {
          this.recordSuccessOrSoftBlock(toolId, target, res.data, observedFetch);
        }
        this.recordCompanyCall(companyKey, 'success');
        return res;
      } catch (error) {
        if (isCrawlRateLimitDeferredError(error)) {
          // 第一档 ①：真限流仅按退避截止时刻限期暂停该域，绝不永久拉黑整批任务。
          this.domainHealth.recordRateLimit(
            target ?? error.domain,
            error.nextRetryAtMs,
            error.httpStatus,
            error.attempt,
          );
          throw error;
        }
        if (isRecrawlInfraUnavailableError(error)) {
          const errObj = error instanceof Error ? error : new Error(String(error));
          this.infraUnavailableError = this.infraUnavailableError ?? errObj;
          this.recordCompanyCall(companyKey, 'infra', 'RATE_LIMIT_STORE_UNAVAILABLE');
          this.opts.onInfraUnavailable?.(errObj, toolId);
          throw error;
        }
        if (target) {
          if (findDomainCircuitBlockedError(error)) {
            const reason = `recrawl_domain_circuit_open:${this.domainHealth.domainBlockReason(target) ?? 'blocked'}`;
            this.recordCompanyCall(companyKey, 'failure', reason);
            throw new ToolPolicyDenied(toolId, reason);
          }
          if (observedFetch && observedFetch.reason !== 'domain_blocked') {
            this.domainHealth.recordAttempt(target, classifyFetchHealthOutcome(observedFetch));
          } else {
            const signal = resolveOfficialApiOrBlockSignal(error);
            if (signal !== 'none') {
              this.domainHealth.recordAttempt(target, outcomeFromBlockSignal(signal));
            }
          }
        }
        this.recordCompanyCall(
          companyKey,
          'failure',
          error instanceof ToolPolicyDenied
            ? error.reason
            : error instanceof Error
              ? error.name
              : 'tool_invoke_failed',
        );
        throw error;
      }
    };

    if (domainKey && (isUrlFetchTool(toolId) || toolId in FIXED_TOOL_POLICY_DOMAINS)) {
      return this.domainLock.runExclusive(domainKey, executeInvoke, ctx.signal);
    }
    return executeInvoke();
  }

  private recordSuccessOrSoftBlock(
    toolId: string,
    target: string,
    data: unknown,
    observedFetch?: import('../directory-page-receipts').DirectoryPageFetch,
  ): void {
    if (observedFetch) {
      if (observedFetch.reason !== 'domain_blocked') {
        this.domainHealth.recordAttempt(target, classifyFetchHealthOutcome(observedFetch));
      }
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const rec = data as Record<string, unknown>;
    if (toolId === 'http.get') {
      const outcome = classifyHttpGetHealthOutcome({
        status: typeof rec.status === 'number' ? rec.status : undefined,
        ok: typeof rec.ok === 'boolean' ? rec.ok : undefined,
        blocked: typeof rec.blocked === 'string' ? rec.blocked : undefined,
        html: typeof rec.text === 'string' ? rec.text : undefined,
        url: target,
      });
      this.domainHealth.recordAttempt(target, outcome);
      return;
    }
    if (toolId === 'web_origin.resolve') {
      const entry =
        rec.entry && typeof rec.entry === 'object' && !Array.isArray(rec.entry)
          ? (rec.entry as Record<string, unknown>)
          : null;
      const status = typeof entry?.status === 'string' ? entry.status : null;
      const detail = typeof entry?.statusDetail === 'string' ? entry.statusDetail : '';
      if (status === 'LIVE') {
        this.domainHealth.recordAttempt(target, {
          succeeded: true,
          denied: false,
          blockSignal: 'none',
        });
      } else if (status === 'ROBOTS_DISALLOWED') {
        this.domainHealth.recordAttempt(target, outcomeFromBlockSignal('robots'));
      } else if (status === 'HTTP_BLOCKED') {
        const sig: SourceDomainBlockSignal =
          detail === 'http_401'
            ? 'http_401'
            : detail === 'http_429' || detail === 'rate_limit_429_exhausted'
              ? 'http_429'
              : detail === 'waf_captcha' || detail === 'robots_captcha'
                ? 'captcha'
                : detail === 'waf_login_wall'
                  ? 'login_wall'
                  : detail.startsWith('waf_') ||
                      detail.startsWith('js_challenge') ||
                      detail === 'robots_js_challenge'
                    ? 'waf'
                    : 'http_403';
        this.domainHealth.recordAttempt(target, outcomeFromBlockSignal(sig));
      } else if (status) {
        this.domainHealth.recordAttempt(target, {
          succeeded: false,
          denied: false,
          blockSignal: 'none',
        });
      }
      return;
    }
    if (toolId === 'crawl4ai.render') {
      const outcome = classifyRenderedHtmlHealthOutcome({
        html: typeof rec.html === 'string' ? rec.html : undefined,
        robotsBlocked: rec.robotsBlocked === true,
        url: target,
      });
      this.domainHealth.recordAttempt(target, outcome);
      return;
    }
    if (toolId === 'social.fetch') {
      const status = typeof rec.status === 'number' ? rec.status : undefined;
      if (status === 401 || status === 403 || status === 429 || status === 999) {
        this.domainHealth.recordAttempt(
          target,
          outcomeFromBlockSignal(
            status === 401 ? 'http_401' : status === 429 ? 'http_429' : 'http_403',
          ),
        );
      } else if (typeof rec.blocked === 'string' && rec.blocked) {
        const sig = resolveOfficialApiOrBlockSignal(new Error(rec.blocked));
        if (sig !== 'none') this.domainHealth.recordAttempt(target, outcomeFromBlockSignal(sig));
      }
    }
  }

  getBlockedPaidToolCalls(): Readonly<Record<string, number>> {
    return Object.fromEntries(
      [...this.blockedPaidToolCalls.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  getToolCallCounts(): Readonly<Record<string, number>> {
    return Object.fromEntries(
      [...this.toolCallCounts.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  getDomainHealthSummary(): SourceDomainHealthLedgerEntry[] {
    return this.domainHealth.summarize();
  }
}
