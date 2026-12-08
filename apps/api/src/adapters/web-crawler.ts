/**
 * WebCrawlerProvider adapter — calls the self-hosted Crawl4AI service (PRD §10.18,
 * ADR-013). Activity/business code depends only on this contract, never on
 * Crawl4AI internals (OSG-003). Swapping to Firecrawl = reimplement this file.
 *
 * R1-safety enforces two layers of egress validation: this adapter rejects non-public seeds,
 * while the pinned Crawl4AI image revalidates seeds/redirects and makes Chromium connect
 * through its pinning proxy. Ubuntu fake-IP compatibility is a DoH fallback taken only when
 * every answer is a mihomo fake IP (198.18/15, or fdfe:dcba:9876::/64 with IPv6 on); the
 * broad allow-internal switch is forbidden.
 */
import {
  isAllowedByRobots,
  renderRobotsHeader,
  reserveRobotsCrawlDelay,
  type RobotsDependencies,
} from "./robots";
import { remainingFetchBudget } from "../discovery/streaming/fetch-deadline";
import { randomUUID } from "node:crypto";
import { acquisitionFailure, observationDomain, startAcquisitionCall } from "../runtime/acquisition-call-observation";
import {
  EgressBlockedError,
  ExternalHttpActionDeniedError,
  isPublicHttpTransportFailure,
  requestPublicHttp,
  type DispatchPhysicalWire,
} from "./guarded-http";
import {
  isPdfContentType,
  isPdfDocumentUrl,
  isPdfMagicBytes,
} from "./pdf-url-guard";
import type { PublicHttpScope } from "./public-http-pool";
import {
  isAdmissibleSameSiteRedirect,
  rewriteSameSiteHttpRedirectToHttps,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from "./same-site-redirect";
import { resolvePublicHttpUrl, type PublicUrlResolver } from "./url-guard";
import {
  PLATFORM_CRAWL4AI_ARTIFACT_MAX_BYTES,
  PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES,
} from "../platform-authority/platform-execution-contract";
import {
  decodeJsonBytes,
  readFetchResponseBodyBounded,
} from "./bounded-fetch-response";
import {
  positiveIntEnv,
  TenantConcurrencySemaphore,
} from "../runtime/tenant-concurrency-semaphore";

let crawl4aiSemaphore: TenantConcurrencySemaphore | undefined;

export function getCrawl4aiTenantSemaphore(): TenantConcurrencySemaphore {
  crawl4aiSemaphore ??= new TenantConcurrencySemaphore({
    name: "crawl4ai",
    perTenantLimit: positiveIntEnv(process.env, "CRAWL4AI_MAX_CONCURRENT_PER_TENANT", 3, 32),
    globalLimit: positiveIntEnv(process.env, "CRAWL4AI_MAX_CONCURRENT_GLOBAL", 12, 128),
    acquireTimeoutMs: CRAWL4AI_REQUEST_TIMEOUT_MS,
  });
  return crawl4aiSemaphore;
}

export const MAX_CRAWL4AI_RENDER_ARTIFACT_BYTES =
  PLATFORM_CRAWL4AI_ARTIFACT_MAX_BYTES;
/** How long one crawl4ai page read (crawl or render) may take before it is aborted. */
export const CRAWL4AI_REQUEST_TIMEOUT_MS = 75_000;
/**
 * Bounded pre-render same-site redirect resolution limits:
 * - HEAD first (0 body bytes), with a single bounded GET (`Range: bytes=0-15`,
 *   `truncateBodyAtMaxBytes: true`) fallback when HEAD fails with 400/404/405/501/5xx,
 *   3xx without Location, a HEAD self-loop, or a transport reset (never on 401/403/429);
 * - maxBytes capped at 16 KiB (`truncateBodyAtMaxBytes: true` reads headers + `%PDF-`
 *   prefix without failing on large `Content-Length` responses);
 * - timeout capped at 10 s and further bounded by the remaining render call budget;
 * - max hops fixed to `SAME_SITE_REDIRECT_MAX_HOPS` (5);
 * - every hop checks SSRF/public-IP resolution and `isAllowedByRobots` BEFORE sending HEAD/GET.
 */
export const CRAWL4AI_REDIRECT_RESOLVE_TIMEOUT_MS = 10_000;
export const CRAWL4AI_REDIRECT_RESOLVE_MAX_BYTES = 16_384;
const CRAWL4AI_REDIRECT_RESOLVE_UA = "GlobalBot/1.0";

// Keep extra metadata off own properties so `isExecutionControlError` treats these
// recoverable per-page errors as PLAIN failures (only `cause`/`code`/`message`/`name`/`stack`/`type`).
const ROBOTS_DISALLOWED_FINAL_URLS = new WeakMap<Crawl4aiRobotsDisallowedError, string>();
const PDF_BLOCKED_METADATA = new WeakMap<
  Crawl4aiPdfBlockedError,
  { readonly finalUrl: string; readonly headers: Record<string, string> }
>();
const PRERESOLVE_HTTP_STATUSES = new WeakMap<Crawl4aiPreresolveHttpError, number>();
const DUPLICATE_FINAL_URLS = new WeakMap<Crawl4aiDuplicateFinalUrlError, string>();

export class Crawl4aiRobotsDisallowedError extends EgressBlockedError {
  constructor(finalUrl: string) {
    super("crawl4ai_redirect_robots_disallowed");
    ROBOTS_DISALLOWED_FINAL_URLS.set(this, finalUrl);
  }

  get finalUrl(): string {
    return ROBOTS_DISALLOWED_FINAL_URLS.get(this) ?? "";
  }
}

export class Crawl4aiPdfBlockedError extends EgressBlockedError {
  constructor(finalUrl: string, headers: Record<string, string> = {}) {
    super("crawl4ai_redirect_pdf");
    PDF_BLOCKED_METADATA.set(this, { finalUrl, headers });
  }

  get finalUrl(): string {
    return PDF_BLOCKED_METADATA.get(this)?.finalUrl ?? "";
  }

  get headers(): Record<string, string> {
    return PDF_BLOCKED_METADATA.get(this)?.headers ?? {};
  }
}

export class Crawl4aiPreresolveHttpError extends Error {
  readonly code: string;

  constructor(status: number) {
    const code = `crawl4ai_preresolve_http_${status}`;
    super(code);
    this.name = "Crawl4aiPreresolveHttpError";
    this.code = code;
    PRERESOLVE_HTTP_STATUSES.set(this, status);
  }

  get status(): number {
    return PRERESOLVE_HTTP_STATUSES.get(this) ?? 0;
  }
}

export class Crawl4aiDuplicateFinalUrlError extends Error {
  constructor(finalUrl: string) {
    super("CRAWL4AI_DUPLICATE_FINAL_URL");
    this.name = "Crawl4aiDuplicateFinalUrlError";
    DUPLICATE_FINAL_URLS.set(this, finalUrl);
  }

  get finalUrl(): string {
    return DUPLICATE_FINAL_URLS.get(this) ?? "";
  }
}

export interface CrawlRenderResolveOptions {
  /**
   * Caller already resolved this exact URL to a 2xx final URL via a prior raw HTTP fetch
   * (e.g. `readAdmittedPage` / `http.get`), or platform contract forbids extra wires.
   * Skips the pre-render redirect probe to avoid duplicate requests.
   */
  readonly skipRedirectResolution?: boolean;
  /**
   * Caller already ran `isAllowedByRobots` for the initial seed URL (hop 0) with
   * any required `reserveRobotsDelay`, so hop 0 does not double-check or double-reserve.
   * Every redirect hop (1..N) still runs `isAllowedByRobots` BEFORE sending HEAD/GET.
   */
  readonly seedRobotsChecked?: boolean;
  /**
   * Process-local set of canonical final URLs already rendered in the current run.
   * After pre-resolution, if the resolved final URL is already present, rendering is
   * skipped with `Crawl4aiDuplicateFinalUrlError` instead of invoking Crawl4AI again.
   */
  readonly renderedFinalUrls?: Set<string>;
  readonly scope?: PublicHttpScope;
  readonly reserveRobotsDelay?: RobotsDependencies["reserveDelay"];
  readonly requestHttp?: typeof requestPublicHttp;
  readonly checkRobots?: typeof isAllowedByRobots;
}

/**
 * Valid minimal HTML placeholder persisted when a workspace `crawl4ai.render` call
 * times out or receives a blank/non-HTML upstream body. Satisfies the `crawl4ai-render/v1`
 * HTML artifact contract (`isHtmlBody`) so ToolBroker settles cleanly at $0 instead of
 * leaving the budget operation in `RESERVED`/`RESULT_UNKNOWN` (`BUDGET_AUTHORITY_NOT_READY`).
 */
export const CRAWL4AI_RENDER_DEGRADED_EMPTY_HTML =
  '<!doctype html><html data-crawl4ai-empty="1"><body></body></html>';

export function isCrawl4aiHtmlBody(value: string): boolean {
  return /^\s*<(?:!doctype\s+html\b|[a-z][a-z0-9:-]*\b)/i.test(value);
}

export function isCrawl4aiRenderEmptyHtml(
  value: string | null | undefined,
): boolean {
  return !value || value.trim() === CRAWL4AI_RENDER_DEGRADED_EMPTY_HTML;
}

const TIMEOUT_ERROR_CODES = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
  "ABORT_ERR",
]);

