import { avatarReadFor } from '../contact-avatar/fetch';
import {
  CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS,
  MAX_CONTACT_IMAGE_BYTES,
} from '../discovery/contact-image-ocr/config';
import {
  encodeImageOcrHttpEnvelope,
  IMAGE_OCR_ACCEPT_HEADER,
  normalizeImageMimeType,
} from '../discovery/contact-image-ocr/http-envelope';
import {
  createWebOriginDependenciesFromToolContext,
  resolveWebOriginFromSeed,
  WEB_ORIGIN_RESOLVE_TOOL_ID,
  type WebOriginResolveToolInput,
  type WebOriginResolveToolOutput,
  type WebOriginToolContext,
} from "../discovery/web-origin";
import { createHash } from "node:crypto";
import { ExecutionControlError } from "../execution-limits/execution-control-error";
import { CATALOG_RESULT_PROJECTION_SCHEMAS } from "../durable-results/catalog-result-projections";
import { SOURCE_RESULT_PROJECTION_SCHEMAS } from "../durable-results/source-result-projections";
import { assertToolExternalActionAuthorized, Tool, ToolContext } from "./tool-contract";
import { ToolRegistry } from "./tool-registry";
import { registerViesTools } from "./vies-tools";
import {
  crawlHtml,
  Crawl4aiDuplicateFinalUrlError,
  Crawl4aiPdfBlockedError,
  Crawl4aiRobotsDisallowedError,
  CrawlHtmlResult,
  type CrawlHtmlRenderOptions,
} from "../adapters/web-crawler";
import {
  evaluateRobotsAccess, cachedExplicitRobotsPermission,
} from "../adapters/robots";
import { classifyAntiBotResponse } from "../adapters/anti-bot-classifier";
import { CrawlRateLimitDeferredError } from "../execution-limits/crawl-rate-limit-fence";
import {
  isAdmissibleSameSiteRedirect,
  rewriteSameSiteHttpRedirectToHttps,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from "../adapters/same-site-redirect";
import { resolvePublicHttpUrl } from "../adapters/url-guard";
import {
  EgressBlockedError,
  PUBLIC_HTTP_TIMEOUT_MAX_MS,
  requestPublicHttp,
  type DispatchPhysicalWire,
} from "../adapters/guarded-http";
import {
  wikidataSearchEntity,
  wikidataGetEntities,
  WikidataEntitySummary,
  RawEntity,
} from "../adapters/wikidata";
import {
  searchLeiRecords,
  getDirectParent,
  getUltimateParent,
  GleifRecord,
  GleifParent,
} from "../adapters/gleif";
import {
  searchAwardNotices,
  searchContractNotices,
  TED_NATIVE_TIMEOUT_MS,
  SearchAwardParams,
  TedAwardNotice,
  TedContractNotice,
} from "../adapters/ted-api";
import {
  searchRegistrations,
  search510kClearances,
  RegistrationSearchParams,
  Search510kParams,
  OpenFdaEstablishment,
  Fda510kClearance,
} from "../adapters/openfda-api";
import { queryAlgoliaExhibitors } from "../adapters/trade-fair-algolia";
import { ALGOLIA_PAGE_NATIVE_TIMEOUT_MS } from "../adapters/trade-fair-algolia-native";
import {
  CH_COMPANY_SEARCH_NATIVE_TIMEOUT_MS,
  searchCompanies,
  listOfficers,
  readSignificantControl, type ChPscSummary,
  getCompanyProfile, type ChCompanyProfile,
  ChCompanyHit,
  ChOfficer,
} from "../adapters/companies-house";
import {
  searchCompaniesWithDirigeants,
  FrCompanyHit,
} from "../adapters/inpi-rne";
import {
  OPENCORPORATES_SEARCH_TIMEOUT_MS,
  searchOpenCorporatesCompanies,
  OpenCorporatesCompanyHit,
} from "../adapters/opencorporates-api";
import {
  fetchSourcesSought,
  SamSourcesSought,
  SamSearchParams,
} from "../adapters/sam-api";
import {
  PLATFORM_CRAWL4AI_ARTIFACT_MAX_BYTES,
  PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES,
  PLATFORM_MAPYOURSHOW_OUTPUT_ITEM_MAX,
  PLATFORM_ROBOTS_REDIRECT_MAX,
  PLATFORM_SANCTIONS_ARTIFACT_MAX_BYTES,
  boundedPlatformAcquisitionFetchLimit,
  platformExecutionToolContract,
} from "../platform-authority/platform-execution-contract";
import { decodeJsonBytes } from "../adapters/bounded-fetch-response";
import {
  executeAlgoliaNative, executeCompaniesHouseNative, executeHttpGetNative, executeOpenCorporatesNative,
  executeTedNative, httpGetResult, HTTP_GET_UA, isTradeFairAlgoliaPage,
  MAX_HTTP_GET_ARTIFACT_BYTES, type TradeFairAlgoliaInput, type TradeFairAlgoliaOutput,
} from "./source-tool-execution";
export type { TradeFairAlgoliaInput, TradeFairAlgoliaOutput, TradeFairAlgoliaPageInput } from "./source-tool-execution";

/**
 * 受治理数据源 + 标的站点的 L0 工具（收口②：主链出网收编进 ToolBroker）。
 * builtin-tools 是自托管基座五件套；本文件是各外部数据源的治理包装——
 * **required** 工具的 policyDomain 固定治理域，未在 source_policy 登记即 fail-closed。
 *
 * 登记例外（不经 Broker 的出网，理由见 docs/architecture/current.md §7）：
 *  - robots.txt 抓取（adapters/robots.ts）——合规探测本身；
 *  - DNS 解析（resolveMx/lookup，net-guard/digital-footprint/email-verify）——非 HTTP，SSRF 护栏原语；
 *  - 模型网关 new-api（model-gateway/*）——内部基座，预算/trace 由 ModelGateway 层强制；
 *  - outbox relay webhook（relay/outbox-relay.service.ts）——B 侧交付契约，由 outbox_delivery 账本治理；
 *  - 运营制裁名单刷新（sanctions/sanctions-operator-download.ts）——R4 冻结期的属主运营命令（2026-10-10 计划 B0）：
 *    只下种子里的官方端点，经 guarded HTTP 与 ToolBroker 的 source_policy 判定，不产生预算回执。
 */

const hash = (s: string): string =>
  createHash("sha256").update(s).digest("hex").slice(0, 24);
const stableKey = (obj: unknown): string => hash(JSON.stringify(obj));
const platformCrawl4aiContract =
  platformExecutionToolContract("crawl4ai.render");
const platformTradeFairContract =
  platformExecutionToolContract("tradefair.algolia");
const platformMapYourShowContract =
  platformExecutionToolContract("mapyourshow.fetch");
const platformSanctionsContract =
  platformExecutionToolContract("sanctions.download");

function beforeExternalRequest(
  ctx: ToolContext,
): (() => Promise<void>) | undefined {
  return ctx.authorizeExternalAction
    ? () => assertToolExternalActionAuthorized(ctx)
    : undefined;
}

/** Bind an already-selected source wire to the Broker's per-wire capability. */
function sourcePhysicalWire(ctx: ToolContext, wireId: string): DispatchPhysicalWire | undefined {
  const dispatch = ctx.dispatchPhysicalWire;
  if (ctx.workspaceId === "platform" && typeof dispatch !== "function") {
    throw new ExecutionControlError("PLATFORM_EGRESS_PHYSICAL_WIRE_UNAVAILABLE");
  }
  if (ctx.signal) {
    const signal = ctx.signal;
    return (execute) => dispatch
      ? dispatch(wireId, () => execute(signal))
      : execute(signal);
  }
  return dispatch ? (execute) => dispatch(wireId, execute) : undefined;
}

const CRAWL4AI_RENDER_EMPTY_HTML = '<!doctype html><html data-crawl4ai-empty="1"><body></body></html>';
const CRAWL4AI_RENDER_TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ABORT_ERR"]);
function isWorkspaceRenderTimeout(error: unknown, ctx: ToolContext): boolean {
  if (ctx.platformEgress || ctx.workspaceId === "platform" || error instanceof ExecutionControlError || error instanceof EgressBlockedError || !error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (err.name === "ExternalToolActionDeniedError") return false;
  if (err.name === "TimeoutError" || err.name === "AbortError" || (typeof err.code === "string" && CRAWL4AI_RENDER_TIMEOUT_CODES.has(err.code))) return true;
  const cause = err.cause && typeof err.cause === "object" ? (err.cause as { name?: unknown; code?: unknown }) : null;
  return cause !== null && (cause.name === "TimeoutError" || cause.name === "AbortError" || (typeof cause.code === "string" && CRAWL4AI_RENDER_TIMEOUT_CODES.has(cause.code)));
}

function isPdfRenderUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    const p = (() => { try { return decodeURIComponent(u.pathname); } catch { return u.pathname; } })();
    return /\.pdf(?:$|\/)/iu.test(p) || [...u.searchParams.values()].some((v) => /\.pdf$/iu.test(v.trim()));
  } catch { return /\.pdf(?:[?#].*)?$/iu.test(rawUrl.trim()); }
}
function isPdfRenderContentType(headers: Record<string, string> | null | undefined): boolean {
  return Boolean(headers && typeof headers === "object" && Object.entries(headers).some(([k, v]) => k.toLowerCase() === "content-type" && typeof v === "string" && /^\s*application\/(?:x-)?pdf(?:\s*;|$)/iu.test(v)));
}

function sameCanonicalRenderUrl(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const a = URL.parse(left);
  const b = URL.parse(right);
  if (!a || !b) return false;
  a.hash = "";
  b.hash = "";
  return a.href === b.href;
}

export type Crawl4aiRenderInput = { url: string } & CrawlHtmlRenderOptions;

/** crawl4ai.render —— 渲染后原始 HTML（数字足迹/结构化收割/web_watch 用；robots 在内强制）。 */
export const crawl4aiRenderTool: Tool<Crawl4aiRenderInput, CrawlHtmlResult & { robotsBlocked?: boolean }> = {
  id: platformCrawl4aiContract.toolId,
  version: platformCrawl4aiContract.version,
  category: "fetch",
  sourceClass: "public_intelligence",
  cost: { unit: platformCrawl4aiContract.costUnit, estimatedCents: Number(platformCrawl4aiContract.estimatedCents), external: false },
  rateLimit: { rps: 4, concurrency: 10, perDomainCrawlDelayMs: 2000 },
  compliance: { sourcePolicy: "advisory", respectsRobots: true, personalData: false, allowedPurpose: ["discovery", "enrichment"], reversible: true, authRequired: false, risk: "low" },
  capabilities: { produces: ["company", "domain", "contact"], accepts: ["domain"] },
  idempotencyKey: (i) => `crawl4ai.render:${hash(i.url)}`,
  durableResultStrategy: { kind: "artifact_reference", schema: platformCrawl4aiContract.resultSchema, maxBytes: PLATFORM_CRAWL4AI_ARTIFACT_MAX_BYTES, mediaTypes: ["text/html"], privacyClass: "PERSONAL_DATA", ttlSeconds: 86_400 },
  // Platform channel crawls and platform web_watch intent sweeps parse public
  // company/organizer pages and persist only non-PII corporate signals/records;
  // the raw page itself is used transiently (no subjectless PERSONAL_DATA copy).
  transientResultScopes: ["platform_channel_crawl", "platform_intent_watch"],
  healthCheck: async () => ({ healthy: true, detail: "crawl4ai" }),
  // robots fetch and renderer dispatch both take ctx.beforePhysicalWire (D13).
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    // PDF 护栏：严禁把 .pdf 送给 Chromium 无头渲染（易触发 Crawl4AI 502 并锁死 30s 限流槽位）；以 $0 合规空 HTML 降级结算。
    if (isPdfRenderUrl(input.url)) {
      return { data: { url: input.url, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: {} }, costCents: 0, degraded: true };
    }
    const robotsDecision = await evaluateRobotsAccess(input.url, {
      ...(ctx.deferredSellerHomepage ? { deferredSellerHomepage: true } : {}),
      reserveDelay: ctx.reserveRobotsDelay,
      signal: ctx.signal,
      authorizeExternalAction: ctx.authorizeExternalAction,
      beforePhysicalWire: ctx.beforePhysicalWire,
      dispatchPhysicalWire: sourcePhysicalWire(ctx, "robots.public_http"),
      crawlRateLimitFence: ctx.crawlRateLimitFence,
    });
    if (!robotsDecision.allowed) {
      if (robotsDecision.reason === "rate_limited") {
        const rl = robotsDecision.rateLimitDecision;
        if (rl?.kind === "defer") {
          throw new CrawlRateLimitDeferredError({
            domain: rl.domain,
            nextRetryAtMs: rl.nextRetryAtMs,
            attempt: rl.attempt,
            httpStatus: rl.httpStatus,
            retryAfterMs: rl.retryAfterMs,
          });
        }
      }
      // robots 禁抓 → 合规放弃（不换 UA）。空 HTML 返回，不计费。
      return { data: { url: input.url, html: "", headers: {}, robotsBlocked: true }, costCents: 0 };
    }
    let r: CrawlHtmlResult;
    const isPlatformEgress = Boolean(ctx.platformEgress || ctx.workspaceId === "platform");
    const resolveOpts = {
      skipRedirectResolution: isPlatformEgress || sameCanonicalRenderUrl(ctx.preResolvedRenderUrl, input.url),
      seedRobotsChecked: true,
      renderedFinalUrls: ctx.renderedFinalUrls,
      scope: ctx.publicHttpScope,
      reserveRobotsDelay: ctx.reserveRobotsDelay,
    };
    const hasRenderOpts =
      input.spaMode !== undefined ||
      input.waitUntil !== undefined ||
      input.removeOverlayElements !== undefined ||
      input.removeConsentPopups !== undefined ||
      input.delayBeforeReturnHtmlSeconds !== undefined;
    try {
      r = hasRenderOpts
        ? await crawlHtml(input.url, () => assertToolExternalActionAuthorized(ctx), undefined, ctx.beforePhysicalWire, sourcePhysicalWire(ctx, "crawl4ai.render.dispatch"), ctx.workspaceId, undefined, { spaMode: input.spaMode, waitUntil: input.waitUntil, removeOverlayElements: input.removeOverlayElements, removeConsentPopups: input.removeConsentPopups, delayBeforeReturnHtmlSeconds: input.delayBeforeReturnHtmlSeconds }, ctx.signal, resolveOpts)
        : await crawlHtml(input.url, () => assertToolExternalActionAuthorized(ctx), undefined, ctx.beforePhysicalWire, sourcePhysicalWire(ctx, "crawl4ai.render.dispatch"), ctx.workspaceId, undefined, undefined, ctx.signal, resolveOpts);
    } catch (error) {
      ctx.signal?.throwIfAborted();
      if (error instanceof Crawl4aiRobotsDisallowedError) {
        return { data: { url: error.finalUrl, html: "", headers: {}, robotsBlocked: true }, costCents: 0 };
      }
      if (error instanceof Crawl4aiPdfBlockedError) {
        return { data: { url: error.finalUrl, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: error.headers }, costCents: 0, degraded: true };
      }
      if (error instanceof Crawl4aiDuplicateFinalUrlError) {
        return { data: { url: error.finalUrl, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: {} }, costCents: 0, degraded: true };
      }
      if (isWorkspaceRenderTimeout(error, ctx)) return { data: { url: input.url, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: {} }, costCents: 0, degraded: true };
      throw error;
    }
    if (isPdfRenderUrl(r.url) || isPdfRenderContentType(r.headers)) {
      return { data: { url: r.url, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: r.headers }, costCents: 0, degraded: true };
    }
    if (!ctx.platformEgress && ctx.workspaceId !== "platform" && !/^\s*<(?:!doctype\s+html\b|[a-z][a-z0-9:-]*\b)/i.test(r.html)) {
      return { data: { url: r.url, html: CRAWL4AI_RENDER_EMPTY_HTML, headers: r.headers }, costCents: 0, degraded: true };
    }
    return {
      data: r,
      costCents: ctx.platformEgress || ctx.workspaceId === "platform" ? 1 : 0,
      provenance: { sourceUrl: r.url, fetchedAt: new Date().toISOString(), contentHash: hash(r.html), parserVersion: "crawl4ai/1" },
    };
  },
};

export interface HttpGetInput {
  url: string;
  method?: "GET" | "HEAD";
  timeoutMs?: number;
  /** Require robots approval for the initial page and each admitted redirect. */
  respectRobots?: true;
  /**
   * 联系图片 OCR 安全下载模式（仅在 `CONTACT_IMAGE_OCR_ENABLED` 开启时由官网联系链路调用）：
   * 限制 Content-Type 为允许图片类型、字节上限 512KB、并将字节与响应头编码为 UTF-8 JSON 信封返回。
   */
  imageOcrFetch?: true;
  /** 附加请求头（结构化端点需要的 UA/Accept 等）。 */
  headers?: Record<string, string>;
}
export interface HttpGetOutput {
  status: number;
  ok: boolean;
  /** The bounded Tool result is normalized UTF-8 text; future artifact storage uses this exact media type. */
  mediaType: "text/plain";
  /** GET 时的响应体文本（HEAD 恒空）。 */
  text: string;
  /** 重定向后最终落地 URL（careers 探测等证据记录用）。 */
  finalUrl?: string;
  /** SSRF 护栏拦截原因（命中则未发生出网）。 */
  blocked?: string;
}

const MAX_REDIRECT_HOPS = 3;
export const HTTP_GET_ARTIFACT_MEDIA_TYPE = "text/plain" as const;
export const MAX_SANCTIONS_DOWNLOAD_ARTIFACT_BYTES =
  PLATFORM_SANCTIONS_ARTIFACT_MAX_BYTES;
const SANCTIONS_DOWNLOAD_MEDIA_TYPES = new Set(["application/xml", "text/xml"]);

function canonicalSanctionsMediaType(value: string | null): string | null {
  if (!value) return null;
  const canonical = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return SANCTIONS_DOWNLOAD_MEDIA_TYPES.has(canonical) ? canonical : null;
}

/**
 * http.get —— 标的站点的轻量 GET/HEAD（sitemap/careers 探测）。SSRF 护栏在内强制：
 * 初始 URL + **每一跳重定向目标**都先解析为公网 IP，且实际 socket 固定到该 IP；
 * Host/TLS SNI 仍使用原域名，既关闭 DNS rebinding/TOCTOU，也保持证书校验。
 */
export const httpGetTool: Tool<HttpGetInput, HttpGetOutput> = {
  id: "http.get",
  version: "1.0.0",
  category: "fetch",
  sourceClass: "public_intelligence",
  cost: { unit: "request", estimatedCents: 0, external: false },
  rateLimit: { rps: 20, concurrency: 25, perDomainCrawlDelayMs: 1000 }, // 40% tenant share: 8 rps / 10 conc
  compliance: {
    sourcePolicy: "advisory",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["domain"], accepts: ["domain"] },
  idempotencyKey: (i) =>
    `http.get:${stableKey({
      url: i.url,
      method: i.method ?? "GET",
      ...(i.respectRobots ? { respectRobots: true } : {}),
      ...(i.imageOcrFetch ? { imageOcrFetch: true } : {}),
    })}`,
  durableResultStrategy: {
    kind: "artifact_reference",
    schema: "http-get/v1",
    maxBytes: 3_000_000,
    mediaTypes: [HTTP_GET_ARTIFACT_MEDIA_TYPE],
    privacyClass: "PERSONAL_DATA",
    ttlSeconds: 86_400,
  },
  healthCheck: async () => ({ healthy: true, detail: "fetch" }),
  discoveryV3SingleWireTimeoutMs: PUBLIC_HTTP_TIMEOUT_MAX_MS,
  executeDiscoveryV3: executeHttpGetNative,
  // One guarded request; every redirect hop calls ctx.beforePhysicalWire (D13).
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    const avatar = avatarReadFor(input);
    const avatarError = avatar ? new Error("AVATAR_FETCH") : undefined;
    try {
      if (avatar && (!ctx.authorizeExternalAction || !ctx.crawlRateLimitFence ||
          !ctx.reserveRobotsDelay || !input.respectRobots || ctx.taskContractId !== 'contact.find_decision_makers' ||
          ctx.artifactSubject?.subjectType !== 'company')) throw Error('AVATAR_DENIED');
      const resolve = ctx.buyerWebsiteDohCache ? (url: string) =>
        resolvePublicHttpUrl(url, { dohCache: ctx.buyerWebsiteDohCache, signal: ctx.signal }) : undefined;
      const checkRobots = async (url: string) => {
        const decision = await evaluateRobotsAccess(url, {
          ...(avatar?.image ? { avatarImage: true } : {}),
          resolve,
          scope: !resolve && ctx.publicHttpScope?.workspaceId === ctx.workspaceId && ctx.publicHttpScope.purpose === ctx.taskContractId ? ctx.publicHttpScope : undefined,
          reserveDelay: ctx.reserveRobotsDelay,
          signal: ctx.signal,
          authorizeExternalAction: ctx.authorizeExternalAction,
          beforePhysicalWire: ctx.beforePhysicalWire,
          dispatchPhysicalWire: sourcePhysicalWire(ctx, "robots.public_http"),
          crawlRateLimitFence: ctx.crawlRateLimitFence,
        });
        if (!decision.allowed) {
          if (decision.reason === "rate_limited") {
            const rl = decision.rateLimitDecision;
            if (rl?.kind === "defer") {
              throw new CrawlRateLimitDeferredError({
                domain: rl.domain,
                nextRetryAtMs: rl.nextRetryAtMs,
                attempt: rl.attempt,
                httpStatus: rl.httpStatus,
                retryAfterMs: rl.retryAfterMs,
              });
            }
          }
          throw new EgressBlockedError("robots_disallowed");
        }
        if (avatar) {
          if (!decision.robotsExplicitlyAllowed || !decision.robotsBasis || decision.crossSiteTargetDomain ||
              (decision.crawlDelayMs ?? 0) > 30_000) throw Error('AVATAR_DENIED');
          if ((decision.crawlDelayMs ?? 0) < avatar.delayMs) {
            await ctx.reserveRobotsDelay!(url, avatar.delayMs, Date.now());
          }
          if ((await ctx.crawlRateLimitFence!.check(url)).active || !cachedExplicitRobotsPermission(new URL(url), avatar.image)) {
            throw Error('AVATAR_DENIED');
          }
        }
      };
      if (input.respectRobots) await checkRobots(input.url);
      const admit = ctx.admitContactRedirect;
      const stripHash = (u: URL): string => {
        const copy = new URL(u.href);
        copy.hash = "";
        return copy.href;
      };
      const initialUrl = URL.parse(input.url);
      let previousUrl: URL | null = initialUrl;
      const visited = new Set<string>(initialUrl ? [stripHash(initialUrl)] : []);
      const beforeRedirect = !avatar && input.respectRobots && admit ? async (url: string) => {
        const next = URL.parse(url);
        if (!initialUrl || !next) {
          throw new EgressBlockedError('contact_redirect_outside_website');
        }
        let target = next;
        let rewrittenHref: string | undefined;
        if (next.protocol === 'http:') {
          const rewritten = rewriteSameSiteHttpRedirectToHttps(previousUrl ?? initialUrl, next, 'page');
          if (!rewritten || visited.has(rewritten)) {
            throw new EgressBlockedError('contact_redirect_outside_website');
          }
          target = new URL(rewritten);
          rewrittenHref = target.href;
        }
        if (
          target.protocol !== 'https:' ||
          !isAdmissibleSameSiteRedirect(initialUrl, target) ||
          !isAdmissibleSameSiteRedirect(previousUrl ?? initialUrl, target)
        ) {
          throw new EgressBlockedError('contact_redirect_outside_website');
        }
        await admit(target.href);
        const robotsStartedAt = Date.now();
        await checkRobots(target.href);
        const robotsWaitMs = resolve ? Date.now() - robotsStartedAt : undefined;
        previousUrl = target;
        visited.add(stripHash(target));
        if (robotsWaitMs !== undefined || rewrittenHref) {
          return {
            ...(robotsWaitMs !== undefined ? { robotsWaitMs } : {}),
            ...(rewrittenHref ? { rewriteUrl: rewrittenHref } : {}),
          };
        }
      } : undefined;
      const isImageFetch = input.imageOcrFetch === true;
      const res = await requestPublicHttp(
        input.url,
        {
          method: isImageFetch ? "GET" : input.method ?? "GET",
          headers: {
            "User-Agent": HTTP_GET_UA,
            ...(isImageFetch ? { Accept: IMAGE_OCR_ACCEPT_HEADER } : {}),
            ...(avatar ? { Accept: avatar.image ? 'image/webp,image/png,image/jpeg,image/avif' : 'text/html' } : {}),
            ...input.headers,
          },
          timeoutMs: isImageFetch
            ? Math.min(input.timeoutMs ?? CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS, CONTACT_IMAGE_DOWNLOAD_TIMEOUT_MS)
            : input.timeoutMs ?? 15_000,
          maxBytes: avatar?.image ? 2_500_000 : isImageFetch ? MAX_CONTACT_IMAGE_BYTES : MAX_HTTP_GET_ARTIFACT_BYTES,
          maxRedirects: (input.respectRobots || ctx.publicHttpScope) && !beforeRedirect ? 0 : beforeRedirect ? SAME_SITE_REDIRECT_MAX_HOPS : MAX_REDIRECT_HOPS,
        },
        {
          scope: input.respectRobots && !resolve && ctx.publicHttpScope?.workspaceId === ctx.workspaceId &&
            ctx.publicHttpScope.purpose === ctx.taskContractId ? ctx.publicHttpScope : undefined,
          beforeRedirect,
          resolver: resolve,
          signal: ctx.signal,
          authorizeExternalAction: ctx.authorizeExternalAction,
          beforePhysicalWire: ctx.beforePhysicalWire,
        },
      );
      if (isImageFetch) {
        if (!res.ok) {
          return {
            data: {
              status: res.status,
              ok: false,
              mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE,
              text: "",
              finalUrl: res.finalUrl,
            },
            costCents: 0,
          };
        }
        const normalizedMime = normalizeImageMimeType(res.headers["content-type"]);
        if (!normalizedMime) {
          return {
            data: {
              status: 0,
              ok: false,
              mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE,
              text: "",
              blocked: "invalid_image_content_type",
            },
            costCents: 0,
          };
        }
        return {
          data: {
            status: res.status,
            ok: true,
            mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE,
            text: encodeImageOcrHttpEnvelope({
              v: 1,
              contentType: normalizedMime,
              lastModified: res.headers["last-modified"] ?? null,
              bytesBase64: res.body.toString("base64"),
            }),
            finalUrl: res.finalUrl,
          },
          provenance: {
            sourceUrl: res.finalUrl,
            fetchedAt: new Date().toISOString(),
            parserVersion: "http-get/v1",
          },
          costCents: 0,
        };
      }
      if (input.respectRobots) {
        const antiBot = classifyAntiBotResponse({
          status: res.status,
          headers: res.headers,
          body: avatar?.image ? "" : res.text,
          url: res.finalUrl,
        });
        if (antiBot.kind === "TRUE_RATE_LIMIT") {
          if (ctx.crawlRateLimitFence) {
            const rl = await ctx.crawlRateLimitFence.recordRateLimit(res.finalUrl, {
              httpStatus: res.status,
              retryAfterMs: antiBot.retryAfterMs,
            });
            if (rl.kind === "defer") {
              throw new CrawlRateLimitDeferredError({
                domain: rl.domain,
                nextRetryAtMs: rl.nextRetryAtMs,
                attempt: rl.attempt,
                httpStatus: rl.httpStatus,
                retryAfterMs: rl.retryAfterMs,
              });
            }
          }
        } else if (
          antiBot.kind === "CAPTCHA_OR_LOGIN_WALL" ||
          antiBot.kind === "JS_CHALLENGE"
        ) {
          if (avatar) throw Error('AVATAR_DENIED');
          const blockedCode =
            antiBot.kind === "JS_CHALLENGE"
              ? "waf_js_challenge"
              : antiBot.blockSignal === "login_wall"
                ? "waf_login_wall"
                : "waf_captcha";
          return {
            data: {
              status: res.status,
              ok: false,
              mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE,
              text: "",
              finalUrl: res.finalUrl,
              blocked: blockedCode,
            },
            costCents: 0,
          };
        } else if (avatar && antiBot.kind !== "ORDINARY_ERROR_OR_OK") {
          throw Error('AVATAR_DENIED');
        } else if (res.ok && antiBot.kind === "ORDINARY_ERROR_OR_OK" && ctx.crawlRateLimitFence) {
          await ctx.crawlRateLimitFence.clearOnSuccess(res.finalUrl).catch(() => undefined);
        }
      }
      if (avatar) {
        const mime = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
        if (!res.ok || res.status !== 200 || res.finalUrl !== input.url || !mime ||
            (avatar.image ? !['image/webp', 'image/png', 'image/jpeg', 'image/avif'].includes(mime) : mime !== 'text/html')) {
          throw Error('AVATAR_FETCH');
        }
        avatar.accept(avatar.image ? res.body : Buffer.from(httpGetResult(res, 'GET').data.text));
        return { data: { status: 200, ok: true, mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE, text: '' }, costCents: 0 };
      }
      return httpGetResult(res, input.method);
    } catch (error) {
      // Never include the supplier's signed URL or response in a tool trace.
      if (avatarError) throw avatarError;
      if (error instanceof EgressBlockedError) {
        return {
          data: {
            status: 0,
            ok: false,
            mediaType: HTTP_GET_ARTIFACT_MEDIA_TYPE,
            text: "",
            blocked: error.code,
          },
          costCents: 0,
        };
      }
      throw error;
    }
  },
};

export type WikidataEntityInput =
  | { op: "search"; name: string; limit?: number }
  | { op: "get"; qids: string[]; props?: string };
export interface WikidataEntityOutput {
  search?: WikidataEntitySummary[];
  entities?: Record<string, RawEntity>;
}

/** wikidata.entity —— Wikidata REST（wbsearchentities/wbgetentities，富集用）。 */
export const wikidataEntityTool: Tool<
  WikidataEntityInput,
  WikidataEntityOutput
> = {
  id: "wikidata.entity",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 2, concurrency: 2 },
  compliance: {
    sourcePolicy: "required",
    policyDomain: "www.wikidata.org",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: {
    produces: ["company", "relation"],
    accepts: ["keywords"],
    enrichesOnly: true,
  },
  idempotencyKey: (i) => `wikidata.entity:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["wikidata.entity"],
  },
  healthCheck: async () => ({ healthy: true, detail: "wikidata-api" }),
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    const beforeRequest = beforeExternalRequest(ctx);
    if (input.op === "search") {
      return {
        data: {
          search: await wikidataSearchEntity(
            input.name, input.limit, beforeRequest, ctx.beforePhysicalWire,
          ),
        },
        costCents: 0,
      };
    }
    return {
      data: {
        entities: await wikidataGetEntities(
          input.qids,
          input.props,
          beforeRequest,
          ctx.beforePhysicalWire,
        ),
      },
      costCents: 0,
    };
  },
};

export type GleifFetchInput =
  | { op: "search"; name: string; country?: string; limit?: number }
  | { op: "directParent"; lei: string }
  | { op: "ultimateParent"; lei: string };
export interface GleifFetchOutput {
  records?: GleifRecord[];
  parent?: GleifParent | null;
}

/** gleif.fetch —— GLEIF LEI API（法律身份/母子关系富集，CC0）。 */
export const gleifFetchTool: Tool<GleifFetchInput, GleifFetchOutput> = {
  id: "gleif.fetch",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 2, concurrency: 2 },
  compliance: {
    sourcePolicy: "required",
    policyDomain: "api.gleif.org",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: {
    produces: ["company", "relation"],
    accepts: ["lei", "keywords"],
    enrichesOnly: true,
  },
  idempotencyKey: (i) => `gleif.fetch:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["gleif.fetch"],
  },
  healthCheck: async () => ({ healthy: true, detail: "gleif" }),
  execute: async (input, ctx) => {
    const beforeRequest = beforeExternalRequest(ctx);
    if (input.op === "search") {
      return {
        data: {
          records: await searchLeiRecords(
            { name: input.name, country: input.country, limit: input.limit },
            beforeRequest,
          ),
        },
        costCents: 0,
      };
    }
    const parent =
      input.op === "directParent"
        ? await getDirectParent(input.lei, beforeRequest)
        : await getUltimateParent(input.lei, beforeRequest);
    return { data: { parent }, costCents: 0 };
  },
};

