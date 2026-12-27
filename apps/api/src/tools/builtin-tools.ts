import {
  directoryCardPageGate,
  inspectDirectoryListing,
  type DirectoryListingEvidence,
} from '../discovery/directory-card-evidence';
import {
  extractDirectoryVerbatimTextFromDocument,
  type DirectoryVerbatimPageResult,
} from '../discovery/directory-verbatim-text';
import type { HttpFirstOptions } from '../adapters/http-first-fetch';
import { ToolPolicyDenied } from './tool-policy-denied';
import { recordAcquisitionCacheUse } from "../runtime/acquisition-call-observation";
import { PublicHttpScope } from '../adapters/public-http-pool';
import {
  assessStaticPage,
  canonicalPageUrl,
  detectPageBlockSignal,
  evidenceRenderEnabled,
  RENDER_REASON,
  type StaticPageBlockSignal,
} from '../adapters/static-page-evidence';
import { snippetBusinessTerms } from '../discovery/streaming/search-summary';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import { captureCompanyContactNavigation, captureCompanySearchNavigation } from '../adapters/company-contact-navigation';
import { COMPANY_NAVIGATION_RECIPE, SELLER_WEBSITE_NAVIGATION_RECIPE } from '../adapters/company-navigation';
import { PAGE_EVIDENCE_PARSER_VERSION, publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { captureSellerWebsiteNavigation } from '../adapters/seller-website-navigation';
import { captureManufacturerProfileText } from "./manufacturer-profile-capture";
import { manufacturerProfileCaptureKey } from "../adapters/manufacturer-profile-text";
import { createHash } from "node:crypto";
import { CATALOG_RESULT_PROJECTION_SCHEMAS } from "../durable-results/catalog-result-projections";
import { SOURCE_RESULT_PROJECTION_SCHEMAS } from "../durable-results/source-result-projections";
import {
  assertToolExternalActionAuthorized,
  ExternalToolActionDeniedError,
  Tool,
  ToolContext,
  type ToolResult,
} from "./tool-contract";
import { isDegradableWorkspaceCrawlTimeout } from "./crawl4ai-timeout-resilience";
import { ToolRegistry } from "./tool-registry";
import { registerDeepSeekTools } from "./deepseek-tools";
import { registerSearchProviderTools } from "./search-provider-tools";
import {
  durablePageText,
  durableTitle,
  isDurableText,
  isPersonProfileUrl,
} from "./durable-text";
import {
  SEARXNG_NATIVE_TIMEOUT_MS,
  SearxngLookupUnavailable,
  searxSearchPageNative,
  checkSearxSearchHealth,
  searxSearchPaged,
  SearxResult,
  SearxCategory,
} from "../adapters/searxng";
import { recordSearxngCooldownError } from "../adapters/searxng-fallback";
import { crawlHtml, crawlUrl } from "../adapters/web-crawler";
import {
  pdfExtractor,
  fetchPdfViaDocumentReader,
  PdfNotRenderableError,
  type PdfMarkdownExtractor,
} from "../adapters/pdf-fetch";
import { normalizeSellerWebsiteArtifactText } from '../durable-results/artifact/artifact-page-text';
import { isPdfDocumentUrl } from "../adapters/pdf-url-guard";
import {
  fetchPageHttpFirst,
  extractHttpFirstPageFromHtml,
  readAdmittedPage,
  freshCachedPage,
  HTTP_FIRST_TIMEOUT_MS,
  httpFirstParserVersion,
  isHttpFirstFatalError,
  RobotsRedirectBlockedError,
  type HttpFirstCachePort,
  type HttpFirstPage,
} from "../adapters/http-first-fetch";
import { isAllowedByRobots } from "../adapters/robots";
import { findDomainCircuitBlockedError } from "../adapters/robots-allowlist";
import { isAllowedByDiscoveryV3Robots } from "../adapters/discovery-v3-robots";
import { CrawlRateLimitDeferredError } from "../execution-limits/crawl-rate-limit-fence";
import {
  discoverCompaniesByIndustry,
  discoverCompaniesByIndustryNative,
  WikidataCompany,
} from "../adapters/wikidata";
import { EgressBlockedError, requestPublicHttp } from "../adapters/guarded-http";
import { discoverByAreaDetailed, discoverByAreaNative, OSM_NATIVE_TIMEOUT_MS, OsmPlace } from "../adapters/openstreetmap";
import { resolvePublicIp } from "../adapters/net-guard";
import { smtpRcptProbe, SENDER_DOMAIN } from "../adapters/smtp-probe";
import {
  normalizeEvidenceText,
  sanitizeEvidenceUrl,
} from "../common/evidence-ref";

const hash = (s: string): string =>
  createHash("sha256").update(s).digest("hex").slice(0, 24);
const stableKey = (obj: unknown): string => hash(JSON.stringify(obj));

export const MAX_CRAWL4AI_FETCH_ARTIFACT_BYTES = 300_000;
const DEFAULT_CRAWL4AI_FETCH_CHARS = 40_000;
const MAX_CRAWL4AI_FETCH_CHARS = 100_000;

/**
 * crawl4ai.fetch 的限速/并发（主计划 §3.5b PR-A：env 可调，默认即生产目标值）。
 * env：CRAWL4AI_FETCH_RPS（4）/ CRAWL4AI_FETCH_CONCURRENCY（6）/ CRAWL4AI_FETCH_DOMAIN_DELAY_MS（1500）。
 */
export function readCrawl4aiFetchLimits(env: NodeJS.ProcessEnv = process.env): {
  rps: number;
  concurrency: number;
  perDomainCrawlDelayMs: number;
} {
  const int = (value: string | undefined, fallback: number, min: number): number => {
    if (value === undefined || value.trim() === "") return fallback;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
  };
  return {
    rps: int(env.CRAWL4AI_FETCH_RPS, 4, 1),
    concurrency: int(env.CRAWL4AI_FETCH_CONCURRENCY, 6, 1),
    perDomainCrawlDelayMs: int(env.CRAWL4AI_FETCH_DOMAIN_DELAY_MS, 1_500, 0),
  };
}

/** Static cache optimisation. Even with it off, rendering requires an admitted JS shell. */
export function httpFirstEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.HTTP_FIRST_FETCH ?? "on").trim().toLowerCase() !== "off";
}

/**
 * 页面缓存（PR-B）开关：默认 on；env `URL_CONTENT_CACHE=off` 回到无条件请求行为。
 * 只影响 HTTP-first 路径；缓存读写失败由抓取层自身退化为普通抓取。
 */
export function urlContentCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.URL_CONTENT_CACHE ?? "on").trim().toLowerCase() !== "off";
}

function boundedCrawl4aiFetchChars(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || value === undefined || value < 0) {
    return DEFAULT_CRAWL4AI_FETCH_CHARS;
  }
  return Math.min(value, MAX_CRAWL4AI_FETCH_CHARS);
}

function beforeExternalRequest(
  ctx: ToolContext,
): (() => Promise<void>) | undefined {
  return ctx.authorizeExternalAction
    ? () => assertToolExternalActionAuthorized(ctx)
    : undefined;
}

function publicOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    return `${parsed.origin}/`;
  } catch {
    return null;
  }
}

import { rememberSearxJudgeEvidence } from './search-judge-snippets';
import type { SearchMarket } from '../discovery/search-localization';

/** Enumerable search fields are the closed searxng-search/v1 result. */
export type SearxngSearchResult = { url: string; title?: string; businessTerms?: string[] };
export type SearxngSearchOutput = { results: SearxngSearchResult[] };

/** searxng.search —— 元搜索发现候选域名（自托管，无需 source_policy）。 */
export const searxngSearchTool: Tool<
  {
    q: string;
    summaryDomain?: string;
    market?: SearchMarket;
    categories?: SearxCategory[];
    engines?: string[];
    language?: string;
    timeRange?: "day" | "week" | "month" | "year";
    pages?: number;
    page?: number;
    timeoutLimitSec?: number;
  },
  SearxngSearchOutput