/** True only for transport/client timeout or abort errors (never policy/egress/control denials). */
export function isCrawlTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (typeof err.code === "string" && TIMEOUT_ERROR_CODES.has(err.code)) {
    return true;
  }
  if (err.cause && typeof err.cause === "object") {
    const cause = err.cause as { name?: unknown; code?: unknown };
    if (cause.name === "TimeoutError" || cause.name === "AbortError") {
      return true;
    }
    if (typeof cause.code === "string" && TIMEOUT_ERROR_CODES.has(cause.code)) {
      return true;
    }
  }
  return false;
}

/**
 * 渲染请求的 settle 延迟（秒）：env `CRAWLER_RENDER_DELAY_MS`，默认 500ms。
 * 2026-11-04 前硬编码 3.0 秒——每页白等 3 秒（主计划 §3.5b）。
 */
export function renderDelaySeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CRAWLER_RENDER_DELAY_MS;
  if (raw === undefined || raw.trim() === "") return 0.5;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed / 1000 : 0.5;
}

/**
 * 页面缓存模式：env `CRAWLER_CACHE_MODE`（ENABLED|BYPASS|READ_ONLY|WRITE_ONLY|DISABLED），
 * 默认 BYPASS。换抓取配置（如渲染参数）时手动设 BYPASS 验证一次。
 */