export type TedSearchInput = {
  kind: "award" | "contract";
  params: SearchAwardParams;
};
export interface TedSearchOutput {
  awards?: TedAwardNotice[];
  notices?: TedContractNotice[];
}

/** ted.search —— TED v3 官方 Search API（中标发现 + 招标 intent；CC BY 4.0 署名义务）。 */
export const tedSearchTool: Tool<TedSearchInput, TedSearchOutput> = {
  id: "ted.search",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "public_intelligence",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 2 },
  // personalData:true —— notice 可含具名联系人（绿字段抽取已隔离，元数据仍如实标注，与 source_policy 行一致）。
  // 'intent'：招标 intent 投影（TENDER_PUBLISHED）以该用途经本工具（旧 §8.8 门显式列 intent）。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "api.ted.europa.eu",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment", "intent"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: {
    produces: ["company", "trade_record"],
    accepts: ["keywords"],
  },
  idempotencyKey: (i) => `ted.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: SOURCE_RESULT_PROJECTION_SCHEMAS["ted.search"],
  },
  durableReplayResult: (result) => ({
    data: {
      ...(result.data.awards
        ? {
            awards: result.data.awards.slice(0, 4).map((notice) => ({
              publicationNumber: notice.publicationNumber,
              publicationDate: notice.publicationDate,
              noticeType: notice.noticeType,
              formType: notice.formType,
              cpvCodes: notice.cpvCodes.slice(0, 64),
              ...(notice.totalValue !== undefined ? { totalValue: notice.totalValue } : {}),
              ...(notice.totalValueCurrency ? { totalValueCurrency: notice.totalValueCurrency } : {}),
              ...(notice.noticeTitle ? { noticeTitle: notice.noticeTitle.slice(0, 500) } : {}),
              ...(notice.lotTitles?.length
                ? { lotTitles: notice.lotTitles.slice(0, 16).map((t) => t.slice(0, 300)) }
                : {}),
              ...(notice.lotDescriptions?.length
                ? { lotDescriptions: notice.lotDescriptions.slice(0, 8).map((d) => d.slice(0, 600)) }
                : {}),
              buyerNames: notice.buyerNames.slice(0, 64),
              buyerCountries: notice.buyerCountries.slice(0, 64),
              ...(notice.buyerCities?.length ? { buyerCities: notice.buyerCities.slice(0, 32) } : {}),
              ...(notice.buyerInternetAddresses?.length
                ? { buyerInternetAddresses: notice.buyerInternetAddresses.slice(0, 16) }
                : {}),
              ...(notice.buyerEmails?.length ? { buyerEmails: notice.buyerEmails.slice(0, 16) } : {}),
              winners: notice.winners.slice(0, 16).map((winner) => ({
                name: winner.name,
                country: winner.country,
                identifier: winner.identifier,
                internetAddress: winner.internetAddress,
                city: winner.city,
                ...(winner.size ? { size: winner.size } : {}),
              })),
            })),
          }
        : {}),
      ...(result.data.notices
        ? {
            notices: result.data.notices.slice(0, 32).map((notice) => ({
              publicationNumber: notice.publicationNumber,
              publicationDate: notice.publicationDate,
              publicationDateIso: notice.publicationDateIso,
              noticeType: notice.noticeType,
              cpvCodes: notice.cpvCodes.slice(0, 64),
              ...(notice.totalValue !== undefined ? { totalValue: notice.totalValue } : {}),
              ...(notice.totalValueCurrency ? { totalValueCurrency: notice.totalValueCurrency } : {}),
              ...(notice.noticeTitle ? { noticeTitle: notice.noticeTitle.slice(0, 500) } : {}),
              ...(notice.lotTitles?.length
                ? { lotTitles: notice.lotTitles.slice(0, 8).map((t) => t.slice(0, 200)) }
                : {}),
              ...(notice.lotDescriptions?.length
                ? { lotDescriptions: notice.lotDescriptions.slice(0, 4).map((d) => d.slice(0, 400)) }
                : {}),
              buyerNames: notice.buyerNames.slice(0, 64),
              buyerCountries: notice.buyerCountries.slice(0, 64),
              ...(notice.buyerCities?.length ? { buyerCities: notice.buyerCities.slice(0, 16) } : {}),
              ...(notice.buyerInternetAddresses?.length
                ? { buyerInternetAddresses: notice.buyerInternetAddresses.slice(0, 8) }
                : {}),
              ...(notice.buyerEmails?.length ? { buyerEmails: notice.buyerEmails.slice(0, 8) } : {}),
              deadlines: notice.deadlines.slice(0, 64),
              ...(notice.deadlineIsos?.length ? { deadlineIsos: notice.deadlineIsos.slice(0, 64) } : {}),
              ...(notice.latestDeadlineIso ? { latestDeadlineIso: notice.latestDeadlineIso } : {}),
            })),
          }
        : {}),
    },
    costCents: result.costCents,
    degraded: result.degraded,
  }),
  healthCheck: async () => ({ healthy: true, detail: "ted" }),
  discoveryV3SingleWireTimeoutMs: TED_NATIVE_TIMEOUT_MS,
  discoveryV3CompanyOnly: (input) =>
    input.kind === "award" && !input.params.publicationNumber,
  executeDiscoveryV3: executeTedNative,
  execute: async (input, ctx) => {
    const beforeRequest = beforeExternalRequest(ctx);
    if (input.kind === "award") {
      return {
        data: { awards: await searchAwardNotices(input.params, beforeRequest) },
        costCents: 0,
      };
    }
    return {
      data: {
        notices: await searchContractNotices(input.params, beforeRequest),
      },
      costCents: 0,
    };
  },
};

export type OpenFdaSearchInput =
  | { kind: "registration"; params: RegistrationSearchParams }
  | { kind: "510k"; params: Search510kParams };
export interface OpenFdaSearchOutput {
  establishments?: OpenFdaEstablishment[];
  clearances?: Fda510kClearance[];
}

/** openfda.search —— openFDA 官方 API（器械注册发现 + 510k intent；CC0，「注册≠核准」红线由调用方文案守）。 */
export const openFdaSearchTool: Tool<OpenFdaSearchInput, OpenFdaSearchOutput> =
  {
    id: "openfda.search",
    version: "1.0.0",
    category: "structured_source",
    sourceClass: "public_intelligence",
    cost: { unit: "call", estimatedCents: 0, external: true },
    rateLimit: { rps: 1, concurrency: 2 },
    // personalData:true —— registrationlisting 可含具名 us_agent/contact（不入绿库由 provider 抽取面守）。
    // 'intent'：510k 清关 intent 投影（FDA_CLEARANCE）以该用途经本工具。
    compliance: {
      sourcePolicy: "required",
      policyDomain: "api.fda.gov",
      respectsRobots: false,
      personalData: true,
      allowedPurpose: ["discovery", "enrichment", "intent"],
      reversible: true,
      authRequired: false,
      risk: "low",
    },
    capabilities: { produces: ["company"], accepts: ["keywords"] },
    idempotencyKey: (i) => `openfda.search:${stableKey(i)}`,
    durableResultStrategy: {
      kind: "typed_projection",
      schema: SOURCE_RESULT_PROJECTION_SCHEMAS["openfda.search"],
    },
    durableReplayResult: (result) => ({
      data: {
        ...(result.data.establishments
          ? {
              establishments: result.data.establishments
                .slice(0, 12)
                .map((record) => ({
                  registrationNumber: record.registrationNumber,
                  feiNumber: record.feiNumber,
                  name: record.name,
                  country: record.country,
                  city: record.city,
                  stateCode: record.stateCode,
                  ...(record.addressLine1 ? { addressLine1: record.addressLine1 } : {}),
                  ...(record.addressLine2 ? { addressLine2: record.addressLine2 } : {}),
                  ...(record.postalCode ? { postalCode: record.postalCode } : {}),
                  statusCode: record.statusCode,
                  ...(record.regExpiryDateYear ? { regExpiryDateYear: record.regExpiryDateYear } : {}),
                  ...(record.kNumber ? { kNumber: record.kNumber } : {}),
                  ...(record.proprietaryNames?.length
                    ? { proprietaryNames: record.proprietaryNames.slice(0, 32) }
                    : {}),
                  establishmentTypes: record.establishmentTypes.slice(0, 64),
                  ...(record.companyRoles?.length ? { companyRoles: record.companyRoles.slice(0, 16) } : {}),
                  ...(record.isSpecificationDeveloper ? { isSpecificationDeveloper: true } : {}),
                  initialImporter: record.initialImporter,
                  productCodes: record.productCodes.slice(0, 64),
                  deviceFacts: record.deviceFacts,
                  deviceNames: record.deviceNames.slice(0, 64),
                  ownerOperatorNumbers: record.ownerOperatorNumbers.slice(
                    0,
                    64,
                  ),
                  createdDate: record.createdDate,
                  ...(record.officialCorrespondent
                    ? { officialCorrespondent: record.officialCorrespondent }
                    : {}),
                })),
            }
          : {}),
        ...(result.data.clearances
          ? {
              clearances: result.data.clearances.slice(0, 12).map((record) => ({
                kNumber: record.kNumber,
                applicant: record.applicant,
                country: record.country,
                productCode: record.productCode,
                decisionDateIso: record.decisionDateIso,
                decisionCode: record.decisionCode,
                deviceName: record.deviceName,
                deviceFacts: record.deviceFacts,
              })),
            }
          : {}),
      },
      costCents: result.costCents,
      degraded: result.degraded,
    }),
    healthCheck: async () => ({ healthy: true, detail: "openfda" }),
    execute: async (input, ctx) => {
      const beforeRequest = beforeExternalRequest(ctx);
      if (input.kind === "registration") {
        return {
          data: {
            establishments: await searchRegistrations(
              input.params,
              beforeRequest,
            ),
          },
          costCents: 0,
        };
      }
      return {
        data: {
          clearances: await search510kClearances(input.params, beforeRequest),
        },
        costCents: 0,
      };
    },
  };

export type CompaniesHouseInput =
  | { op: "search"; query: string; limit?: number; boundedRegistryDiscovery?: true }
  | { op: "profile"; companyNumber: string; boundedRegistryDiscovery?: true }
  | { op: "corporate_controllers"; companyNumber: string }
  | { op: "officers"; companyNumber: string; limit?: number };
export interface CompaniesHouseOutput extends Partial<ChPscSummary> {
  companies?: ChCompanyHit[];
  profile?: ChCompanyProfile;
  officers?: ChOfficer[];
}

/**
 * companies_house.search —— UK Companies House 官方注册处 API（Basic auth；董事 = 具名经济买家）。
 * required 治理：董事 = 🔴 具名个人（GDPR）→ personalData=true → §8.8 用途门 fail-closed（未登记/
 * SUSPENDED/用途不符即拒）。authRequired=true（key 走 env，业务码不见）。数据最小化在 adapter 层。
 */
export const companiesHouseSearchTool: Tool<
  CompaniesHouseInput,
  CompaniesHouseOutput
> = {
  id: "companies_house.search",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 2, concurrency: 2 },
  // personalData:true —— officers 是具名董事（GDPR）；数据最小化（无 DOB/国籍/住址）在 adapter 层强制。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "api.company-information.service.gov.uk",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: true,
    risk: "low",
  },
  capabilities: { produces: ["contact", "company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `companies_house.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["companies_house.search"],
  },
  healthCheck: async () => ({ healthy: true, detail: "companies-house" }),
  discoveryV3SingleWireTimeoutMs: CH_COMPANY_SEARCH_NATIVE_TIMEOUT_MS,
  discoveryV3CompanyOnly: (input) => input.op === "search",
  executeDiscoveryV3: executeCompaniesHouseNative,
  execute: async (input, ctx) => {
    const beforeRequest = beforeExternalRequest(ctx);
    if (input.op === "profile") {
      const profile = await getCompanyProfile(input.companyNumber, {
        beforeRequest, signal: ctx.signal, boundedRegistryDiscovery: input.boundedRegistryDiscovery,
      });
      return { data: profile ? { profile } : {}, costCents: 0 };
    }
    if (input.op === "corporate_controllers") {
      const summary = await readSignificantControl(input.companyNumber, { beforeRequest, signal: ctx.signal });
      return { data: summary ?? {}, costCents: 0 };
    }
    if (input.op === "search") {
      return {
        data: {
          companies: await searchCompanies(input.query, input.limit, {
            beforeRequest, signal: ctx.signal, boundedRegistryDiscovery: input.boundedRegistryDiscovery,
          }),
        },
        costCents: 0,
      };
    }
    return {
      data: {
        officers: await listOfficers(input.companyNumber, input.limit, {
          beforeRequest, signal: ctx.signal,
        }),
      },
      costCents: 0,
    };
  },
};

