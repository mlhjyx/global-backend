import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { readWebsiteIdentity, type WebsiteIdentity } from './qualification-evidence';
import { captureCompanyContactNavigation } from '../../adapters/company-contact-navigation';
import { COMPANY_NAVIGATION_RECIPE } from '../../adapters/company-navigation';
import { isPublicHttpTransportFailure } from '../../adapters/guarded-http';
import type { DohAnswerCache } from '../../adapters/net-guard';
import {
  DEFAULT_HTTP_FIRST_CACHE_MAX_CHARS,
  extractHttpFirstPageFromHtml,
  type HttpFirstCachePort,
} from '../../adapters/http-first-fetch';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';
import { parseWildcardDisallow } from '../../adapters/robots';
import { isCrawl4aiRenderEmptyHtml, type CrawlHtmlResult } from '../../adapters/web-crawler';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { isHardWafOrErrorText, isWafOrStubWebsiteSummary } from '../../shared-facts';
import { artifactSubjectSkipReason } from '../../tools/artifact-subject-denial';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import type { Crawl4aiRenderInput, HttpGetInput, HttpGetOutput } from '../../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { isCompanyWebsitePageUrl, isStatutoryDisclosurePageUrl } from '../impressum/find-legal-pages';
import { cfRenderEmailGuard, hasEmailAddressToken } from '../impressum/cf-render-email-guard';
import {
  extractStatutoryDirectorsFromHtml,
  type StatutoryDirector,
} from '../impressum/statutory-director-extract';
import { inspectPassiveDns, type PassiveDnsSummary } from '../providers/passive-dns';
import {
  extractHtmlChannelsAndLinks,
  extractJsonLdFacts,
  extractVisibleBodyText, extractSalesPageText, extractCompanyAboutText, extractCompanyGroupNarrative,
  extractTitle,
  isPdfBodyContent,
  isSpaShellHtml,
  isThinHtmlPage,
  MAX_VISIBLE_TEXT_CHARS,
  SPA_THIN_VISIBLE_TEXT_THRESHOLD,
  websiteLegalText,
  type JsonLdFacts,
} from './raw-html-parser';
import { readSalesPageLinks, type SalesPageLink } from './sales-page-links';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { BuyerWebsitePage } from './buyer-qualification';
import type { CrawlSingleflight } from './crawl-singleflight';

export {
  extractHtmlChannelsAndLinks,
  extractJsonLdFacts,
  extractVisibleBodyText, extractSalesPageText,
  isPdfBodyContent,
  isThinHtmlPage,
  THIN_VISIBLE_TEXT_THRESHOLD,
} from './raw-html-parser';

const WWW_RETRY_CODE_RE =
  /ERR_TLS_CERT_ALTNAME_INVALID|UND_ERR_SOCKET|ERR_TLS_CERT_ALTNAME|CERT_COMMON_NAME_INVALID|HOSTNAME_MISMATCH|ECONNRESET|EPROTO/iu;

const MAX_COMBINED_TEXT_CHARS = 12_000;
const BUYER_LEGAL_TEXT_EDGE_CHARS = 16_000;

export interface StreamingExtractionChannels {
  readonly roleEmails: readonly string[];
  readonly otherEmails: readonly string[];
  readonly phones: readonly string[];
  readonly socialLinks: readonly string[];
  readonly hasInquiryForm: boolean;
  readonly contactFormUrl: string | null;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly statutoryDisclosureUrl?: string | null;
  readonly careersPageUrl: string | null;
}

export interface StreamingCompanyExtraction {
  readonly domain: string;
  readonly homepageUrl: string;
  readonly fetchMethod: 'raw_http' | 'crawl4ai' | 'skipped';
  readonly usedCrawl4aiFallback: boolean;
  readonly usedWwwRetry: boolean;
  readonly pdfSkipped: boolean;
  readonly robotsBlocked: boolean;
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly visibleText: string;
  readonly websiteIdentity?: WebsiteIdentity;
  /** A first-party HTTP capture for the optional company overview. */
  readonly overviewPage?: CompanyOverviewPage;
  readonly salesPage?: CompanyOverviewPage;
  readonly buyerPages?: readonly import('./buyer-qualification').BuyerWebsitePage[];
  readonly salesLinks?: readonly SalesPageLink[];
  readonly jsonLd: JsonLdFacts;
  readonly channels: StreamingExtractionChannels;
  readonly pagesFetched: readonly string[];
  readonly failureReason: string | null;
  readonly statutoryDirectors?: readonly StatutoryDirector[];
  readonly passiveDns?: PassiveDnsSummary | null;
}

export interface ExtractCompanyWebsiteStreamingInput {
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly runId: string;
  readonly domain: string;
  readonly homepageUrl?: string;
  readonly preferredFetchStrategy?: string | null;
  readonly signal?: AbortSignal;
  readonly robotsCache?: Map<string, readonly string[]>;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly inspectPassiveDns?: typeof inspectPassiveDns;
  readonly urlContentCache?: HttpFirstCachePort;
  readonly singleflight?: CrawlSingleflight;
  readonly skipSingleflight?: boolean;
}

interface PageFetchOutcome {
  readonly secondaryPage?: boolean;
  readonly html: string;
  readonly finalUrl: string;
  readonly fetchedAt?: string;
  readonly method: 'raw_http' | 'crawl4ai' | 'skipped';
  readonly usedCrawl4aiFallback: boolean;
  readonly usedWwwRetry: boolean;
  readonly pdfSkipped: boolean;
  readonly robotsBlocked: boolean;
  readonly failureReason: string | null;
}

function shouldRethrowBrokerError(error: unknown): boolean {
  if (
    error instanceof BudgetExceededError ||
    error instanceof BudgetOperationReplayError
  ) {
    return true;
  }
  if (isPublicHttpTransportFailure(error)) return false;
  return isExecutionControlError(error);
}

