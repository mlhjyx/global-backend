import { captureOfferContext } from './offer-context';
import { captureReadingContext } from './sales-reading-context';
import { evidenceBlocksEnabled, evidenceFromAdmittedHtml, type PageEvidence, type PageEvidenceBlock } from '../../adapters/page-evidence-blocks';
import { EgressBlockedError } from '../../adapters/url-guard';
import { remainingFetchBudget, withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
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
import { assessStaticPage, evidenceRenderEnabled, highValuePage, RENDER_REASON } from '../../adapters/static-page-evidence';
import { PublicHttpScope } from '../../adapters/public-http-pool';
import { sitemapEvidenceUrl } from '../../adapters/sitemap-navigation';
import { cachedSitemaps } from '../../adapters/robots';
import { isCrawl4aiRenderEmptyHtml, type CrawlHtmlResult } from '../../adapters/web-crawler';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import { isCrawlBrowserIdentityFallbackEnabled } from '../../execution-limits/crawl-tier2-store';
import { RateLimitStoreUnavailableError } from '../../execution-limits/redis-rate-limit-store';
import type { Tier2CompanyContext } from '../../adapters/crawl-tier2-fallback';
import {
  isHardErrorPageText,
  isHardWafChallengeText,
  isHardWafOrErrorText,
  isWafOrStubWebsiteSummary,
} from '../../shared-facts';
import { artifactSubjectSkipReason } from '../../tools/artifact-subject-denial';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import type { Crawl4aiRenderInput, HttpGetInput, HttpGetOutput } from '../../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { isAdmissibleSameSiteRedirect } from '../../adapters/same-site-redirect';
import { normalizeDomain } from '../identity';
import { isCompanyWebsitePageUrl, isStatutoryDisclosurePageUrl } from '../impressum/find-legal-pages';
import {
  blockSignalToPassiveReResolveTrigger,
  collectVerifiedWebOrigins,
  CompanyWebOriginResolver,
  createWebOriginDependenciesFromToolContext,
  didWebOriginUseWwwFallback,
  ensureCompanyWebOrigin,
  ensureCompanyWebOriginViaBroker,
  getCompanyWebOriginReadView,
  reResolveCompanyWebOriginOnFailure,
  reResolveCompanyWebOriginViaBroker,
  type CompanyWebOriginsAttribute,
  type EnsureCompanyWebOriginResult,
  type PassiveReResolveTrigger,
  type PrefetchedHomepageResult,
  type Tier2RescuedPagesResult,
  type WebOriginEntry,
  type WebOriginResolutionStatus,
  type WebOriginResolverDependencies,
  type WebOriginSharedCache,
  type WebOriginToolContext,
  type WorkspacePrismaPort,
} from '../web-origin';
import {
  extractStatutoryDirectorsFromHtml,
  type StatutoryDirector,
} from '../impressum/statutory-director-extract';
import { inspectPassiveDns, type PassiveDnsSummary } from '../providers/passive-dns';
import {
  isCorporatePhoneSourceContext,
  type CompanyChannelPhoneSourceContext,
} from '../company-channel-phone-guard';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import { canonicalizeNumberValueForKey } from '../number-attribution';
import {
  isVerifiedCorporateMessagingContext,
  type CompanyChannelMessagingSourceContext,
} from '../shared-contact-channel-extractor';
import {
  extractHtmlChannelsAndLinks,
  extractJsonLdFacts,
  extractVisibleBodyText, extractSalesPageText, extractCompanyAboutText, extractCompanyGroupNarrative,
  extractTitle,
  isPdfBodyContent,
  MAX_VISIBLE_TEXT_CHARS,
  websiteLegalText,
  type JsonLdFacts,
} from './raw-html-parser';
import { readSalesPageLinks, type SalesPageLink } from './sales-page-links';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import { hasConflictingRegisterNumbers, parseImpressum } from '../website-profile/impressum';
import type { BuyerWebsitePage } from './buyer-qualification';
import {
  decryptPii,
  encryptPii,
  PII_PURPOSE,
  piiKeyConfigured,
} from '../../compliance/pii-crypto';
import type { CrawlSingleflight } from './crawl-singleflight';
import {
  isBreakerDomainBlockSignal,
  logSourceDomainHealth,
  SourceDomainHealthTracker,
  type BreakerDomainBlockReason,
  type SourceDomainBlockSignal,
} from '../source-domain-health';

export {
  extractHtmlChannelsAndLinks,
  extractJsonLdFacts,
  extractVisibleBodyText, extractSalesPageText,
  isPdfBodyContent,
  isThinHtmlPage,
  THIN_VISIBLE_TEXT_THRESHOLD,
} from './raw-html-parser';

const MAX_COMBINED_TEXT_CHARS = 12_000;
const BUYER_LEGAL_TEXT_EDGE_CHARS = 16_000;

export interface StreamingExtractionChannels {
  readonly roleEmails: readonly string[];
  readonly otherEmails: readonly string[];
  readonly phones: readonly string[];
  readonly phoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  readonly phoneLabels?: Readonly<Record<string, string>>;
  readonly faxes?: readonly string[];
  readonly socialLinks: readonly string[];
  readonly profileCoverage?: { readonly examined: number; readonly limitReached: boolean };
  readonly whatsappNumbers?: readonly string[];
  readonly whatsappContexts?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>;
  readonly imHandles?: ReadonlyArray<{
    readonly channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
    readonly value: string;
  }>;
  readonly imHandleContexts?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>;
  readonly supplierPortalUrl?: string | null;
  readonly hasInquiryForm: boolean;
  readonly contactFormUrl: string | null;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly statutoryDisclosureUrl?: string | null;
  readonly careersPageUrl: string | null;
}

export interface StreamingImpressumFacts {
  readonly legalName: string | null;
  readonly registerKey: string | null;
  readonly registerNumber: string | null;
  readonly vatId: string | null;
  readonly registeredAddress: string | null;
  readonly sourceUrl: string | null;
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
  readonly pageEvidence?: PageEvidence;
  readonly websiteIdentity?: WebsiteIdentity;
  readonly impressum?: StreamingImpressumFacts | null;
  /** A first-party HTTP capture for the optional company overview. */
  readonly overviewPage?: CompanyOverviewPage;
  readonly salesPage?: CompanyOverviewPage;
  readonly buyerPages?: readonly import('./buyer-qualification').BuyerWebsitePage[];
  readonly salesLinks?: readonly SalesPageLink[];
  readonly jsonLd: JsonLdFacts;
  readonly channels: StreamingExtractionChannels;
  readonly pagesFetched: readonly string[];
  /** Only an exact, complete read of the contact page proves a missing form. */
  readonly contactPageRead?: { readonly url: string; readonly fetchedAt: string; readonly complete: boolean };
  readonly failureReason: string | null;
  readonly statutoryDirectors?: readonly StatutoryDirector[];
  readonly passiveDns?: PassiveDnsSummary | null;
  /** 可选规范网站入口解析结果（接入 CompanyWebOriginResolver 或复用 web_origins 读取 API 时回传）。 */
  readonly webOrigin?: WebOriginEntry;
  readonly webOrigins?: CompanyWebOriginsAttribute;
  /** 仅限同次运行内内存复用的首页原文快照，绝不落库或进入跨空间缓存。 */
  readonly prefetchedHomepage?: PrefetchedHomepageResult;
  /** N5 PR-A：仅限当前工作空间加密写入 `company_contact_number` 的公布号码（绝不进入跨空间缓存或 attributes）。 */
  readonly tenantOnlyPublishedNumbers?: readonly PublishedNumberWriteInput[];
}

interface ExtractCompanyWebsiteStreamingBaseInput {
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly companyId: string;
  readonly runId: string;
  readonly domain: string;
  readonly country?: string | null;
  readonly homepageUrl?: string;
  readonly preferredFetchStrategy?: string | null;
  readonly signal?: AbortSignal;
  readonly publicHttpScope?: PublicHttpScope;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly inspectPassiveDns?: typeof inspectPassiveDns;
  readonly urlContentCache?: HttpFirstCachePort;
  readonly singleflight?: CrawlSingleflight;
  readonly skipSingleflight?: boolean;
  /** 可选已落库的 `attributes.web_origins`（供读取 API 直接复用规范入口或短路冷却期内非 LIVE 站点）。 */
  readonly webOrigins?: CompanyWebOriginsAttribute | null;
  /** 可选租户事务端口，用于在规范入口解析时读写 `canonical_company.attributes.web_origins`。 */
  readonly webOriginPrisma?: WorkspacePrismaPort;
  /** 可选跨空间零 PII 共享缓存覆盖（未传时默认使用进程级 Redis 共享缓存；显式传 null 禁用）。 */
  readonly webOriginSharedCache?: WebOriginSharedCache | null;
  /** 手工导入或租户私有买家标记：为 true 时跳过跨空间共享缓存读写。 */
  readonly isImportedBuyer?: boolean;
  /** 可选时钟（用于有效期判断与测试）。 */
  readonly webOriginNow?: () => number;
  /** 是否在首次 HTTP_BLOCKED (cf=1) 时排入 6–24h 内部重试 Outbox（默认 true；批量重抓显式传 false）。 */
  readonly scheduleBlockedRetry?: boolean;
  readonly icpId?: string;
  /** 真限流延迟重试时的轮次标识（区分 ToolBroker 幂等键）。 */
  readonly attemptNonce?: string;
  /** 可选第二档排除与行业/同行判断上下文（仅当第二档环境开关开启时使用）。 */
  readonly tier2Context?: Tier2CompanyContext;
  /** 主控裁定：此前拦截、待隔时重试或定向补抓站点，排除出停手线 1 基线与滑动窗口。 */
  readonly excludeFromTier2EgressHealth?: boolean;
}

/**
 * M8：启用 `webOriginResolver` 时必须提供 ToolBroker 治理依赖（通过 `webOriginToolContext`、
 * `webOriginDependencies` 或带完整默认依赖的 `CompanyWebOriginResolver`），类型层拒绝无 Broker 依赖出网。
 */
type StreamingWebOriginBinding =
  | {
      readonly webOriginResolver?: false | undefined;
      readonly webOriginToolContext?: undefined;
      readonly webOriginDependencies?: undefined;
    }
  | {
      readonly webOriginResolver: CompanyWebOriginResolver<WebOriginResolverDependencies>;
      readonly webOriginToolContext?: WebOriginToolContext;
      readonly webOriginDependencies?: Partial<WebOriginResolverDependencies>;
    }
  | {
      readonly webOriginResolver: CompanyWebOriginResolver<undefined> | true;
      readonly webOriginToolContext: WebOriginToolContext;
      readonly webOriginDependencies?: Partial<WebOriginResolverDependencies>;
    }
  | {
      readonly webOriginResolver: CompanyWebOriginResolver<undefined> | true;
      readonly webOriginToolContext?: WebOriginToolContext;
      readonly webOriginDependencies: WebOriginResolverDependencies;
    };

export type ExtractCompanyWebsiteStreamingInput = ExtractCompanyWebsiteStreamingBaseInput &
  StreamingWebOriginBinding;

interface PageFetchOutcome {
  readonly secondaryPage?: boolean;
  readonly html: string;
  readonly finalUrl: string;
  readonly fetchedAt?: string;
  readonly httpStatus?: number;
  readonly method: 'raw_http' | 'crawl4ai' | 'skipped';
  readonly usedCrawl4aiFallback: boolean;
  readonly usedWwwRetry: boolean;
  readonly pdfSkipped: boolean;
  readonly robotsBlocked: boolean;
  readonly failureReason: string | null;
  readonly blockSignal?: SourceDomainBlockSignal;
  readonly subpageBlockSignal?: SourceDomainBlockSignal;
  readonly subpageHttpStatus?: number;
}

function shouldRethrowBrokerError(error: unknown): boolean {
  if (
    error instanceof BudgetExceededError ||
    error instanceof BudgetOperationReplayError ||
    error instanceof RateLimitStoreUnavailableError ||
    isCrawlRateLimitDeferredError(error)
  ) {
    return true;
  }
  if (isPublicHttpTransportFailure(error)) return false;
  return isExecutionControlError(error);
}

function normalizeHomepageUrl(domain: string, override?: string): string {
  if (override && /^https?:\/\//iu.test(override.trim())) {
    return override.trim();
  }
  const cleanDomain = domain.trim().replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '').toLowerCase();
  return `https://${cleanDomain}/`;
}