export type InpiRneInput = { op: "search"; query: string; limit?: number };
export interface InpiRneOutput {
  companies?: FrCompanyHit[];
}

/**
 * inpi_rne.search —— 法国 dirigeants（经开放政务网关 API Recherche d'entreprises，数据源 = INPI RNE + Sirene）。
 * required 治理：dirigeant = 🔴 具名个人（GDPR）→ personalData=true → §8.8 用途门 fail-closed（未登记/
 * SUSPENDED/用途不符即拒）。**开放 API 无鉴权**（authRequired=false）。数据最小化（无 DOB/国籍）在 adapter 层。
 */
export const inpiRneSearchTool: Tool<InpiRneInput, InpiRneOutput> = {
  id: "inpi_rne.search",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 1 },
  // personalData:true —— dirigeants 是具名负责人（GDPR）；数据最小化（无 DOB/国籍/住址）在 adapter 层强制。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "recherche-entreprises.api.gouv.fr",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["contact", "company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `inpi_rne.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["inpi_rne.search"],
  },
  healthCheck: async () => ({ healthy: true, detail: "inpi-rne" }),
  execute: async (input, ctx) => ({
    data: {
      companies: await searchCompaniesWithDirigeants(input.query, input.limit, {
        signal: ctx.signal,
        beforeRequest: beforeExternalRequest(ctx),
      }),
    },
    costCents: 0,
  }),
};