export function renderCacheMode(env: NodeJS.ProcessEnv = process.env): string {
  const value = (env.CRAWLER_CACHE_MODE ?? "").trim().toUpperCase();
  return ["ENABLED", "BYPASS", "READ_ONLY", "WRITE_ONLY", "DISABLED"].includes(value)
    ? value
    : "BYPASS";
}

/**
 * 单页导航超时（毫秒）：env `CRAWLER_PAGE_TIMEOUT_MS`，默认 25000。
 * 上限必须低于本次 /crawl 请求的客户端中止时间（`CRAWL4AI_REQUEST_TIMEOUT_MS`，
 * 75s，同时是 discovery 租约预算的计量基准）：默认 25s 让并发 3 个慢页排队也能在
 * 75s HTTP 超时窗口内由 Crawl4AI 自行收尾，避免客户端先 abort 导致账本卡 RESERVED。
 * 钳制在 5s–70s（留出 delay_before_return_html 与响应传输余量）。
 */
export function pageTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CRAWLER_PAGE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return 25_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 25_000;
  const ceiling = CRAWL4AI_REQUEST_TIMEOUT_MS - 5_000;
  return Math.min(ceiling, Math.max(5_000, Math.round(parsed)));
}
function renderServiceTimedOut(message: unknown): boolean {
  return typeof message === "string" && /(?:timeout|timed out)/iu.test(message.slice(0, 512));
}

export interface CrawlResult {
  url: string;
  text: string;
}

export async function crawlUrl(
  url: string,
  authorizeExternalAction?: () => Promise<void>,
  resolveUrl: PublicUrlResolver = resolvePublicHttpUrl,
  beforePhysicalWire?: () => Promise<void>,
  dispatchPhysicalWire?: DispatchPhysicalWire,
  workspaceId?: string,
  semaphore: TenantConcurrencySemaphore = getCrawl4aiTenantSemaphore(),
  signal?: AbortSignal,
  budgetMs = CRAWL4AI_REQUEST_TIMEOUT_MS,
  seedOnly = false,
  inspectRendered?: (html: string, url: string) => void,
  resolveOptions?: CrawlRenderResolveOptions,
): Promise<CrawlResult> {
  const result = await renderOne(url, authorizeExternalAction, resolveUrl, beforePhysicalWire, dispatchPhysicalWire,
    workspaceId, semaphore, { waitUntil: 'networkidle' }, signal, budgetMs, seedOnly, resolveOptions);
  if (inspectRendered) {
    signal?.throwIfAborted();
    inspectRendered(result.html, result.url);
  }
  return { url: result.url, text: result.markdown };

}

/**
 * SPA / JS-heavy 页面回退渲染的 settle 延迟（秒）：env `CRAWLER_SPA_RENDER_DELAY_MS`，默认 1500ms。
 * 钳制在 0–10s，配合 `wait_until: 'networkidle'` 与 `remove_overlay_elements`/`remove_consent_popups`
 * 等待前端水合并移除欧盟 Cookie 弹窗遮罩。
 */
export function spaRenderDelaySeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CRAWLER_SPA_RENDER_DELAY_MS;
  if (raw === undefined || raw.trim() === "") return 1.5;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 1.5;
  return Math.min(10, parsed / 1000);
}

export type CrawlHtmlWaitUntil = "domcontentloaded" | "load" | "networkidle";