function toolCtx(
  input: ExtractCompanyWebsiteStreamingInput,
  correlationKey: string,
): ToolContext {
  input.signal?.throwIfAborted();
  const initialHomepageUrl = normalizeHomepageUrl(input.domain, input.homepageUrl);
  const effectiveRunId = input.attemptNonce
    ? `${input.runId}:rl${input.attemptNonce}`
    : input.runId;
  return {
    signal: input.signal,
    publicHttpScope: input.publicHttpScope,
    // S4：跳转跟随口径（同可注册域、仅 https、默认端口、隔离共享平台跨租户）
    allowSalesRedirect: async (next) => isAdmissibleSameSiteRedirect(initialHomepageUrl, next),
    workspaceId: input.workspaceId,
    taskContractId: 'discovery.classify_trade_role',
    correlationId: `${effectiveRunId}:${input.companyId}:${correlationKey}`,
    purpose: ['discovery', 'enrichment'],
    runId: effectiveRunId,
    artifactSubject: { subjectType: 'company', subjectId: input.companyId },
    ...(input.authorizeExternalAction ? { authorizeExternalAction: input.authorizeExternalAction } : {}),
  };
}

function rawCaptureTime(result: { data: HttpGetOutput; provenance?: { sourceUrl?: string; fetchedAt: string } }): string | undefined {
  return result.data.finalUrl && result.provenance?.sourceUrl === result.data.finalUrl
    ? result.provenance.fetchedAt
    : undefined;
}