> = {
  id: "searxng.search",
  version: "1.0.0",
  category: "search",
  sourceClass: "public_intelligence",
  cost: { unit: "request", estimatedCents: 0, external: false },
  rateLimit: { rps: 3, concurrency: 6 },
  compliance: {
    sourcePolicy: "none",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["domain"], accepts: ["keywords"] },
  idempotencyKey: ({ timeoutLimitSec: _timeoutLimitSec, ...queryKey }) =>
    `searxng.search:${stableKey(queryKey)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["searxng.search"],
  },
  durableReplayResult: (result) => ({
    data: {
      results: result.data.results.flatMap((item) => {
        const url = publicOrigin(item.url);
        return url ? [{ url }] : [];
      }),
    },
    costCents: result.costCents,
    ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
  }),
  healthCheck: checkSearxSearchHealth,
  discoveryV3SingleWireTimeoutMs: SEARXNG_NATIVE_TIMEOUT_MS,
  executeDiscoveryV3: async (input, ctx) => {
    if (input.pages !== undefined && input.pages !== 1) throw new Error("SEARXNG_NATIVE_PAGE_REQUIRED");
    await assertToolExternalActionAuthorized(ctx);
    try {
      const results = await searxSearchPageNative({ ...input, pageno: input.page }, ctx.workspaceId, ctx.dispatchDiscoveryV3Wire);
      return { data: { results: durableSearxResults(results.filter((result) => publicOrigin(result.url)), input.summaryDomain, ctx.searchJudgeEvidence ? ctx.searchJudgeProductAnchors ?? [] : undefined) }, costCents: 0 };
    } catch (error) {
      if (
        error instanceof SearxngLookupUnavailable ||
        (error instanceof Error && error.message.startsWith("SEARXNG HTTP "))
      ) {
        recordSearxngCooldownError(error);
      }
      throw error;
    }
  },
  execute: async (input, ctx) => {
    // 严格保持 searxng.search 为免费自托管工具，绝不在 costCents=0 合同下静默调用付费搜索 API；
    // 遇 403/429/5xx 时仅登记冷却状态并抛出错误，由调用方按需经 ToolBroker 切至已计费的 serper.search / exa.search。
    try {
      const results = await searxSearchPaged(
        {
          q: input.q,
          market: input.market,
          summaryDomain: input.summaryDomain,
          categories: input.categories,
          engines: input.engines,
          language: input.language,
          timeRange: input.timeRange,
          ...(input.timeoutLimitSec !== undefined ? { timeoutLimitSec: input.timeoutLimitSec } : {}),
        },
        input.pages ?? 1,
        30_000,
        ctx?.workspaceId,
        ctx?.signal,
        ctx?.onDomainLookupPhase,
        ctx && beforeExternalRequest(ctx),
      );
      return { data: { results: durableSearxResults(results, input.summaryDomain, ctx.searchJudgeEvidence ? ctx.searchJudgeProductAnchors ?? [] : undefined) }, costCents: 0 };
    } catch (error) {
      recordSearxngCooldownError(error);
      throw error;
    }
  },
};

/** social.fetch 的持久化文本上限（字符）：最坏 UTF-8 逐字 3 字节仍 < 119 KiB projection 上限。 */
const MAX_SOCIAL_FETCH_TEXT_CHARS = 36_000;
const SOCIAL_FETCH_UA = "Mozilla/5.0 (compatible; GlobalBot/1.0; contact-discovery)";

/** social.fetch 允许的主机：Wayback（availability API 与快照）+ LinkedIn/Xing 公开个人页（D1 例外域）。 */
function isSocialFetchTarget(url: URL): boolean {
  if (url.port) return false;
  const host = url.hostname.replace(/\.$/u, "").toLowerCase();
  if (host === "archive.org" && url.pathname.startsWith("/wayback/")) return true;
  if (host === "web.archive.org" && url.pathname.startsWith("/web/")) return true;
  const linkedin = host === "linkedin.com" || host.endsWith(".linkedin.com");
  if (linkedin && (url.pathname.startsWith("/in/") || url.pathname.startsWith("/pub/"))) return true;
  const xing = host === "xing.com" || host.endsWith(".xing.com");
  if (xing && url.pathname.startsWith("/profile/")) return true;
  return false;
}

/**
 * social.fetch —— 联系人挖掘社媒层的专用抓取工具（D1 例外域）。
 *
 * 为什么不用 http.get/crawl4ai：这两者的 subject-bound artifact 契约要求持久化 URL
 * 「无 query、纯小写、数字 <9 位」（durable-results/artifact/artifact-expected-facts.ts），
 * 而社媒层要抓的 URL 天生违反它——Wayback availability 带 `?url=`、快照路径内嵌原 URL 且
 * 含 14 位时间戳、个人页 slug 可能带数字。2026-11-01 验收 run 1c233bb6 正是因此
 * `GENERIC_OPERATION_ARTIFACT_INVALID` 把整条工作流拖失败。本工具用 typed projection
 *（social-fetch/v1，PERSONAL_DATA）持久化 {url,status,text}，不经工件层；文本上限
 * 36k 字符保证投影 < 119 KiB。broker 的 perDomainCrawlDelayMs=3000 给它提供跨进程的
 * 每域 ≤1 req/3s 节流（Redis limiter）。robots 不查：LinkedIn/Xing 是产品负责人
 * 2026-10-31 明确接受的例外域；被拒（999/403/登录墙）由适配器熔断，不重试。
 */
export const socialFetchTool: Tool<
  { url: string; maxChars?: number },
  { url: string; status: number; text: string }
> = {
  id: "social.fetch",
  version: "1.0.0",
  category: "fetch",
  sourceClass: "public_intelligence",
  cost: { unit: "page", estimatedCents: 0, external: false },
  rateLimit: { rps: 2, concurrency: 2, perDomainCrawlDelayMs: 3000 },
  compliance: {
    sourcePolicy: "advisory",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "medium",
  },
  capabilities: { produces: ["contact"], accepts: ["domain"] },
  idempotencyKey: (i) => `social.fetch:${stableKey({ url: i.url, maxChars: i.maxChars ?? null })}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["social.fetch"],
  },
  durableReplayResult: (result) => ({
    data: {
      url: result.data.url,
      status: result.data.status,
      text: durablePageText(result.data.text, MAX_SOCIAL_FETCH_TEXT_CHARS),
    },
    costCents: result.costCents,
    ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
  }),
  healthCheck: async () => ({ healthy: true, detail: "social-fetch" }),
  // 与 http.get 同款：每一跳重定向都过 egress 授权（D13）。
  physicalWireObservation: "before_each_wire",
  execute: async (input, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new Error("SOCIAL_FETCH_URL_INVALID");
    }
    if (!isSocialFetchTarget(parsed)) throw new Error("SOCIAL_FETCH_HOST_NOT_ALLOWED");
    const maxChars = Math.min(
      Math.max(input.maxChars ?? MAX_SOCIAL_FETCH_TEXT_CHARS, 1),
      MAX_SOCIAL_FETCH_TEXT_CHARS,
    );
    try {
      const response = await requestPublicHttp(
        input.url,
        {
          method: "GET",
          headers: { "User-Agent": SOCIAL_FETCH_UA },
          timeoutMs: 15_000,
          maxBytes: 3_000_000,
          maxRedirects: 5,
        },
        {
          signal: ctx.signal,
          authorizeExternalAction: ctx.authorizeExternalAction,
          beforePhysicalWire: ctx.beforePhysicalWire,
          beforeRedirect: async (nextUrl) => {
            if (new URL(nextUrl).port) throw new EgressBlockedError('invalid_port');
          },
        },
      );
      const text = durablePageText(response.body.toString("utf8"), maxChars);
      // S6：回传重定向后的 finalUrl（截断至 3000 字符满足 social-fetch/v1 投影），便于适配器识别 /authwall /checkpoint /login 重定向。
      const finalUrl = (response.finalUrl || input.url).slice(0, 3000);
      return { data: { url: finalUrl, status: response.status, text }, costCents: 0 };
    } catch (error) {
      if (error instanceof EgressBlockedError) {
        return { data: { url: input.url, status: 0, text: "" }, costCents: 0 };
      }
      throw error;
    }
  },
};