/** tradefair.algolia —— RX 展会参展商（Algolia 托管搜索）。⚠️ ToS 灰偏红源（trade-fair-intelligence.md §0）——
 *  required 治理：source_policy 行是显性风险登记点，SUSPENDED 即全链停抓。 */
export const tradeFairAlgoliaTool: Tool<
  TradeFairAlgoliaInput,
  TradeFairAlgoliaOutput
> = {
  id: platformTradeFairContract.toolId,
  version: platformTradeFairContract.version,
  category: "structured_source",
  sourceClass: "industry_data",
  cost: {
    unit: platformTradeFairContract.costUnit,
    estimatedCents: Number(platformTradeFairContract.estimatedCents),
    external: true,
  },
  rateLimit: { rps: 1, concurrency: 2 },
  // personalData:true —— 参展商记录可内联联系人邮箱/电话。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "algolia.net",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery"],
    reversible: true,
    authRequired: false,
    risk: "medium",
  },
  capabilities: { produces: ["company", "contact"], accepts: ["keywords"] },
  idempotencyKey: (i) => isTradeFairAlgoliaPage(i)
    ? `tradefair.algolia.page:${stableKey(i)}`
    : `tradefair.algolia:${stableKey({ appId: i.cfg.appId, index: i.cfg.indexName, edition: i.cfg.eventEditionId, limit: i.limit })}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["tradefair.algolia"],
  },
  healthCheck: async () => ({ healthy: true, detail: "algolia" }),
  discoveryV3SingleWireTimeoutMs: ALGOLIA_PAGE_NATIVE_TIMEOUT_MS,
  discoveryV3CompanyOnly: isTradeFairAlgoliaPage,
  executeDiscoveryV3: executeAlgoliaNative,
  // Every Algolia page calls ctx.beforePhysicalWire before its POST (D13).
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    if (!("cfg" in input)) throw new Error("ALGOLIA_LEGACY_CONFIG_REQUIRED");
    return {
      data: {
        exhibitors: await queryAlgoliaExhibitors(
          input.cfg,
          input.limit,
          beforeExternalRequest(ctx),
          ctx.beforePhysicalWire,
          sourcePhysicalWire(ctx, "tradefair.algolia.page"),
        ),
      },
      costCents: 0,
    };
  },
};

export interface MapYourShowFetchInput {
  /** 形如 "<show>.mapyourshow.com"（调用方已校验）。 */
  host: string;
  limit?: number;
}
export interface MysRawHit {
  fields?: {
    exhid_l?: string;
    exhname_t?: string;
    exhdesc_t?: string;
    boothsdisplay_la?: string[];
    hallid_la?: string[];
  };
}

/** mapyourshow.fetch —— MYS 展会参展商 JSON（无鉴权 ColdFusion 后端；required 治理登记）。 */
export const mapYourShowFetchTool: Tool<
  MapYourShowFetchInput,
  { hits: MysRawHit[] }
> = {
  id: platformMapYourShowContract.toolId,
  version: platformMapYourShowContract.version,
  category: "structured_source",
  sourceClass: "industry_data",
  cost: {
    unit: platformMapYourShowContract.costUnit,
    estimatedCents: Number(platformMapYourShowContract.estimatedCents),
    external: true,
  },
  rateLimit: { rps: 1, concurrency: 2 },
  compliance: {
    sourcePolicy: "required",
    policyDomain: "mapyourshow.com",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery"],
    reversible: true,
    authRequired: false,
    risk: "medium",
  },
  capabilities: { produces: ["company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `mapyourshow.fetch:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["mapyourshow.fetch"],
  },
  healthCheck: async () => ({ healthy: true, detail: "mapyourshow" }),
  // One guarded request that takes ctx.beforePhysicalWire (D13).
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    const base = `https://${input.host}/8_0`;
    const limit = input.limit === undefined
      ? PLATFORM_MAPYOURSHOW_OUTPUT_ITEM_MAX
      : boundedPlatformAcquisitionFetchLimit(input.limit);
    const url = `${base}/ajax/remote-proxy.cfm?action=search&searchtype=exhibitor&searchterm=&pageID=1&perpage=${limit}`;
    // IIS 对裸请求 403：带浏览器 UA + XHR 头 + 同源 Referer（与站点前端一致的公开端点访问方式）。
    const res = await requestPublicHttp(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        Referer: `${base}/explore/exhibitor-gallery.cfm`,
      },
      timeoutMs: 30_000,
      maxBytes: PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES,
      maxRedirects: 0,
    }, {
      authorizeExternalAction: ctx.authorizeExternalAction,
      beforePhysicalWire: ctx.beforePhysicalWire,
      dispatchPhysicalWire: sourcePhysicalWire(ctx, "mapyourshow.fetch"),
    });
    if (!res.ok)
      throw new Error(`mapyourshow ${res.status}: ${res.text.slice(0, 160)}`);
    const json = decodeJsonBytes<{
      DATA?: { results?: { exhibitor?: { hit?: MysRawHit[] } } };
    }>(res.body, "MAPYOURSHOW_RESPONSE_INVALID");
    const hits = json?.DATA?.results?.exhibitor?.hit ?? [];
    if (!Array.isArray(hits)) throw new Error("MAPYOURSHOW_RESPONSE_INVALID");
    if (hits.length > limit) {
      throw new Error("MAPYOURSHOW_RESPONSE_ITEM_BOUND_EXCEEDED");
    }
    return {
      data: { hits },
      costCents: 0,
    };
  },
};

