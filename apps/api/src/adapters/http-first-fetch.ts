import { captureSellerPublicContactSection } from './seller-public-contact-channels';
import {
  classifyAntiBotResponse,
  type AntiBotKind,
} from './anti-bot-classifier';
import { b2bDirectorySiteForUrl } from './robots-allowlist';
import { formatB2bDirectoryMarkdown, parseB2bDirectoryDocument } from '../discovery/b2b-directory-parser';
import { ToolPolicyDenied } from '../tools/tool-policy-denied';
import { sitemapEvidenceUrl } from './sitemap-navigation';
import { assessStaticPage, canonicalPageUrl, navigationHintsFor, RENDER_REASON, type StaticPageBlockSignal } from './static-page-evidence';
import { extractPageEvidenceBlocks, formatPageEvidence, publicEvidencePageTitle, publicEvidenceSourceUrl, PAGE_EVIDENCE_PARSER_VERSION, type PageEvidence } from './page-evidence-blocks';
import type { PublicHttpScope } from './public-http-pool';
import { recordAcquisitionCacheUse } from "../runtime/acquisition-call-observation";
import { COMPANY_NAVIGATION_RECIPE, PAGE_EVIDENCE_CACHE_RECIPE, SELLER_WEBSITE_EVIDENCE_RECIPE, SELLER_WEBSITE_NAVIGATION_RECIPE, isPageEvidenceRecipe, type CompanyNavigationCapture, type CompanyNavigationRecipe } from './company-navigation';
import {
  buildPdfMarkdownPage,
  DOCLING_PDF_PARSER_VERSION,
  isPdfHttpResponse,
  PdfNotRenderableError,
  type PdfMarkdownExtractor,
} from './docling-pdf-fetch';
import {
  extractFooterContactsFromDocument,
  formatFooterContactsMarkdown,
} from './footer-contact-capture';
import { pdfFilenameFromUrl } from './pdf-url-guard';
/**
 * HTTP-first 抓取（主计划 §3.5b PR-A）：先用受治理的普通 HTTP 拿 HTML，在进程内用
 * readability 抽正文并转 Markdown，仅有明确 JS 壳且缺少静态证据时才申请渲染。基准（独立 181 页语料）：无浏览器抽取 F1 0.955 vs 渲染链路
 * 0.790，且渲染路径慢 24–35 倍。
 *
 * PR-B（缓存层）：可选注入 {@link HttpFirstCachePort}。命中未过期缓存行时带
 * If-None-Match / If-Modified-Since 条件请求；304 直接复用缓存 markdown（不读 body、
 * 不重做抽取），200 时把新正文与校验头写回。缓存读写失败一律退化为普通抓取。
 *
 * 出网治理与 http.get 完全一致：requestPublicHttp 逐跳公网 IP 钉扎，透传 broker 的
 * authorizeExternalAction / beforePhysicalWire 钩子，SSRF 与物理出口观测不削弱。
 */