/** searxng-search/v1 bounds: at most 20 results, url ≤ 2048 and title ≤ 2000 characters. */
const SEARX_DURABLE_RESULT_LIMIT = 20;

/**
 * social.search —— 元搜索，**只保留公开个人主页**（LinkedIn `/in|/pub`、Xing `/profile`）的
 * URL + 标题。与 `searxng.search` 分工具存在：个人主页的 URL 与标题本身就是具名人（GDPR
 * 个人数据），`searxng.search` 声明 personalData:false 并把这类结果整体丢弃
 * （见 durableSearxResults）；本工具声明 personalData:true、独立 typed projection
 *（social-search/v1，PERSONAL_DATA），只允许在 `contact.find_decision_makers`
 *（lawful-basis 门之后的联系人发现）契约下使用。产品负责人 2026-10-31 拍板 D1。
 */
export const socialSearchTool: Tool<
  { q: string; pages?: number; language?: string; market?: SearchMarket },
  SearxngSearchOutput
> = {
  id: "social.search",
  version: "1.0.0",
  category: "search",
  sourceClass: "public_intelligence",
  cost: { unit: "request", estimatedCents: 0, external: false },
  rateLimit: { rps: 3, concurrency: 3 },
  compliance: {
    sourcePolicy: "none",
    respectsRobots: false,
    personalData: true,
    allowedPurpose: ["discovery", "enrichment"],
    reversible: true,
    authRequired: false,
    risk: "medium",
  },
  capabilities: { produces: ["contact"], accepts: ["keywords"] },
  idempotencyKey: (i) => `social.search:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["social.search"],
  },
  durableReplayResult: (result) => ({
    data: {
      results: result.data.results.map((item) =>
        typeof item.title === "string" && item.title.length > 0
          ? { url: item.url, title: item.title }
          : { url: item.url },
      ),
    },
    costCents: result.costCents,
    ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
  }),
  healthCheck: checkSearxSearchHealth,
  execute: async (input, ctx) => {
    const results = await searxSearchPaged(
      { q: input.q, language: input.language, market: input.market },
      input.pages ?? 1,
      30_000,
      ctx?.workspaceId, ctx.signal, undefined, beforeExternalRequest(ctx),
    );
    return { data: { results: personProfileSearxResults(results) }, costCents: 0 };
  },
};
const SEARX_DURABLE_URL_CHARS = 2048;

/**
 * URL, title and optional closed business terms for the requested company domain
 * pass the typed projection, so on the generic budget path a replay restores exactly
 * the live result (the paid path replays origins only, see durableReplayResult).
 * Snippets and engine metadata are raw provider output that may name people, and a
 * personal profile page names one in its URL and title; neither leaves this tool,
 * which declares personalData: false.
 */
function durableSearxResults(
  results: readonly SearxResult[], summaryDomain?: string, productAnchors?: readonly string[],
): SearxngSearchResult[] {
  return results
    .flatMap((result): SearxngSearchResult[] => {
      const url: unknown = result.url;
      if (
        typeof url !== "string" || url.length === 0 || url.length > SEARX_DURABLE_URL_CHARS ||
        !isDurableText(url) || isPersonProfileUrl(url)
      ) {
        return [];
      }
      const title = typeof result.title === "string" ? durableTitle(result.title) : null;
      if (summaryDomain && !isCompanyWebsitePageUrl(url, summaryDomain)) return [];
      const terms = summaryDomain ? snippetBusinessTerms(result.content) : [];
      const hit = { url, ...(title === null ? {} : { title }), ...(terms.length ? { businessTerms: terms } : {}) };
      if (productAnchors && !summaryDomain) rememberSearxJudgeEvidence(hit, result, productAnchors);
      return [hit];
    })
    .slice(0, SEARX_DURABLE_RESULT_LIMIT);
}

/** social.search 的持久形态：只保留个人主页 URL（含完整路径——路径即被检索人）+ 标题。 */
function personProfileSearxResults(results: readonly SearxResult[]): SearxngSearchResult[] {
  return results
    .flatMap((result): SearxngSearchResult[] => {
      const url: unknown = result.url;
      if (
        typeof url !== "string" || url.length === 0 || url.length > SEARX_DURABLE_URL_CHARS ||
        !isDurableText(url) || !isPersonProfileUrl(url)
      ) {
        return [];
      }
      const title = typeof result.title === "string" ? durableTitle(result.title) : null;
      return [title === null ? { url } : { url, title }];
    })
    .slice(0, SEARX_DURABLE_RESULT_LIMIT);
}

/** crawl4ai.fetch —— 抓单页（需 source_policy + robots）。maxChars 由调用方按任务上下文需求指定
 *  （名录列表页 60k vs 普通页 40k——复审抓到统一 40k 令 directory 抽取静默丢 1/3 上下文）。 */
export interface Crawl4aiFetchToolDependencies {
  gateway?: import("../model-gateway/model-gateway").ModelGateway;
  pdfLimiter?: import("../execution-limits/rate-limiter").RateLimitStore;
  crawlUrl: typeof crawlUrl;
  crawlHtml?: typeof crawlHtml;
  isAllowedByRobots: typeof isAllowedByRobots;
  /** HTTP-first 正文抓取（测试注入点）；默认走受治理的 fetchPageHttpFirst。 */
  fetchHttpFirst?: typeof fetchPageHttpFirst;
  /** PDF 直链抓取 + DocumentReader 转 Markdown（测试注入点）；默认走 fetchPdfViaDocumentReader。 */
  fetchPdf?: typeof fetchPdfViaDocumentReader;
  /** DocumentReader PDF 字节抽取器（供 PDF 直链与非 .pdf URL 返回 application/pdf 共用）。 */
  extractPdf?: PdfMarkdownExtractor;
  /** PR-B 页面缓存端口；缺省 = 不缓存（单测/未接 DB 的组合根）。 */
  urlContentCache?: HttpFirstCachePort;
}

type Crawl4aiFetchInput = { url: string; contactCacheOnly?: true | 'fresh'; maxChars?: number; exactHtml?: true; profileTextRevision?: "manufacturer-profile/v1"; sellerHomepage?: true; sellerEvidence?: 1; ukRegistrationEvidence?: true };
type Crawl4aiFetchOutput = { url: string; text: string; contentHash: string };

function emptyCrawl4aiFetchResult(url: string, degraded = false): ToolResult<Crawl4aiFetchOutput> {
  return {
    data: { url, text: "", contentHash: "" },
    costCents: 0,
    ...(degraded ? { degraded: true } : {}),
  };
}

/**
 * 展商名录 PDF 专用路径：严禁把 `.pdf` 送进 Crawl4AI 无头 Chromium `/md`（会触发 502）。
 * 经受治理的公网 HTTP 下载后交 DocumentReader 解析前 15 页；DocumentReader 不可用或空结果时诚实降级空文本。
 */
async function executePdfDocumentFetch(
  input: Crawl4aiFetchInput,
  ctx: ToolContext,
  dependencies: Crawl4aiFetchToolDependencies,
  checkDirectoryRobots?: (url: string) => Promise<boolean>,
): Promise<ToolResult<Crawl4aiFetchOutput>> {
  if (input.exactHtml === true || input.profileTextRevision) {
    return emptyCrawl4aiFetchResult(input.url);
  }
  const fetchPdf = dependencies.fetchPdf ?? fetchPdfViaDocumentReader;
  try {
    const page = await fetchPdf(input.url, {
      workspaceId: ctx.workspaceId,
      extractPdf: dependencies.extractPdf ?? pdfExtractor(dependencies.gateway, ctx.runId ?? ctx.correlationId, dependencies.pdfLimiter, () => assertToolExternalActionAuthorized(ctx)),
      checkRedirectAllowed: async finalUrl => {
        if (checkDirectoryRobots) return checkDirectoryRobots(finalUrl);
        if (!ctx.admitPageNavigation) return false;
        await ctx.admitPageNavigation(finalUrl);
        return dependencies.isAllowedByRobots(finalUrl, {
          authorizeExternalAction: ctx.authorizeExternalAction, signal: ctx.signal,
          scope: ctx.publicHttpScope, reserveDelay: ctx.reserveRobotsDelay,
        });
      },
      onRobotsRedirectBlocked: (finalUrl) => {
        throw new RobotsRedirectBlockedError(finalUrl);
      },
      hooks: {
        signal: ctx.signal,
        authorizeExternalAction: ctx.authorizeExternalAction,
        beforePhysicalWire: ctx.beforePhysicalWire,
      },
    });
    ctx.directoryPage?.onFetch(page
      ? { status: 'page', reason: 'pdf', url: input.url }
      : { status: 'empty', reason: 'pdf_empty', url: input.url });
    return page ? httpFirstCrawlResult(input, page, false) : emptyCrawl4aiFetchResult(input.url, true);
  } catch (error) {
    if (error instanceof RobotsRedirectBlockedError) {
      // The directory redirect gate already reported the decision for the admitted source.
      return emptyCrawl4aiFetchResult(input.url);
    }
    if (isHttpFirstFatalError(error) || error instanceof ExternalToolActionDeniedError) throw error;
    ctx.directoryPage?.onFetch({ status: 'error', reason: 'broker_error', url: input.url });
    return emptyCrawl4aiFetchResult(input.url, true);
  }
}

function httpFirstCrawlResult(input: Crawl4aiFetchInput, page: HttpFirstPage, cache: boolean): ToolResult<Crawl4aiFetchOutput> {
  const maxChars = boundedCrawl4aiFetchChars(input.maxChars);
  // A manufacturer view must remain complete: cropping may remove its revocation or another profile.
  if (input.profileTextRevision && page.markdown.length > maxChars) {
    return { data: { url: input.url, text: "", contentHash: "" }, costCents: 0 };
  }
  const versioned = page.parserVersion === PAGE_EVIDENCE_PARSER_VERSION;
  const url = page.canonicalUrl ?? input.url;
  const evidenceUrl = versioned ? publicEvidenceSourceUrl(url) : url;
  if (!evidenceUrl) return emptyCrawl4aiFetchResult(input.url);
  const text = versioned
    ? normalizeSellerWebsiteArtifactText(page.markdown.slice(0, maxChars), evidenceUrl) : page.markdown.slice(0, maxChars);
  if (Buffer.byteLength(text, "utf8") > MAX_CRAWL4AI_FETCH_ARTIFACT_BYTES) {
    throw new Error("CRAWL4AI_FETCH_RESULT_TOO_LARGE");
  }
  const contentHash = hash(text);
  return {
    data: { url: evidenceUrl, text, contentHash },
    costCents: 0,
    provenance: {
      sourceUrl: evidenceUrl,
      fetchedAt: new Date().toISOString(),
      contentHash,
      parserVersion: httpFirstParserVersion(page, input.exactHtml === true),
      ...(cache ? { cache: page.fromCache ?? "miss" } : {}),
    },
  };
}

export function createCrawl4aiFetchTool(
  dependencies: Crawl4aiFetchToolDependencies = { crawlUrl, isAllowedByRobots },
): Tool<Crawl4aiFetchInput, Crawl4aiFetchOutput> {
  return {
    id: "crawl4ai.fetch",
    version: "1.0.0",
    category: "fetch",
    sourceClass: "public_intelligence",
    // 实际执行结算为零，工作区报价对 external:false 工具按零成本计价。
    cost: { unit: "page", estimatedCents: 1, external: false },
    rateLimit: readCrawl4aiFetchLimits(),
    // advisory：标的=任意公司官网（首次登记，暂停可配置，来源用途差异留痕）；robots 在 execute 内强制。
    compliance: {
      sourcePolicy: "advisory",
      respectsRobots: true,
      personalData: false,
      allowedPurpose: ["discovery", "enrichment"],
      reversible: true,
      authRequired: false,
      risk: "low",
    },
    capabilities: {
      produces: ["company", "domain", "contact"],
      accepts: ["domain"],
    },
    idempotencyKey: (i) =>
      `crawl4ai.fetch:${hash(i.url)}:${Math.min(i.maxChars ?? 40_000, 100_000)}${i.exactHtml === true ? ":exact-html" : ""}${manufacturerProfileCaptureKey(i)}${i.sellerHomepage ? ":seller-homepage-v3" : ""}${i.sellerEvidence === 1 ? `:${PAGE_EVIDENCE_PARSER_VERSION}` : ""}${i.contactCacheOnly === "fresh" ? ":contact-fresh-only" : i.contactCacheOnly ? ":contact-cache-only" : ""}` +
      (i.ukRegistrationEvidence ? ':uk-registration-v1' : ''),
    durableResultStrategy: {
      kind: "artifact_reference",
      schema: "crawl4ai-fetch/v1",
      maxBytes: MAX_CRAWL4AI_FETCH_ARTIFACT_BYTES,
      mediaTypes: ["text/markdown"],
      privacyClass: "PERSONAL_DATA",
      ttlSeconds: 86_400,
    },
    durableReplayResult: (result) => {
      const evidence = result.provenance?.parserVersion === PAGE_EVIDENCE_PARSER_VERSION;
      const text = evidence ? normalizeSellerWebsiteArtifactText(result.data.text, result.data.url) : normalizeEvidenceText(result.data.text);
      const url = sanitizeEvidenceUrl(result.data.url);
      if (!url) return null;
      if (Buffer.byteLength(text, "utf8") > MAX_CRAWL4AI_FETCH_ARTIFACT_BYTES)
        return null;
      const contentHash = hash(text);
      return {
        data: { url, text, contentHash },
        costCents: result.costCents,
        ...(result.provenance
          ? {
              provenance: {
                ...result.provenance,
                sourceUrl: sanitizeEvidenceUrl(result.provenance.sourceUrl),
                contentHash,
              },
            }
          : {}),
        ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
      };
    },
    healthCheck: async () => ({ healthy: true, detail: "crawl4ai" }),
    discoveryV3SingleWireTimeoutMs: HTTP_FIRST_TIMEOUT_MS,
    executeDiscoveryV3: async (input, ctx) => {
      if (input.ukRegistrationEvidence) throw new Error('REGISTRATION_EVIDENCE_CONTEXT_INVALID');
      if (input.sellerHomepage || input.sellerEvidence !== undefined) throw new Error('SELLER_HOMEPAGE_CRAWL_CONTEXT_INVALID');
      manufacturerProfileCaptureKey(input);
      const empty = { data: { url: input.url, text: "", contentHash: "" }, costCents: 0, degraded: true };
      if (!ctx.checkDiscoveryV3Robots) throw new Error("DISCOVERY_V3_ROBOTS_FENCE_UNAVAILABLE");
      if (isPdfDocumentUrl(input.url)) return empty;
      if (!await isAllowedByDiscoveryV3Robots(input.url, ctx.checkDiscoveryV3Robots)) return empty;
      const page = await fetchPageHttpFirst(input.url, {
        captureNavigation: captureCompanyContactNavigation,
        exactUrl: input.exactHtml === true,
        ...(input.profileTextRevision ? {
          profileTextRevision: input.profileTextRevision,
          captureProfileText: captureManufacturerProfileText,
        } : {}),
        hooks: {
          authorizeExternalAction: ctx.authorizeExternalAction,
          dispatchDiscoveryV3Wire: ctx.dispatchDiscoveryV3Wire,
        },
      });
      return page ? httpFirstCrawlResult(input, page, false) : empty;
    },
    readCached: async (input, ctx, beforeRobotsWire) => {
      // Exact provenance, manufacturer and seller recipes retain their own execution path.
      if (input.exactHtml || input.profileTextRevision || input.sellerHomepage || input.ukRegistrationEvidence ||
          (!input.contactCacheOnly && isPdfDocumentUrl(input.url))) return undefined;
      const only = Boolean(input.contactCacheOnly);
      if (only && ctx.taskContractId !== 'contact.find_decision_makers') return emptyCrawl4aiFetchResult(input.url);
      if (!dependencies.urlContentCache || !urlContentCacheEnabled() || (!only && !httpFirstEnabled())) {
        return only ? emptyCrawl4aiFetchResult(input.url) : undefined;
      }
      if (!(await dependencies.isAllowedByRobots(input.url, { scope: ctx.publicHttpScope, authorizeExternalAction: ctx.authorizeExternalAction, signal: ctx.signal,
        crawlRateLimitFence: ctx.crawlRateLimitFence,
        dispatchPhysicalWire: async send => {
          await beforeRobotsWire();
          await assertToolExternalActionAuthorized(ctx);
          return send(ctx.signal);
        }, }))) {
        if (ctx.crawlRateLimitFence) {
          const fenceState = await ctx.crawlRateLimitFence.check(input.url);
          if (fenceState.active) {
            throw new CrawlRateLimitDeferredError({
              domain: fenceState.domain,
              nextRetryAtMs: fenceState.nextRetryAtMs,
              attempt: fenceState.attempt,
              httpStatus: fenceState.httpStatus || 429,
            });
          }
        }
        return emptyCrawl4aiFetchResult(input.url);
      }
      const row = await dependencies.urlContentCache.get(ctx.workspaceId, input.url, COMPANY_NAVIGATION_RECIPE).catch(() => null);
      const fresh = freshCachedPage(row, input.url, {}, COMPANY_NAVIGATION_RECIPE);
      const usable = row !== null && (input.contactCacheOnly === true || fresh !== null);
      recordAcquisitionCacheUse('broker_preflight', input.url, usable);
      if (!row || !usable) return only ? emptyCrawl4aiFetchResult(input.url) : undefined;
      if (!only && fresh) return httpFirstCrawlResult(input, fresh, true);
      const text = row.markdown.slice(0, boundedCrawl4aiFetchChars(input.maxChars));
      return { data: { url: input.url, text, contentHash: hash(text) }, costCents: 0 };
    },
    execute: async (input, ctx) => {
      manufacturerProfileCaptureKey(input);
      if (input.ukRegistrationEvidence && ctx.taskContractId !== 'discovery.web_search_candidates') {
        throw new Error('REGISTRATION_EVIDENCE_CONTEXT_INVALID');
      }
      if (input.sellerEvidence !== undefined &&
          (input.sellerEvidence !== 1 || !input.sellerHomepage || input.contactCacheOnly)) {
        throw new Error('SELLER_HOMEPAGE_CRAWL_CONTEXT_INVALID');
      }
      if (input.sellerHomepage && (ctx.taskContractId !== 'company_understanding.extract_claims' ||
          input.exactHtml || input.profileTextRevision)) {
        throw new Error('SELLER_HOMEPAGE_CRAWL_CONTEXT_INVALID');
      }

      const deferred = ctx.deferredSellerHomepage && input.sellerHomepage &&
        ctx.taskContractId === 'company_understanding.extract_claims';
      if (deferred && (!ctx.reserveRobotsDelay || isPdfDocumentUrl(input.url))) {
        throw new ToolPolicyDenied('crawl4ai.fetch', 'ROBOTS_DISALLOWED');
      }
      const scope = ctx.publicHttpScope ?? new PublicHttpScope(ctx.workspaceId, ctx.taskContractId ?? 'crawl4ai.fetch');
      let sitemapRoots: readonly string[] = [];
      const directoryPage = ctx.taskContractId === 'discovery.extract_list' ? ctx.directoryPage : undefined;
      const onPageFetchHealth = ctx.onPageFetchHealth;
      const emitPageFetchHealth = (observed: import('../discovery/directory-page-receipts').DirectoryPageFetch) => {
        if (!onPageFetchHealth) return;
        try {
          onPageFetchHealth(observed);
        } catch {
          // Observe-only health hook must never fail or alter the underlying fetch.
        }
      };
      const emitFetch = (observed: import('../discovery/directory-page-receipts').DirectoryPageFetch) => {
        directoryPage?.onFetch(observed);
        emitPageFetchHealth(observed);
      };
      const checkRobots = async (url: string, pdfRedirect = false) => {
        if (directoryPage && (!directoryPage.admit(url) || (pdfRedirect && !ctx.admitPageNavigation))) {
          emitFetch({ status: 'denied', reason: url === input.url ? 'policy' : 'redirect_scope', url: input.url });
          return false;
        }
        if (directoryPage && pdfRedirect) await ctx.admitPageNavigation!(url);
        let allowedByRules = false;
        const allowed = await dependencies.isAllowedByRobots(url, {
          ...(deferred ? { deferredSellerHomepage: true } : {}),
          onSitemaps: roots => { if (canonicalPageUrl(url) === canonicalPageUrl(input.url)) sitemapRoots = roots; },
          scope, throwOnGuardFailure: true, reserveDelay: ctx.reserveRobotsDelay, authorizeExternalAction: ctx.authorizeExternalAction, signal: ctx.signal,
          ...(!directoryPage && ctx.crawlRateLimitFence ? { crawlRateLimitFence: ctx.crawlRateLimitFence } : {}),
          ...(directoryPage ? {
            directoryCooldown: ctx.directoryRobotsCooldown,
            admitDirectoryRedirect: async next => {
              if (!ctx.admitPageNavigation || !directoryPage.admit(next)) return false;
              await ctx.admitPageNavigation(next);
              return true;
            },
            onDirectoryDecision: decision => {
              allowedByRules = decision.decision === 'allowed';
              directoryPage.onRobots(decision);
            },
            beforePhysicalWire: async () => {
              await ctx.beforeDirectoryRobotsWire?.();
              await ctx.beforePhysicalWire?.();
            },
          } : {}),
        });
        if (!allowed) {
          if (!directoryPage && ctx.crawlRateLimitFence) {
            const fenceState = await ctx.crawlRateLimitFence.check(url);
            if (fenceState.active) {
              throw new CrawlRateLimitDeferredError({
                domain: fenceState.domain,
                nextRetryAtMs: fenceState.nextRetryAtMs,
                attempt: fenceState.attempt,
                httpStatus: fenceState.httpStatus || 429,
              });
            }
          }
          if (directoryPage) {
            emitFetch(allowedByRules
              ? { status: 'error', reason: 'rate_limit', url }
              : { status: 'denied', reason: 'robots', url });
          } else {
            emitPageFetchHealth({ status: 'denied', reason: 'robots', url });
          }
        }
        return allowed;
      };
      if ((input.contactCacheOnly || isPdfDocumentUrl(input.url)) && !(await checkRobots(input.url))) {
        ctx.signal?.throwIfAborted();
        // robots 禁抓 → 合规放弃（不换 UA）。返回空文本，不计失败。
        return emptyCrawl4aiFetchResult(input.url);
      }
      if (input.contactCacheOnly) {
        if (ctx.taskContractId !== 'contact.find_decision_makers' || !dependencies.urlContentCache || !urlContentCacheEnabled()) {
          return emptyCrawl4aiFetchResult(input.url);
        }
        const cached = await dependencies.urlContentCache.get(ctx.workspaceId, input.url, COMPANY_NAVIGATION_RECIPE);
        const usable = cached !== null && (input.contactCacheOnly !== "fresh" || freshCachedPage(cached, input.url, {}, COMPANY_NAVIGATION_RECIPE) !== null);
        recordAcquisitionCacheUse('contact_cache_only', input.url, usable);
        if (!cached || !usable) return emptyCrawl4aiFetchResult(input.url);
        const text = cached.markdown.slice(0, boundedCrawl4aiFetchChars(input.maxChars));
        return { data: { url: input.url, text, contentHash: hash(text) }, costCents: 0 };
      }
      if (isPdfDocumentUrl(input.url)) {
        return executePdfDocumentFetch(input, ctx, dependencies, directoryPage ? url => checkRobots(url, true) : undefined);
      }
      // Static evidence and explicit denials are terminal. Only an admitted JS shell may render.
      const exact = input.exactHtml === true;
      let directoryListing: DirectoryListingEvidence | undefined;
      let directoryVerbatimPage: DirectoryVerbatimPageResult | undefined;
      const hasListingCards = () => Boolean(directoryListing?.cards.length);
      const needsDirectoryVerbatim = (listing: DirectoryListingEvidence | undefined): boolean => {
        if (!directoryPage?.onVerbatimPage) return false;
        if (directoryPage.forceVerbatim || !listing) return true;
        if (!listing.complete) return true;
        if (directoryCardPageGate(listing, 200).page !== 'pass') return true;
        const cardsWithDetail =
          listing.coverage.cardsWithDetail ??
          listing.cards.filter(
            (card) => !card.detailRejection && Boolean(card.address || card.contacts?.length || card.channels?.length),
          ).length;
        return cardsWithDetail === 0;
      };
      const inspectListing: HttpFirstOptions['inspectDocument'] =
        directoryPage?.onListing || directoryPage?.onVerbatimPage
          ? (dom, pageUrl, hintFor) => {
              if (directoryPage.onListing) {
                directoryListing = inspectDirectoryListing(dom, pageUrl, hintFor);
              }
              if (needsDirectoryVerbatim(directoryListing)) {
                directoryVerbatimPage = extractDirectoryVerbatimTextFromDocument(dom, { pageUrl });
              }
            }
          : undefined;
      let renderUrl = input.url;
      {
        const httpFirst = dependencies.fetchHttpFirst ?? fetchPageHttpFirst;
        const cache =
          !exact && !input.ukRegistrationEvidence && httpFirstEnabled() && dependencies.urlContentCache && urlContentCacheEnabled()
            ? { workspaceId: ctx.workspaceId, port: dependencies.urlContentCache }
            : undefined;
        let gateFailure: { error: unknown } | undefined;
        const observeGate = async <T,>(gate: (() => Promise<T>) | undefined): Promise<T | undefined> => {
          try {
            return await gate?.();
          } catch (error) {
            gateFailure = { error };
            throw error;
          }
        };

        let pdfNotRenderable = false;
        const result = await readAdmittedPage(input.url, checkRobots, {
          ...(input.sellerHomepage ? {
            captureNavigation: captureSellerWebsiteNavigation,
            navigationRecipe: SELLER_WEBSITE_NAVIGATION_RECIPE,
          } : { captureNavigation: input.ukRegistrationEvidence ? captureCompanySearchNavigation : captureCompanyContactNavigation }),
          ...(exact ? { exactUrl: true } : {}),
          ...(!directoryPage && !exact ? { allowSameSiteHttpRedirect: true } : {}),
          ...(input.sellerEvidence === 1 ? { evidenceBlocks: true as const } : {}),
          ...(inspectListing ? { inspectDocument: inspectListing } : {}),
          get sitemapRoots() {
            return !input.sellerHomepage && ctx.taskContractId === 'discovery.classify_trade_role' &&
              new URL(input.url).pathname === '/' ? sitemapRoots : undefined;
          },
          ...(!exact && !input.profileTextRevision
            ? {
                extractPdf: dependencies.extractPdf ?? pdfExtractor(dependencies.gateway, ctx.runId ?? ctx.correlationId, dependencies.pdfLimiter, () => assertToolExternalActionAuthorized(ctx)),
                workspaceId: ctx.workspaceId,
              }
            : {}),
          // The tool composition owns this producer; input/context only select the literal mode.
          ...(input.profileTextRevision ? {
            profileTextRevision: input.profileTextRevision,
            captureProfileText: captureManufacturerProfileText,
          } : {}),
          // readAdmittedPage has already checked the same-site redirect scope.
          // End this wire. A separate governed invocation follows after the timer.
          checkRedirectAllowed: deferred ? async url => {
            ctx.onDeferredRedirect?.(url);
            return false;
          } : ctx.admitPageNavigation ? async url => {
            await ctx.admitPageNavigation!(url);
            return checkRobots(url);
          } : async () => false,
          hooks: {
            scope, signal: ctx.signal,
            authorizeExternalAction: exact
              ? async () => (await observeGate(ctx.authorizeExternalAction)) ?? true
              : ctx.authorizeExternalAction,
            beforePhysicalWire: async () => {
              if (exact) await observeGate(ctx.beforePhysicalWire);
              else await ctx.beforePhysicalWire?.();
            },
          },
          ...(cache ? { cache } : {}),
        }, httpFirst).catch((error: unknown) => {
          if (error instanceof PdfNotRenderableError) {
            pdfNotRenderable = true;
            return null;
          }
          throw error;
        });
        if (gateFailure) throw gateFailure.error;
        if (result && (result.kind !== 'denied' || result.reason !== 'robots')) {
          const circuitBlocked = result.kind === 'denied' ? findDomainCircuitBlockedError(result.cause) : undefined;
          emitFetch(circuitBlocked
            ? {
                status: 'denied',
                reason: 'domain_blocked',
                domainBlockedBy: circuitBlocked.reason,
                url: result.canonicalUrl,
              }
            : {
                status: result.kind,
                reason: result.kind === 'page' ? 'read' : result.kind === 'cancelled' ? 'cancelled' : result.reason,
                url: result.canonicalUrl,
                ...('status' in result && result.status !== undefined ? { httpStatus: result.status } : {}),
                ...('blockSignal' in result && result.blockSignal ? { blockSignal: result.blockSignal } : {}),
              });
        }
        if (pdfNotRenderable) emitFetch({ status: 'empty', reason: 'pdf_empty', url: input.url });
        ctx.signal?.throwIfAborted();
        if (result?.kind === 'denied' && result.cause) throw result.cause;
        if ((deferred || input.sellerEvidence === 1) && result?.kind === 'denied') {
          throw new ToolPolicyDenied('crawl4ai.fetch', result.reason === 'robots' ? 'ROBOTS_DISALLOWED' : 'PUBLIC_PAGE_DENIED');
        }
        if (pdfNotRenderable) return emptyCrawl4aiFetchResult(input.url, true);
        if (result?.kind === 'error') {
          if (result.reason === 'rate_limit' && ctx.crawlRateLimitFence) {
            const decision = await ctx.crawlRateLimitFence.recordRateLimit(
              result.canonicalUrl || input.url,
              {
                httpStatus: result.status ?? 429,
                retryAfterMs: result.retryAfterMs,
              },
            );
            if (decision.kind === 'defer') {
              throw new CrawlRateLimitDeferredError({
                domain: decision.domain,
                nextRetryAtMs: decision.nextRetryAtMs,
                attempt: decision.attempt,
                httpStatus: decision.httpStatus,
                retryAfterMs: decision.retryAfterMs,
              });
            }
          }
          throw new Error(`public_page_${result.reason}${result.status ? '_'+result.status : ''}`);
        }
        if (result?.kind === 'page') {
          await ctx.crawlRateLimitFence?.clearOnSuccess(result.canonicalUrl || input.url).catch(() => undefined);
          const output = httpFirstCrawlResult(input, { ...result.page, canonicalUrl: result.canonicalUrl }, Boolean(cache) && !inspectListing);
          if (directoryListing) directoryPage?.onListing?.(directoryListing);
          if (directoryVerbatimPage) directoryPage?.onVerbatimPage?.(directoryVerbatimPage);
          return output;
        }
        directoryListing = undefined;
        directoryVerbatimPage = undefined;
        if (result?.kind !== 'empty' || !result.renderReason) return emptyCrawl4aiFetchResult(input.url);
        renderUrl = result.canonicalUrl;
      }
      // Exact provenance must never fall back to the renderer (or a cached redirect).
      if (exact || deferred) return { data: { url: input.url, text: "", contentHash: "" }, costCents: 0 };
      if (!evidenceRenderEnabled()) {
        emitFetch({ status: 'empty', reason: 'render_disabled', url: renderUrl });
        return emptyCrawl4aiFetchResult(input.url);
      }
      await ctx.admitPageNavigation?.(renderUrl);
      if (!await checkRobots(renderUrl)) {
        ctx.signal?.throwIfAborted();
        return emptyCrawl4aiFetchResult(input.url);
      }
      console.log(`[crawl4ai.fetch] render reason=${RENDER_REASON}`);
      if (input.sellerEvidence === 1) {
        const limit = AbortSignal.timeout(17_000);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit;
        let rendered: Awaited<ReturnType<typeof crawlHtml>>;
        try {
          rendered = await (dependencies.crawlHtml ?? crawlHtml)(
            renderUrl, () => assertToolExternalActionAuthorized(ctx), undefined,
            ctx.beforePhysicalWire, undefined, ctx.workspaceId, undefined,
            { waitUntil: 'domcontentloaded' }, signal,
            { skipRedirectResolution: true, scope, reserveRobotsDelay: ctx.reserveRobotsDelay },
          );
          signal.throwIfAborted();
        } catch (error) {
          ctx.signal?.throwIfAborted();
          if (limit.aborted || isDegradableWorkspaceCrawlTimeout(error, ctx)) {
            return emptyCrawl4aiFetchResult(input.url, true);
          }
          throw error;
        }
        if (canonicalPageUrl(rendered.url) !== canonicalPageUrl(renderUrl)) return emptyCrawl4aiFetchResult(input.url);
        const page = extractHttpFirstPageFromHtml(rendered.html, renderUrl, {
          companyUrl: input.url, captureNavigation: captureSellerWebsiteNavigation,
          navigationRecipe: SELLER_WEBSITE_NAVIGATION_RECIPE, evidenceBlocks: true,
        });
        return page ? httpFirstCrawlResult(input, page, false) : emptyCrawl4aiFetchResult(input.url);
      }
      let renderedBlockSignal: StaticPageBlockSignal | undefined;
      const invokeRender = () =>
        dependencies.crawlUrl(
          renderUrl,
          () => assertToolExternalActionAuthorized(ctx),
          undefined, ctx.beforePhysicalWire, undefined,
          ctx.workspaceId, undefined, ctx.signal, 17_000, Boolean(directoryPage),
          inspectListing ? (html: string, finalUrl: string) => {
            if (canonicalPageUrl(finalUrl) !== canonicalPageUrl(renderUrl)) return;
            const assessed = assessStaticPage(html, finalUrl);
            if (assessed.blockSignal) renderedBlockSignal = assessed.blockSignal;
            extractHttpFirstPageFromHtml(html, finalUrl, { inspectDocument: inspectListing });
            if (directoryListing) directoryPage?.onListing?.(directoryListing);
            if (directoryVerbatimPage) directoryPage?.onVerbatimPage?.(directoryVerbatimPage);
          } : undefined,
          { skipRedirectResolution: true, scope, reserveRobotsDelay: ctx.reserveRobotsDelay },
        );
      let r: Awaited<ReturnType<typeof invokeRender>>;
      try {
        r = await invokeRender();
      } catch (error) {
        emitFetch({ status: 'error', reason: 'render_failed', url: renderUrl });
        if (isDegradableWorkspaceCrawlTimeout(error, ctx)) {
          return { data: { url: input.url, text: "", contentHash: "" }, costCents: 0, degraded: true };
        }
        throw error;
      }
      const text = r.text.slice(0, boundedCrawl4aiFetchChars(input.maxChars));
      const observedBlockSignal =
        renderedBlockSignal ??
        ((directoryPage || onPageFetchHealth) ? detectPageBlockSignal(undefined, text) : undefined);
      emitFetch(text.trim() || hasListingCards()
        ? { status: 'page', reason: 'rendered', url: renderUrl, ...(observedBlockSignal ? { blockSignal: observedBlockSignal } : {}) }
        : { status: 'empty', reason: 'render_empty', url: renderUrl, ...(observedBlockSignal ? { blockSignal: observedBlockSignal } : {}) });
      if (Buffer.byteLength(text, "utf8") > MAX_CRAWL4AI_FETCH_ARTIFACT_BYTES) {
        throw new Error("CRAWL4AI_FETCH_RESULT_TOO_LARGE");
      }
      return {
        data: { url: renderUrl, text, contentHash: hash(text) },
        // 自托管 Crawl4AI 无外部按次边际 API 费用，统一按 0¢ 结算。
        costCents: 0,
        provenance: {
          sourceUrl: renderUrl,
          fetchedAt: new Date().toISOString(),
          contentHash: hash(text),
          parserVersion: "crawl4ai/1",
        },
      };
    },
  };
}

export const crawl4aiFetchTool = createCrawl4aiFetchTool();

/** wikidata.sparql —— 结构化企业发现（免费 CC0，无需 source_policy）。 */
export const wikidataTool: Tool<
  { industryQids: string[]; countryQid?: string; limit?: number; phase?: "exact" | "subclass" },
  { companies: WikidataCompany[] }
> = {
  id: "wikidata.sparql",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "company_registry",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 1 },
  // required：受治理数据源（未登记 fail-closed）；治理域固定为 SPARQL 端点，seed 于 provider.registry。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "query.wikidata.org",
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
    enrichesOnly: false,
  },
  idempotencyKey: (i) => `wikidata.sparql:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["wikidata.sparql"],
  },
  healthCheck: async () => ({ healthy: true, detail: "wdqs" }),
  discoveryV3SingleWireTimeoutMs: 40_000,
  discoveryV3ChargeFree: true,
  execute: async (input, ctx) => {
    const query = { industryQids: input.industryQids, countryQid: input.countryQid, limit: input.limit ?? 50 };
    const beforeRequest = beforeExternalRequest(ctx);
    if (ctx.dispatchDiscoveryV3Wire && input.phase !== "exact" && input.phase !== "subclass") {
      throw new Error("WIKIDATA_NATIVE_PHASE_REQUIRED");
    }
    const companies = ctx.dispatchDiscoveryV3Wire && input.phase
      ? await discoverCompaniesByIndustryNative(query, input.phase, beforeRequest, ctx.dispatchDiscoveryV3Wire)
      : await discoverCompaniesByIndustry(query, beforeRequest);
    return {
      data: { companies },
      costCents: 0,
      provenance: {
        sourceUrl: "https://query.wikidata.org/sparql",
        fetchedAt: new Date().toISOString(),
        parserVersion: "wikidata/1",
      },
    };
  },
};