export interface SamSearchInput {
  params: SamSearchParams;
}
export interface SamSearchOutput {
  notices: SamSourcesSought[];
}

/**
 * samgov.search —— SAM.gov Contract Opportunities Sources Sought 公开数据抽取（keyless CSV `datagov`
 * 分区）；招标前**联邦意图**（P4）。
 * required 治理：源含联系官具名字段（adapter 层已结构性剔除，不入绿库）→ personalData=true → §8.8 用途门 fail-closed
 * （未登记/SUSPENDED/用途不符即拒）。**keyless 无鉴权**（authRequired=false）。美国政府作品公共领域（署名非义务）。
 * 'intent'：Sources Sought intent 投影（US_FED_SOURCES_SOUGHT）以该用途经本工具。
 */
export const samgovSearchTool: Tool<SamSearchInput, SamSearchOutput> = {
  id: "samgov.search",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "public_intelligence",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 1 },
  // personalData:true —— 上游 CSV 含联系官具名字段（adapter 层结构性剔除，绿库红线；元数据仍如实标注）。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "sam.gov",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment", "intent"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `samgov.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: SOURCE_RESULT_PROJECTION_SCHEMAS["samgov.search"],
  },
  durableReplayResult: (result) => ({
    data: {
      notices: result.data.notices.slice(0, 32).map((notice) => ({
        noticeId: notice.noticeId,
        title: notice.title,
        department: notice.department,
        subTier: notice.subTier,
        office: notice.office,
        postedDateIso: notice.postedDateIso,
        naicsCode: notice.naicsCode,
        responseDeadlineIso: notice.responseDeadlineIso,
        popCountry: notice.popCountry,
        link: notice.link,
      })),
    },
    costCents: result.costCents,
    degraded: result.degraded,
  }),
  healthCheck: async () => ({ healthy: true, detail: "samgov" }),
  execute: async (input) => ({
    data: { notices: await fetchSourcesSought(input.params) },
    costCents: 0,
  }),
};