/** Law 2 (#30): detect apex TLS/socket failures eligible for single www. prefix retry. */
export function isWwwRetryableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } };
  const parts = [err.code, err.message, err.cause?.code, err.cause?.message]
    .filter((v): v is string => typeof v === 'string')
    .join(' ');
  return WWW_RETRY_CODE_RE.test(parts);
}

export function buildWwwFallbackUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname || /^www\./iu.test(parsed.hostname) || !parsed.hostname.includes('.')) {
      return null;
    }
    parsed.hostname = `www.${parsed.hostname}`;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeHomepageUrl(domain: string, override?: string): string {
  if (override && /^https?:\/\//iu.test(override.trim())) {
    return override.trim();
  }
  const cleanDomain = domain.trim().replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '').toLowerCase();
  return `https://${cleanDomain}/`;
}

function toolCtx(input: ExtractCompanyWebsiteStreamingInput, correlationKey: string): ToolContext {
  input.signal?.throwIfAborted();
  return {
    signal: input.signal,
    workspaceId: input.workspaceId,
    taskContractId: 'discovery.classify_trade_role',
    correlationId: `${input.runId}:${input.companyId}:${correlationKey}`,
    purpose: ['discovery', 'enrichment'],
    runId: input.runId,
    artifactSubject: { subjectType: 'company', subjectId: input.companyId },
    ...(input.authorizeExternalAction ? { authorizeExternalAction: input.authorizeExternalAction } : {}),
  };
}

async function checkPageRobotsPolicy(
  input: ExtractCompanyWebsiteStreamingInput,
  targetUrl: string,
): Promise<boolean | 'policy_denied'> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  const origin = parsed.origin;
  const cache = input.robotsCache;
  let disallow = cache?.get(origin);
  if (!disallow) {
    try {
      const res = await input.broker.invoke<HttpGetInput, HttpGetOutput>(
        'http.get',
        { url: `${origin}/robots.txt`, timeoutMs: 5_000 },
        toolCtx(input, `robots:${origin}`),
      );
      if (res.data.blocked) {
        disallow = ['/'];
      } else if (res.data.ok && res.data.text) {
        disallow = parseWildcardDisallow(res.data.text);
      } else {
        disallow = [];
      }
    } catch (error) {
      if (shouldRethrowBrokerError(error)) throw error;
      input.signal?.throwIfAborted();
      if (error instanceof ToolPolicyDenied) return 'policy_denied';
      if (artifactSubjectSkipReason(error)) return false;
      // Network/TLS errors on robots.txt degrade to allow-homepage-only (same RFC convention).
      disallow = [];
    }
    cache?.set(origin, disallow);
  }
  const pathWithQuery = `${parsed.pathname}${parsed.search}`;
  return !disallow.some((prefix) => prefix === '/' || pathWithQuery.startsWith(prefix));
}

function rawCaptureTime(result: { data: HttpGetOutput; provenance?: { sourceUrl?: string; fetchedAt: string } }): string | undefined {
  return result.data.finalUrl && result.provenance?.sourceUrl === result.data.finalUrl
    ? result.provenance.fetchedAt
    : undefined;
}

async function invokeRawHttpWithWwwRetry(
  input: ExtractCompanyWebsiteStreamingInput,
  url: string,
  tag: string,
): Promise<{ output: HttpGetOutput | null; finalUrl: string; fetchedAt?: string; usedWwwRetry: boolean; failureReason: string | null }> {
  const attempt = async (target: string, suffix: string) =>
    input.broker.invoke<HttpGetInput, HttpGetOutput>(
      'http.get',
      {
        url: target,
        timeoutMs: 12_000,
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
      },
      toolCtx(input, `${tag}:${suffix}`),
    );

  try {
    const res = await attempt(url, 'raw');
    return { output: res.data, finalUrl: res.data.finalUrl || url, fetchedAt: rawCaptureTime(res), usedWwwRetry: false, failureReason: null };
  } catch (error) {
    if (shouldRethrowBrokerError(error)) throw error;
    input.signal?.throwIfAborted();
    const subjectReason = error instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED' : artifactSubjectSkipReason(error);
    if (subjectReason) {
      return { output: null, finalUrl: url, usedWwwRetry: false, failureReason: subjectReason };
    }
    if (isWwwRetryableError(error)) {
      const wwwUrl = buildWwwFallbackUrl(url);
      if (wwwUrl) {
        if (await checkPageRobotsPolicy(input, wwwUrl) !== true) {
          return { output: null, finalUrl: wwwUrl, usedWwwRetry: false, failureReason: 'TOOL_POLICY_DENIED' };
        }
        try {
          const retry = await attempt(wwwUrl, 'www');
          return {
            output: retry.data,
            finalUrl: retry.data.finalUrl || wwwUrl,
            fetchedAt: rawCaptureTime(retry),
            usedWwwRetry: true,
            failureReason: null,
          };
        } catch (retryError) {
          if (shouldRethrowBrokerError(retryError)) throw retryError;
          input.signal?.throwIfAborted();
          return {
            output: null,
            finalUrl: wwwUrl,
            usedWwwRetry: true,
            failureReason: retryError instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED'
              : 'HTTP_FETCH_FAILED',
          };
        }
      }
    }
    return {
      output: null,
      finalUrl: url,
      usedWwwRetry: false,
      failureReason: error instanceof Error && error.message.includes('HTTP_GET_ARTIFACT_UTF8_INVALID') ? 'HTTP_GET_ARTIFACT_UTF8_INVALID' : 'HTTP_FETCH_FAILED',
    };
  }
}