/** osm.overpass —— 工业标签+地区发现 / 实体校验（免费 ODbL）。 */
export const osmOverpassTool: Tool<
  { areaName: string; tagFilters: { k: string; v?: string }[]; limit?: number },
  { places: OsmPlace[] }
> = {
  id: "osm.overpass",
  version: "1.0.0",
  category: "structured_source",
  sourceClass: "industry_data",
  cost: { unit: "call", estimatedCents: 0, external: true },
  rateLimit: { rps: 1, concurrency: 1 },
  // required：受治理数据源；主端点 overpass-api.de（adapter 可能落 kumi 镜像，治理键固定主端点）。
  compliance: {
    sourcePolicy: "required",
    policyDomain: "overpass-api.de",
    respectsRobots: false,
    personalData: false,
    allowedPurpose: ["discovery"],
    reversible: true,
    authRequired: false,
    risk: "low",
  },
  capabilities: { produces: ["company"], accepts: ["coordinates", "keywords"] },
  idempotencyKey: (i) => `osm.overpass:${stableKey(i)}`,
  durableResultStrategy: {
    kind: "typed_projection",
    schema: CATALOG_RESULT_PROJECTION_SCHEMAS["osm.overpass"],
  },
  healthCheck: async () => ({ healthy: true, detail: "overpass" }),
  discoveryV3SingleWireTimeoutMs: OSM_NATIVE_TIMEOUT_MS,
  executeDiscoveryV3: async (input, ctx) => {
    await assertToolExternalActionAuthorized(ctx);
    const places = await discoverByAreaNative(input, ctx.dispatchDiscoveryV3Wire);
    return {
      data: { places },
      costCents: 0,
      provenance: {
        sourceUrl: "https://overpass-api.de/api/interpreter",
        fetchedAt: new Date().toISOString(),
        parserVersion: "osm/1",
      },
    };
  },
  execute: async (input, ctx) => {
    const { places, partial } = await discoverByAreaDetailed(
      {
        areaName: input.areaName,
        tagFilters: input.tagFilters,
        limit: input.limit ?? 80,
      },
      beforeExternalRequest(ctx),
      ctx.signal,
    );
    return {
      data: { places },
      degraded: partial,
      costCents: 0,
      provenance: {
        sourceUrl: "overpass-api",
        fetchedAt: new Date().toISOString(),
        parserVersion: "osm/1",
      },
    };
  },
};