export interface OpenCorporatesSearchInput {
  /** 检索词（公司名/关键词）；必填。 */
  query: string;
  /** ISO-3166 alpha-2（'de'/'fr'…）→ jurisdiction_code；或直接给 jurisdictionCode。 */
  countryCode?: string;
  /** 显式辖区代码（如美国州级 'us_de'）。 */
  jurisdictionCode?: string;
  limit?: number;
}
export interface OpenCorporatesSearchOutput {
  companies: OpenCorporatesCompanyHit[];
}

/**
 * opencorporates.search —— OpenCorporates v0.4 公司注册库聚合 API（获客 vNext W4 · P0 第一源）。
 * required 治理：治理域固定 api.opencorporates.com（source_policy 未登记/SUSPENDED/用途不符即拒）。
 * **源合规矩阵键 sourceKey='opencorporates'**：SOURCE_COMPLIANCE_GATE=enforce 时还要求
 * source_compliance_matrix 有已批准行（未登记/未批准=fail-closed；开关默认 off 行为不变）。
 * authRequired=true（OPENCORPORATES_API_TOKEN 走 env）；缺 token=fail-safe 有效空（degraded），不抛错。
 * personalData=false：adapter 只映射公司字段（名称/注册号/状态/地址），绝不读高管个人字段。
 * cost 按 API 配额策略登记：商用为年度订阅（边际成本 0），限流 rps=1/concurrency=1；真实 key 与
 * 限流按部署后实测验收。
 */