export interface CrawlHtmlRenderOptions {
  /** SPA / thin-page fallback mode: waits for networkidle and strips cookie/overlay popups. */
  readonly spaMode?: boolean;
  readonly waitUntil?: CrawlHtmlWaitUntil;
  readonly removeOverlayElements?: boolean;
  readonly removeConsentPopups?: boolean;
  readonly delayBeforeReturnHtmlSeconds?: number;
}

const ALLOWED_WAIT_UNTIL = new Set<CrawlHtmlWaitUntil>(["domcontentloaded", "load", "networkidle"]);

/**
 * Builds Crawl4AI 0.9.5 `CrawlerRunConfig.params` strictly within the `Provenance.UNTRUSTED`
 * allowlist (`delay_before_return_html`, `page_timeout`, `cache_mode`, `wait_until`,
 * `remove_overlay_elements`, `remove_consent_popups`).
 */
export function buildCrawlHtmlRunConfigParams(
  options?: CrawlHtmlRenderOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const baseDelay = renderDelaySeconds(env);
  const spaMode = options?.spaMode === true;
  const explicitDelay =
    typeof options?.delayBeforeReturnHtmlSeconds === "number" &&
    Number.isFinite(options.delayBeforeReturnHtmlSeconds) &&
    options.delayBeforeReturnHtmlSeconds >= 0
      ? Math.min(10, options.delayBeforeReturnHtmlSeconds)
      : undefined;
  const delay = explicitDelay ?? (spaMode ? Math.max(baseDelay, spaRenderDelaySeconds(env)) : baseDelay);
  const params: Record<string, unknown> = {
    delay_before_return_html: delay,
    page_timeout: pageTimeoutMs(env),
    cache_mode: renderCacheMode(env),
  };
  const waitUntil =
    options?.waitUntil && ALLOWED_WAIT_UNTIL.has(options.waitUntil)
      ? options.waitUntil
      : spaMode
        ? "networkidle"
        : undefined;
  if (waitUntil) params.wait_until = waitUntil;
  const removeOverlays =
    typeof options?.removeOverlayElements === "boolean"
      ? options.removeOverlayElements
      : spaMode
        ? true
        : undefined;
  if (removeOverlays !== undefined) params.remove_overlay_elements = removeOverlays;
  const removeConsent =
    typeof options?.removeConsentPopups === "boolean"
      ? options.removeConsentPopups
      : spaMode
        ? true
        : undefined;
  if (removeConsent !== undefined) params.remove_consent_popups = removeConsent;
  return params;
}

/** 渲染后的原始 HTML + 响应头（`/md` 只给 markdown，数字足迹/结构化收割需要原始 HTML）。 */
export interface CrawlHtmlResult {
  url: string;
  html: string;
  headers: Record<string, string>;
}

/**
 * 拉一个 URL 的渲染后原始 HTML + 响应头（走自托管 Crawl4AI `/crawl`）。
 * 供数字足迹（广告像素/技术栈/hreflang）与结构化收割（JSON-LD/JobPosting）解析。
 */
export async function crawlHtml(
  url: string,
  authorizeExternalAction?: () => Promise<void>,
  resolveUrl: PublicUrlResolver = resolvePublicHttpUrl,
  beforePhysicalWire?: () => Promise<void>,
  dispatchPhysicalWire?: DispatchPhysicalWire,
  workspaceId?: string,
  semaphore: TenantConcurrencySemaphore = getCrawl4aiTenantSemaphore(),
  renderOptions?: CrawlHtmlRenderOptions,
  signal?: AbortSignal,
  resolveOptions?: CrawlRenderResolveOptions,
): Promise<CrawlHtmlResult> {
  const result = await renderOne(url, authorizeExternalAction, resolveUrl, beforePhysicalWire,
    dispatchPhysicalWire, workspaceId, semaphore, renderOptions, signal, CRAWL4AI_REQUEST_TIMEOUT_MS, false, resolveOptions);
  return { url: result.url, html: result.html, headers: result.headers };
}

function stripUrlFragment(raw: string): string {
  const parsed = new URL(raw);
  parsed.hash = "";
  return parsed.href;
}

function normalizeProbeTimeoutError(error: unknown): unknown {
  if (error instanceof Error && error.message === "public_http_timeout") {
    return Object.assign(new Error("public_http_timeout"), {
      name: "TimeoutError",
      code: "ETIMEDOUT",
    });
  }
  return error;
}

function unwrapExternalToolActionError(error: unknown): unknown {
  if (
    error instanceof ExternalHttpActionDeniedError &&
    error.cause instanceof Error &&
    error.cause.name === "ExternalToolActionDeniedError"
  ) {
    return error.cause;
  }
  return error;
}