/** smtp.rcpt_probe —— 邮箱验证的原始 SMTP 出网（端口 25 RCPT 探测，不发 DATA）。 */
export interface SmtpProbeInput {
  /** 邮箱域名（source_policy 以此为键——SUSPENDED/用途门校验的是它，非 MX 主机）。 */
  domain: string;
  /** 已选定的 MX 主机名（工具内再过 SSRF 护栏解析公网 IP 后才连接）。 */
  mxHost: string;
  /** RCPT 目标（真实地址 + 随机地址做 catch-all 探测）。 */
  rcptTo: string[];
}
export interface SmtpProbeOutput {
  reachable: boolean;
  mailFromCode: number | null;
  codes: (number | null)[];
  /** SSRF 护栏拦截（MX 解析到私网/内网 或 直接给 IP）时置位；上层据此判 RISKY，不发生出网。 */
  egressBlocked?: string;
}

/**
 * SMTP RCPT 探测工具（邮箱验证）。**sourcePolicy=advisory** → Broker 执行前按 `domain`
 * 查 source_policy（SUSPENDED 拒 + 用途门），并纳入限流/预算/Trace。SSRF 护栏在 execute 内先行：
 * MX 主机来自外部域名（可被投毒指向内网），解析为公网 IP 才连接，否则 egressBlocked 返回、绝不出网。
 * 不发 DATA（不真正发信）。端口 25 被封/超时 → reachable=false（上层诚实降级 RISKY）。
 */