const MAX_WAF_STUB_VISIBLE_CHARS = 1_500;

function isWafStubHtml(html: string): boolean {
  if (!html) return false;
  const visible = extractVisibleBodyText(html);
  // Real multi-kilobyte company homepages are never WAF/bot challenge stubs.
  if (visible.length >= MAX_WAF_STUB_VISIBLE_CHARS) return false;
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
  const titleText = titleMatch?.[1]?.replace(/<[^>]+>/gu, ' ').trim();
  // Only check `<title>` against hard WAF/bot/HTTP-error markers so `<title>Home</title>`
  // or `<title>Welcome</title>` on legitimate company pages is never falsely rejected.
  if (titleText && isHardWafOrErrorText(titleText)) return true;
  return isWafOrStubWebsiteSummary(visible);
}

/**
 * C1b: the renderer runs Cloudflare's own email decoder, so a rendered page keeps only the addresses
 * its raw HTML (same page, plain HTTP) already showed in plain form. Runs before channel extraction
 * and cache warming. An empty baseline means the raw page could not be read.
 */
function guardRenderedHtml(input: ExtractCompanyWebsiteStreamingInput, html: string, rawBaseline: string): string {
  if (!rawBaseline) {
    if (hasEmailAddressToken(html)) {
      console.log(`[streaming-l1] ${input.domain}: rendered page with addresses but no raw baseline`);
    }
    return html;
  }
  const withheld = new Set<string>();
  const guarded = cfRenderEmailGuard(rawBaseline)?.apply(html, withheld) ?? html;
  if (withheld.size) {
    console.log(`[streaming-l1] ${input.domain}: ${withheld.size} rendered-only address(es) withheld (Cloudflare-obfuscated on the raw page)`);
  }
  return guarded;
}

async function tryBoundedCrawl4aiRender(
  input: ExtractCompanyWebsiteStreamingInput,
  primaryUrl: string,
  tag: string,
  usedWwwRetry: boolean,
  spaMode: boolean,
): Promise<
  | { readonly kind: 'ok'; readonly html: string; readonly finalUrl: string; readonly usedWwwRetry: boolean }
  | { readonly kind: 'robots_blocked' | 'policy_denied'; readonly finalUrl: string; readonly usedWwwRetry: boolean }
  | { readonly kind: 'empty'; readonly usedWwwRetry: boolean }
> {
  const candidates: Array<{ url: string; www: boolean }> = [{ url: primaryUrl, www: usedWwwRetry }];
  if (!usedWwwRetry) {
    const wwwUrl = buildWwwFallbackUrl(primaryUrl);
    if (wwwUrl && wwwUrl !== primaryUrl) {
      candidates.push({ url: wwwUrl, www: true });
    }
  }
  let sawWww = usedWwwRetry;
  let bestThinFallback: {
    readonly html: string;
    readonly finalUrl: string;
    readonly usedWwwRetry: boolean;
    readonly visibleLen: number;
  } | null = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (i > 0) {
      const allowed = await checkPageRobotsPolicy(input, candidate.url);
      if (allowed === 'policy_denied') return { kind: 'policy_denied', finalUrl: candidate.url, usedWwwRetry: true };
      if (!allowed) continue;
      sawWww = true;
    }
    try {
      const renderInput: Crawl4aiRenderInput = spaMode
        ? { url: candidate.url, spaMode: true }
        : { url: candidate.url };
      const rendered = await input.broker.invoke<
        Crawl4aiRenderInput,
        CrawlHtmlResult & { robotsBlocked?: boolean }
      >(
        'crawl4ai.render',
        renderInput,
        toolCtx(input, i === 0 ? `${tag}:render` : `${tag}:render_www`),
      );
      if (rendered.data.robotsBlocked) {
        return { kind: 'robots_blocked', finalUrl: candidate.url, usedWwwRetry: sawWww };
      }
      const html = isCrawl4aiRenderEmptyHtml(rendered.data.html) ? '' : rendered.data.html;
      if (html && isHardWafOrErrorText(websiteLegalText(html).slice(0, 1500))) {
        return { kind: 'policy_denied', finalUrl: candidate.url, usedWwwRetry: sawWww };
      }
      if (html && !isWafStubHtml(html)) {
        const finalUrl = rendered.data.url || candidate.url;
        const visibleLen = extractVisibleBodyText(html).length;
        if (visibleLen >= SPA_THIN_VISIBLE_TEXT_THRESHOLD) {
          return {
            kind: 'ok',
            html,
            finalUrl,
            usedWwwRetry: sawWww,
          };
        }
        if (visibleLen > 0 && (!bestThinFallback || visibleLen > bestThinFallback.visibleLen)) {
          bestThinFallback = { html, finalUrl, usedWwwRetry: sawWww, visibleLen };
        }
      }
    } catch (error) {
      if (shouldRethrowBrokerError(error)) throw error;
      input.signal?.throwIfAborted();
      if (error instanceof ToolPolicyDenied) return { kind: 'policy_denied', finalUrl: candidate.url, usedWwwRetry: sawWww };
    }
  }
  if (bestThinFallback) {
    return {
      kind: 'ok',
      html: bestThinFallback.html,
      finalUrl: bestThinFallback.finalUrl,
      usedWwwRetry: bestThinFallback.usedWwwRetry,
    };
  }
  return { kind: 'empty', usedWwwRetry: sawWww };
}

