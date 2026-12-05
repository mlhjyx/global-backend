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
import { remainingFetchBudget } from "../discovery/streaming/fetch-deadline";
import { randomUUID } from "node:crypto";
import { acquisitionFailure, observationDomain, startAcquisitionCall } from "../runtime/acquisition-call-observation";
import type { DispatchPhysicalWire } from "./guarded-http";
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
 * 默认 ENABLED。换抓取配置（如渲染参数）时手动设 BYPASS 验证一次。
 */
export function renderCacheMode(env: NodeJS.ProcessEnv = process.env): string {
  const value = (env.CRAWLER_CACHE_MODE ?? "").trim().toUpperCase();
  return ["ENABLED", "BYPASS", "READ_ONLY", "WRITE_ONLY", "DISABLED"].includes(value)
    ? value
    : "ENABLED";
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
/**
 * Crawl4AI `POST /md` filter mode (`schemas.MarkdownRequest.f: FilterType.RAW`).
 * Explicit `raw` disables Crawl4AI's default `fit` (PruningContentFilterLXML /
 * Readability pruning), which otherwise drops `<footer>` blocks carrying EU VAT
 * / Italian P.IVA identifiers and company contact signals.
 */
export const CRAWL4AI_MD_FILTER_MODE = "raw" as const;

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
): Promise<CrawlResult> {
  signal?.throwIfAborted();
  const budget = remainingFetchBudget(signal, Math.min(CRAWL4AI_REQUEST_TIMEOUT_MS, Math.max(1, budgetMs)));
  const deadline = performance.now() + budget;
  const timeout = AbortSignal.timeout(budget);
  const callerSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  await authorizeExternalAction?.();
  const target = await resolveUrl(url);
  const base = process.env.CRAWLER_URL ?? "http://localhost:11235";
  const token = process.env.CRAWLER_TOKEN ?? "";
  let finish: ReturnType<typeof startAcquisitionCall>;
  const executePhysicalWire = async (wireSignal?: AbortSignal) => {
    callerSignal.throwIfAborted();
    await authorizeExternalAction?.();
    await beforePhysicalWire?.();
    callerSignal.throwIfAborted();
    wireSignal?.throwIfAborted();
    finish = startAcquisitionCall('render', 'crawl4ai/md', observationDomain(target.url.hostname));
    try {
      const res = await fetch(`${base}/md`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "X-Engine-Render-Id": randomUUID(),
          "X-Engine-Render-Budget-Ms": String(Math.max(1, Math.floor(deadline - performance.now()))),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          url: target.url.toString(),
          f: CRAWL4AI_MD_FILTER_MODE,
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
    const json = decodeJsonBytes<{ markdown?: string; success?: boolean; error_message?: unknown }>(
      responseBytes,
      "CRAWL4AI_RESPONSE_INVALID",
    );
    finish?.(renderServiceTimedOut(json.error_message) ? 'timeout' : json.markdown ? 'ok' : 'empty', res.status);
    return { url: target.url.toString(), text: json.markdown ?? "" };
  } catch (error) {
    finish?.(res.status === 504 || res.status === 524 ? 'timeout' : 'error', res.status);
    throw error;
  }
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
): Promise<CrawlHtmlResult> {
  signal?.throwIfAborted();
  const budget = remainingFetchBudget(signal, CRAWL4AI_REQUEST_TIMEOUT_MS);
  const deadline = performance.now() + budget;
  const timeout = AbortSignal.timeout(budget);
  const callerSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  await authorizeExternalAction?.();
  const target = await resolveUrl(url);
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
    finish = startAcquisitionCall('render', 'crawl4ai/crawl', observationDomain(target.url.hostname));
    try {
      const res = await fetch(`${base}/crawl`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "X-Engine-Render-Id": randomUUID(),
          "X-Engine-Render-Budget-Ms": String(Math.max(1, Math.floor(deadline - performance.now()))),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          urls: [target.url.toString()],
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
      results?: { html?: string; success?: boolean; status_code?: number; redirected_status_code?: number; redirected_url?: string; error_message?: unknown; response_headers?: Record<string, string> }[];
      detail?: unknown;
    }>(responseBytes, "CRAWL4AI_RESPONSE_INVALID");
    if (Array.isArray(data.results) && data.results.length > 1) {
      throw new Error("CRAWL4AI_RESPONSE_ITEM_BOUND_EXCEEDED");
    }
    const r = Array.isArray(data.results) ? data.results[0] : undefined;
    if (!r) throw new Error("CRAWL4AI_RESPONSE_ITEM_MISSING");
    const status = r.redirected_status_code || r.status_code;
    const destinationChanged = r.redirected_url && new URL(r.redirected_url, target.url).href !== target.url.href;
    // Only return a document attributable to the admitted seed. A new URL needs a separate read.
    const html = r.success === false || (status && status >= 400) || destinationChanged ? "" : r.html ?? "";
    if (Buffer.byteLength(html, "utf8") > MAX_CRAWL4AI_RENDER_ARTIFACT_BYTES) {
      throw new Error("CRAWL4AI_RENDER_RESULT_TOO_LARGE");
    }
    finish?.(renderServiceTimedOut(r.error_message) ? 'timeout' : html ? 'ok' : 'empty', res.status);
    return {
      url: target.url.toString(),
      html,
      headers: r.response_headers ?? {},
    };
  } catch (error) {
    finish?.(res.status === 504 || res.status === 524 ? 'timeout' : 'error', res.status);
    throw error;
  }
}