class HeadRedirectLoopError extends Error {
  constructor() {
    super("head_redirect_loop");
    this.name = "HeadRedirectLoopError";
  }
}

function shouldFallbackHeadToGet(status: number): boolean {
  return (
    status === 400 ||
    status === 404 ||
    status === 405 ||
    status === 501 ||
    status >= 500 ||
    (status >= 300 && status < 400)
  );
}

function isTerminalPreresolveFailureStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 429 ||
    status === 400 ||
    status === 404 ||
    status === 405 ||
    status === 501 ||
    status >= 500 ||
    (status >= 300 && status < 400)
  );
}

async function resolveRenderFinalUrl(
  seedUrl: string,
  options: {
    readonly deadline: number;
    readonly signal: AbortSignal;
    readonly budgetSignal?: AbortSignal;
    readonly resolveUrl: PublicUrlResolver;
    readonly authorizeExternalAction?: () => Promise<void>;
    readonly authorizePublicHttp?: () => Promise<boolean>;
    readonly beforePhysicalWire?: () => Promise<void>;
    readonly scope?: PublicHttpScope;
    readonly reserveRobotsDelay?: RobotsDependencies["reserveDelay"];
    readonly requestHttp: typeof requestPublicHttp;
    readonly checkRobots: typeof isAllowedByRobots;
    readonly seedRobotsChecked?: boolean;
    readonly lastOriginRequestAt: Map<string, number>;
  },
): Promise<{ readonly finalUrl: string; readonly redirected: boolean }> {
  const parsedSeed = URL.parse(seedUrl);
  if (
    !parsedSeed ||
    (parsedSeed.protocol !== "http:" && parsedSeed.protocol !== "https:") ||
    parsedSeed.username ||
    parsedSeed.password ||
    seedUrl.length > 2_000
  ) {
    await options.resolveUrl(seedUrl);
    throw new EgressBlockedError("invalid_url");
  }
  const seedCanonical = stripUrlFragment(parsedSeed.href);
  // Validate hop 0 through the SSRF/public-IP guard before robots or HEAD/GET.
  await options.resolveUrl(seedUrl);

  const recordOriginRequest = (rawUrl: string): void => {
    const parsed = URL.parse(rawUrl);
    if (parsed) {
      options.lastOriginRequestAt.set(parsed.origin, Date.now());
    }
  };

  const reserveDelayForUrl = async (targetUrl: string): Promise<boolean> => {
    const parsed = URL.parse(targetUrl);
    if (!parsed) return false;
    options.signal.throwIfAborted();
    const allowed = await reserveRobotsCrawlDelay(parsed.href, {
      reserveDelay: options.reserveRobotsDelay,
      signal: options.signal,
      budgetSignal: options.budgetSignal,
      deadline: options.deadline,
      previousRequestAt: options.lastOriginRequestAt.get(parsed.origin),
    });
    options.signal.throwIfAborted();
    return allowed;
  };

  const checkHopRobots = async (hopUrl: string): Promise<boolean> => {
    options.signal.throwIfAborted();
    await options.authorizeExternalAction?.();
    // Run disallow/homepageOnly check and populate robots cache first, then reserve
    // Crawl-delay via the unified budget/queue/local-floor path so every hop honors
    // both the caller's deadline and prior requests to the same origin.
    const allowed = await options.checkRobots(hopUrl, {
      scope: options.scope,
      signal: options.signal,
      authorizeExternalAction: options.authorizePublicHttp,
      beforePhysicalWire: options.beforePhysicalWire,
      resolve: options.resolveUrl,
      ...(options.requestHttp !== requestPublicHttp ? { request: options.requestHttp } : {}),
    });
    options.signal.throwIfAborted();
    if (!allowed) return false;
    return await reserveDelayForUrl(hopUrl);
  };

  if (!options.seedRobotsChecked) {
    if (!(await checkHopRobots(seedCanonical))) {
      throw new Crawl4aiRobotsDisallowedError(seedCanonical);
    }
  } else if (!options.reserveRobotsDelay) {
    // Caller checked robots without a reserveDelay callback; still enforce crawl_delay_budget.
    if (!(await reserveDelayForUrl(seedCanonical))) {
      throw new Crawl4aiRobotsDisallowedError(seedCanonical);
    }
  }
  if (isPdfDocumentUrl(seedCanonical)) {
    throw new Crawl4aiPdfBlockedError(seedCanonical, {});
  }

  let hops = 0;
  let previousUrl: URL = parsedSeed;
  let visited = new Set<string>([seedCanonical]);

  const mapProbeError = (error: unknown): never => {
    options.signal.throwIfAborted();
    const unwrapped = unwrapExternalToolActionError(error);
    if (unwrapped instanceof EgressBlockedError) {
      if (unwrapped.code === "too_many_redirects") {
        throw new EgressBlockedError("crawl4ai_redirect_too_many_hops");
      }
      if (unwrapped.code === "invalid_redirect") {
        throw new EgressBlockedError("crawl4ai_redirect_invalid");
      }
      throw unwrapped;
    }
    throw normalizeProbeTimeoutError(unwrapped);
  };

  const probe = async (
    startUrl: string,
    method: "HEAD" | "GET",
    maxRedirects: number,
  ) => {
    const remainingMs = Math.floor(options.deadline - performance.now());
    if (remainingMs <= 0) {
      throw Object.assign(new Error("public_http_timeout"), {
        name: "TimeoutError",
        code: "ETIMEDOUT",
      });
    }
    const timeoutMs = Math.min(
      CRAWL4AI_REDIRECT_RESOLVE_TIMEOUT_MS,
      Math.max(100, remainingMs),
    );
    return await options.requestHttp(
      startUrl,
      {
        method,
        headers: {
          "User-Agent": CRAWL4AI_REDIRECT_RESOLVE_UA,
          "Accept-Encoding": "identity",
          ...(method === "GET" ? { Range: "bytes=0-15" } : {}),
        },
        timeoutMs,
        maxBytes: CRAWL4AI_REDIRECT_RESOLVE_MAX_BYTES,
        truncateBodyAtMaxBytes: true,
        maxRedirects,
      },
      {
        scope: options.scope,
        signal: options.signal,
        resolver: options.resolveUrl,
        authorizeExternalAction: options.authorizePublicHttp,
        beforePhysicalWire: options.beforePhysicalWire,
        beforeRedirect: async (nextRaw) => {
          recordOriginRequest(previousUrl.href);
          const next = URL.parse(nextRaw);
          if (
            !next ||
            next.username ||
            next.password ||
            (next.protocol !== "http:" && next.protocol !== "https:")
          ) {
            throw new EgressBlockedError("crawl4ai_redirect_invalid");
          }
          let target = next;
          let rewrittenHref: string | undefined;
          if (next.protocol === "http:") {
            const rewritten = rewriteSameSiteHttpRedirectToHttps(previousUrl, next, "page");
            if (!rewritten) {
              throw new EgressBlockedError("crawl4ai_redirect_downgrade");
            }
            const rewrittenCanonical = stripUrlFragment(rewritten);
            if (visited.has(rewrittenCanonical)) {
              throw new EgressBlockedError("crawl4ai_redirect_downgrade");
            }
            target = new URL(rewritten);
            rewrittenHref = target.href;
          } else if (!isAdmissibleSameSiteRedirect(previousUrl, next)) {
            throw new EgressBlockedError("crawl4ai_redirect_cross_site");
          }
          const targetCanonical = stripUrlFragment(target.href);
          if (visited.has(targetCanonical)) {
            if (method === "HEAD") {
              throw new HeadRedirectLoopError();
            }
            throw new EgressBlockedError("crawl4ai_redirect_too_many_hops");
          }
          // Enforce SSRF/public-IP guard before robots lookup so SSRF failures keep their exact error code.
          await options.resolveUrl(target.href);
          const robotsStartedAt = Date.now();
          if (!(await checkHopRobots(target.href))) {
            throw new Crawl4aiRobotsDisallowedError(targetCanonical);
          }
          const robotsWaitMs = Date.now() - robotsStartedAt;
          if (isPdfDocumentUrl(targetCanonical)) {
            throw new Crawl4aiPdfBlockedError(targetCanonical, {});
          }
          hops += 1;
          previousUrl = target;
          visited.add(targetCanonical);
          return rewrittenHref ? { robotsWaitMs, rewriteUrl: rewrittenHref } : { robotsWaitMs };
        },
      },
    );
  };

  let res: Awaited<ReturnType<typeof probe>>;
  let usedGetFallback = false;
  try {
    res = await probe(seedUrl, "HEAD", SAME_SITE_REDIRECT_MAX_HOPS);
    recordOriginRequest(res.finalUrl);
  } catch (error) {
    if (error instanceof HeadRedirectLoopError) {
      usedGetFallback = true;
      hops = 0;
      previousUrl = parsedSeed;
      visited = new Set<string>([seedCanonical]);
      if (!(await reserveDelayForUrl(seedCanonical))) {
        throw new Crawl4aiRobotsDisallowedError(seedCanonical);
      }
      try {
        res = await probe(seedUrl, "GET", SAME_SITE_REDIRECT_MAX_HOPS);
        recordOriginRequest(res.finalUrl);
      } catch (getError) {
        return mapProbeError(getError);
      }
    } else if (isPublicHttpTransportFailure(error)) {
      recordOriginRequest(previousUrl.href);
      usedGetFallback = true;
      const remainingHops = Math.max(0, SAME_SITE_REDIRECT_MAX_HOPS - hops);
      if (!(await reserveDelayForUrl(previousUrl.href))) {
        throw new Crawl4aiRobotsDisallowedError(stripUrlFragment(previousUrl.href));
      }
      try {
        res = await probe(previousUrl.href, "GET", remainingHops);
        recordOriginRequest(res.finalUrl);
      } catch (getError) {
        return mapProbeError(getError);
      }
    } else {
      return mapProbeError(error);
    }
  }

  if (res.status === 401 || res.status === 403 || res.status === 429) {
    throw new Crawl4aiPreresolveHttpError(res.status);
  }
  if (!usedGetFallback && shouldFallbackHeadToGet(res.status)) {
    const remainingHops = Math.max(0, SAME_SITE_REDIRECT_MAX_HOPS - hops);
    if (!(await reserveDelayForUrl(res.finalUrl))) {
      throw new Crawl4aiRobotsDisallowedError(stripUrlFragment(res.finalUrl));
    }
    try {
      res = await probe(res.finalUrl, "GET", remainingHops);
      recordOriginRequest(res.finalUrl);
    } catch (getError) {
      return mapProbeError(getError);
    }
  }
  if (isTerminalPreresolveFailureStatus(res.status)) {
    throw new Crawl4aiPreresolveHttpError(res.status);
  }

  const finalCanonical = stripUrlFragment(res.finalUrl);
  if (
    isPdfDocumentUrl(finalCanonical) ||
    isPdfContentType(res.headers) ||
    isPdfMagicBytes(res.body)
  ) {
    throw new Crawl4aiPdfBlockedError(finalCanonical, res.headers);
  }
  const redirected = hops > 0 && finalCanonical !== seedCanonical;
  return {
    finalUrl: redirected ? finalCanonical : parsedSeed.href,
    redirected,
  };
}