async function fetchSinglePageHtml(
  input: ExtractCompanyWebsiteStreamingInput,
  targetUrl: string,
  tag: string,
  allowCrawl4aiFallback: boolean,
): Promise<PageFetchOutcome> {
  if (isPdfDocumentUrl(targetUrl)) {
    return {
      html: '',
      finalUrl: targetUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: false,
      pdfSkipped: true,
      robotsBlocked: false,
      failureReason: 'PDF_URL_SKIPPED',
    };
  }

  const allowed = await checkPageRobotsPolicy(input, targetUrl);
  if (allowed !== true) {
    return {
      html: '',
      finalUrl: targetUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: false,
      pdfSkipped: false,
      robotsBlocked: allowed === false,
      failureReason: allowed === false ? 'ROBOTS_BLOCKED' : 'TOOL_POLICY_DENIED',
    };
  }

  const raw = await invokeRawHttpWithWwwRetry(input, targetUrl, tag);
  if (raw.output?.blocked || [401, 403, 429].includes(raw.output?.status ?? 0) || raw.failureReason === 'TOOL_POLICY_DENIED') {
    return {
      html: '',
      finalUrl: raw.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: raw.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: raw.output?.blocked ?? raw.failureReason ?? 'HTTP_ACCESS_DENIED',
    };
  }

  const rawText = raw.output?.ok ? raw.output.text : '';
  if (rawText && isPdfBodyContent(rawText)) {
    return {
      html: '',
      finalUrl: raw.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: raw.usedWwwRetry,
      pdfSkipped: true,
      robotsBlocked: false,
      failureReason: 'PDF_BODY_SKIPPED',
    };
  }

  if (raw.failureReason && /HTTP_GET_ARTIFACT_UTF8_INVALID/iu.test(raw.failureReason)) {
    return {
      html: '',
      finalUrl: raw.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: raw.usedWwwRetry,
      pdfSkipped: true,
      robotsBlocked: false,
      failureReason: 'BINARY_BODY_SKIPPED',
    };
  }

  const rawVisibleText = rawText ? extractVisibleBodyText(rawText) : '';
  const rawIsWafStub = Boolean(rawText) && isWafStubHtml(rawText);
  if (rawText && !rawIsWafStub && !isThinHtmlPage(rawVisibleText)) {
    return {
      html: rawText,
      finalUrl: raw.finalUrl,
      fetchedAt: raw.fetchedAt,
      method: 'raw_http',
      usedCrawl4aiFallback: false,
      usedWwwRetry: raw.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: null,
    };
  }

  if (rawIsWafStub || !allowCrawl4aiFallback || isPdfDocumentUrl(raw.finalUrl)) {
    const usableRaw = rawIsWafStub ? '' : rawText;
    return {
      html: usableRaw,
      finalUrl: raw.finalUrl,
      fetchedAt: raw.fetchedAt,
      method: usableRaw ? 'raw_http' : 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry: raw.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: usableRaw ? null : rawIsWafStub && isHardWafOrErrorText(websiteLegalText(rawText).slice(0, 1500)) ? 'WAF_BLOCKED' : (raw.failureReason ?? 'HTTP_EMPTY'),
    };
  }

  const useSpaMode = !rawText || rawIsWafStub || isSpaShellHtml(rawText, rawVisibleText);
  const rendered = await tryBoundedCrawl4aiRender(
    input,
    raw.finalUrl,
    tag,
    raw.usedWwwRetry,
    useSpaMode,
  ).catch((error: unknown) => {
    if (input.signal?.aborted && rawVisibleText && !rawIsWafStub && !shouldRethrowBrokerError(error)) {
      return { kind: 'empty' as const, usedWwwRetry: raw.usedWwwRetry };
    }
    throw error;
  });
  if (rendered.kind === 'robots_blocked' || rendered.kind === 'policy_denied') {
    return {
      html: '',
      finalUrl: rendered.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: true,
      usedWwwRetry: rendered.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: rendered.kind === 'robots_blocked',
      failureReason: rendered.kind === 'robots_blocked' ? 'ROBOTS_BLOCKED' : 'TOOL_POLICY_DENIED',
    };
  }
  if (rendered.kind === 'ok') {
    return {
      html: guardRenderedHtml(input, rendered.html, rawIsWafStub ? '' : rawText),
      finalUrl: rendered.finalUrl,
      method: 'crawl4ai',
      usedCrawl4aiFallback: true,
      usedWwwRetry: rendered.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: null,
    };
  }

  const usableRaw = rawIsWafStub ? '' : rawText;
  return {
    html: usableRaw,
    finalUrl: raw.finalUrl,
    fetchedAt: raw.fetchedAt,
    method: usableRaw ? 'raw_http' : 'skipped',
    usedCrawl4aiFallback: true,
    usedWwwRetry: rendered.usedWwwRetry,
    pdfSkipped: false,
    robotsBlocked: false,
    failureReason: usableRaw ? null : rawIsWafStub ? 'WAF_BLOCKED' : (raw.failureReason ?? 'RENDER_EMPTY'),
  };
}

function boundBuyerLegalText(text: string): string {
  return text.length > BUYER_LEGAL_TEXT_EDGE_CHARS * 2
    ? text.slice(0, BUYER_LEGAL_TEXT_EDGE_CHARS) + ' ' + text.slice(-BUYER_LEGAL_TEXT_EDGE_CHARS)
    : text;
}

function lazyGroupNarrative(html: string): () => string {
  let source = html;
  let narrative: string | undefined;
  return () => {
    if (narrative === undefined) {
      narrative = extractCompanyGroupNarrative(source);
      source = '';
    }
    return narrative;
  };
}