export const openCorporatesSearchTool: Tool<
  OpenCorporatesSearchInput,
  OpenCorporatesSearchOutput
> = {
  id: "opencorporates.search",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 1 },
  compliance: {
    sourcePolicy: "required",
    policyDomain: "api.opencorporates.com",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery"],
    reversible: true,
    authRequired: true,
    risk: "low",
    sourceKey: "opencorporates",
  },
  capabilities: { produces: ["company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `opencorporates.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: SOURCE_RESULT_PROJECTION_SCHEMAS["opencorporates.search"],
  },
  durableReplayResult: (result) => ({
    data: {
      companies: result.data.companies.slice(0, 30).map((company) => ({
        name: company.name,
        companyNumber: company.companyNumber,
        jurisdictionCode: company.jurisdictionCode,
        status: company.status,
        companyType: company.companyType,
        incorporationDate: company.incorporationDate,
        dissolutionDate: company.dissolutionDate,
        registeredAddress: company.registeredAddress,
        opencorporatesUrl: company.opencorporatesUrl,
      })),
    },
    costCents: result.costCents,
    degraded: result.degraded,
  }),
  healthCheck: async () => ({ healthy: true, detail: "opencorporates" }),
  discoveryV3SingleWireTimeoutMs: OPENCORPORATES_SEARCH_TIMEOUT_MS,
  executeDiscoveryV3: executeOpenCorporatesNative,
  execute: async (input, ctx) => {
    const apiToken = process.env.OPENCORPORATES_API_TOKEN?.trim();
    if (!apiToken) {
      // 缺 key = fail-safe 有效空（degraded），不阻断其余源；真实 key 由部署配置。
      return { data: { companies: [] }, costCents: 0, degraded: true };
    }
    const beforeRequest = beforeExternalRequest(ctx);
    return {
      data: {
        companies: await searchOpenCorporatesCompanies(
          {
            query: input.query,
            countryCode: input.countryCode,
            jurisdictionCode: input.jurisdictionCode,
            limit: input.limit,
          },
          apiToken,
          beforeRequest,
        ),
      },
      costCents: 0,
    };
  },
};