import { MANUFACTURER_PROFILE_TEXT_REVISION } from "./manufacturer-profile-text";
import { createHash } from "node:crypto";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import {
  ExternalHttpActionDeniedError,
  isExternalHttpPhysicalWireDeniedError,
  isPublicHttpTransportFailure,
  requestPublicHttp,
} from "./guarded-http";
import { EgressBlockedError } from "./url-guard";
import {
  isAdmissibleSameSiteRedirect,
  isCompanyWebsiteEvidenceUrl,
  rewriteSameSiteHttpRedirectToHttps,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from "./same-site-redirect";
import { decodeHttpTextWithCharset } from "./bounded-fetch-response";
import type { DiscoverySourceDispatch } from "./discovery-v3-source-http";

/** 诚实 UA：不做指纹伪装（curl-impersonate 类方案在观察名单，另行决策）。 */
export const HTTP_FIRST_UA =
  "Mozilla/5.0 (compatible; GlobalBot/1.0; +https://global-backend.example/bot)";

/** 可读正文最小字符数（低于此判为薄页 → 回落渲染）。env：HTTP_FIRST_MIN_CHARS。 */
export const DEFAULT_HTTP_FIRST_MIN_CHARS = 200;
const NAVIGATION_PARSER_VERSION = 'http-first/4';
export function httpFirstParserVersion(page: HttpFirstPage, exact: boolean): string {
  if (!exact && page.parserVersion === PAGE_EVIDENCE_PARSER_VERSION) return PAGE_EVIDENCE_PARSER_VERSION;
  if (!exact && page.parserVersion === DOCLING_PDF_PARSER_VERSION) {
    return DOCLING_PDF_PARSER_VERSION;
  }
  return !exact && page.parserVersion === NAVIGATION_PARSER_VERSION ? NAVIGATION_PARSER_VERSION : 'http-first/1';
}
/**
 * 缓存写入的 markdown 字符上限：抓取工具单次最多消费 100k 字符（`boundedCrawl4aiFetchChars`），
 * 200k 足够覆盖且把缓存行大小压到有界（3MB HTML 的正文可能远超此值）。
 */
export const DEFAULT_HTTP_FIRST_CACHE_MAX_CHARS = 200_000;
/** 缓存新鲜期上限（默认 6h）：同日 L1→L2 复抓免重走外网/渲染；env：URL_CONTENT_CACHE_FRESH_TTL_MS（0 关闭）。 */
export const DEFAULT_HTTP_FIRST_FRESH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** 单页 HTTP 抓取上限：15s / 3MB（与 http.get 产物上限一致）。 */
export const HTTP_FIRST_TIMEOUT_MS = 15_000;
const HTTP_FIRST_MAX_BYTES = 3_000_000;
const HTTP_FIRST_MAX_REDIRECTS = SAME_SITE_REDIRECT_MAX_HOPS;

export interface HttpFirstHtmlResponse {
  contentType: string | null;
  body: Buffer;
  /** HTTP 状态码；缺省按 200 处理（既有测试注入器不带此字段）。 */
  status?: number;
  /** Same guarded response URL; not a public Tool option. */
  finalUrl?: string;
  etag?: string | null;
  lastModified?: string | null;
  /** Observe-only WAF response header hint (DataDome / Cloudflare / AWS WAF / Vercel); never alters normal 200 business pages. */
  observedWafHeader?: StaticPageBlockSignal;
  /** 统一反爬响应分类（§2.0），供调用方区分真限流与挑战/静态 403/验证码。 */
  antiBotKind?: AntiBotKind;
  antiBotReason?: string;
  retryAfterMs?: number;
  headers?: Readonly<Record<string, string | undefined>>;
}

/** 条件请求的有效期校验器：来自缓存行的 ETag / Last-Modified。 */
export interface HttpFirstRequestValidators {
  ifNoneMatch?: string | null;
  ifModifiedSince?: string | null;
}

export type HttpFirstHtmlFetcher = (
  url: string,
  validators?: HttpFirstRequestValidators,
) => Promise<HttpFirstHtmlResponse | null>;

export interface HttpFirstPage {
  markdown: string;
  canonicalUrl?: string;
  title: string | null;
  contentHash: string;
  /** 命中缓存时标记来源（304 条件复用或 6h 新鲜期免出网）；普通抓取不带此字段。 */
  fromCache?: "conditional-304" | "fresh-ttl";
  /** Only fixed non-default recipes (navigation / Docling PDF) are tagged; legacy pages keep their original shape. */
  parserVersion?: typeof NAVIGATION_PARSER_VERSION | typeof DOCLING_PDF_PARSER_VERSION | typeof PAGE_EVIDENCE_PARSER_VERSION;
  evidence?: PageEvidence;
}

/** 缓存端口（PR-B）：未过期行为唯一可复用来源；实现负责 TTL 与过期过滤。 */
export interface HttpFirstCachedPage {
  markdown: string;
  contentHash: string;
  etag: string | null;
  lastModified: string | null;
  fetchedAt?: Date;
}

export interface HttpFirstCacheWrite {
  markdown: string;
  contentHash: string;
  etag: string | null;
  lastModified: string | null;
}

export interface HttpFirstCachePort {
  get(workspaceId: string, url: string, recipe?: CompanyNavigationRecipe): Promise<HttpFirstCachedPage | null>;
  put(
    workspaceId: string,
    url: string,
    page: HttpFirstCacheWrite,
    recipe?: CompanyNavigationRecipe,
  ): Promise<void>;
}

export interface HttpFirstCacheOptions {
  /** 租户作用域（RLS 表键）；非 UUID（如平台作用域）由端口实现 no-op。 */
  workspaceId: string;
  port: HttpFirstCachePort;
}

export class RobotsRedirectBlockedError extends Error {
  constructor(public readonly finalUrl: string) {
    super("robots_redirect_blocked");
    this.name = "RobotsRedirectBlockedError";
  }
}

export function isHttpFirstFatalError(error: unknown): boolean {
  return (
    error instanceof EgressBlockedError ||
    error instanceof ExternalHttpActionDeniedError ||
    error instanceof RobotsRedirectBlockedError ||
    error instanceof PdfNotRenderableError ||
    isExternalHttpPhysicalWireDeniedError(error)
  );
}

function isCrossOriginRedirect(initialUrl: string, finalUrl: string | undefined): boolean {
  if (!finalUrl) return false;
  try {
    return new URL(initialUrl).origin !== new URL(finalUrl).origin;
  } catch {
    return true;
  }
}

export interface HttpFirstOptions {
  /** Internal seller and directory DOM projection. */
  evidenceBlocks?: true;
  /** Server-side projection, called before Readability can mutate this response's DOM. */
  inspectDocument?: (document: Document, canonicalUrl: string, hintFor: ReturnType<typeof navigationHintsFor>) => void;
  /** Site-level evidence reads only. Exact page consumers leave this unset. */
  sitemapRoots?: readonly string[];
  onHttpOutcome?: (outcome: PageHttpOutcome) => void;
  onHttpStatus?: (status: number) => void;
  onResponseUrl?: (url: string) => void;
  onStaticDecision?: (
    decision: 'denied' | typeof RENDER_REASON,
    canonicalUrl: string,
    blockSignal?: StaticPageBlockSignal,
    errorPage?: boolean,
  ) => void;
  /** Observe-only block signal hint for directory page telemetry; never blocks or drops pages. */
  onObservedBlockSignal?: (blockSignal: StaticPageBlockSignal) => void;
  /** Evidence mode: no redirects or cached text from the normal fetch path. */
  exactUrl?: boolean;
  /**
   * 允许在同站 `http://` 跳转时把目标自动改写为 `https://` 继续抓取（只改写，绝不发明文 HTTP）；
   * 改写后的 `https://` 仍需经 `checkRedirectAllowed`（SSRF/公网 IP、同站校验与 robots）。
   * 目录页与 `exactUrl` 证据模式必须保持关闭。
   */
  allowSameSiteHttpRedirect?: boolean;
  /** Broker policy, pacing and robots admission before every permitted redirect hop. */
  checkRedirectAllowed?: (finalUrl: string) => Promise<boolean>;
  profileTextRevision?: typeof MANUFACTURER_PROFILE_TEXT_REVISION;
  /** Server-owned tool composition only; never a tool-input/query/context field. */
  captureProfileText?: (html: string, minChars: number) => string | undefined;
  /** Fixed server Tool producer only, never selected by Tool input/context. */
  captureNavigation?: CompanyNavigationCapture;
  navigationRecipe?: CompanyNavigationRecipe;
  /** Optional Docling PDF extractor when a non-exact HTTP response serves `application/pdf`. */
  extractPdf?: PdfMarkdownExtractor;
  /** Optional workspace scope passed to Docling concurrency/audit headers. */
  workspaceId?: string;
  fetchHtml?: HttpFirstHtmlFetcher;
  minChars?: number;
  cache?: HttpFirstCacheOptions;
  /** 缓存写入截断上限（默认 {@link DEFAULT_HTTP_FIRST_CACHE_MAX_CHARS}）；主要供测试注入。 */
  cacheMaxChars?: number;
  /** 覆盖新鲜缓存直出窗口（毫秒，0 关闭直出回到条件请求）；默认读取 URL_CONTENT_CACHE_FRESH_TTL_MS。 */
  freshCacheTtlMs?: number;
  /** 可注入时钟（供单测验证新鲜期判断）。 */
  nowMs?: () => number;
  /** 与 ToolContext / guarded-http 同签名：出网授权与逐跳物理出口观测。 */
  hooks?: {
    scope?: PublicHttpScope;
    signal?: AbortSignal;
    authorizeExternalAction?: () => Promise<boolean>;
    beforePhysicalWire?: () => Promise<void>;
    dispatchDiscoveryV3Wire?: DiscoverySourceDispatch;
  };
}

function defaultMinChars(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.HTTP_FIRST_MIN_CHARS ?? DEFAULT_HTTP_FIRST_MIN_CHARS);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.trunc(parsed)
    : DEFAULT_HTTP_FIRST_MIN_CHARS;
}