/** Fetch exactly the first-party search hit, without exploring other pages or rendering it. */
export async function fetchSalesEvidencePage(input: ExtractCompanyWebsiteStreamingInput, url: string,
  mayMatchUrl: (url: string) => Promise<boolean>, companyPage?: 'home' | 'about',
  buyerWebsite?: { timeoutMs: number; dohCache: DohAnswerCache }): Promise<(BuyerWebsitePage & {
    links: readonly SalesPageLink[];
    legalText: string;
  }) | null> {
  const allowed = (page: string) => companyWebsiteSource(page, input.domain) ? mayMatchUrl(page) : Promise.resolve(false);
  if (!await allowed(url)) return null;
  const response = await input.broker.invoke<HttpGetInput, HttpGetOutput>('http.get',
    { url, respectRobots: true, timeoutMs: buyerWebsite?.timeoutMs ?? 10_000 },
    { ...toolCtx(input, 'l1-sales'), allowSalesRedirect: allowed, buyerWebsiteDohCache: buyerWebsite?.dohCache })
    .catch((error: unknown) => {
      input.signal?.throwIfAborted();
      if (buyerWebsite && error instanceof Error && error.message === 'public_http_timeout') throw new WebsiteDeadline();
      // Only socket failures marked by the public HTTP transport are unavailability.
      // Admission, cancellation and execution-control failures still cross this boundary.
      if (isPublicHttpTransportFailure(error)) return null;
      throw error;
    });
  if (!response) return null;
  const fetchedAt = rawCaptureTime(response);
  const { finalUrl, text, ok, blocked } = response.data;
  if (!ok || blocked || !text || !fetchedAt || !finalUrl || !await allowed(finalUrl) ||
      isPdfBodyContent(text) || isWafStubHtml(text)) return null;
  const excerpt = companyPage === 'about' ? extractCompanyAboutText(text) : extractSalesPageText(text);
  return {
    url: finalUrl, text: excerpt, fetchedAt,
    links: readSalesPageLinks(text, finalUrl, companyPage === 'home'),
    legalText: boundBuyerLegalText(websiteLegalText(text)),
    title: extractTitle(text) ?? undefined,
    ...(buyerWebsite && companyPage === 'about' && excerpt.length >= MAX_VISIBLE_TEXT_CHARS
      ? { readGroupNarrative: lazyGroupNarrative(text) } : {}),
  };
}

function emptyPage(url: string, reason: string): PageFetchOutcome {
  return { html: '', finalUrl: url, method: 'skipped', usedCrawl4aiFallback: false, usedWwwRetry: false,
    pdfSkipped: false, robotsBlocked: false, failureReason: reason };
}

async function fetchHomepage(input: ExtractCompanyWebsiteStreamingInput, url: string): Promise<PageFetchOutcome> {
  const bounded = async (ms: number, work: (scoped: ExtractCompanyWebsiteStreamingInput) => Promise<PageFetchOutcome>) => {
    try {
      return await withFetchDeadline(input.signal, ms, (signal) => work({ ...input, signal }));
    } catch (error) {
      input.signal?.throwIfAborted();
      if (!(error instanceof WebsiteDeadline)) throw error;
      return emptyPage(url, 'FETCH_DEADLINE');
    }
  };
  const raw = (target: string, tag: string, ms: number) => bounded(ms, (scoped) => fetchSinglePageHtml(scoped, target, tag, false));
  const render = (ms: number) => bounded(ms, async (scoped) => {
    const allowed = await checkPageRobotsPolicy(scoped, url);
    if (allowed !== true) return { ...emptyPage(url, allowed === false ? 'ROBOTS_BLOCKED' : 'TOOL_POLICY_DENIED'), robotsBlocked: allowed === false };
    const result = await tryBoundedCrawl4aiRender(scoped, url, 'home', false, true);
    if (result.kind === 'ok') return { ...emptyPage(result.finalUrl, ''), html: result.html, method: 'crawl4ai',
      usedWwwRetry: result.usedWwwRetry, usedCrawl4aiFallback: true, failureReason: null };
    return { ...emptyPage(url, result.kind === 'empty' ? 'RENDER_EMPTY' : result.kind.toUpperCase()),
      robotsBlocked: result.kind === 'robots_blocked', usedCrawl4aiFallback: true };
  });
  // C1b: a rendered homepage is compared with the raw homepage. `null` = not fetched yet: a
  // render-first page that shows addresses gets one bounded raw read as its baseline.
  const guardRender = async (p: PageFetchOutcome, baseline: string | null): Promise<PageFetchOutcome> => {
    if (p.method !== 'crawl4ai' || !p.html) return p;
    let rawBaseline = baseline ?? '';
    if (baseline === null && hasEmailAddressToken(p.html)) {
      const fetched = await raw(url, 'home-baseline', 5_000);
      rawBaseline = fetched.method === 'raw_http' ? fetched.html : '';
    }
    return { ...p, html: guardRenderedHtml(input, p.html, rawBaseline) };
  };
  if (isPdfDocumentUrl(url)) return raw(url, 'home', 25_000);
  const renderFirst = input.preferredFetchStrategy === 'crawl4ai';
  const terminal = (p: PageFetchOutcome) => p.robotsBlocked || p.pdfSkipped ||
    Boolean(p.failureReason && !/^(?:HTTP_EMPTY|RENDER_EMPTY|FETCH_DEADLINE|HTTP_FETCH_FAILED)$/u.test(p.failureReason));
  // All ordinary transport failures use a stable retryable reason, while policy decisions stay terminal.
  const first = renderFirst ? await render(25_000) : await raw(url, 'home', 25_000);
  if (terminal(first) || (first.html && !isThinHtmlPage(extractVisibleBodyText(first.html)))) return guardRender(first, null);
  const second = renderFirst ? await raw(url, 'light-home', 12_000) : await render(17_000);
  // Exactly one of first/second is the raw read; its HTML ('' when unreadable) is the render's baseline.
  const rawHome = renderFirst ? second : first;
  const baseline = rawHome.method === 'raw_http' ? rawHome.html : '';
  if (terminal(second) || (second.html && !isThinHtmlPage(extractVisibleBodyText(second.html)))) return guardRender(second, baseline);
  for (const path of ['/about', '/contact']) {
    const page = await raw(new URL(path, url).href, 'light' + path, 5_000);
    if (terminal(page)) return page;
    if (page.html && !isThinHtmlPage(extractVisibleBodyText(page.html))) return { ...page, secondaryPage: true, usedCrawl4aiFallback: true };
  }
  return second.html ? guardRender(second, baseline) : first.html ? guardRender(first, baseline) : { ...second, usedCrawl4aiFallback: true };
}