/**
 * sanctions.download —— 官方制裁名单原始文件下载（OFAC SDN/Consolidated XML、EU FSF XML）。
 * required 治理：**无固定 policyDomain**（多域）→ Broker 按 `input.url` 主机名查 source_policy（OFAC/EU 各登记，
 * fail-closed + SUSPENDED kill-switch）。**personalData=true**——原始名单含个人条目（Individual），
 * 摄取层 `parseOfacXml` 结构性剔除、绝不入绿库。allowedPurpose=['sanctions_screening']（专用途门）。
 * OFAC **必带 User-Agent**（无 UA→403）+ 跟 302 重定向。URL 来自 seed 的 sanctions_source.config（非用户输入，SSRF 由
 * source_policy 白名单域界定）。公共领域/CC-BY（署名见 sanctions_source.license）。
 */
export interface SanctionsDownloadInput {
  url: string;
  userAgent?: string;
}
export interface SanctionsDownloadOutput {
  body: string;
  contentType: string | null;
  lastModified: string | null;
}
export const DEFAULT_SANCTIONS_UA =
  "GlobalGrowthBackend/1.0 (+sanctions-screening)";
export const sanctionsDownloadTool: Tool<
  SanctionsDownloadInput,
  SanctionsDownloadOutput
> = {
  id: platformSanctionsContract.toolId,
  version: platformSanctionsContract.version,
  category: "fetch",
  sourceClass: "public_intelligence",
  cost: {
    unit: platformSanctionsContract.costUnit,
    estimatedCents: Number(platformSanctionsContract.estimatedCents),
    external: true,
  },
  rateLimit: { rps: 1, concurrency: 1 },
  compliance: {
    sourcePolicy: "required",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["sanctions_screening"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["company"], accepts: ["keywords"] },
  idempotencyKey: (i) => `sanctions.download:${hash(i.url)}`,
  durableResultStrategy: {
    kind: "artifact_reference",
    schema: platformSanctionsContract.resultSchema,
    maxBytes: MAX_SANCTIONS_DOWNLOAD_ARTIFACT_BYTES,
    mediaTypes: ["application/xml", "text/xml"],
    privacyClass: "PERSONAL_DATA",
    ttlSeconds: 86_400,
  },
  healthCheck: async () => ({ healthy: true, detail: "sanctions" }),
  // One guarded request; every redirect hop calls ctx.beforePhysicalWire (D13).
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    let res;
    try {
      res = await requestPublicHttp(input.url, {
        headers: { "user-agent": input.userAgent ?? DEFAULT_SANCTIONS_UA },
        timeoutMs: 30_000,
        maxBytes: MAX_SANCTIONS_DOWNLOAD_ARTIFACT_BYTES,
        maxRedirects: PLATFORM_ROBOTS_REDIRECT_MAX,
      }, {
        authorizeExternalAction: ctx.authorizeExternalAction,
        beforePhysicalWire: ctx.beforePhysicalWire,
        dispatchPhysicalWire: sourcePhysicalWire(ctx, "sanctions.public_http"),
      });
    } catch (error) {
      if (
        error instanceof EgressBlockedError &&
        error.code === "response_too_large"
      ) {
        throw new Error("SANCTIONS_DOWNLOAD_TOO_LARGE", { cause: error });
      }
      throw error;
    }
    if (!res.ok)
      throw new Error(`sanctions.download HTTP ${res.status} for ${input.url}`);
    const contentType = canonicalSanctionsMediaType(
      res.headers["content-type"] ?? null,
    );
    if (!contentType) throw new Error("SANCTIONS_DOWNLOAD_MEDIA_TYPE_INVALID");
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(res.body);
    } catch {
      throw new Error("SANCTIONS_DOWNLOAD_UTF8_INVALID");
    }
    return {
      data: {
        body,
        contentType,
        lastModified: res.headers["last-modified"] ?? null,
      },
      costCents: 0,
      provenance: {
        sourceUrl: input.url,
        fetchedAt: new Date().toISOString(),
        contentHash: hash(body),
        parserVersion: "sanctions-download/1",
      },
    };
  },
};

/**
 * web_origin.resolve —— 标的站点规范入口解析 L0 工具：
 * - 统一把域名规范入口探测纳入 ToolBroker（allowedTools、source_policy、限速、物理请求回执与预算）；
 * - 工具内部仅通过 `createWebOriginDependenciesFromToolContext(ctx)` 出网，零旁路。
 */
export const webOriginResolveTool: Tool<
  WebOriginResolveToolInput,
  WebOriginResolveToolOutput
> = {
  id: WEB_ORIGIN_RESOLVE_TOOL_ID,
  version: "1.0.0",
  category: "fetch",
  sourceClass: "public_intelligence",
  cost: { unit: "request", estimatedCents: 0, external: false },
  rateLimit: { rps: 20, concurrency: 25, perDomainCrawlDelayMs: 1000 },
  compliance: {
    sourcePolicy: "advisory",
    respectsRobots: true,
    personalData: false,
    allowedPurpose: ["discovery", "enrichment", "intent"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["domain"], accepts: ["domain"] },
  idempotencyKey: (i) =>
    `${WEB_ORIGIN_RESOLVE_TOOL_ID}:${stableKey({
      domain: i.domain,
      seedUrl: i.seedUrl ?? null,
      kind: i.kind ?? "primary",
      regionTag: i.regionTag ?? null,
      ...(i.refreshNonce ? { refreshNonce: i.refreshNonce } : {}),
    })}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: SOURCE_RESULT_PROJECTION_SCHEMAS["web_origin.resolve"],
  },
  healthCheck: async () => ({ healthy: true, detail: "web-origin" }),
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    const resolveUrl = ctx.buyerWebsiteDohCache
      ? (url: string) =>
          resolvePublicHttpUrl(url, {
            dohCache: ctx.buyerWebsiteDohCache,
            signal: ctx.signal,
          })
      : undefined;
    const dependencies = createWebOriginDependenciesFromToolContext(
      ctx as WebOriginToolContext,
      {
        wireId: WEB_ORIGIN_RESOLVE_TOOL_ID,
        ...(resolveUrl ? { resolveUrl } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      },
    );
    const resolved = await resolveWebOriginFromSeed({
      domain: input.domain,
      seedUrl: input.seedUrl,
      kind: input.kind,
      regionTag: input.regionTag,
      prefetchHomepageHtml: input.prefetchHomepageHtml,
      previousEntry: input.previousEntry,
      bypassRobotsCache: input.bypassRobotsCache,
      ...(input.enableTier2Fallback ? { enableTier2Fallback: true } : {}),
      ...(input.previouslyLive ? { previouslyLive: true } : {}),
      ...(input.excludeFromTier2EgressHealth ? { excludeFromTier2EgressHealth: true } : {}),
      ...(input.tier2Context ? { tier2Context: input.tier2Context } : {}),
      dependencies,
    });
    return {
      data: resolved,
      costCents: 0,
    };
  },
};

/** 注册全部数据源工具（启动期，与 registerBuiltinTools 同点调用）。 */
export function registerSourceTools(registry: ToolRegistry): ToolRegistry {
  registry.register(crawl4aiRenderTool as Tool);
  registry.register(httpGetTool as Tool);
  registry.register(webOriginResolveTool as Tool);
  registry.register(wikidataEntityTool as Tool);
  registry.register(gleifFetchTool as Tool);
  registry.register(tedSearchTool as Tool);
  registry.register(openFdaSearchTool as Tool);
  registry.register(tradeFairAlgoliaTool as Tool);
  registry.register(mapYourShowFetchTool as Tool);
  registry.register(companiesHouseSearchTool as Tool);
  registry.register(inpiRneSearchTool as Tool);
  registry.register(samgovSearchTool as Tool);
  registry.register(openCorporatesSearchTool as Tool);
  registry.register(sanctionsDownloadTool as Tool);
  return registerViesTools(registry);
}