function decodeHtml(body: Buffer, contentType: string | null): string {
  return decodeHttpTextWithCharset(body, contentType);
}

async function enforceRedirectRobots(
  url: string,
  fetched: HttpFirstHtmlResponse,
  options: HttpFirstOptions,
): Promise<void> {
  if (
    options.exactUrl ||
    !options.checkRedirectAllowed ||
    !isCrossOriginRedirect(url, fetched.finalUrl)
  ) {
    return;
  }
  const targetUrl = fetched.finalUrl!;
  const allowed = await options.checkRedirectAllowed(targetUrl);
  if (!allowed) {
    throw new RobotsRedirectBlockedError(targetUrl);
  }
}

function defaultFetchHtml(
  hooks?: HttpFirstOptions["hooks"],
  exactUrl = false,
  admitRedirect?: HttpFirstOptions["checkRedirectAllowed"],
  allowSameSiteHttpRedirect = false,
): HttpFirstHtmlFetcher {
  return async (url, validators) => {
    const isDirectorySite = Boolean(b2bDirectorySiteForUrl(url));
    const headers: Record<string, string> = {
      "User-Agent": isDirectorySite ? HTTP_FIRST_UA : "GlobalBot/1.0",
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
    };
    if (validators?.ifNoneMatch)
      headers["If-None-Match"] = validators.ifNoneMatch;
    if (validators?.ifModifiedSince)
      headers["If-Modified-Since"] = validators.ifModifiedSince;
    const allowRewrite = allowSameSiteHttpRedirect && !exactUrl;
    let currentUrl = url;
    const visited = new Set<string>([canonicalPageUrl(url)]);
    const res = await requestPublicHttp(
      url,
      {
        method: "GET",
        headers,
        timeoutMs: HTTP_FIRST_TIMEOUT_MS,
        maxBytes: HTTP_FIRST_MAX_BYTES,
        maxRedirects: exactUrl || !admitRedirect || hooks?.dispatchDiscoveryV3Wire ? 0 : HTTP_FIRST_MAX_REDIRECTS,
      },
      (hooks || admitRedirect)
        ? {
            scope: hooks?.scope,
            beforeRedirect: admitRedirect ? async next => {
              let targetUrl = next;
              let rewrittenUrl: string | undefined;
              const parsedNext = URL.parse(next);
              if (allowRewrite && parsedNext?.protocol === "http:") {
                const rewritten = rewriteSameSiteHttpRedirectToHttps(currentUrl, parsedNext, "page");
                if (!rewritten) {
                  throw new EgressBlockedError("redirect_scope");
                }
                const rewrittenCanonical = canonicalPageUrl(rewritten);
                if (visited.has(rewrittenCanonical)) {
                  throw new EgressBlockedError("redirect_scope");
                }
                targetUrl = rewritten;
                rewrittenUrl = rewritten;
              }
              try {
                if (await admitRedirect(targetUrl)) {
                  currentUrl = targetUrl;
                  visited.add(canonicalPageUrl(targetUrl));
                  return rewrittenUrl ? { rewriteUrl: rewrittenUrl } : undefined;
                }
              } catch (cause) {
                if (cause instanceof EgressBlockedError) throw cause;
                hooks?.signal?.throwIfAborted();
                throw new ExternalHttpActionDeniedError({ cause });
              }
              throw new RobotsRedirectBlockedError(targetUrl);
            } : undefined,
            signal: hooks?.signal,
            authorizeExternalAction: hooks?.authorizeExternalAction,
            beforePhysicalWire: hooks?.beforePhysicalWire,
            ...(hooks?.dispatchDiscoveryV3Wire ? { dispatchPhysicalWire: hooks.dispatchDiscoveryV3Wire } : {}),
          }
        : undefined,
    );
    const etag = res.headers.etag ?? null;
    const lastModified = res.headers["last-modified"] ?? null;
    // 304 无 location：guarded-http 以 ok:false 原样返回，必须先于 2xx 判定处理。
    if (res.status === 304) {
      return {
        contentType: res.headers["content-type"] ?? null,
        body: Buffer.alloc(0),
        status: 304,
        finalUrl: res.finalUrl,
        etag,
        lastModified,
      };
    }

    const decodedBody =
      res.body.length > 0
        ? decodeHtml(res.body, res.headers["content-type"] ?? null)
        : "";
    const antiBot = classifyAntiBotResponse({
      status: res.status,
      headers: res.headers,
      body: decodedBody,
      url: res.finalUrl,
    });
    const observedWafHeader =
      antiBot.challengeHeaderDetected && antiBot.blockSignal
        ? antiBot.blockSignal
        : undefined;
    return {
      contentType: res.headers["content-type"] ?? null,
      body: res.body,
      finalUrl: res.finalUrl,
      status: res.status,
      etag,
      lastModified,
      headers: res.headers,
      antiBotKind: antiBot.kind,
      antiBotReason: antiBot.reason,
      ...(antiBot.retryAfterMs !== undefined ? { retryAfterMs: antiBot.retryAfterMs } : {}),
      ...(observedWafHeader ? { observedWafHeader } : {}),
    };
  };
}