function mergeUnique(a: readonly string[], b: readonly string[], cap = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...a, ...b]) {
    const key = item.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item.trim());
    if (out.length >= cap) break;
  }
  return out;
}

function mergeUniqueDirectors(
  existing: readonly StatutoryDirector[],
  incoming: readonly StatutoryDirector[],
): StatutoryDirector[] {
  const out: StatutoryDirector[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...incoming]) {
    const key = item.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 8) break;
  }
  return out;
}

async function warmUrlContentCachePage(
  cache: HttpFirstCachePort | undefined,
  workspaceId: string,
  urls: readonly string[],
  html: string,
  companyUrl: string,
): Promise<void> {
  if (!cache || !html) return;
  const primaryUrl = urls[0];
  if (!primaryUrl) return;
  const page = extractHttpFirstPageFromHtml(html, primaryUrl, {
    companyUrl,
    captureNavigation: captureCompanyContactNavigation,
  });
  if (!page) return;
  const markdown = page.markdown.slice(0, DEFAULT_HTTP_FIRST_CACHE_MAX_CHARS);
  const uniqueUrls = [...new Set(urls.filter((u) => /^https?:\/\//iu.test(u)))];
  for (const targetUrl of uniqueUrls) {
    try {
      await cache.put(
        workspaceId,
        targetUrl,
        { markdown, contentHash: page.contentHash, etag: null, lastModified: null },
        COMPANY_NAVIGATION_RECIPE,
      );
    } catch {
      // Cache warming is best-effort and must never fail L1 extraction.
    }
  }
}

function isValidStreamingExtractionResult(value: unknown): value is StreamingCompanyExtraction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<StreamingCompanyExtraction>;
  return (
    typeof rec.domain === 'string' &&
    typeof rec.homepageUrl === 'string' &&
    (rec.fetchMethod === 'raw_http' || rec.fetchMethod === 'crawl4ai' || rec.fetchMethod === 'skipped') &&
    typeof rec.visibleText === 'string' &&
    Array.isArray(rec.pagesFetched) &&
    Boolean(rec.channels && typeof rec.channels === 'object') &&
    Boolean(rec.jsonLd && typeof rec.jsonLd === 'object')
  );
}

/**
 * Plan B single-activity extractor: Raw HTTP first -> in-memory HTML parse ->
 * thin-page (<200 visible chars) Crawl4AI fallback -> bounded 1-hop contact/statutory page merge + passive DNS.
 * Optionally coalesces concurrent crawls of the same public domain via Redis Singleflight.
 */
export async function extractCompanyWebsiteStreaming(
  input: ExtractCompanyWebsiteStreamingInput,
): Promise<StreamingCompanyExtraction> {
  if (input.singleflight && !input.skipSingleflight) {
    const outcome = await input.singleflight.run(
      input.domain,
      () => extractCompanyWebsiteStreamingDirect(input),
      { isValidResult: isValidStreamingExtractionResult, workspaceId: input.workspaceId, signal: input.signal },
    );
    return outcome.value;
  }
  return extractCompanyWebsiteStreamingDirect(input);
}

async function extractCompanyWebsiteStreamingDirect(
  input: ExtractCompanyWebsiteStreamingInput,
): Promise<StreamingCompanyExtraction> {
  input.signal?.throwIfAborted();
  const robotsCache = input.robotsCache ?? new Map<string, readonly string[]>();
  const scopedInput: ExtractCompanyWebsiteStreamingInput = { ...input, robotsCache };
  const initialUrl = normalizeHomepageUrl(input.domain, input.homepageUrl);
  const passiveDnsFn = input.inspectPassiveDns ?? inspectPassiveDns;

  const startedAt = performance.now();
  const [home, passiveDns] = await Promise.all([
    fetchHomepage(scopedInput, initialUrl),
    isPdfDocumentUrl(initialUrl)
      ? Promise.resolve(null)
      : passiveDnsFn({
          domain: input.domain,
          signal: input.signal,
          authorizeExternalAction: input.authorizeExternalAction,
        }).catch(() => null),
  ]);
  if (!home.html) {
    return {
      domain: input.domain,
      homepageUrl: home.finalUrl,
      fetchMethod: 'skipped',
      usedCrawl4aiFallback: home.usedCrawl4aiFallback,
      usedWwwRetry: home.usedWwwRetry,
      pdfSkipped: home.pdfSkipped,
      robotsBlocked: home.robotsBlocked,
      title: null,
      metaDescription: null,
      visibleText: '',
      jsonLd: {
        organizationNames: [],
        descriptions: [],
        emails: [],
        phones: [],
        socialLinks: [],
        products: [],
        jobPostings: [],
      },
      channels: {
        roleEmails: [],
        otherEmails: [],
        phones: [],
        socialLinks: [],
        hasInquiryForm: false,
        contactFormUrl: null,
        contactPageUrl: null,
        impressumUrl: null,
        statutoryDisclosureUrl: null,
        careersPageUrl: null,
      },
      pagesFetched: [],
      failureReason: home.failureReason,
      statutoryDirectors: [],
      passiveDns,
    };
  }

  let statutoryDirectors = isCompanyWebsitePageUrl(home.finalUrl, input.domain)
    ? extractStatutoryDirectorsFromHtml(home.html, home.finalUrl)
    : [];
  await warmUrlContentCachePage(
    input.urlContentCache,
    input.workspaceId,
    isCompanyWebsitePageUrl(home.finalUrl, input.domain) ? [home.finalUrl, initialUrl] : [home.finalUrl],
    home.html,
    initialUrl,
  );
  const homeText = extractVisibleBodyText(home.html);
  const identityPages = isCompanyWebsitePageUrl(home.finalUrl, input.domain) ? [websiteLegalText(home.html)] : [];
  const buyerPages: import('./buyer-qualification').BuyerWebsitePage[] = [];
  const keepBuyerPage = (page: PageFetchOutcome, legalText: string, isHome = false) => {
    if (page.method !== 'raw_http' || !page.fetchedAt || !companyWebsiteSource(page.finalUrl, input.domain)) return;
    buyerPages.push({
      url: page.finalUrl, fetchedAt: page.fetchedAt, text: extractSalesPageText(page.html),
      title: extractTitle(page.html) ?? undefined,
      legalText: boundBuyerLegalText(legalText),
      ...(isHome ? { links: readSalesPageLinks(page.html, page.finalUrl, true) } : {}),
    });
  };
  if (identityPages[0]) keepBuyerPage(home, identityPages[0], true);
  const homeJsonLd = extractJsonLdFacts(home.html);
  const homeChannels = extractHtmlChannelsAndLinks(home.html, home.finalUrl, input.domain);
  const pagesFetched = [home.finalUrl];

  let combinedText = homeText;
  let mergedJsonLd = homeJsonLd;
  let roleEmails = [...homeChannels.roleEmails];
  let otherEmails = [...homeChannels.otherEmails];
  let phones = [...homeChannels.phones];
  let socialLinks = [...homeChannels.socialLinks];
  let hasInquiryForm = homeChannels.hasInquiryForm;
  let contactFormUrl = homeChannels.hasInquiryForm ? home.finalUrl : null;
  let usedCrawl4aiFallback = home.usedCrawl4aiFallback;
  let usedWwwRetry = home.usedWwwRetry;
  let pdfSkipped = home.pdfSkipped;

  // A deadline on an optional page must preserve the verified homepage for the fit step.
  const optionalPage = async (url: string, tag: string, render: boolean) => {
    if (input.signal?.aborted) return null;
    try {
      const remaining = 54_000 - (performance.now() - startedAt);
      if (remaining < 100) return null;
      return await withFetchDeadline(input.signal, Math.min(6_000, remaining), (signal) =>
        fetchSinglePageHtml({ ...scopedInput, signal }, url, tag, render));
    } catch (error) {
      if (error instanceof WebsiteDeadline || (input.signal?.aborted && !shouldRethrowBrokerError(error))) return null;
      throw error;
    }
  };

  if (homeChannels.contactPageUrl) {
    const contactIsDisclosure = isStatutoryDisclosurePageUrl(homeChannels.contactPageUrl);
    const needRenderOnContact = !contactIsDisclosure && roleEmails.length === 0 && !hasInquiryForm;
    const contact = await optionalPage(
      homeChannels.contactPageUrl,
      'contact',
      needRenderOnContact,
    );
    usedCrawl4aiFallback = usedCrawl4aiFallback || Boolean(contact?.usedCrawl4aiFallback);
    usedWwwRetry = usedWwwRetry || Boolean(contact?.usedWwwRetry);
    pdfSkipped = pdfSkipped || Boolean(contact?.pdfSkipped);
    if (contact?.html && isCompanyWebsitePageUrl(contact.finalUrl, input.domain) &&
      (!contactIsDisclosure || isStatutoryDisclosurePageUrl(contact.finalUrl))) {
      pagesFetched.push(contact.finalUrl);
      await warmUrlContentCachePage(
        input.urlContentCache,
        input.workspaceId,
        [contact.finalUrl, homeChannels.contactPageUrl],
        contact.html,
        home.finalUrl,
      );
      statutoryDirectors = mergeUniqueDirectors(
        statutoryDirectors,
        extractStatutoryDirectorsFromHtml(contact.html, contact.finalUrl),
      );
      const contactText = extractVisibleBodyText(contact.html);
      const legalText = websiteLegalText(contact.html);
      identityPages.push(legalText);
      keepBuyerPage(contact, legalText);
      if (contactText) {
        combinedText = `${combinedText}\n\n[CONTACT_PAGE]\n${contactText}`.slice(0, MAX_COMBINED_TEXT_CHARS);
      }
      const contactJsonLd = extractJsonLdFacts(contact.html);
      const contactParsed = extractHtmlChannelsAndLinks(contact.html, contact.finalUrl, input.domain);
      mergedJsonLd = {
        organizationNames: mergeUnique(homeJsonLd.organizationNames, contactJsonLd.organizationNames, 10),
        descriptions: mergeUnique(homeJsonLd.descriptions, contactJsonLd.descriptions, 5),
        emails: mergeUnique(homeJsonLd.emails, contactJsonLd.emails, 15),
        phones: mergeUnique(homeJsonLd.phones, contactJsonLd.phones, 10),
        socialLinks: mergeUnique(homeJsonLd.socialLinks, contactJsonLd.socialLinks, 10),
        products: mergeUnique(homeJsonLd.products, contactJsonLd.products, 20),
        jobPostings: [...homeJsonLd.jobPostings, ...contactJsonLd.jobPostings].slice(0, 10),
      };
      roleEmails = mergeUnique(roleEmails, contactParsed.roleEmails, 15);
      otherEmails = mergeUnique(otherEmails, contactParsed.otherEmails, 15);
      phones = mergeUnique(phones, contactParsed.phones, 15);
      socialLinks = mergeUnique(socialLinks, contactParsed.socialLinks, 15);
      if (contactParsed.hasInquiryForm && !hasInquiryForm) {
        hasInquiryForm = true;
        contactFormUrl = contact.finalUrl;
      }
    }
  }

  const statutoryUrl = homeChannels.statutoryDisclosureUrl ?? homeChannels.impressumUrl ?? null;
  const norm = (u: string | null | undefined) => (u ? u.replace(/\/+$/u, '').toLowerCase() : '');
  const alreadyFetched = new Set(
    [home.finalUrl, initialUrl, homeChannels.contactPageUrl].map(norm).filter(Boolean),
  );
  if (statutoryUrl && !alreadyFetched.has(norm(statutoryUrl)) &&
    isCompanyWebsitePageUrl(statutoryUrl, input.domain)) {
    const statutory = await optionalPage(statutoryUrl, 'statutory', false);
    usedWwwRetry = usedWwwRetry || Boolean(statutory?.usedWwwRetry);
    pdfSkipped = pdfSkipped || Boolean(statutory?.pdfSkipped);
    if (statutory?.html && isCompanyWebsitePageUrl(statutory.finalUrl, input.domain) &&
      isStatutoryDisclosurePageUrl(statutory.finalUrl)) {
      pagesFetched.push(statutory.finalUrl);
      const legalText = websiteLegalText(statutory.html);
      identityPages.push(legalText);
      keepBuyerPage(statutory, legalText);
      statutoryDirectors = mergeUniqueDirectors(
        statutoryDirectors,
        extractStatutoryDirectorsFromHtml(statutory.html, statutory.finalUrl),
      );
      const statutoryParsed = extractHtmlChannelsAndLinks(
        statutory.html,
        statutory.finalUrl,
        input.domain,
      );
      roleEmails = mergeUnique(roleEmails, statutoryParsed.roleEmails, 15);
      otherEmails = mergeUnique(otherEmails, statutoryParsed.otherEmails, 15);
      phones = mergeUnique(phones, statutoryParsed.phones, 15);
      socialLinks = mergeUnique(socialLinks, statutoryParsed.socialLinks, 15);
    }
  }

  let identity = readWebsiteIdentity(identityPages.join('\n'));
  if (!identity.registrationNumbers.length && isCompanyWebsitePageUrl(home.finalUrl, input.domain)) {
    const links = [...home.html.matchAll(/<a\b[^>]*?\shref=["']([^"']+)["']/giu)].slice(0, 1000);
    const sameSiteTerms = links.map((m) => URL.parse(m[1]!, home.finalUrl)).find((u) =>
      u && isCompanyWebsitePageUrl(u.href, input.domain) && /\/(?:terms(?:-and-conditions|-of-service)?|legal)(?:\.html?)?\/?$/iu.test(u.pathname));
    // Only an explicit homepage link from a UK site to the identically named .com brand qualifies.
    const brandHost = input.domain.replace(/^www\./iu, '').replace(/\.co\.uk$/iu, '.com');
    const brand = brandHost !== input.domain && links.map((m) => URL.parse(m[1]!, home.finalUrl)).find((u) =>
      u && u.protocol === 'https:' && isCompanyWebsitePageUrl(u.href, brandHost) && u.pathname === '/' && !u.search);
    for (const link of [sameSiteTerms, brand]) {
      if (!link) continue;
      const page = await optionalPage(link.href, 'identity:' + link.hostname, false);
      if (!page?.html || !isCompanyWebsitePageUrl(page.finalUrl, link.hostname)) continue;
      const legalText = websiteLegalText(page.html);
      if (link === sameSiteTerms) keepBuyerPage(page, legalText);
      const extra = readWebsiteIdentity(legalText);
      if (!extra.registrationNumbers.length) continue;
      identity = { ...identity, registrationNumbers: extra.registrationNumbers,
        registeredCountries: [...new Set([...identity.registeredCountries, ...extra.registeredCountries])],
        ...(link === brand ? { linkedBrandDomain: brandHost } : {}) };
      break;
    }
  }

  return {
    domain: input.domain,
    homepageUrl: home.finalUrl,
    fetchMethod: home.method,
    usedCrawl4aiFallback,
    usedWwwRetry,
    pdfSkipped,
    robotsBlocked: false,
    title: homeChannels.title,
    metaDescription: homeChannels.metaDescription,
    visibleText: combinedText,
    websiteIdentity: identity,
    ...(buyerPages.length ? { buyerPages } : {}),
    ...(!home.secondaryPage && home.method === 'raw_http' && home.fetchedAt && companyWebsiteSource(home.finalUrl, input.domain)
      ? {
        salesPage: { url: home.finalUrl, fetchedAt: home.fetchedAt, text: extractSalesPageText(home.html) },
        salesLinks: readSalesPageLinks(home.html, home.finalUrl),
      } : {}),
    ...(home.method === 'raw_http' && home.fetchedAt && companyWebsiteSource(home.finalUrl, input.domain)
      ? {
        overviewPage: {
          url: home.finalUrl,
          fetchedAt: home.fetchedAt,
          // Company and product structured fields only. The body can contain biographies
          // and the contact/disclosure pages can contain personal data.
          text: [...homeJsonLd.descriptions, ...homeJsonLd.products].join('\n'),
        },
      }
      : {}),
    jsonLd: mergedJsonLd,
    channels: {
      roleEmails,
      otherEmails,
      phones,
      socialLinks,
      hasInquiryForm,
      contactFormUrl,
      contactPageUrl: homeChannels.contactPageUrl,
      impressumUrl: homeChannels.impressumUrl,
      statutoryDisclosureUrl: statutoryUrl,
      careersPageUrl: homeChannels.careersPageUrl,
    },
    pagesFetched,
    failureReason: null,
    statutoryDirectors,
    passiveDns,
  };
}