async function renderOne(url: string, authorizeExternalAction: (() => Promise<void>) | undefined,
  resolveUrl: PublicUrlResolver, beforePhysicalWire: (() => Promise<void>) | undefined,
  dispatchPhysicalWire: DispatchPhysicalWire | undefined, workspaceId: string | undefined,
  semaphore: TenantConcurrencySemaphore, renderOptions: CrawlHtmlRenderOptions | undefined,
  signal: AbortSignal | undefined, budgetMs: number, seedOnly = false,
  resolveOptions?: CrawlRenderResolveOptions): Promise<CrawlHtmlResult & { markdown: string }> {
  signal?.throwIfAborted();
  const budget = remainingFetchBudget(signal, Math.min(CRAWL4AI_REQUEST_TIMEOUT_MS, Math.max(1, budgetMs)));
  const deadline = performance.now() + budget;
  const timeout = AbortSignal.timeout(budget);
  const callerSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  await authorizeExternalAction?.();
  let targetUrl: URL;
  const lastOriginRequestAt = new Map<string, number>();
  const didPreresolve = !(seedOnly || resolveOptions?.skipRedirectResolution);
  if (!didPreresolve) {
    targetUrl = (await resolveUrl(url)).url;
  } else {
    const authorizePublicHttp = authorizeExternalAction
      ? async (): Promise<boolean> => {
          await authorizeExternalAction();
          return true;
        }
      : undefined;
    const resolved = await resolveRenderFinalUrl(url, {
      deadline,
      signal: callerSignal,
      budgetSignal: signal,
      resolveUrl,
      authorizeExternalAction,
      authorizePublicHttp,
      beforePhysicalWire,
      scope: resolveOptions?.scope,
      reserveRobotsDelay: resolveOptions?.reserveRobotsDelay,
      requestHttp: resolveOptions?.requestHttp ?? requestPublicHttp,
      checkRobots: resolveOptions?.checkRobots ?? isAllowedByRobots,
      seedRobotsChecked: resolveOptions?.seedRobotsChecked,
      lastOriginRequestAt,
    });
    targetUrl = new URL(resolved.finalUrl);
  }
  const targetCanonical = stripUrlFragment(targetUrl.href);
  if (resolveOptions?.renderedFinalUrls?.has(targetCanonical)) {
    throw new Crawl4aiDuplicateFinalUrlError(targetCanonical);
  }
  if (didPreresolve) {
    const allowed = await reserveRobotsCrawlDelay(targetCanonical, {
      reserveDelay: resolveOptions?.reserveRobotsDelay,
      signal: callerSignal,
      budgetSignal: signal,
      deadline,
      previousRequestAt: lastOriginRequestAt.get(targetUrl.origin),
    });
    if (!allowed) {
      throw new Crawl4aiRobotsDisallowedError(targetCanonical);
    }
  }
  const base = process.env.CRAWLER_URL ?? "http://localhost:11235";
  const token = process.env.CRAWLER_TOKEN ?? "";
  const crawlerParams = buildCrawlHtmlRunConfigParams(renderOptions);
  let finish: ReturnType<typeof startAcquisitionCall>;
  const executePhysicalWire = async (wireSignal?: AbortSignal) => {
    callerSignal.throwIfAborted();
    await authorizeExternalAction?.();
    await beforePhysicalWire?.();
    callerSignal.throwIfAborted();
    wireSignal?.throwIfAborted();
    const remainingBudgetMs = Math.floor(deadline - performance.now());
    if (remainingBudgetMs <= 0) {
      throw Object.assign(new Error("CRAWL4AI_RENDER_BUDGET_EXHAUSTED"), {
        name: "TimeoutError",
        code: "ETIMEDOUT",
      });
    }
    finish = startAcquisitionCall('render', 'crawl4ai/crawl', observationDomain(targetUrl.hostname));
    try {
      const res = await fetch(`${base}/engine/v2/crawl`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(seedOnly ? {} : renderRobotsHeader(targetUrl.href)),
          "X-Engine-Render-Id": randomUUID(),
          "X-Engine-Render-Budget-Ms": String(remainingBudgetMs),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          urls: [targetUrl.toString()],
          browser_config: { type: "BrowserConfig", params: { headless: true } },
          crawler_config: {
            type: "CrawlerRunConfig",
            params: crawlerParams,
          },
        }),
        signal: wireSignal ? AbortSignal.any([callerSignal, wireSignal]) : callerSignal,
      });
      const responseBytes = await readFetchResponseBodyBounded(
        res,
        PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES,
        "CRAWL4AI_RESPONSE_TOO_LARGE",
      );
      return { res, responseBytes };
    } catch (error) {
      finish?.(acquisitionFailure(error, timeout.aborted ? timeout : signal?.aborted ? signal : wireSignal));
      finish = undefined;
      throw error;
    }
  };
  const { res, responseBytes } = await semaphore.withTenantSlot(
    workspaceId,
    () =>
      dispatchPhysicalWire
        ? dispatchPhysicalWire(executePhysicalWire)
        : executePhysicalWire(),
    callerSignal,
  );
  try {
    if (!res.ok) throw new Error(`crawler ${res.status}`);
    const data = decodeJsonBytes<{
      results?: { markdown?: { raw_markdown?: string } | string; html?: string; success?: boolean; status_code?: number; redirected_status_code?: number; redirected_url?: string; error_message?: unknown; response_headers?: Record<string, string> }[];
      detail?: unknown;
    }>(responseBytes, "CRAWL4AI_RESPONSE_INVALID");
    if (Array.isArray(data.results) && data.results.length > 1) {
      throw new Error("CRAWL4AI_RESPONSE_ITEM_BOUND_EXCEEDED");
    }
    const r = Array.isArray(data.results) ? data.results[0] : undefined;
    if (!r) throw new Error("CRAWL4AI_RESPONSE_ITEM_MISSING");
    const status = r.redirected_status_code || r.status_code;
    const destinationChanged = r.redirected_url && new URL(r.redirected_url, targetUrl).href !== targetUrl.href;
    // Only return a document attributable to the admitted seed. A new URL needs a separate read.
    if (status && (status < 200 || status >= 300)) throw new Error(`crawler source ${status}`);
    if (destinationChanged) throw new Error("CRAWL4AI_NAVIGATION_DENIED");
    if (r.success === false) throw new Error(renderServiceTimedOut(r.error_message) ? "crawler 504" : "CRAWL4AI_SOURCE_FAILED");
    const html = r.html ?? "";
    const markdown = typeof r.markdown === "string" ? r.markdown : r.markdown?.raw_markdown ?? "";
    if (Buffer.byteLength(html, "utf8") > MAX_CRAWL4AI_RENDER_ARTIFACT_BYTES) {
      throw new Error("CRAWL4AI_RENDER_RESULT_TOO_LARGE");
    }
    finish?.(renderServiceTimedOut(r.error_message) ? 'timeout' : html ? 'ok' : 'empty', res.status);
    resolveOptions?.renderedFinalUrls?.add(targetCanonical);
    return {
      url: targetUrl.toString(),
      html,
      headers: r.response_headers ?? {},
      markdown,
    };
  } catch (error) {
    finish?.(res.status === 504 || res.status === 524 ? 'timeout' : 'error', res.status);
    throw error;
  }
}