export interface SmtpRcptProbeToolDependencies {
  resolveMxHost: typeof resolvePublicIp;
  executeSmtpProbe: typeof smtpRcptProbe;
}

export function createSmtpRcptProbeTool(
  dependencies: SmtpRcptProbeToolDependencies = {
    resolveMxHost: resolvePublicIp,
    executeSmtpProbe: smtpRcptProbe,
  },
): Tool<SmtpProbeInput, SmtpProbeOutput> {
  return {
    id: "smtp.rcpt_probe",
    version: "1.0.0",
    category: "verify",
    sourceClass: "email_verification",
    cost: { unit: "call", estimatedCents: 0, external: false },
    // MX 出网要克制：低 rps + 小并发，避免被反垃圾 tarpit/拉黑（每域延迟由 source_policy 兜）。
    rateLimit: { rps: 1, concurrency: 2 },
    // personalData:true —— rcptTo 可含具名人邮箱（john.doe@…），RCPT 握手会把地址发给对端 MX；
    // 按仓库 🔴 红线，凡可能承载人名邮箱的工具一律标 true（喂个人数据/脱敏门的工具元数据判据）。
    // 用途门覆盖 source_policy 词表两种用途：邮箱可达性探测属发现/富集流水线的一环，
    // 只要域策略允许其一即放行（仍受 SUSPENDED 硬门约束）；避免只登记 ['discovery'] 的域被误拒。
    // advisory：标的=任意公司邮箱域（要求预登记会杀死邮箱验证）；登记即强制 SUSPENDED/用途门。
    compliance: {
      sourcePolicy: "advisory",
      respectsRobots: false,
      personalData: true,
      allowedPurpose: ["discovery", "enrichment"],
      reversible: true,
      authRequired: false,
      risk: "medium",
    },
    capabilities: { produces: [], accepts: ["domain"] },
    idempotencyKey: (i) =>
      `smtp.rcpt_probe:${stableKey({ domain: i.domain, mxHost: i.mxHost, rcptTo: i.rcptTo })}`,
    durableResultStrategy: {
      kind: "typed_projection",
      schema: SOURCE_RESULT_PROJECTION_SCHEMAS["smtp.rcpt_probe"],
    },
    durableReplayResult: (result) => ({
      data: {
        reachable: result.data.reachable,
        mailFromCode: result.data.mailFromCode,
        codes: result.data.codes.slice(0, 8),
        egressBlocked: result.data.egressBlocked,
      },
      costCents: result.costCents,
      degraded: result.degraded,
    }),
    healthCheck: async () => ({ healthy: true, detail: "smtp" }),
    execute: async (input, ctx) => {
      // 🛡️ SSRF 护栏：连接前解析 MX 主机并拒私网/内网/云元数据 IP，直连解析出的公网 IP
      // （避免 connect 时二次解析的 TOCTOU/DNS rebinding）。拦截即返回，不发生任何出网。
      await assertToolExternalActionAuthorized(ctx);
      const guard = await dependencies.resolveMxHost(input.mxHost);
      if (!guard.safe || !guard.ip) {
        return {
          data: {
            reachable: false,
            mailFromCode: null,
            codes: [],
            egressBlocked: guard.reason ?? "unsafe",
          },
          costCents: 0,
        };
      }
      await assertToolExternalActionAuthorized(ctx);
      const probe = await dependencies.executeSmtpProbe(
        guard.ip,
        `verify@${SENDER_DOMAIN}`,
        input.rcptTo,
      );
      return {
        data: {
          reachable: probe.reachable,
          mailFromCode: probe.mailFromCode,
          codes: probe.codes,
        },
        costCents: 0,
      };
    },
  };
}