/**
 * PR-B 观测：页面缓存状态进结构化日志（设计 §4.5）。artifact 绑定路径只持久化
 * artifact 引用、不保存 provenance，所以命中率只能从 worker 日志聚合
 * `[http-cache] state=…` 行。只记域名。
 */
function defaultFreshCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.URL_CONTENT_CACHE_FRESH_TTL_MS?.trim();
  if (!raw) return DEFAULT_HTTP_FIRST_FRESH_CACHE_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.trunc(parsed)
    : DEFAULT_HTTP_FIRST_FRESH_CACHE_TTL_MS;
}

function logPageCacheState(
  url: string,
  state: "miss" | "conditional-304" | "fresh-ttl",
): void {
  console.log(`[http-cache] state=${state} host=${new URL(url).hostname}`);
}

function turndown(): TurndownService {
  return new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  });
}

function extractPage(html: string, minChars: number, navigation?: { capture: CompanyNavigationCapture; companyUrl: string; pageUrl: string }): HttpFirstPage | null {
  if (!/<html|<body|<p|<div|<article/i.test(html.slice(0, 65_536))) return null;
  const { document } = parseHTML(html);
  const links = navigation?.capture(document as unknown as Document, navigation.companyUrl, navigation.pageUrl) ?? "";
  const footerBlock = navigation
    ? formatFooterContactsMarkdown(
        extractFooterContactsFromDocument(
          document as unknown as Document,
          navigation.companyUrl,
          navigation.pageUrl,
        ),
      )
    : "";
  const article = new Readability(document as unknown as Document).parse();
  const text = (article?.textContent ?? "").trim();
  const body = article && text.length >= minChars ? turndown().turndown(article.content ?? text).trim() : "";
  const markdown = [links, body, footerBlock].filter(Boolean).join("\n\n");
  if (!markdown) return null;
  return {
    markdown,
    title: article?.title?.trim() || null,
    ...(navigation ? { parserVersion: NAVIGATION_PARSER_VERSION } : {}),
    contentHash: createHash("sha256").update(markdown, "utf8").digest("hex"),
  };
}

function acceptsHtml(
  contentType: string | null | undefined,
  exactUrl?: boolean,
): boolean {
  const type = contentType?.toLowerCase() ?? "";
  return (
    (!exactUrl && !type) ||
    type.includes("text/html") ||
    type.includes("application/xhtml")
  );
}

function extractionSettings(options: HttpFirstOptions) {
  return {
    valid:
      options.profileTextRevision === undefined ||
      (options.profileTextRevision === MANUFACTURER_PROFILE_TEXT_REVISION &&
        options.exactUrl === true &&
        typeof options.captureProfileText === "function"),
    minChars: options.minChars ?? defaultMinChars(),
    cacheRecipe: !options.exactUrl && options.evidenceBlocks
      ? options.navigationRecipe === SELLER_WEBSITE_NAVIGATION_RECIPE
        ? SELLER_WEBSITE_EVIDENCE_RECIPE : PAGE_EVIDENCE_CACHE_RECIPE
      : !options.exactUrl && typeof options.captureNavigation === "function"
      ? options.navigationRecipe ?? COMPANY_NAVIGATION_RECIPE : undefined,
  };
}
function extractResponsePage(
  html: string,
  options: HttpFirstOptions,
  minChars: number,
  context: { companyUrl: string; pageUrl: string },
): HttpFirstPage | null {
  if (!options.profileTextRevision) return extractPage(html, minChars,
    !options.exactUrl && options.captureNavigation ? { ...context, capture: options.captureNavigation } : undefined);
  const markdown = options.captureProfileText?.(html, minChars);
  return markdown
    ? {
        markdown,
        title: null,
        contentHash: createHash("sha256")
          .update(markdown, "utf8")
          .digest("hex"),
      }
    : null;
}