async function invokeRawHttp(
  input: ExtractCompanyWebsiteStreamingInput,
  url: string,
  tag: string,
): Promise<{ output: HttpGetOutput | null; finalUrl: string; fetchedAt?: string; failureReason: string | null }> {
  try {
    const res = await input.broker.invoke<HttpGetInput, HttpGetOutput>(
      'http.get',
      {
        url,
        respectRobots: true,
        timeoutMs: 12_000,
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
      },
      toolCtx(input, `${tag}:raw`),
    );
    return {
      output: res.data,
      finalUrl: res.data.finalUrl || url,
      fetchedAt: rawCaptureTime(res),
      failureReason: null,
    };
  } catch (error) {
    if (shouldRethrowBrokerError(error)) throw error;
    input.signal?.throwIfAborted();
    const subjectReason = error instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED' : artifactSubjectSkipReason(error);
    if (subjectReason) {
      return { output: null, finalUrl: url, failureReason: subjectReason };
    }
    return {
      output: null,
      finalUrl: url,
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

async function tryBoundedCrawl4aiRender(
  input: ExtractCompanyWebsiteStreamingInput,
  primaryUrl: string,
  tag: string,
  usedWwwRetry: boolean,
  spaMode: boolean,
  preResolved = false,
): Promise<
  | { readonly kind: 'ok'; readonly html: string; readonly finalUrl: string; readonly fetchedAt?: string; readonly usedWwwRetry: boolean }
  | { readonly kind: 'robots_blocked' | 'policy_denied' | 'error_page'; readonly finalUrl: string; readonly usedWwwRetry: boolean }
  | { readonly kind: 'waf_blocked'; readonly blockSignal: 'captcha' | 'login_wall' | 'waf'; readonly finalUrl: string; readonly usedWwwRetry: boolean }
  | { readonly kind: 'empty'; readonly usedWwwRetry: boolean }
> {
  // A different host must first produce its own admitted static response.
  if (!evidenceRenderEnabled()) return { kind: 'empty', usedWwwRetry };
  console.log(`[streaming-l1] render reason=${RENDER_REASON} mode=${spaMode ? 'slow' : 'short'}`);
  try {
    const rendered = await input.broker.invoke<Crawl4aiRenderInput, CrawlHtmlResult & { robotsBlocked?: boolean }>(
      'crawl4ai.render', { url: primaryUrl, spaMode },
      { ...toolCtx(input, `${tag}:render:${spaMode ? 'slow' : 'short'}`), ...(preResolved ? { preResolvedRenderUrl: primaryUrl } : {}) });
    if (rendered.data.robotsBlocked) return { kind: 'robots_blocked', finalUrl: rendered.data.url || primaryUrl, usedWwwRetry };
    const html = isCrawl4aiRenderEmptyHtml(rendered.data.html) ? '' : rendered.data.html;
    if (html) {
      const legalHead = websiteLegalText(html).slice(0, 1500);
      const assessed = assessStaticPage(html, rendered.data.url || primaryUrl);
      if ((assessed.decision === 'denied' && assessed.blockSignal) || isHardWafChallengeText(legalHead)) {
        return {
          kind: 'waf_blocked',
          blockSignal: assessed.blockSignal ?? 'waf',
          finalUrl: primaryUrl,
          usedWwwRetry,
        };
      }
      if (assessed.errorPage || isHardErrorPageText(legalHead)) {
        return { kind: 'error_page', finalUrl: primaryUrl, usedWwwRetry };
      }
      if (!isWafStubHtml(html)) {
        const finalUrl = rendered.data.url || primaryUrl;
        return { kind: 'ok', html, finalUrl, usedWwwRetry,
          fetchedAt: rendered.provenance?.sourceUrl === finalUrl ? rendered.provenance.fetchedAt : undefined };
      }
    }
  } catch (error) {
    if (shouldRethrowBrokerError(error)) throw error;
    input.signal?.throwIfAborted();
    if (error instanceof ToolPolicyDenied) return { kind: 'policy_denied', finalUrl: primaryUrl, usedWwwRetry };
  }
  return { kind: 'empty', usedWwwRetry };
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

  const raw = await invokeRawHttp(input, targetUrl, tag);
  const usedWwwRetry = didWebOriginUseWwwFallback(input.webOrigins?.primary);
  if (
    raw.output?.blocked ||
    [401, 403, 407, 429, 451].includes(raw.output?.status ?? 0) ||
    raw.failureReason === 'TOOL_POLICY_DENIED'
  ) {
    const blockSignal: SourceDomainBlockSignal =
      raw.output?.blocked === 'waf_captcha'
        ? 'captcha'
        : raw.output?.blocked === 'waf_login_wall'
          ? 'login_wall'
          : raw.output?.blocked === 'waf_js_challenge'
            ? 'waf'
            : raw.output?.status === 401 || raw.output?.status === 407
              ? 'http_401'
              : raw.output?.status === 403
                ? 'http_403'
                : raw.output?.status === 429
                  ? 'rate_limit'
                  : raw.output?.status === 451
                    ? 'waf'
                    : raw.output?.blocked === 'robots_disallowed'
                      ? 'robots'
                      : 'policy_denied';
    return {
      html: '',
      finalUrl: raw.finalUrl,
      ...(typeof raw.output?.status === 'number' ? { httpStatus: raw.output.status } : {}),
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: raw.output?.blocked === 'robots_disallowed',
      failureReason: raw.output?.blocked ?? raw.failureReason ?? 'HTTP_ACCESS_DENIED',
      blockSignal,
    };
  }

  const rawText = raw.output?.ok ? raw.output.text : '';
  if (rawText && isPdfBodyContent(rawText)) {
    return {
      html: '',
      finalUrl: raw.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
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
      usedWwwRetry,
      pdfSkipped: true,
      robotsBlocked: false,
      failureReason: 'BINARY_BODY_SKIPPED',
    };
  }

  const assessment = assessStaticPage(rawText, raw.finalUrl);
  const rawIsWafStub = assessment.decision === 'denied';
  if (rawText && assessment.decision === 'static') {
    return {
      html: rawText,
      finalUrl: raw.finalUrl,
      fetchedAt: raw.fetchedAt,
      httpStatus: raw.output?.status,
      method: 'raw_http',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: null,
    };
  }

  if (assessment.decision !== RENDER_REASON || !allowCrawl4aiFallback || isPdfDocumentUrl(raw.finalUrl)) {
    const usableRaw = rawIsWafStub ? '' : rawText;
    const rawBlockSignal: SourceDomainBlockSignal | undefined = !rawIsWafStub
      ? (typeof raw.output?.status === 'number' && raw.output.status >= 500 && raw.output.status <= 599
          ? 'error_page'
          : undefined)
      : assessment.blockSignal ?? 'error_page';
    return {
      html: usableRaw,
      finalUrl: raw.finalUrl,
      fetchedAt: raw.fetchedAt,
      ...(typeof raw.output?.status === 'number' ? { httpStatus: raw.output.status } : {}),
      method: usableRaw ? 'raw_http' : 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: usableRaw
        ? null
        : rawIsWafStub
          ? (rawBlockSignal === 'error_page' ? 'ERROR_PAGE' : 'WAF_BLOCKED')
          : (raw.failureReason ?? 'HTTP_EMPTY'),
      ...(rawBlockSignal ? { blockSignal: rawBlockSignal } : {}),
    };
  }

  const targetParsed = URL.parse(targetUrl);
  const rawFinalParsed = URL.parse(raw.finalUrl);
  const canReuseRawFinalUrl = Boolean(
    raw.output?.ok &&
    targetParsed &&
    rawFinalParsed &&
    !targetParsed.search &&
    (rawFinalParsed.pathname !== '/' || targetParsed.pathname === '/'),
  );
  const rendered = await tryBoundedCrawl4aiRender(
    input,
    raw.finalUrl,
    tag,
    usedWwwRetry,
    false,
    canReuseRawFinalUrl,
  );
  if (
    rendered.kind === 'robots_blocked' ||
    rendered.kind === 'policy_denied' ||
    rendered.kind === 'waf_blocked' ||
    rendered.kind === 'error_page'
  ) {
    const blockSignal: SourceDomainBlockSignal =
      rendered.kind === 'waf_blocked' ? rendered.blockSignal
        : rendered.kind === 'robots_blocked' ? 'robots'
          : rendered.kind === 'policy_denied' ? 'policy_denied'
            : 'error_page';
    const failureReason =
      rendered.kind === 'robots_blocked' ? 'ROBOTS_BLOCKED'
        : rendered.kind === 'policy_denied' ? 'TOOL_POLICY_DENIED'
          : rendered.kind === 'error_page' ? 'ERROR_PAGE'
            : 'WAF_BLOCKED';
    return {
      html: '',
      finalUrl: rendered.finalUrl,
      method: 'skipped',
      usedCrawl4aiFallback: true,
      usedWwwRetry: rendered.usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: rendered.kind === 'robots_blocked',
      failureReason,
      blockSignal,
    };
  }
  if (rendered.kind === 'ok') {
    return {
      html: rendered.html,
      finalUrl: rendered.finalUrl,
      fetchedAt: rendered.fetchedAt,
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
    ? text.slice(0, BUYER_LEGAL_TEXT_EDGE_CHARS) + '\n' + text.slice(-BUYER_LEGAL_TEXT_EDGE_CHARS)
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
  const verifiedOrigins = collectVerifiedWebOrigins(input.webOrigins);
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const allowed = (page: string) =>
    companyWebsiteSource(page, input.domain, verifiedOriginsOpt)
      ? mayMatchUrl(page)
      : Promise.resolve(false);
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
  const page = {
    url: finalUrl, text: excerpt, fetchedAt,
    ...(evidenceBlocksEnabled() && (companyPage || buyerWebsite) ? { pageEvidence: evidenceFromAdmittedHtml(text, finalUrl, fetchedAt) } : {}),
    links: readSalesPageLinks(text, finalUrl, companyPage === 'home'),
    legalText: boundBuyerLegalText(websiteLegalText(text)),
    title: extractTitle(text) ?? undefined,
    ...(buyerWebsite && companyPage === 'about' && excerpt.length >= MAX_VISIBLE_TEXT_CHARS
      ? { readGroupNarrative: lazyGroupNarrative(text) } : {}),
  };
  if (companyPage || buyerWebsite) return page;
  return captureOfferContext(evidenceBlocksEnabled() ? captureReadingContext(page, text) : page, text);
}

function emptyPage(url: string, reason: string): PageFetchOutcome {
  return { html: '', finalUrl: url, method: 'skipped', usedCrawl4aiFallback: false, usedWwwRetry: false,
    pdfSkipped: false, robotsBlocked: false, failureReason: reason };
}

function mapWebOriginStatusToFailureReason(status: WebOriginResolutionStatus): string {
  switch (status) {
    case 'ROBOTS_DISALLOWED':
      return 'ROBOTS_BLOCKED';
    case 'HTTP_BLOCKED':
      return 'HTTP_ACCESS_DENIED';
    case 'CROSS_SITE_REDIRECT':
      return 'CROSS_SITE_REDIRECT';
    case 'TOO_MANY_REDIRECTS':
      return 'TOO_MANY_REDIRECTS';
    case 'INVALID_REDIRECT':
      return 'INVALID_REDIRECT';
    case 'TLS_INVALID':
      return 'TLS_INVALID';
    case 'DNS_FAILED':
      return 'DNS_FAILED';
    case 'UNREACHABLE':
    case 'LIVE':
      return 'HTTP_FETCH_FAILED';
  }
}

function buildPrefetchedHomepageOutcome(
  prefetched: PrefetchedHomepageResult,
  entry: WebOriginEntry,
): PageFetchOutcome {
  const usedWwwRetry = didWebOriginUseWwwFallback(entry);
  if (isPdfDocumentUrl(prefetched.finalUrl) || isPdfBodyContent(prefetched.html)) {
    return {
      html: '',
      finalUrl: prefetched.finalUrl,
      fetchedAt: prefetched.fetchedAt,
      httpStatus: prefetched.status,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
      pdfSkipped: true,
      robotsBlocked: false,
      failureReason: isPdfDocumentUrl(prefetched.finalUrl) ? 'PDF_URL_SKIPPED' : 'PDF_BODY_SKIPPED',
    };
  }
  const assessment = assessStaticPage(prefetched.html, prefetched.finalUrl);
  if (assessment.decision === 'denied') {
    const blockSignal: SourceDomainBlockSignal = assessment.blockSignal ?? 'error_page';
    return {
      html: '',
      finalUrl: prefetched.finalUrl,
      fetchedAt: prefetched.fetchedAt,
      httpStatus: prefetched.status,
      method: 'skipped',
      usedCrawl4aiFallback: false,
      usedWwwRetry,
      pdfSkipped: false,
      robotsBlocked: false,
      failureReason: blockSignal === 'error_page' ? 'ERROR_PAGE' : 'WAF_BLOCKED',
      blockSignal,
    };
  }
  return {
    html: prefetched.html,
    finalUrl: prefetched.finalUrl,
    fetchedAt: prefetched.fetchedAt,
    httpStatus: prefetched.status,
    method: prefetched.html ? 'raw_http' : 'skipped',
    usedCrawl4aiFallback: false,
    usedWwwRetry,
    pdfSkipped: false,
    robotsBlocked: false,
    failureReason: prefetched.html ? null : 'HTTP_EMPTY',
  };
}

function derivePassiveReResolveTrigger(page: PageFetchOutcome): PassiveReResolveTrigger | null {
  if (page.httpStatus === 401 || page.blockSignal === 'http_401') {
    return { kind: 'http_401', httpStatus: 401 };
  }
  if (page.httpStatus === 403 || page.blockSignal === 'http_403') {
    return { kind: 'http_403', httpStatus: 403 };
  }
  // A temporary rate limit is handled by the crawl retry fence, not the persisted WAF block.
  if (page.blockSignal === 'rate_limit' || page.blockSignal === 'http_429') return null;
  if (page.blockSignal === 'waf' || page.blockSignal === 'captcha' || page.blockSignal === 'login_wall') {
    return { kind: 'waf_blocked', detail: `waf_${page.blockSignal}` };
  }
  if (page.httpStatus === 404) {
    return { kind: 'http_404', httpStatus: 404 };
  }
  if (page.httpStatus === 410) {
    return { kind: 'http_410', httpStatus: 410 };
  }
  if (page.failureReason === 'HTTP_FETCH_FAILED') {
    return { kind: 'connection_error' };
  }
  return null;
}

async function fetchHomepage(
  input: ExtractCompanyWebsiteStreamingInput,
  url: string,
  prefetchedHome?: PageFetchOutcome,
): Promise<PageFetchOutcome> {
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
  const home = prefetchedHome ?? await raw(url, 'home', 25_000);
  if (!home.html || home.failureReason) return home;
  const evidence = assessStaticPage(home.html, home.finalUrl);
  if (evidence.decision !== RENDER_REASON && (evidence.visible.length >= 200 || evidence.substantive)) return home;

  const origin = new URL(home.finalUrl).origin;
  let sitemapBlockedSignal: SourceDomainBlockSignal | undefined;
  let sitemapBlockedStatus: number | undefined;
  const candidate = await bounded(8_000, async scoped => {
    try {
      const navigation = readSalesPageLinks(home.html, home.finalUrl, true).find(link =>
        new URL(link.url).origin === origin && link.url !== home.finalUrl && highValuePage(link.url));
      const target = navigation?.url ?? await sitemapEvidenceUrl(origin, cachedSitemaps(origin), async sitemap => {
        const result = await scoped.broker.invoke<HttpGetInput, HttpGetOutput>('http.get',
          { url: sitemap, respectRobots: true, timeoutMs: 3_000 }, toolCtx(scoped, 'home:sitemap'));
        if ([401, 403, 429].includes(result.data.status)) {
          sitemapBlockedStatus = result.data.status;
          sitemapBlockedSignal =
            result.data.blocked === 'waf_captcha' ? 'captcha' :
            result.data.blocked === 'waf_login_wall' ? 'login_wall' :
            result.data.blocked === 'waf_js_challenge' ? 'waf' :
            result.data.status === 401 ? 'http_401' : result.data.status === 429 ? 'rate_limit' : 'http_403';
          return null;
        }
        if (result.data.blocked) throw new EgressBlockedError('sitemap_denied');
        return result.data.ok && new URL(result.data.finalUrl ?? sitemap).origin === origin ? result.data.text : null;
      });
      if (sitemapBlockedSignal) {
        return {
          ...emptyPage(home.finalUrl, 'HTTP_ACCESS_DENIED'),
          ...(sitemapBlockedStatus ? { httpStatus: sitemapBlockedStatus } : {}),
          blockSignal: sitemapBlockedSignal,
          secondaryPage: true,
        };
      }
      if (!target || target === home.finalUrl) return emptyPage(url, 'SITEMAP_EMPTY');
      const page = await fetchSinglePageHtml(scoped, target, 'home:sitemap-page', false);
      return { ...page, secondaryPage: true };
    } catch (error) {
      if (isCrawlRateLimitDeferredError(error) && evidence.decision !== RENDER_REASON) {
        return {
          ...emptyPage(home.finalUrl, 'RATE_LIMIT_DEFERRED'),
          httpStatus: error.httpStatus,
          blockSignal: 'rate_limit',
          secondaryPage: true,
        };
      }
      throw error;
    }
  });
  // Policy denial is always terminal. For a JS shell (RENDER_REASON), a refused child is terminal
  // so it never falls through to crawl4ai.render (#1300). For an already-valid 200 OK static homepage,
  // a refused/rate-limited child preserves the homepage and pauses further subpage requests.
  if (candidate.failureReason === 'TOOL_POLICY_DENIED') return candidate;
  if (candidate.robotsBlocked || candidate.failureReason && !['HTTP_EMPTY', 'HTTP_FETCH_FAILED', 'SITEMAP_EMPTY', 'FETCH_DEADLINE'].includes(candidate.failureReason)) {
    if (evidence.decision === RENDER_REASON) return candidate;
    return {
      ...home,
      subpageBlockSignal: candidate.blockSignal ?? (candidate.robotsBlocked ? 'robots' : undefined),
      ...(typeof candidate.httpStatus === 'number' ? { subpageHttpStatus: candidate.httpStatus } : {}),
    };
  }
  if (candidate.html && assessStaticPage(candidate.html, candidate.finalUrl).decision === 'static') return candidate;
  if (evidence.decision !== RENDER_REASON) return home;

  const render = (slow: boolean, ms: number) => bounded(ms, async scoped => {
    const result = await tryBoundedCrawl4aiRender(scoped, home.finalUrl, 'home', home.usedWwwRetry, slow, true);
    if (result.kind === 'ok') return { ...home, html: result.html,
      method: 'crawl4ai', finalUrl: result.finalUrl, fetchedAt: result.fetchedAt, usedCrawl4aiFallback: true } as PageFetchOutcome;
    return { ...emptyPage(home.finalUrl, result.kind === 'empty' ? 'RENDER_EMPTY' : result.kind.toUpperCase()),
      robotsBlocked: result.kind === 'robots_blocked',
      ...(result.kind === 'waf_blocked' ? { blockSignal: result.blockSignal } : {}),
      usedCrawl4aiFallback: true };
  });
  const quick = await render(false, 12_000);
  if (quick.html && remainingFetchBudget(input.signal, 17_000) >= 5_000 &&
      assessStaticPage(quick.html, quick.finalUrl).decision === RENDER_REASON) return render(true, 17_000);
  return quick;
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

function mergePhoneContexts(
  base: Record<string, CompanyChannelPhoneSourceContext>,
  incoming?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>,
): Record<string, CompanyChannelPhoneSourceContext> {
  if (!incoming) return base;
  for (const [phone, nextCtx] of Object.entries(incoming)) {
    const prev = base[phone];
    if (!prev || (!isCorporatePhoneSourceContext(prev) && isCorporatePhoneSourceContext(nextCtx))) {
      base[phone] = nextCtx;
    }
  }
  return base;
}

function mergeJsonLdFacts(left: JsonLdFacts, right: JsonLdFacts): JsonLdFacts {
  const addresses = [...(left.addresses ?? []), ...(right.addresses ?? [])];
  const dedupAddresses: NonNullable<JsonLdFacts['addresses']>[number][] = [];
  const seen = new Set<string>();
  for (const addr of addresses) {
    const key = JSON.stringify(addr).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dedupAddresses.push(addr);
    if (dedupAddresses.length >= 3) break;
  }
  const foundingYear = left.foundingYear ?? right.foundingYear ?? null;
  const employeeCount = left.employeeCount ?? right.employeeCount ?? null;
  const employeeBand = left.employeeBand ?? right.employeeBand ?? null;
  return {
    organizationNames: mergeUnique(left.organizationNames, right.organizationNames, 10),
    descriptions: mergeUnique(left.descriptions, right.descriptions, 5),
    emails: mergeUnique(left.emails, right.emails, 15),
    phones: mergeUnique(left.phones, right.phones, 10),
    ...((left.faxes?.length || right.faxes?.length)
      ? { faxes: mergeUnique(left.faxes ?? [], right.faxes ?? [], 5) }
      : {}),
    // Keep a single overflow item until the final coverage flag is computed.
    socialLinks: mergeUnique(left.socialLinks, right.socialLinks, 11),
    products: mergeUnique(left.products, right.products, 20),
    jobPostings: [...left.jobPostings, ...right.jobPostings].slice(0, 10),
    ...(foundingYear !== null ? { foundingYear } : {}),
    ...(employeeCount !== null ? { employeeCount } : {}),
    ...(employeeBand !== null ? { employeeBand } : {}),
    ...(dedupAddresses.length > 0 ? { addresses: dedupAddresses } : {}),
  };
}

function extractSafeImpressumFacts(
  pages: readonly { url: string; html: string }[],
): StreamingImpressumFacts | null {
  let legalName: string | null = null;
  let registerKey: string | null = null;
  let registerNumber: string | null = null;
  let vatId: string | null = null;
  let registeredAddress: string | null = null;
  let sourceUrl: string | null = null;

  for (const page of pages) {
    const multilineText = extractSalesPageText(page.html) || websiteLegalText(page.html);
    if (!multilineText) continue;
    const conflicting = hasConflictingRegisterNumbers(multilineText);
    const parsed = parseImpressum(multilineText);
    if (!parsed.legalName && !parsed.vatId && !parsed.register && !parsed.registeredAddress) {
      // Footer/disclosure text stripped by extractSalesPageText may still carry legal lines.
      const fallback = parseImpressum(websiteLegalText(page.html));
      if (!fallback.legalName && !fallback.vatId && !fallback.register && !fallback.registeredAddress) {
        continue;
      }
      if (!legalName && fallback.legalName) {
        legalName = fallback.legalName;
        sourceUrl ??= page.url;
      }
      if (!conflicting && !registerKey && fallback.register?.key) {
        registerKey = fallback.register.key;
        sourceUrl ??= page.url;
      }
      if (!conflicting && !registerNumber && fallback.register) {
        registerNumber = `${fallback.register.type} ${fallback.register.number}`.trim();
        sourceUrl ??= page.url;
      }
      if (!vatId && fallback.vatId) {
        vatId = fallback.vatId;
        sourceUrl ??= page.url;
      }
      if (!registeredAddress && fallback.registeredAddress) {
        registeredAddress = fallback.registeredAddress;
        sourceUrl ??= page.url;
      }
      continue;
    }
    if (!legalName && parsed.legalName) {
      legalName = parsed.legalName;
      sourceUrl ??= page.url;
    }
    if (!conflicting && !registerKey && parsed.register?.key) {
      registerKey = parsed.register.key;
      sourceUrl ??= page.url;
    }
    if (!conflicting && !registerNumber && parsed.register) {
      registerNumber = `${parsed.register.type} ${parsed.register.number}`.trim();
      sourceUrl ??= page.url;
    }
    if (!vatId && parsed.vatId) {
      vatId = parsed.vatId;
      sourceUrl ??= page.url;
    }
    if (!registeredAddress && parsed.registeredAddress) {
      registeredAddress = parsed.registeredAddress;
      sourceUrl ??= page.url;
    }
  }
  if (!legalName && !registerKey && !registerNumber && !vatId && !registeredAddress) {
    return null;
  }
  return {
    legalName,
    registerKey,
    registerNumber,
    vatId,
    registeredAddress,
    sourceUrl,
  };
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
      evidenceBlocksEnabled() ? `${input.domain}:evidence-v1` : input.domain,
      () => extractCompanyWebsiteStreamingDirect(input),
      {
        isValidResult: isValidStreamingExtractionResult,
        workspaceId: input.workspaceId,
        signal: input.signal,
        // S4 + N5 B2：单飞结果写入 Redis 前剔除瞬时 prefetchedHomepage，并按本工作空间 HKDF 密钥加密整份负载；
        // 未配置密钥或缺少 workspaceId 时 fail-closed 返回 null 不写 Redis，严禁明文号码/标签进 Redis。
        sanitizeForRedis: (result) => {
          if (!result || !input.workspaceId || !piiKeyConfigured()) return null;
          const { prefetchedHomepage: _omitted, ...rest } = result;
          const ciphertext = encryptPii(JSON.stringify(rest), {
            workspaceId: input.workspaceId,
            purpose: PII_PURPOSE.CRAWL_SINGLEFLIGHT_TENANT_PAYLOAD,
            deterministic: false,
          });
          return { __encSingleflightV1: ciphertext };
        },
        hydrateFromRedis: (cached) => {
          if (!cached || typeof cached !== 'object' || Array.isArray(cached)) return null;
          const enc = (cached as { __encSingleflightV1?: unknown }).__encSingleflightV1;
          if (typeof enc !== 'string' || !input.workspaceId || !piiKeyConfigured()) return null;
          try {
            const plain = decryptPii(enc, {
              workspaceId: input.workspaceId,
              purpose: PII_PURPOSE.CRAWL_SINGLEFLIGHT_TENANT_PAYLOAD,
            });
            return JSON.parse(plain) as StreamingCompanyExtraction;
          } catch {
            return null;
          }
        },
      },
    );
    return outcome.value;
  }
  return extractCompanyWebsiteStreamingDirect(input);
}

async function extractCompanyWebsiteStreamingDirect(
  input: ExtractCompanyWebsiteStreamingInput,
): Promise<StreamingCompanyExtraction> {
  input.signal?.throwIfAborted();
  let scopedInput: ExtractCompanyWebsiteStreamingInput = { ...input,
    publicHttpScope: new PublicHttpScope(input.workspaceId, 'discovery.classify_trade_role') };
  let initialUrl = normalizeHomepageUrl(input.domain, input.homepageUrl);
  const passiveDnsFn = input.inspectPassiveDns ?? inspectPassiveDns;

  let activeWebOrigins: CompanyWebOriginsAttribute | undefined = input.webOrigins ?? undefined;
  let activeWebOrigin: WebOriginEntry | undefined = activeWebOrigins?.primary;
  let prefetchedHomeOutcome: PageFetchOutcome | undefined;
  let tier2RescuedPages: Tier2RescuedPagesResult | undefined;
  let usedCachedWebOrigin = false;
  const tier2FallbackEnabled = isCrawlBrowserIdentityFallbackEnabled();
  const effectiveTier2Context: Tier2CompanyContext | undefined = tier2FallbackEnabled
    ? {
        country: input.tier2Context?.country ?? input.country,
        ...(input.tier2Context?.companyAttributes !== undefined
          ? { companyAttributes: input.tier2Context.companyAttributes }
          : {}),
        ...(input.tier2Context?.excluded ? { excluded: true } : {}),
        ...(input.tier2Context?.excludedDomains?.length
          ? { excludedDomains: input.tier2Context.excludedDomains }
          : {}),
        ...(input.tier2Context?.workspaceTargetCountries?.length
          ? { workspaceTargetCountries: input.tier2Context.workspaceTargetCountries }
          : {}),
        ...(input.tier2Context?.targetMarketLabels?.length
          ? { targetMarketLabels: input.tier2Context.targetMarketLabels }
          : {}),
      }
    : undefined;

  const buildSkippedExtraction = (params: {
    readonly homepageUrl: string;
    readonly failureReason: string;
    readonly robotsBlocked?: boolean;
    readonly passiveDns?: PassiveDnsSummary | null;
    readonly usedCrawl4aiFallback?: boolean;
    readonly usedWwwRetry?: boolean;
    readonly pdfSkipped?: boolean;
  }): StreamingCompanyExtraction => ({
    domain: input.domain,
    homepageUrl: params.homepageUrl,
    fetchMethod: 'skipped',
    usedCrawl4aiFallback: params.usedCrawl4aiFallback ?? false,
    usedWwwRetry: params.usedWwwRetry ?? false,
    pdfSkipped: params.pdfSkipped ?? false,
    robotsBlocked: params.robotsBlocked ?? false,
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
    failureReason: params.failureReason,
    statutoryDirectors: [],
    passiveDns: params.passiveDns ?? null,
    ...(activeWebOrigin ? { webOrigin: activeWebOrigin } : {}),
    ...(activeWebOrigins ? { webOrigins: activeWebOrigins } : {}),
  });

  const buildResolverDependencies = (): Partial<WebOriginResolverDependencies> => {
    const baseCtx = toolCtx(scopedInput, 'web-origin');
    const fromToolContext = input.webOriginToolContext
      ? createWebOriginDependenciesFromToolContext(
          {
            ...baseCtx,
            ...input.webOriginToolContext,
            publicHttpScope: input.webOriginToolContext.publicHttpScope ?? scopedInput.publicHttpScope,
            signal: input.webOriginToolContext.signal ?? input.signal,
            authorizeExternalAction:
              input.webOriginToolContext.authorizeExternalAction ?? input.authorizeExternalAction,
          },
          { wireId: 'web_origin.resolve' },
        )
      : undefined;
    const overrides = input.webOriginDependencies;
    return {
      ...(fromToolContext ?? {}),
      ...(overrides ?? {}),
      scope: overrides?.scope ?? fromToolContext?.scope ?? scopedInput.publicHttpScope,
      signal: overrides?.signal ?? fromToolContext?.signal ?? input.signal,
      authorizeExternalAction:
        overrides?.authorizeExternalAction ??
        fromToolContext?.authorizeExternalAction ??
        input.authorizeExternalAction,
    };
  };

  // PR-2 默认启用 ToolBroker `web_origin.resolve` 规范入口解析；仅显式传 `webOriginResolver: false` 时关闭。
  const useBrokerWebOrigin = input.webOriginResolver === undefined;
  const useWebOriginResolution = useBrokerWebOrigin || Boolean(input.webOriginResolver);

  // S6 + M8：统一收敛解析器调用，所有出网依赖均经 ToolBroker (`web_origin.resolve`) 或显式注入的 ToolContext 治理依赖
  const runWebOriginOperation = async (
    operation:
      | { readonly kind: 'ensure'; readonly existing?: CompanyWebOriginsAttribute | null }
      | {
          readonly kind: 'reResolve';
          readonly existing?: CompanyWebOriginsAttribute | null;
          readonly trigger: PassiveReResolveTrigger;
          readonly reResolvedDomains: Set<string>;
        },
  ): Promise<EnsureCompanyWebOriginResult> => {
    if (useBrokerWebOrigin) {
      const brokerParams = {
        broker: input.broker,
        toolContext: toolCtx(scopedInput, operation.kind === 'ensure' ? 'web-origin' : 'web-origin-reresolve'),
        domain: input.domain,
        seedUrl: input.homepageUrl,
        workspaceId: input.workspaceId,
        companyId: input.companyId,
        existingWebOrigins: operation.existing,
        prisma: input.webOriginPrisma,
        sharedCache: input.webOriginSharedCache,
        isImportedBuyer: input.isImportedBuyer,
        prefetchHomepageHtml: true,
        now: input.webOriginNow,
        ...(input.scheduleBlockedRetry !== undefined
          ? { scheduleBlockedRetry: input.scheduleBlockedRetry }
          : {}),
        ...(input.icpId ? { icpId: input.icpId } : {}),
        ...(input.excludeFromTier2EgressHealth ? { excludeFromTier2EgressHealth: true } : {}),
        ...(operation.kind === 'ensure' && tier2FallbackEnabled
          ? {
              enableTier2Fallback: true,
              ...(effectiveTier2Context ? { tier2Context: effectiveTier2Context } : {}),
            }
          : {}),
      };
      if (operation.kind === 'ensure') {
        return ensureCompanyWebOriginViaBroker(brokerParams);
      }
      return reResolveCompanyWebOriginViaBroker({
        ...brokerParams,
        trigger: operation.trigger,
        reResolvedDomains: operation.reResolvedDomains,
      });
    }
    const resolver = input.webOriginResolver;
    const partialDeps = buildResolverDependencies();
    const baseParams = {
      domain: input.domain,
      seedUrl: input.homepageUrl,
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      existingWebOrigins: operation.existing,
      prisma: input.webOriginPrisma,
      sharedCache: input.webOriginSharedCache,
      isImportedBuyer: input.isImportedBuyer,
      prefetchHomepageHtml: true,
      ...(input.excludeFromTier2EgressHealth ? { excludeFromTier2EgressHealth: true } : {}),
      ...(operation.kind === 'ensure' && tier2FallbackEnabled
        ? {
            enableTier2Fallback: true,
            ...(effectiveTier2Context ? { tier2Context: effectiveTier2Context } : {}),
          }
        : {}),
    };
    if (resolver instanceof CompanyWebOriginResolver) {
      if (operation.kind === 'ensure') {
        return resolver.ensureCompanyOrigin({
          ...baseParams,
          dependencies: partialDeps as WebOriginResolverDependencies,
        });
      }
      return resolver.reResolveOnFailure({
        ...baseParams,
        trigger: operation.trigger,
        reResolvedDomains: operation.reResolvedDomains,
        dependencies: partialDeps as WebOriginResolverDependencies,
      });
    }
    const fullDeps = partialDeps as WebOriginResolverDependencies;
    if (operation.kind === 'ensure') {
      return ensureCompanyWebOrigin({ ...baseParams, dependencies: fullDeps });
    }
    return reResolveCompanyWebOriginOnFailure({
      ...baseParams,
      trigger: operation.trigger,
      reResolvedDomains: operation.reResolvedDomains,
      dependencies: fullDeps,
    });
  };

  if (useWebOriginResolution) {
    let resolved: EnsureCompanyWebOriginResult;
    try {
      resolved = await runWebOriginOperation({ kind: 'ensure', existing: input.webOrigins });
    } catch (error) {
      if (shouldRethrowBrokerError(error)) throw error;
      input.signal?.throwIfAborted();
      const subjectReason =
        error instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED' : artifactSubjectSkipReason(error);
      return buildSkippedExtraction({
        homepageUrl: initialUrl,
        failureReason: subjectReason ?? 'HTTP_FETCH_FAILED',
      });
    }
    if (resolved.kind === 'suppressed') {
      return buildSkippedExtraction({
        homepageUrl: initialUrl,
        failureReason: 'TOOL_POLICY_DENIED',
      });
    }
    activeWebOrigin = resolved.entry;
    activeWebOrigins = resolved.webOrigins;
    scopedInput = { ...scopedInput, webOrigins: activeWebOrigins };
    if (resolved.tier2RescuedPages) {
      tier2RescuedPages = resolved.tier2RescuedPages;
      initialUrl = tier2RescuedPages.homepage.finalUrl;
      scopedInput = { ...scopedInput, homepageUrl: initialUrl };
      prefetchedHomeOutcome = buildPrefetchedHomepageOutcome(
        tier2RescuedPages.homepage,
        resolved.entry,
      );
    } else if (resolved.entry.status !== 'LIVE' || !resolved.entry.entryUrl) {
      return buildSkippedExtraction({
        homepageUrl: resolved.entry.entryUrl ?? resolved.entry.seedUrl,
        failureReason: mapWebOriginStatusToFailureReason(resolved.entry.status),
        robotsBlocked: resolved.entry.status === 'ROBOTS_DISALLOWED',
      });
    } else {
      initialUrl = resolved.entry.entryUrl;
      scopedInput = { ...scopedInput, homepageUrl: initialUrl };
      if (resolved.prefetchedHomepage) {
        prefetchedHomeOutcome = buildPrefetchedHomepageOutcome(
          resolved.prefetchedHomepage,
          resolved.entry,
        );
      } else {
        usedCachedWebOrigin = true;
      }
    }
  } else if (input.webOrigins) {
    const readView = getCompanyWebOriginReadView(input.webOrigins, {
      nowMs: input.webOriginNow?.(),
    });
    if (readView) {
      activeWebOrigin = readView.entry;
      activeWebOrigins = readView.webOrigins;
      scopedInput = { ...scopedInput, webOrigins: activeWebOrigins };
      if (readView.fresh && !readView.usable) {
        if (input.authorizeExternalAction && (await input.authorizeExternalAction()) !== true) {
          return buildSkippedExtraction({
            homepageUrl: initialUrl,
            failureReason: 'TOOL_POLICY_DENIED',
          });
        }
        return buildSkippedExtraction({
          homepageUrl: readView.entry.seedUrl,
          failureReason: mapWebOriginStatusToFailureReason(readView.entry.status),
          robotsBlocked: readView.entry.status === 'ROBOTS_DISALLOWED',
        });
      }
      if (readView.usable && readView.entryUrl) {
        initialUrl = readView.entryUrl;
        scopedInput = { ...scopedInput, homepageUrl: initialUrl };
      }
    }
  }

  const startedAt = performance.now();
  const domainHealth = new SourceDomainHealthTracker();
  let observedOwnSiteBlock: { reason: BreakerDomainBlockReason; scope: 'homepage' | 'subpage' } | null = null;
  const recordPageOutcome = (
    targetUrl: string,
    page: PageFetchOutcome | null,
    scope: 'homepage' | 'subpage' = 'subpage',
  ) => {
    if (!page || page.pdfSkipped) return;
    const signal: SourceDomainBlockSignal =
      page.blockSignal ?? (page.robotsBlocked ? 'robots' : 'none');
    const outcome = {
      succeeded: Boolean(page.html),
      denied: isBreakerDomainBlockSignal(signal) || signal === 'robots',
      blockSignal: signal,
      ...(typeof page.httpStatus === 'number' ? { httpStatus: page.httpStatus } : {}),
    };
    domainHealth.recordAttempt(targetUrl, outcome);
    const currentVerified = collectVerifiedWebOrigins(activeWebOrigins);
    const isOwnSite = isCompanyWebsitePageUrl(
      targetUrl,
      input.domain,
      currentVerified.length ? currentVerified : undefined,
    );
    if (isOwnSite) {
      if (isBreakerDomainBlockSignal(signal)) {
        if (normalizeDomain(targetUrl) !== normalizeDomain(input.domain)) {
          domainHealth.recordAttempt(input.domain, outcome);
        }
        if (!observedOwnSiteBlock) {
          observedOwnSiteBlock = { reason: signal, scope };
        }
      } else if (signal === 'rate_limit') {
        if (normalizeDomain(targetUrl) !== normalizeDomain(input.domain)) {
          domainHealth.recordAttempt(input.domain, outcome);
        }
      }
    }
  };
  const persistObservedOwnSiteBlock = async (): Promise<void> => {
    if (!observedOwnSiteBlock || !useWebOriginResolution || activeWebOrigin?.status === 'HTTP_BLOCKED') {
      return;
    }
    try {
      const blockedRes = await runWebOriginOperation({
        kind: 'reResolve',
        existing: activeWebOrigins,
        trigger: blockSignalToPassiveReResolveTrigger(
          observedOwnSiteBlock.reason,
          observedOwnSiteBlock.scope,
        ),
        reResolvedDomains: new Set<string>(),
      });
      if (blockedRes.kind === 'resolved') {
        activeWebOrigin = blockedRes.entry;
        activeWebOrigins = blockedRes.webOrigins;
        scopedInput = { ...scopedInput, webOrigins: activeWebOrigins };
      }
    } catch (error) {
      if (shouldRethrowBrokerError(error)) throw error;
      input.signal?.throwIfAborted();
    }
  };
  try {
  const [initialHome, passiveDns] = await Promise.all([
    tier2RescuedPages && prefetchedHomeOutcome
      ? Promise.resolve(prefetchedHomeOutcome)
      : fetchHomepage(scopedInput, initialUrl, prefetchedHomeOutcome),
    isPdfDocumentUrl(initialUrl)
      ? Promise.resolve(null)
      : passiveDnsFn({
          domain: input.domain,
          signal: input.signal,
          authorizeExternalAction: input.authorizeExternalAction,
        }).catch(() => null),
  ]);
  let home = initialHome;
  // 命中缓存入口后若遭遇 404/410/连接失败，按规格触发最多 1 次被动重解析；遭遇 401/403/WAF 则直接转 HTTP_BLOCKED 停手。
  if (usedCachedWebOrigin && useWebOriginResolution && !home.html) {
    const trigger = derivePassiveReResolveTrigger(home);
    if (trigger) {
      const reResolvedDomains = new Set<string>();
      let reResolved: EnsureCompanyWebOriginResult;
      try {
        reResolved = await runWebOriginOperation({
          kind: 'reResolve',
          existing: activeWebOrigins,
          trigger: home.secondaryPage ? { ...trigger, scope: 'subpage' } : trigger,
          reResolvedDomains,
        });
      } catch (error) {
        if (shouldRethrowBrokerError(error)) throw error;
        input.signal?.throwIfAborted();
        const subjectReason =
          error instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED' : artifactSubjectSkipReason(error);
        return buildSkippedExtraction({
          homepageUrl: initialUrl,
          failureReason: subjectReason ?? 'HTTP_FETCH_FAILED',
          passiveDns,
        });
      }
      if (reResolved.kind === 'suppressed') {
        return buildSkippedExtraction({
          homepageUrl: initialUrl,
          failureReason: 'TOOL_POLICY_DENIED',
          passiveDns,
        });
      }
      activeWebOrigin = reResolved.entry;
      activeWebOrigins = reResolved.webOrigins;
      scopedInput = { ...scopedInput, webOrigins: activeWebOrigins };
      if (reResolved.entry.status === 'LIVE' && reResolved.entry.entryUrl && reResolved.prefetchedHomepage) {
        initialUrl = reResolved.entry.entryUrl;
        scopedInput = { ...scopedInput, homepageUrl: initialUrl };
        home = await fetchHomepage(
          scopedInput,
          initialUrl,
          buildPrefetchedHomepageOutcome(reResolved.prefetchedHomepage, reResolved.entry),
        );
      }
    }
  }
  recordPageOutcome(home.finalUrl || initialUrl, home, home.secondaryPage ? 'subpage' : 'homepage');
  if (home.html && home.subpageBlockSignal) {
    recordPageOutcome(
      home.finalUrl || initialUrl,
      {
        ...emptyPage(home.finalUrl || initialUrl, 'HTTP_ACCESS_DENIED'),
        blockSignal: home.subpageBlockSignal,
        robotsBlocked: home.subpageBlockSignal === 'robots',
        ...(typeof home.subpageHttpStatus === 'number' ? { httpStatus: home.subpageHttpStatus } : {}),
      },
      'subpage',
    );
  }
  if (!home.html) {
    await persistObservedOwnSiteBlock();
    return buildSkippedExtraction({
      homepageUrl: home.finalUrl,
      failureReason: home.failureReason ?? 'HTTP_FETCH_FAILED',
      usedCrawl4aiFallback: home.usedCrawl4aiFallback,
      usedWwwRetry: home.usedWwwRetry,
      pdfSkipped: home.pdfSkipped,
      robotsBlocked: home.robotsBlocked,
      passiveDns,
    });
  }

  // S4：证据归属只认同一主机、它的 www. 以及已核实（LIVE）的 web_origins 主机；
  // 第二档救回场景下额外放行同注册域已验证的第 1 页 origin（仍受 isAdmissibleSameSiteRedirect 约束）。
  const verifiedOrigins = collectVerifiedWebOrigins(activeWebOrigins);
  if (tier2RescuedPages) {
    const t2Origin = URL.parse(tier2RescuedPages.homepage.finalUrl)?.origin;
    if (
      t2Origin &&
      !verifiedOrigins.includes(t2Origin) &&
      isAdmissibleSameSiteRedirect(`https://${input.domain.replace(/^www\./iu, '')}/`, t2Origin)
    ) {
      verifiedOrigins.push(t2Origin);
    }
  }
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const isEvidencePage = (url: string): boolean =>
    isCompanyWebsitePageUrl(url, input.domain, verifiedOriginsOpt);

  let statutoryDirectors = isEvidencePage(home.finalUrl)
    ? extractStatutoryDirectorsFromHtml(home.html, home.finalUrl)
    : [];
  const homeCacheUrls = [
    home.finalUrl,
    ...(activeWebOrigin?.entryUrl && activeWebOrigin.entryUrl !== home.finalUrl
      ? [activeWebOrigin.entryUrl]
      : []),
  ];
  await warmUrlContentCachePage(
    input.urlContentCache,
    input.workspaceId,
    homeCacheUrls,
    home.html,
    initialUrl,
  );
  const homeText = extractVisibleBodyText(home.html);
  const useEvidence = evidenceBlocksEnabled();
  const pageEvidence = { blocks: [] as PageEvidenceBlock[], omitted: { product: 0, distribution: 0, legal: 0, contact: 0 }, body: '' };
  const collectEvidence = (page: PageFetchOutcome, homepage = false) => {
    if (!useEvidence || !isEvidencePage(page.finalUrl)) return;
    const next = evidenceFromAdmittedHtml(page.html, page.finalUrl, page.fetchedAt ?? new Date().toISOString());
    pageEvidence.blocks.push(...next.blocks);
    for (const kind of Object.keys(pageEvidence.omitted) as (keyof PageEvidence['omitted'])[]) {
      pageEvidence.omitted[kind] += next.omitted[kind];
    }
    if (homepage) pageEvidence.body = next.body;
  };
  collectEvidence(home, true);

  const identityPages = isEvidencePage(home.finalUrl) ? [websiteLegalText(home.html)] : [];
  const impressumCandidates: Array<{ url: string; html: string }> = [];
  if (isEvidencePage(home.finalUrl)) {
    impressumCandidates.push({ url: home.finalUrl, html: home.html });
  }
  const buyerPages: import('./buyer-qualification').BuyerWebsitePage[] = [];
  const keepBuyerPage = (page: PageFetchOutcome, legalText: string, isHome = false) => {
    if (
      (page.method !== 'raw_http' && page.method !== 'crawl4ai') ||
      !page.fetchedAt ||
      !companyWebsiteSource(page.finalUrl, input.domain, verifiedOriginsOpt)
    ) {
      return;
    }
    buyerPages.push({
      url: page.finalUrl, fetchedAt: page.fetchedAt, text: extractSalesPageText(page.html),
      title: extractTitle(page.html) ?? undefined,
      legalText: boundBuyerLegalText(legalText),
      ...(isHome ? { links: readSalesPageLinks(page.html, page.finalUrl, true) } : {}),
    });
  };
  if (identityPages[0]) keepBuyerPage(home, identityPages[0], true);
  const homeChannels = extractHtmlChannelsAndLinks(
    home.html,
    home.finalUrl,
    input.domain,
    input.country,
    verifiedOriginsOpt,
  );
  const homeJsonLd = { ...extractJsonLdFacts(home.html, input.country), socialLinks: homeChannels.jsonLdSocialLinks };
  const pagesFetched = [home.finalUrl];

  let combinedText = homeText;
  let mergedJsonLd = homeJsonLd;
  let roleEmails = [...homeChannels.roleEmails];
  let otherEmails = [...homeChannels.otherEmails];
  let phones = [...homeChannels.phones];
  const phoneContexts = mergePhoneContexts({}, homeChannels.phoneContexts);
  const phoneLabels: Record<string, string> = { ...(homeChannels.phoneLabels ?? {}) };
  let faxes = [...(homeChannels.faxes ?? [])];
  let socialLinks = [...homeChannels.socialLinks];
  let examinedProfiles = homeChannels.profileCoverage?.examined ?? 0;
  let profileLimitReached = homeChannels.profileCoverage?.limitReached ?? false;
  let whatsappNumbers = [...(homeChannels.whatsappNumbers ?? [])];
  const whatsappContexts: Record<string, CompanyChannelMessagingSourceContext> = {};
  const imHandleContexts: Record<string, CompanyChannelMessagingSourceContext> = {};
  const mergeMessagingContexts = (
    target: Record<string, CompanyChannelMessagingSourceContext>,
    incoming?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>,
  ) => {
    for (const [k, ctx] of Object.entries(incoming ?? {})) {
      const prev = target[k];
      if (!prev || (!isVerifiedCorporateMessagingContext(prev) && isVerifiedCorporateMessagingContext(ctx))) {
        target[k] = ctx;
      }
    }
  };
  mergeMessagingContexts(whatsappContexts, homeChannels.whatsappContexts);
  mergeMessagingContexts(imHandleContexts, homeChannels.imHandleContexts);
  const imHandlesMap = new Map<
    string,
    { channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao'; value: string }
  >();
  const mergeImHandles = (
    items?: ReadonlyArray<{
      readonly channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
      readonly value: string;
    }>,
  ) => {
    for (const item of items ?? []) {
      const key = `${item.channel}:${item.value.toLowerCase()}`;
      if (imHandlesMap.has(key)) continue;
      if (imHandlesMap.size >= 16) profileLimitReached = true;
      else imHandlesMap.set(key, { channel: item.channel, value: item.value });
    }
  };
  mergeImHandles(homeChannels.imHandles);
  const tenantOnlyPublishedNumbers: PublishedNumberWriteInput[] = [];
  const publishedIndexByKey = new Map<string, number>();
  const mergePublishedNumbers = (items?: readonly PublishedNumberWriteInput[]) => {
    for (const item of items ?? []) {
      const key =
        item.channel === 'phone'
          ? `phone:${canonicalizeNumberValueForKey('phone', item.value)}|${item.phoneExt ?? ''}`
          : `${item.channel}:${canonicalizeNumberValueForKey(item.channel, item.value)}`;
      const existingIdx = publishedIndexByKey.get(key);
      if (existingIdx === undefined) {
        if (tenantOnlyPublishedNumbers.length >= 64) continue;
        publishedIndexByKey.set(key, tenantOnlyPublishedNumbers.length);
        tenantOnlyPublishedNumbers.push(item);
        continue;
      }
      const prev = tenantOnlyPublishedNumbers[existingIdx]!;
      if (item.attributionScope === 'COMPANY_HOTLINE' && prev.attributionScope !== 'COMPANY_HOTLINE') {
        tenantOnlyPublishedNumbers[existingIdx] = item;
      } else if (item.confidence > prev.confidence && item.attributionScope === prev.attributionScope) {
        tenantOnlyPublishedNumbers[existingIdx] = { ...prev, ...item };
      }
    }
  };
  mergePublishedNumbers(homeChannels.tenantOnlyPublishedNumbers);
  let supplierPortalUrl: string | null = homeChannels.supplierPortalUrl ?? null;
  let hasInquiryForm = homeChannels.hasInquiryForm;
  let contactFormUrl = homeChannels.hasInquiryForm ? home.finalUrl : null;
  let usedCrawl4aiFallback = home.usedCrawl4aiFallback;
  let usedWwwRetry = home.usedWwwRetry;
  let pdfSkipped = home.pdfSkipped;

  // A deadline on an optional page must preserve the verified homepage for the fit step.
  const optionalPage = async (url: string, tag: string, render: boolean) => {
    if (
      input.signal?.aborted ||
      activeWebOrigin?.robotsSummary?.subpagesAllowed === false ||
      domainHealth.isDomainBlocked(url) ||
      domainHealth.isDomainBlocked(input.domain)
    ) {
      return null;
    }
    try {
      const remaining = 54_000 - (performance.now() - startedAt);
      if (remaining < 100) return null;
      const page = await withFetchDeadline(input.signal, Math.min(6_000, remaining), (signal) =>
        fetchSinglePageHtml({ ...scopedInput, signal }, url, tag, render));
      recordPageOutcome(page.finalUrl || url, page, 'subpage');
      return page;
    } catch (error) {
      if (isCrawlRateLimitDeferredError(error)) {
        domainHealth.recordRateLimit(url, error.nextRetryAtMs, error.httpStatus, error.attempt);
        const currentVerified = collectVerifiedWebOrigins(activeWebOrigins);
        if (
          isCompanyWebsitePageUrl(url, input.domain, currentVerified.length ? currentVerified : undefined) &&
          normalizeDomain(url) !== normalizeDomain(input.domain)
        ) {
          domainHealth.recordRateLimit(input.domain, error.nextRetryAtMs, error.httpStatus, error.attempt);
        }
        return null;
      }
      if (error instanceof WebsiteDeadline || (input.signal?.aborted && !shouldRethrowBrokerError(error))) return null;
      throw error;
    }
  };

  // 主控裁定：正常联系/法务页与第二档救回联系/法务页统一走同一个抽取与渠道合并入口（自动覆盖 #1360 统一抽取器与后续字段演进，严禁复制分支）
  const mergeExtractedPageChannels = (
    page: PageFetchOutcome,
    parsed: ReturnType<typeof extractHtmlChannelsAndLinks>,
    options: { readonly updateInquiryForm: boolean },
  ) => {
    roleEmails = mergeUnique(roleEmails, parsed.roleEmails, 15);
    otherEmails = mergeUnique(otherEmails, parsed.otherEmails, 15);
    phones = mergeUnique(phones, parsed.phones, 15);
    mergePhoneContexts(phoneContexts, parsed.phoneContexts);
    for (const [ph, lbl] of Object.entries(parsed.phoneLabels ?? {})) {
      if (!phoneLabels[ph] && lbl) phoneLabels[ph] = lbl;
    }
    faxes = mergeUnique(faxes, parsed.faxes ?? [], 5);
    const combinedProfiles = mergeUnique(socialLinks, parsed.socialLinks, 21);
    examinedProfiles += parsed.profileCoverage?.examined ?? 0;
    profileLimitReached ||= combinedProfiles.length > 20 || !!parsed.profileCoverage?.limitReached;
    socialLinks = combinedProfiles.slice(0, 20);
    const combinedWhatsapp = mergeUnique(whatsappNumbers, parsed.whatsappNumbers ?? [], 9);
    profileLimitReached ||= combinedWhatsapp.length > 8;
    whatsappNumbers = combinedWhatsapp.slice(0, 8);
    mergeMessagingContexts(whatsappContexts, parsed.whatsappContexts);
    mergeImHandles(parsed.imHandles);
    mergeMessagingContexts(imHandleContexts, parsed.imHandleContexts);
    mergePublishedNumbers(parsed.tenantOnlyPublishedNumbers);
    if (!supplierPortalUrl && parsed.supplierPortalUrl) {
      supplierPortalUrl = parsed.supplierPortalUrl;
    }
    if (options.updateInquiryForm && parsed.hasInquiryForm && !hasInquiryForm) {
      hasInquiryForm = true;
      contactFormUrl = page.finalUrl;
    }
  };

  let contactPageRead: StreamingCompanyExtraction['contactPageRead'];
  const ingestContactPage = async (contact: PageFetchOutcome) => {
    if (contact.fetchedAt && Number.isFinite(Date.parse(contact.fetchedAt))) {
      contactPageRead = {
        url: contact.finalUrl,
        fetchedAt: contact.fetchedAt,
        complete: contact.method === 'raw_http' && contact.httpStatus === 200 &&
          !contact.failureReason && !contact.blockSignal && !contact.robotsBlocked &&
          assessStaticPage(contact.html, contact.finalUrl).decision === 'static' &&
          contact.finalUrl === homeChannels.contactPageUrl && /<\/html\s*>\s*$/iu.test(contact.html),
      };
    }
    pagesFetched.push(contact.finalUrl);
    await warmUrlContentCachePage(
      input.urlContentCache,
      input.workspaceId,
      [contact.finalUrl],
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
    if (isStatutoryDisclosurePageUrl(contact.finalUrl)) {
      impressumCandidates.unshift({ url: contact.finalUrl, html: contact.html });
    } else {
      impressumCandidates.push({ url: contact.finalUrl, html: contact.html });
    }
    keepBuyerPage(contact, legalText);
    collectEvidence(contact);
    if (contactText) {
      combinedText = `${combinedText}\n\n[CONTACT_PAGE]\n${contactText}`.slice(0, MAX_COMBINED_TEXT_CHARS);
    }
    const contactParsed = extractHtmlChannelsAndLinks(
      contact.html,
      contact.finalUrl,
      input.domain,
      input.country,
      verifiedOriginsOpt,
    );
    const contactJsonLd = { ...extractJsonLdFacts(contact.html, input.country), socialLinks: contactParsed.jsonLdSocialLinks };
    mergedJsonLd = mergeJsonLdFacts(mergedJsonLd, contactJsonLd);
    mergeExtractedPageChannels(contact, contactParsed, { updateInquiryForm: true });
  };

  if (tier2RescuedPages) {
    // 第二档硬帽最多 2 页（首页 + 首页内发现的 1 个联系/法务页）：只消费已取回的第 2 页，绝不发第 3 页或额外子页/渲染请求。
    if (tier2RescuedPages.contactLegal && activeWebOrigin) {
      const contact = buildPrefetchedHomepageOutcome(tier2RescuedPages.contactLegal, activeWebOrigin);
      if (contact.html && isEvidencePage(contact.finalUrl)) {
        await ingestContactPage(contact);
      }
    }
  } else if (homeChannels.contactPageUrl) {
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
    if (contact?.html && isEvidencePage(contact.finalUrl) &&
      (!contactIsDisclosure || isStatutoryDisclosurePageUrl(contact.finalUrl))) {
      await ingestContactPage(contact);
    }
  }

  const statutoryUrl = homeChannels.statutoryDisclosureUrl ?? homeChannels.impressumUrl ?? null;
  const norm = (u: string | null | undefined) => (u ? u.replace(/\/+$/u, '').toLowerCase() : '');
  const alreadyFetched = new Set(
    [home.finalUrl, initialUrl, homeChannels.contactPageUrl].map(norm).filter(Boolean),
  );
  if (!tier2RescuedPages && statutoryUrl && !alreadyFetched.has(norm(statutoryUrl)) &&
    isEvidencePage(statutoryUrl)) {
    const statutory = await optionalPage(statutoryUrl, 'statutory', false);
    usedWwwRetry = usedWwwRetry || Boolean(statutory?.usedWwwRetry);
    pdfSkipped = pdfSkipped || Boolean(statutory?.pdfSkipped);
    if (statutory?.html && isEvidencePage(statutory.finalUrl) &&
      isStatutoryDisclosurePageUrl(statutory.finalUrl)) {
      pagesFetched.push(statutory.finalUrl);
      const legalText = websiteLegalText(statutory.html);
      identityPages.push(legalText);
      impressumCandidates.unshift({ url: statutory.finalUrl, html: statutory.html });
      keepBuyerPage(statutory, legalText);
      collectEvidence(statutory);
      statutoryDirectors = mergeUniqueDirectors(
        statutoryDirectors,
        extractStatutoryDirectorsFromHtml(statutory.html, statutory.finalUrl),
      );
      const statutoryParsed = extractHtmlChannelsAndLinks(
        statutory.html,
        statutory.finalUrl,
        input.domain,
        input.country,
        verifiedOriginsOpt,
      );
      const statutoryJsonLd = { ...extractJsonLdFacts(statutory.html, input.country), socialLinks: statutoryParsed.jsonLdSocialLinks };
      mergedJsonLd = mergeJsonLdFacts(mergedJsonLd, statutoryJsonLd);
      mergeExtractedPageChannels(statutory, statutoryParsed, { updateInquiryForm: false });
    }
  }

  let identity = readWebsiteIdentity(identityPages.join('\n'));
  if (!tier2RescuedPages && !identity.registrationNumbers.length && isEvidencePage(home.finalUrl)) {
    const links = [...home.html.matchAll(/<a\b[^>]*?\shref=["']([^"']+)["']/giu)].slice(0, 1000);
    const sameSiteTerms = links.map((m) => URL.parse(m[1]!, home.finalUrl)).find((u) =>
      u && isEvidencePage(u.href) && /\/(?:terms(?:-and-conditions|-of-service)?|legal)(?:\.html?)?\/?$/iu.test(u.pathname));
    // Only an explicit homepage link from a UK site to the identically named .com brand qualifies.
    const brandHost = input.domain.replace(/^www\./iu, '').replace(/\.co\.uk$/iu, '.com');
    const brand = brandHost !== input.domain && links.map((m) => URL.parse(m[1]!, home.finalUrl)).find((u) =>
      u && u.protocol === 'https:' && isCompanyWebsitePageUrl(u.href, brandHost) && u.pathname === '/' && !u.search);
    for (const link of [sameSiteTerms, brand]) {
      if (!link) continue;
      const page = await optionalPage(link.href, 'identity:' + link.hostname, false);
      if (!page?.html || !isCompanyWebsitePageUrl(page.finalUrl, link.hostname)) continue;
      const legalText = websiteLegalText(page.html);
      if (link === sameSiteTerms) {
        keepBuyerPage(page, legalText);
        collectEvidence(page);
      }
      const extra = readWebsiteIdentity(legalText);
      if (!extra.registrationNumbers.length) continue;
      identity = { ...identity, registrationNumbers: extra.registrationNumbers,
        registeredCountries: [...new Set([...identity.registeredCountries, ...extra.registeredCountries])],
        ...(link === brand ? { linkedBrandDomain: brandHost } : {}) };
      break;
    }
  }

  // M5：若 L1 在本公司子页观测到 401/403/429 或 WAF/挑战页，立即把 HTTP_BLOCKED（3 天，仅本空间）写回 web_origins，
  // 供不同 Activity / 进程内的 L2 零请求短路跳过。
  await persistObservedOwnSiteBlock();
  const impressum = extractSafeImpressumFacts(impressumCandidates);
  domainHealth.addYield(input.domain, {
    companies: 1,
    contacts: statutoryDirectors.length,
  });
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
    ...(useEvidence ? { pageEvidence } : {}),
    websiteIdentity: identity,
    ...(impressum ? { impressum } : {}),
    ...(buyerPages.length ? { buyerPages } : {}),
    ...(!home.secondaryPage && home.method === 'raw_http' && home.fetchedAt && companyWebsiteSource(home.finalUrl, input.domain, verifiedOriginsOpt)
      ? {
        salesPage: captureOfferContext({ url: home.finalUrl, fetchedAt: home.fetchedAt, text: extractSalesPageText(home.html) }, home.html),
        salesLinks: readSalesPageLinks(home.html, home.finalUrl),
      } : {}),
    ...(home.method === 'raw_http' && home.fetchedAt && companyWebsiteSource(home.finalUrl, input.domain, verifiedOriginsOpt)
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
    jsonLd: { ...mergedJsonLd, socialLinks: mergedJsonLd.socialLinks.slice(0, 10) },
    channels: {
      roleEmails,
      otherEmails,
      phones,
      ...(Object.keys(phoneContexts).length > 0 ? { phoneContexts } : {}),
      ...(Object.keys(phoneLabels).length > 0 ? { phoneLabels } : {}),
      ...(faxes.length > 0 ? { faxes } : {}),
      socialLinks,
      profileCoverage: { examined: examinedProfiles, limitReached: profileLimitReached || mergedJsonLd.socialLinks.length > 10 },
      ...(whatsappNumbers.length > 0 ? { whatsappNumbers } : {}),
      ...(Object.keys(whatsappContexts).length > 0 ? { whatsappContexts } : {}),
      ...(imHandlesMap.size > 0 ? { imHandles: [...imHandlesMap.values()] } : {}),
      ...(Object.keys(imHandleContexts).length > 0 ? { imHandleContexts } : {}),
      ...(supplierPortalUrl ? { supplierPortalUrl } : {}),
      hasInquiryForm,
      contactFormUrl,
      contactPageUrl: homeChannels.contactPageUrl,
      impressumUrl: homeChannels.impressumUrl,
      statutoryDisclosureUrl: statutoryUrl,
      careersPageUrl: homeChannels.careersPageUrl,
    },
    pagesFetched,
    ...(contactPageRead ? { contactPageRead } : {}),
    failureReason: null,
    statutoryDirectors,
    passiveDns,
    ...(activeWebOrigin ? { webOrigin: activeWebOrigin } : {}),
    ...(activeWebOrigins ? { webOrigins: activeWebOrigins } : {}),
    ...(home.html && home.finalUrl.startsWith('https://')
      ? {
          prefetchedHomepage: {
            finalUrl: home.finalUrl,
            status: 200,
            html: home.html,
            fetchedAt: home.fetchedAt ?? new Date().toISOString(),
            headers: {},
          },
        }
      : {}),
    ...(tenantOnlyPublishedNumbers.length > 0 ? { tenantOnlyPublishedNumbers } : {}),
  };
  } finally {
    logSourceDomainHealth('public_web', domainHealth.summarize(), 'l1_streaming');
  }
}