export const smtpRcptProbeTool = createSmtpRcptProbeTool();

export interface BuiltinToolDependencies {
  gateway?: import("../model-gateway/model-gateway").ModelGateway;
  pdfLimiter?: import("../execution-limits/rate-limiter").RateLimitStore;
  /** PR-B 页面缓存端口（组合根从 PrismaService 注入；未注入 = 不缓存）。 */
  urlContentCache?: HttpFirstCachePort;
}

/** 注册全部内置工具（启动期调用）。 */
export function registerBuiltinTools(
  registry: ToolRegistry,
  deps?: BuiltinToolDependencies,
): ToolRegistry {
  registry.register(searxngSearchTool as Tool);
  registry.register(socialSearchTool as Tool);
  registry.register(socialFetchTool as Tool);
  registry.register(
    (deps?.urlContentCache || deps?.gateway
      ? createCrawl4aiFetchTool({
          crawlUrl,
          isAllowedByRobots,
          urlContentCache: deps.urlContentCache, gateway: deps.gateway, pdfLimiter: deps.pdfLimiter,
        })
      : crawl4aiFetchTool) as Tool,
  );
  registry.register(wikidataTool as Tool);
  registry.register(osmOverpassTool as Tool);
  registry.register(smtpRcptProbeTool as Tool);
  return registerSearchProviderTools(registerDeepSeekTools(registry));
}