function responseContext(companyUrl: string, response: HttpFirstHtmlResponse) {
  return { companyUrl, pageUrl: response.finalUrl ?? companyUrl };
}
function projectStaticHtml(html: string, options: HttpFirstOptions, minChars: number,
  context: { companyUrl: string; pageUrl: string }): HttpFirstPage | null {
  const canonicalUrl = canonicalPageUrl(context.pageUrl);
  const assessment = assessStaticPage(html, canonicalUrl);
  if (assessment.decision === 'denied') {
    options.onStaticDecision?.('denied', canonicalUrl, assessment.blockSignal, assessment.errorPage);
    return null;
  }
  if (assessment.blockSignal) {
    options.onObservedBlockSignal?.(assessment.blockSignal);
  }
  let parsedDom: Document | undefined;
  const isB2bDirectory = !options.exactUrl && !options.profileTextRevision && b2bDirectorySiteForUrl(canonicalUrl) !== null;
  if (options.inspectDocument || options.evidenceBlocks || isB2bDirectory) {
    const { document } = parseHTML(html);
    const dom = document as unknown as Document;
    parsedDom = dom;
    const evidence = options.evidenceBlocks && !options.exactUrl
      ? extractPageEvidenceBlocks(dom, canonicalUrl, new Date((options.nowMs ?? Date.now)()).toISOString())
      : undefined;
    options.inspectDocument?.(dom, canonicalUrl, navigationHintsFor(dom, canonicalUrl));
    if (evidence) {
      if (assessment.decision !== RENDER_REASON && publicEvidenceSourceUrl(canonicalUrl)) {
        const body = formatPageEvidence(evidence, 850, true);
        const navigation = options.captureNavigation?.(dom, context.companyUrl, canonicalUrl) ?? '';
        if (!body && !navigation && !assessment.visible.trim()) return null;
        const contactSection = options.navigationRecipe === SELLER_WEBSITE_NAVIGATION_RECIPE
          ? captureSellerPublicContactSection(dom, canonicalUrl) : '';
        const markdown = ['## Website evidence v1', body, contactSection,
          navigation && `## Page navigation\n${navigation}`].filter(Boolean).join('\n\n');
        return { canonicalUrl, title: publicEvidencePageTitle(dom.title), markdown, evidence,
          parserVersion: PAGE_EVIDENCE_PARSER_VERSION, contentHash: createHash('sha256').update(markdown).digest('hex') };
      }
      if (assessment.decision !== RENDER_REASON) return null;
    }
  }
  if (isB2bDirectory && parsedDom) {
    const structured = parseB2bDirectoryDocument(parsedDom, canonicalUrl);
    if (structured && (structured.companies.length > 0 || structured.cphiIndexUrl)) {
      const structuredMarkdown = formatB2bDirectoryMarkdown(structured) || parsedDom.title?.trim() || canonicalUrl;
      return {
        ...(options.captureNavigation ? { parserVersion: NAVIGATION_PARSER_VERSION } : {}),
        title: parsedDom.title?.trim() || null,
        canonicalUrl,
        markdown: structuredMarkdown,
        contentHash: createHash('sha256').update(structuredMarkdown, 'utf8').digest('hex'),
      };
    }
  }
  if (!options.exactUrl && assessment.decision === RENDER_REASON) {
    options.onStaticDecision?.(RENDER_REASON, canonicalUrl);
    return null;
  }
  const page = extractResponsePage(html, options, minChars, context);
  if (options.exactUrl) return page;
  const markdown = [page?.markdown ?? (assessment.decision === 'static' ? assessment.visible : ''), ...assessment.structured].filter(Boolean).join("\n\n");
  return markdown ? { ...page, ...(options.captureNavigation ? { parserVersion: NAVIGATION_PARSER_VERSION } : {}),
    title: page?.title ?? null, canonicalUrl, markdown,
    contentHash: createHash('sha256').update(markdown).digest('hex') } : null;
}

/** Reusable HTML→Markdown extractor matching crawl4ai.fetch's navigation recipe for L1 cache warming. */
export function extractHttpFirstPageFromHtml(
  html: string,
  pageUrl: string,
  options: {
    companyUrl?: string;
    minChars?: number;
    captureNavigation?: CompanyNavigationCapture;
    navigationRecipe?: CompanyNavigationRecipe;
    evidenceBlocks?: true;
    inspectDocument?: HttpFirstOptions['inspectDocument'];
  } = {},
): HttpFirstPage | null {
  try {
    const minChars = options.minChars ?? defaultMinChars();
    return projectStaticHtml(html, { captureNavigation: options.captureNavigation, navigationRecipe: options.navigationRecipe,
      evidenceBlocks: options.evidenceBlocks, inspectDocument: options.inspectDocument }, minChars,
      { companyUrl: options.companyUrl ?? pageUrl, pageUrl });

  } catch {
    return null;
  }
}

function cachedPage(
  cached: HttpFirstCachedPage,
  url: string,
  recipe?: CompanyNavigationRecipe,
  fromCache: "conditional-304" | "fresh-ttl" = "conditional-304",
): HttpFirstPage | null {
  if (isPageEvidenceRecipe(recipe)) {
    try {
      const parsed = JSON.parse(cached.markdown) as HttpFirstPage;
      const sourceUrl = publicEvidenceSourceUrl(url);
      if (parsed.parserVersion !== PAGE_EVIDENCE_PARSER_VERSION ||
          !sourceUrl || parsed.canonicalUrl !== sourceUrl || typeof parsed.markdown !== 'string' ||
          parsed.contentHash !== cached.contentHash || !Array.isArray(parsed.evidence?.blocks)) return null;
      return { ...parsed, canonicalUrl: canonicalPageUrl(url), fromCache };
    } catch {
      return null;
    }
  }
  return {
    markdown: cached.markdown,
    canonicalUrl: canonicalPageUrl(url),
    title: null,
    contentHash: cached.contentHash,
    fromCache,
    ...(recipe ? { parserVersion: NAVIGATION_PARSER_VERSION } : {}),
  };
}
function readCache(cache: HttpFirstCacheOptions, url: string, recipe?: CompanyNavigationRecipe) {
  return recipe ? cache.port.get(cache.workspaceId, url, recipe) : cache.port.get(cache.workspaceId, url);
}
function writeCache(cache: HttpFirstCacheOptions, url: string, page: HttpFirstCacheWrite, recipe?: CompanyNavigationRecipe) {
  return recipe ? cache.port.put(cache.workspaceId, url, page, recipe) : cache.port.put(cache.workspaceId, url, page);
}

function isPageTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.message === 'public_http_timeout' ||
    error.message === 'L1_WEBSITE_DEADLINE' || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
}

async function fetchHtmlSafely(
  url: string,
  options: HttpFirstOptions,
  sendValidators: HttpFirstRequestValidators | undefined,
): Promise<HttpFirstHtmlResponse | null> {
  try {
    const fetcher =
      options.fetchHtml ??
      defaultFetchHtml(
        options.hooks,
        options.exactUrl,
        options.checkRedirectAllowed,
        options.allowSameSiteHttpRedirect === true && !options.exactUrl,
      );
    return await fetcher(url, sendValidators);
  } catch (error) {
    options.hooks?.signal?.throwIfAborted();
    if (options.hooks?.dispatchDiscoveryV3Wire || isHttpFirstFatalError(error)) throw error;
    options.onHttpOutcome?.({ kind: 'error', reason: isPageTimeout(error) ? 'timeout' : 'network' });
    return null;
  }
}

async function extractFetchedResponse(
  url: string,
  fetched: HttpFirstHtmlResponse,
  options: HttpFirstOptions,
  minChars: number,
): Promise<HttpFirstPage | null> {
  if (
    !options.exactUrl &&
    !options.profileTextRevision &&
    options.extractPdf &&
    isPdfHttpResponse(fetched.finalUrl ?? url, fetched.contentType, fetched.body)
  ) {
    const targetUrl = fetched.finalUrl ?? url;
    const filename = pdfFilenameFromUrl(targetUrl);
    const markdown = await options.extractPdf({
      signal: options.hooks?.signal,
      url: targetUrl,
      filename,
      bytes: fetched.body,
      workspaceId: options.workspaceId,
    });
    if (markdown) return buildPdfMarkdownPage(markdown, filename);
    throw new PdfNotRenderableError(targetUrl);
  }
  if (!acceptsHtml(fetched.contentType, options.exactUrl)) {
    options.onHttpOutcome?.({ kind: 'empty', reason: 'unsupported_type', status: fetched.status });
    return null;
  }
  try {
    const html = decodeHtml(fetched.body, fetched.contentType);
    return projectStaticHtml(html, options, minChars, responseContext(url, fetched));
  } catch {
    return null;
  }
}

export function freshCachedPage(
  cached: HttpFirstCachedPage | null,
  url: string,
  options: HttpFirstOptions,
  cacheRecipe?: CompanyNavigationRecipe,
): HttpFirstPage | null {
  if (!cached?.fetchedAt) return null;
  const freshTtlMs = options.freshCacheTtlMs ?? defaultFreshCacheTtlMs();
  if (freshTtlMs <= 0) return null;
  if ((options.nowMs ?? Date.now)() - cached.fetchedAt.getTime() >= freshTtlMs) return null;
  return cachedPage(cached, url, cacheRecipe, "fresh-ttl");
}

/**
 * 抓一页并抽成 Markdown。null 表示无可用正文，渲染资格由单独的静态判定给出。
 */
export async function fetchPageHttpFirst(
  url: string,
  options: HttpFirstOptions = {},
): Promise<HttpFirstPage | null> {
  const { valid, minChars, cacheRecipe } = extractionSettings(options);
  if (!valid) return null;
  options.hooks?.signal?.throwIfAborted();
  const cache = options.exactUrl || options.inspectDocument ? undefined : options.cache;
  let cached: HttpFirstCachedPage | null = null;
  if (cache) {
    try {
      cached = await readCache(cache, url, cacheRecipe);
      if (cached && isPageEvidenceRecipe(cacheRecipe) && !cachedPage(cached, url, cacheRecipe)) cached = null;
    } catch {
      cached = null;
    }
  }
  const freshHit = freshCachedPage(cached, url, options, cacheRecipe);
  if (freshHit) {
    recordAcquisitionCacheUse('http_first', url, true);
    logPageCacheState(url, "fresh-ttl");
    options.hooks?.signal?.throwIfAborted();
    return freshHit;
  }
  const validators: HttpFirstRequestValidators | undefined = cached
    ? { ifNoneMatch: cached.etag, ifModifiedSince: cached.lastModified }
    : undefined;
  const sendValidators =
    validators && (validators.ifNoneMatch || validators.ifModifiedSince)
      ? validators
      : undefined;

  const fetched = await fetchHtmlSafely(url, options, sendValidators);
  if (cache) recordAcquisitionCacheUse('http_first', url, fetched?.status === 304 && cached !== null);
  options.hooks?.signal?.throwIfAborted();
  if (fetched) {
    options.onResponseUrl?.(canonicalPageUrl(fetched.finalUrl ?? url));
    if (typeof fetched.status === 'number') options.onHttpStatus?.(fetched.status);
    if (fetched.observedWafHeader) options.onObservedBlockSignal?.(fetched.observedWafHeader);
  }
  if (fetched?.status && fetched.status !== 304 && (fetched.status < 200 || fetched.status >= 300)) {
    const status = fetched.status;
    const fallbackBody =
      fetched.antiBotKind === undefined && fetched.body.length > 0
        ? decodeHtml(fetched.body, fetched.contentType)
        : undefined;
    const fallbackAntiBot =
      fetched.antiBotKind === undefined
        ? classifyAntiBotResponse({
            status,
            headers: fetched.headers,
            body: fallbackBody,
            url: fetched.finalUrl ?? url,
            nowMs: (options.nowMs ?? Date.now)(),
          })
        : undefined;
    const antiBotKind = fetched.antiBotKind ?? fallbackAntiBot?.kind;
    const retryAfterMs = fetched.retryAfterMs ?? fallbackAntiBot?.retryAfterMs;
    const blockSignal = fetched.observedWafHeader ?? fallbackAntiBot?.blockSignal;
    if (antiBotKind === 'TRUE_RATE_LIMIT') {
      options.onHttpOutcome?.({
        kind: 'error',
        reason: 'rate_limit',
        status,
        antiBotKind,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    } else if (antiBotKind === 'JS_CHALLENGE') {
      options.onHttpOutcome?.({
        kind: 'denied',
        reason: 'waf',
        status,
        blockSignal: blockSignal ?? 'waf',
        antiBotKind,
      });
    } else if (
      antiBotKind === 'CAPTCHA_OR_LOGIN_WALL' ||
      antiBotKind === 'STATIC_403' ||
      [401, 403, 407, 429, 451].includes(status)
    ) {
      options.onHttpOutcome?.({
        kind: 'denied',
        reason: 'http_denied',
        status,
        ...(blockSignal ? { blockSignal } : {}),
        ...(antiBotKind ? { antiBotKind } : {}),
      });
    } else if (status === 404 || status === 410) {
      options.onHttpOutcome?.({ kind: 'empty', reason: 'not_found', status });
    } else {
      options.onHttpOutcome?.({ kind: 'error', reason: status >= 500 ? 'upstream_5xx' : 'http_status', status });
    }
    return null;
  }
  if (!fetched || (options.exactUrl && fetched.status !== 200)) return null;
  if (
    fetched.status !== 304 &&
    (fetched.antiBotKind === 'JS_CHALLENGE' || fetched.antiBotKind === 'CAPTCHA_OR_LOGIN_WALL')
  ) {
    const status = fetched.status ?? 200;
    options.onHttpOutcome?.({
      kind: 'denied',
      reason: 'waf',
      status,
      blockSignal:
        fetched.observedWafHeader ??
        (fetched.antiBotKind === 'CAPTCHA_OR_LOGIN_WALL' ? 'captcha' : 'waf'),
      antiBotKind: fetched.antiBotKind,
    });
    return null;
  }
  if (fetched.status === 304) {
    if (!cached || canonicalPageUrl(fetched.finalUrl ?? url) !== canonicalPageUrl(url)) return null;
    logPageCacheState(url, "conditional-304");
    return cachedPage(cached, url, cacheRecipe);
  }
  if (options.fetchHtml) await enforceRedirectRobots(url, fetched, options);
  const page = await extractFetchedResponse(url, fetched, options, minChars);
  if (!page) return null;
  if (cache && canonicalPageUrl(fetched.finalUrl ?? url) === canonicalPageUrl(url)) {
    try {
      const cacheMaxChars =
        options.cacheMaxChars ?? DEFAULT_HTTP_FIRST_CACHE_MAX_CHARS;
      if (isPageEvidenceRecipe(cacheRecipe)) {
        const serialized = JSON.stringify({ ...page, canonicalUrl: publicEvidenceSourceUrl(url) });
        if (page.parserVersion === PAGE_EVIDENCE_PARSER_VERSION && serialized.length <= cacheMaxChars) {
          await writeCache(cache, url, { markdown: serialized, contentHash: page.contentHash,
            etag: fetched.etag ?? null, lastModified: fetched.lastModified ?? null }, cacheRecipe);
        }
      } else {
        const cachedMarkdown = page.markdown.slice(0, cacheMaxChars);
        await writeCache(cache, url, {
          markdown: cachedMarkdown,
          contentHash:
            cachedMarkdown === page.markdown
              ? page.contentHash
              : createHash("sha256")
                  .update(cachedMarkdown, "utf8")
                  .digest("hex"),
          etag: fetched.etag ?? null,
          lastModified: fetched.lastModified ?? null,
        }, cacheRecipe);
      }
    } catch {
      // 缓存写失败不影响本次抓取结果。
    }
    logPageCacheState(url, "miss");
  }
  return page;
}

/** Navigation links observed by inspectDocument are hints; following one requires another admission. */
type PageHttpOutcome =
  | { kind: 'error'; reason: 'timeout' | 'network' | 'upstream_5xx' | 'http_status' | 'rate_limit'; status?: number; antiBotKind?: AntiBotKind; retryAfterMs?: number }
  | { kind: 'empty'; reason: 'not_found' | 'unsupported_type' | 'no_evidence'; status?: number; renderReason?: typeof RENDER_REASON }
  | { kind: 'denied'; reason: 'invalid_url' | 'robots' | 'policy' | 'http_denied' | 'waf' | 'error_page' | 'egress_blocked' | 'redirect_scope';
      status?: number; blockSignal?: StaticPageBlockSignal; antiBotKind?: AntiBotKind; cause?: EgressBlockedError | ExternalHttpActionDeniedError };

export type AdmittedPageResult =
  | { kind: 'page'; canonicalUrl: string; page: HttpFirstPage; status?: number; blockSignal?: StaticPageBlockSignal }
  | (PageHttpOutcome & { canonicalUrl: string })
  | { kind: 'denied'; reason: 'invalid_url'; canonicalUrl: null; cause?: undefined }
  | { kind: 'cancelled'; canonicalUrl: string };

/** Server-only entry point. Actual response DOM is available synchronously and never cached or returned. */
export async function readAdmittedPage(url: string, admit: (url: string) => Promise<boolean>,
  options: HttpFirstOptions = {}, fetchPage = fetchPageHttpFirst): Promise<AdmittedPageResult> {
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || url.length > 2000)
    return { kind: 'denied', canonicalUrl: null, reason: 'invalid_url' };
  let canonicalUrl = canonicalPageUrl(parsed.href);
  let outcome: PageHttpOutcome | undefined;
  let httpStatus: number | undefined;
  let blockSignal: StaticPageBlockSignal | undefined;
  const admitNext = async (next: string) => {
    const target = new URL(next);
    const publicWebsiteAlias =
      target.protocol === 'https:'
        ? isAdmissibleSameSiteRedirect(parsed, target)
        : !parsed.port &&
          target.protocol === parsed.protocol &&
          isCompanyWebsiteEvidenceUrl(next, parsed.hostname);
    if (target.origin !== parsed.origin && !publicWebsiteAlias) throw new EgressBlockedError('redirect_scope');
    return (options.checkRedirectAllowed ?? admit)(next);
  };
  let decision: 'denied' | typeof RENDER_REASON | undefined;
  let staticErrorPage = false;
  try {
    options.hooks?.signal?.throwIfAborted();
    if (!await admit(canonicalUrl)) {
      options.hooks?.signal?.throwIfAborted();
      return { kind: 'denied', reason: 'robots', canonicalUrl };
    }
    const page = await fetchPage(canonicalUrl, { ...options, checkRedirectAllowed: admitNext,
      onHttpOutcome: value => { outcome = value; },
      onHttpStatus: value => { httpStatus = value; },
      onResponseUrl: final => { canonicalUrl = final; },
      onObservedBlockSignal: signal => { blockSignal = signal; },
      onStaticDecision: (value, target, signal, errorPage) => {
        decision = value;
        canonicalUrl = target;
        blockSignal = signal;
        staticErrorPage = Boolean(errorPage);
      } });
    options.hooks?.signal?.throwIfAborted();
    if (page) {
      return {
        kind: 'page',
        canonicalUrl: page.canonicalUrl ?? canonicalUrl,
        page,
        ...(httpStatus !== undefined ? { status: httpStatus } : {}),
        ...(blockSignal ? { blockSignal } : {}),
      };
    }
    if (outcome) return { ...outcome, canonicalUrl };
    if (decision === 'denied') {
      if (staticErrorPage && !blockSignal) {
        return { kind: 'denied', reason: 'error_page', canonicalUrl, ...(httpStatus !== undefined ? { status: httpStatus } : {}) };
      }
      return { kind: 'denied', reason: 'waf', canonicalUrl, ...(httpStatus !== undefined ? { status: httpStatus } : {}), ...(blockSignal ? { blockSignal } : {}) };
    }
    if (decision === RENDER_REASON && options.sitemapRoots?.length && !options.exactUrl && !options.hooks?.dispatchDiscoveryV3Wire) {
      const deadline = AbortSignal.timeout(8_000);
      const hooks = { ...options.hooks, signal: options.hooks?.signal ? AbortSignal.any([options.hooks.signal, deadline]) : deadline };
      const target = await sitemapEvidenceUrl(new URL(canonicalUrl).origin, options.sitemapRoots, async sitemap => {
        if (!await admitNext(sitemap)) throw new RobotsRedirectBlockedError(sitemap);
        const isDirectorySitemap = Boolean(b2bDirectorySiteForUrl(sitemap));
        const response = await requestPublicHttp(sitemap, { maxBytes: 256_000, maxRedirects: 0, timeoutMs: 3_000,
          headers: { 'User-Agent': isDirectorySitemap ? HTTP_FIRST_UA : 'GlobalBot/1.0', Accept: 'application/xml,text/xml' } }, hooks);
        if ([401, 403, 407, 429].includes(response.status)) outcome = { kind: 'denied', reason: 'http_denied', status: response.status };
        if (response.status >= 500) outcome = { kind: 'error', reason: 'upstream_5xx', status: response.status };
        return response.ok ? response.text : null;
      });
      if (outcome) return { ...(outcome as PageHttpOutcome), canonicalUrl };
      if (target && canonicalPageUrl(target) !== canonicalUrl) {
        const child = await readAdmittedPage(target, admitNext, { ...options, hooks, sitemapRoots: undefined,
          checkRedirectAllowed: undefined }, fetchPage);
        if (child.kind !== 'empty') return child;
      }
    }
    return { kind: 'empty', reason: 'no_evidence', canonicalUrl, ...(httpStatus !== undefined ? { status: httpStatus } : {}), ...(decision ? { renderReason: decision } : {}) };
  } catch (error) {
    if (options.hooks?.signal?.aborted) {
      const reason = options.hooks.signal.reason;
      return isPageTimeout(reason)
        ? { kind: 'error', reason: 'timeout', canonicalUrl } : { kind: 'cancelled', canonicalUrl };
    }
    if (error instanceof ToolPolicyDenied) return { kind: 'denied', reason: 'policy', canonicalUrl };
    if (isPageTimeout(error)) return { kind: 'error', reason: 'timeout', canonicalUrl };
    if (isPublicHttpTransportFailure(error) || error instanceof EgressBlockedError &&
        ['no_address', 'dns_lookup_failed'].includes(error.code)) return { kind: 'error', reason: 'network', canonicalUrl };
    if (error instanceof RobotsRedirectBlockedError) return { kind: 'denied', reason: 'robots', canonicalUrl: canonicalPageUrl(error.finalUrl) };
    if (error instanceof EgressBlockedError || error instanceof ExternalHttpActionDeniedError) return { kind: 'denied', reason: error instanceof ExternalHttpActionDeniedError ? 'policy' : error.code === 'redirect_scope' ? 'redirect_scope' : 'egress_blocked', canonicalUrl, cause: error };
    throw error;
  }
}
