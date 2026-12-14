import type { Prisma } from '@prisma/client';
import { classifyAntiBotResponse } from '../../adapters/anti-bot-classifier';
import {
  detectMajorWafVendor,
  emitCrawlTier2AuditLog,
  evaluateTier2PolicyExclusions,
  evaluateTier2StaticAdmission,
  executeTier2BrowserIdentityFallback,
  type CrawlTier2AuditRecord,
  type Tier2CompanyContext,
} from '../../adapters/crawl-tier2-fallback';
import {
  getEgressBlockedDnsErrorKind,
  type DnsErrorKind,
} from '../../adapters/egress-blocked-error';
import {
  EgressBlockedError,
  ExternalHttpActionDeniedError,
  isExternalHttpPhysicalWireDeniedError,
  requestPublicHttp,
  type DispatchPhysicalWire,
  type PublicHttpRedirectContext,
  type PublicHttpResponse,
} from '../../adapters/guarded-http';
import type { PublicHttpScope } from '../../adapters/public-http-pool';
import {
  cachedRobotsRule,
  cachedSitemaps,
  evaluateRobotsAccess,
  reserveRobotsCrawlDelay,
  type RobotsAccessDecision,
  type RobotsDependencies,
} from '../../adapters/robots';
import {
  isAdmissibleSameSiteRedirect,
  isLocalOrNonPublicHostName,
  registrableSiteDomain,
  rewriteSameSiteHttpRedirectToHttps,
  SAME_SITE_REDIRECT_MAX_HOPS,
} from '../../adapters/same-site-redirect';
import { assessStaticPage } from '../../adapters/static-page-evidence';
import { resolvePublicHttpUrl, type PublicUrlResolver } from '../../adapters/url-guard';
import { ExecutionControlError } from '../../execution-budget/execution-control-error';
import {
  computeCrawlRateLimitBackoff,
  CrawlRateLimitDeferredError,
  isCrawlRateLimitDeferredError,
  type CrawlRateLimitDecision,
  type CrawlRateLimitFence,
} from '../../execution-limits/crawl-rate-limit-fence';
import {
  isCrawlBrowserIdentityFallbackEnabled,
  type CrawlTier2Store,
  type MajorWafVendor,
} from '../../execution-limits/crawl-tier2-store';
import {
  RateLimitAcquireTimeoutError,
  RateLimitStoreUnavailableError,
} from '../../execution-limits/redis-rate-limit-store';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import { HTTP_GET_UA } from '../../tools/source-tool-execution';
import {
  isTerminalExternalActionPolicyDenied,
  type ToolContext,
} from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import { canonicalDomain } from '../canonical-domain';
import { WebsiteDeadline } from '../streaming/fetch-deadline';
import { extractTitle, extractVisibleBodyText } from '../streaming/raw-html-parser';
import {
  WebOriginSingleflight,
  type WebOriginSharedCache,
} from './web-origin-cache';
import {
  computeWebOriginExpiresAt,
  derivePersistedEntryUrl,
  extractActiveSubpageBlockHistory,
  isValidCanonicalOrigin,
  isWebOriginDueForBlockedRetry,
  isWebOriginEntryFresh,
  isWebOriginEntryShareable,
  mergeCompanyWebOrigins,
  sanitizeHopUrlForStorage,
  sanitizeSeedUrlForStorage,
  sanitizeWebOriginEntry,
  sanitizeWebOriginsNamespace,
  stripWorkspaceLocalWebOriginFields,
} from './web-origin-contract';
import {
  loadCompanyWebOriginsFromDb,
  saveCompanyWebOriginsToDb,
} from './web-origin-store';
import {
  CURRENT_ORIGIN_RESOLVER_VERSION,
  MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS,
  MAX_WEB_ORIGIN_SITEMAPS,
  WEB_ORIGINS_SCHEMA_VERSION,
  type CompanyWebOriginsAttribute,
  type EnsureCompanyWebOriginResult,
  type PassiveReResolveTrigger,
  type PrefetchedHomepageResult,
  type Tier2RescuedPagesResult,
  type WebOriginEntry,
  type WebOriginRedirectHop,
  type WebOriginResolutionStatus,
  type WebOriginRobotsSummary,
  type WebOriginSiteKind,
} from './web-origin-types';

const DEFAULT_RESOLVE_TIMEOUT_MS = 12_000;
const HOMEPAGE_GET_MAX_BYTES = 3_000_000;

const TLS_ERROR_RE =
  /ERR_TLS_|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_REVOKED|CERT_UNTRUSTED|CERT_COMMON_NAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|HOSTNAME_MISMATCH|TLSV1_|ERR_SSL_/iu;

const APEX_SOCKET_RETRYABLE_RE =
  /ECONNRESET|ECONNREFUSED|EPROTO|UND_ERR_SOCKET/iu;

/**
 * 停放商基础设施特征（S2）：
 * 仅匹配脚本、iframe、meta-refresh、表单或链接中的明确停放/售卖端点，不扫描普通正文 prose。
 */
const PARKED_VENDOR_INFRA_RE =
  /(?:<(?:script|iframe|link)\b[^>]+(?:src|href)\s*=\s*["'][^"']*(?:sedoparking\.com|parkingcrew\.net|bodis\.com|afternic\.com|hugedomains\.com|dan\.com\/buy-domain|parklogic\.com|above\.com\/parking|voodoo\.com\/parking|google\.ads\.domains\.caf)|<meta\b[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]+(?:sedo\.com|sedoparking\.com|afternic\.com|hugedomains\.com|dan\.com|parkingcrew\.net|bodis\.com)|<(?:a|form)\b[^>]+(?:href|action)\s*=\s*["']https?:\/\/(?:www\.)?(?:sedo\.com\/(?:search\/details|checkdomainoffer)|sedoparking\.com|afternic\.com\/domain|hugedomains\.com\/domain_profile|dan\.com\/buy-domain|godaddy\.com\/(?:domainsearch|forsale)|sav\.com\/domains|undeveloped\.com\/buy-domain|domainmarket\.com\/buynow)|\b(?:sedoparking|parkingcrew|bodis_caf|google\.ads\.domains\.caf|data-parking-provider)\b)/iu;

/** 仅匹配 `<title>` 中的明确域名停放/待售标题。 */
const PARKED_TITLE_RE =
  /\b(?:domain\s+(?:is\s+|may\s+be\s+)?for\s+sale|buy\s+this\s+domain|this\s+domain\s+(?:is\s+|may\s+be\s+)?parked|sedo\s+domain\s+parking|domain\s+parking|parked\s+(?:domain|free)|hugedomains\.com|afternic\s+for\s+sale|dan\.com\s*[-–—|]\s*domain|website\s+expired|account\s+suspended)\b/iu;

/** 正文停放/售卖短语（仅在极薄壳页 <=800 字符且命中 >=2 个独立短语时才判停放）。 */
const PARKED_BODY_PHRASE_PATTERNS: readonly RegExp[] = [
  /\bdomain(?:\s+name)?\s+(?:is|may\s+be)\s+for\s+sale\b/iu,
  /\bbuy\s+this\s+domain\b/iu,
  /\bthis\s+domain\s+(?:is|may\s+be)\s+parked\b/iu,
  /\bparked\s+free\b/iu,
  /\bsedo\s+domain\s+parking\b/iu,
  /\bcourtesy\s+of\s+sedo\b/iu,
  /\binquire\s+about\s+(?:buying\s+)?this\s+domain\b/iu,
  /\bmake\s+an\s+offer\s+on\s+this\s+domain\b/iu,
  /\bget\s+this\s+domain\b/iu,
  /\bhugedomains\.com\b/iu,
  /\bafternic\.com\b/iu,
];

const PARKED_VENDOR_MAX_VISIBLE_CHARS = 1_200;
const PARKED_TITLE_MAX_VISIBLE_CHARS = 1_500;
const PARKED_MULTI_SIGNAL_MAX_VISIBLE_CHARS = 800;

/**
 * 调用方本地策略/预算错误（M7/S8）：
 * Crawl-delay 预算不足或本空间截止时间超时属于调用方上下文，必须原样抛出，绝不落为站点状态或共享缓存。
 */
export class WebOriginCallerPolicyError extends Error {
  constructor(
    readonly reason: 'crawl_delay_budget_exceeded' | 'caller_deadline_exceeded',
    message?: string,
    options?: { cause?: unknown },
    readonly robotsOrigin?: string,
  ) {
    super(message ?? `web_origin_caller_policy:${reason}`, options);
    this.name = 'WebOriginCallerPolicyError';
  }
}

/**
 * 解析器出网必填的 ToolBroker 治理依赖（M8）：
 * 不允许有不传限速、物理请求回执、预算前哨与 source_policy 准入就能出网的调用方式。
 */
export interface WebOriginBrokerEgressDependencies {
  /** ToolBroker 共享限速器 / Crawl-delay 预约回调（必填）。 */
  readonly reserveRobotsDelay: NonNullable<RobotsDependencies['reserveDelay']>;
  /** ToolBroker 物理请求账本与线级围栏分发器（必填）。 */
  readonly dispatchPhysicalWire: DispatchPhysicalWire;
  /** ToolBroker 预算 / 每次物理出网前哨（必填）。 */
  readonly beforePhysicalWire: () => Promise<void>;
  /** ToolBroker source_policy / 域准入钩子，在入口与每一跳出网前调用（必填）。 */
  readonly admitUrl: (url: string) => Promise<void>;
}

export interface WebOriginResolverDependencies extends WebOriginBrokerEgressDependencies {
  readonly requestHttp?: typeof requestPublicHttp;
  readonly resolveUrl?: PublicUrlResolver;
  readonly evaluateRobots?: typeof evaluateRobotsAccess;
  readonly crawlRateLimitFence?: CrawlRateLimitFence;
  readonly tier2Store?: CrawlTier2Store;
  readonly workspaceId?: string;
  readonly runId?: string;
  readonly onTier2Audit?: (record: CrawlTier2AuditRecord) => void;
  readonly tier2Sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly bypassRobotsCache?: boolean;
  readonly scope?: PublicHttpScope;
  readonly signal?: AbortSignal;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * 已由 ToolBroker 注入完整治理能力的 `ToolContext` 子类型（M8）：
 * 供 `raw-http-extractor` 及后续 PR-2 抓取器直接把 ToolContext 接到解析器依赖。
 */
export type WebOriginToolContext = ToolContext & {
  readonly reserveRobotsDelay: NonNullable<ToolContext['reserveRobotsDelay']>;
  readonly beforePhysicalWire: NonNullable<ToolContext['beforePhysicalWire']>;
  readonly dispatchPhysicalWire: NonNullable<ToolContext['dispatchPhysicalWire']>;
} & (
  | { readonly admitContactRedirect: NonNullable<ToolContext['admitContactRedirect']> }
  | { readonly admitPageNavigation: NonNullable<ToolContext['admitPageNavigation']> }
);

/** 将 ToolBroker 注入的 `ToolContext` 转换为解析器所需的必填出网依赖（M8）。 */
export function createWebOriginDependenciesFromToolContext(
  ctx: WebOriginToolContext,
  options: {
    readonly wireId?: string;
    readonly admitUrl?: (url: string) => Promise<void>;
    readonly requestHttp?: typeof requestPublicHttp;
    readonly resolveUrl?: PublicUrlResolver;
    readonly evaluateRobots?: typeof evaluateRobotsAccess;
    readonly timeoutMs?: number;
    readonly now?: () => number;
  } = {},
): WebOriginResolverDependencies {
  const admitUrl = options.admitUrl ?? ctx.admitContactRedirect ?? ctx.admitPageNavigation;
  if (typeof admitUrl !== 'function') {
    throw new Error('WEB_ORIGIN_BROKER_DEPENDENCIES_REQUIRED:admitUrl');
  }
  const wireId = options.wireId ?? 'web_origin.resolve';
  const dispatchPhysicalWire: DispatchPhysicalWire = <T>(
    execute: (signal?: AbortSignal) => Promise<T>,
  ) => ctx.dispatchPhysicalWire(wireId, () => execute(ctx.signal));

  return {
    reserveRobotsDelay: ctx.reserveRobotsDelay,
    beforePhysicalWire: ctx.beforePhysicalWire,
    dispatchPhysicalWire,
    admitUrl,
    ...(ctx.crawlRateLimitFence ? { crawlRateLimitFence: ctx.crawlRateLimitFence } : {}),
    ...(ctx.crawlTier2Store ? { tier2Store: ctx.crawlTier2Store } : {}),
    ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    ...(ctx.runId ? { runId: ctx.runId } : {}),
    ...(ctx.publicHttpScope ? { scope: ctx.publicHttpScope } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.authorizeExternalAction
      ? { authorizeExternalAction: ctx.authorizeExternalAction }
      : {}),
    ...(options.requestHttp ? { requestHttp: options.requestHttp } : {}),
    ...(options.resolveUrl ? { resolveUrl: options.resolveUrl } : {}),
    ...(options.evaluateRobots ? { evaluateRobots: options.evaluateRobots } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
}

export interface ResolveWebOriginFromSeedInput {
  readonly domain: string;
  readonly seedUrl?: string | null;
  readonly kind?: WebOriginSiteKind;
  readonly regionTag?: string;
  /** 为 true 时在 LIVE 场景直接把同一次首页 GET 的正文一并返回，实现零额外探测请求。 */
  readonly prefetchHomepageHtml?: boolean;
  readonly previousEntry?: WebOriginEntry;
  /** 强制刷新或隔时复测时跳过进程内 1h robots 缓存重新拉取 `/robots.txt`。 */
  readonly bypassRobotsCache?: boolean;
  /** 仅当上层 L1 官网提取显式允许且环境开关开启时，在静态 403 命中三条件后触发第二档兜底。 */
  readonly enableTier2Fallback?: boolean;
  /** 标记此前已确认 LIVE 的站点复访（用于停手线 1 复访新变拦截统计）。 */
  readonly previouslyLive?: boolean;
  /** 主控裁定：已为 HTTP_BLOCKED、待隔时重试或定向补抓候选站时，不计入停手线 1 基线与滑动窗口（不进分子也不进分母）。 */
  readonly excludeFromTier2EgressHealth?: boolean;
  /** 可选公司元数据（用于第二档中国同行与排除名单门禁）。 */
  readonly tier2Context?: Tier2CompanyContext;
  /** 必填：必须传入 ToolBroker 体系的出网治理依赖（M8）。 */
  readonly dependencies: WebOriginResolverDependencies;
}

export interface ResolveWebOriginFromSeedResult {
  readonly entry: WebOriginEntry;
  readonly prefetchedHomepage?: PrefetchedHomepageResult;
  readonly tier2RescuedPages?: Tier2RescuedPagesResult;
}

export interface WorkspacePrismaPort {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T>;
}

export interface EnsureCompanyWebOriginInput {
  readonly domain: string;
  readonly seedUrl?: string | null;
  readonly workspaceId?: string;
  readonly companyId?: string;
  readonly existingWebOrigins?: CompanyWebOriginsAttribute | null;
  readonly prisma?: WorkspacePrismaPort;
  readonly sharedCache?: WebOriginSharedCache | null;
  readonly singleflight?: WebOriginSingleflight | null;
  /** 手工导入或租户专属种子设为 true，跳过跨空间共享缓存读写。 */
  readonly skipSharedCache?: boolean;
  readonly isImportedBuyer?: boolean;
  readonly forceRefresh?: boolean;
  readonly prefetchHomepageHtml?: boolean;
  readonly enableTier2Fallback?: boolean;
  /** 主控裁定：已知此前拦截/隔时重试/补抓金丝雀站点，排除出停手线 1 基线与滑动窗口。 */
  readonly excludeFromTier2EgressHealth?: boolean;
  readonly tier2Context?: Tier2CompanyContext;
  /** 必填：必须传入 ToolBroker 体系的出网治理依赖（M8）。 */
  readonly dependencies: WebOriginResolverDependencies;
}

export interface ReResolveOnFailureInput extends EnsureCompanyWebOriginInput {
  readonly trigger: PassiveReResolveTrigger;
  /** 单次运行防死循环集合：同一可注册域在一次运行内最多触发 1 次被动重解析。 */
  readonly reResolvedDomains?: Set<string>;
}

class OriginResolutionStopError extends Error {
  constructor(
    readonly status: WebOriginResolutionStatus,
    readonly detail?: string,
    readonly crossSiteTargetDomain?: string,
    readonly robotsSummary?: WebOriginRobotsSummary,
  ) {
    super(`origin_resolution_stop:${status}`);
    this.name = 'OriginResolutionStopError';
  }
}

/** 包装 `admitUrl` 抛出的任意调用方策略异常，确保在底层 catch 中原样解包抛出（M7/S8）。 */
class AdmitUrlPassthroughError extends Error {
  constructor(readonly original: unknown) {
    super('admit_url_passthrough');
    this.name = 'AdmitUrlPassthroughError';
  }
}

function assertBrokerEgressDependencies(deps: WebOriginResolverDependencies): void {
  if (
    !deps ||
    typeof deps.reserveRobotsDelay !== 'function' ||
    typeof deps.dispatchPhysicalWire !== 'function' ||
    typeof deps.beforePhysicalWire !== 'function' ||
    typeof deps.admitUrl !== 'function'
  ) {
    throw new Error('WEB_ORIGIN_BROKER_DEPENDENCIES_REQUIRED');
  }
}

function mergeResolverDependencies(
  defaults: WebOriginResolverDependencies | undefined,
  overrides: Partial<WebOriginResolverDependencies> | undefined,
): WebOriginResolverDependencies {
  const merged = { ...(defaults ?? {}) } as Record<string, unknown>;
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  const result = merged as unknown as WebOriginResolverDependencies;
  assertBrokerEgressDependencies(result);
  return result;
}

function stripUrlHash(raw: string | URL): string {
  const parsed = raw instanceof URL ? new URL(raw.href) : new URL(raw);
  parsed.hash = '';
  return parsed.href;
}

function normalizeDetailCode(raw: string | undefined, fallback?: string): string | undefined {
  const source = raw ?? fallback;
  if (!source) return undefined;
  const cleaned = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 120);
  if (!cleaned || !/^[a-z0-9]/u.test(cleaned)) return fallback;
  return cleaned;
}

function errorTextParts(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const err = error as {
    code?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
  };
  return [err.code, err.message, err.cause?.code, err.cause?.message]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');
}

function isTlsError(error: unknown): boolean {
  return TLS_ERROR_RE.test(errorTextParts(error));
}

function isTlsErrorCode(code: string | undefined): boolean {
  return typeof code === 'string' && TLS_ERROR_RE.test(code);
}

function isApexSocketRetryableError(error: unknown): boolean {
  return APEX_SOCKET_RETRYABLE_RE.test(errorTextParts(error));
}

function isWorkspaceActionDeniedError(error: unknown): boolean {
  return (
    error instanceof ExternalHttpActionDeniedError ||
    (error instanceof Error && error.name === 'ExternalHttpActionDeniedError')
  );
}

/** 属于调用方本地策略、预算、限速或截止时间的错误，必须原样抛出且绝不落成站点状态（M7/S8）。 */
function isCallerPolicyOrBudgetError(error: unknown): boolean {
  if (
    error instanceof ToolPolicyDenied ||
    isTerminalExternalActionPolicyDenied(error) ||
    error instanceof BudgetExceededError ||
    error instanceof BudgetOperationReplayError ||
    error instanceof WebOriginCallerPolicyError ||
    error instanceof RateLimitAcquireTimeoutError ||
    error instanceof RateLimitStoreUnavailableError ||
    isCrawlRateLimitDeferredError(error) ||
    error instanceof WebsiteDeadline ||
    error instanceof ExecutionControlError ||
    isExternalHttpPhysicalWireDeniedError(error)
  ) {
    return true;
  }
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; type?: unknown };
    if (rec.name === 'ExecutionControlError' || rec.type === 'ExecutionControlError') {
      return true;
    }
  }
  return false;
}

function isDefiniteDnsNonExistence(code: string | undefined, dnsErrorKind?: DnsErrorKind): boolean {
  if (dnsErrorKind === 'definite_nonexistent') return true;
  if (dnsErrorKind === 'temporary') return false;
  return code === 'no_address';
}

function extractTransportStatusDetail(error: unknown, isTls: boolean): string {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
    const code =
      typeof err.code === 'string' && err.code
        ? err.code
        : typeof err.cause?.code === 'string' && err.cause.code
          ? err.cause.code
          : undefined;
    if (code) {
      return (
        normalizeDetailCode(code, isTls ? 'tls_invalid' : 'network_error') ??
        (isTls ? 'tls_invalid' : 'network_error')
      );
    }
    if (typeof err.message === 'string' && err.message.includes('public_http_timeout')) {
      return 'timeout';
    }
  }
  return isTls ? 'tls_invalid' : 'network_error';
}

function buildWwwCandidateUrl(candidateUrl: string): string | null {
  const parsed = URL.parse(candidateUrl);
  if (!parsed || parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  if (!host || host.startsWith('www.')) return null;
  const reg = registrableSiteDomain(host);
  // 仅对裸注册域做单次 www. 技术回退，避免对业务子域（如 shop.example.com）盲拼 www.shop.example.com。
  if (!reg || host !== reg) return null;
  parsed.hostname = `www.${host}`;
  return parsed.href;
}

/**
 * 停放页识别（S2）：
 * 只认停放平台的明确基础设施特征（脚本/iframe/meta-refresh/售卖链接）、停放商标题，
 * 或极薄壳页同时命中 >=2 个独立域名售卖短语；绝不对正常小站正文中的单个词误判。
 */
export function isParkedHomepageHtml(html: string): boolean {
  if (!html) return false;
  const title = extractTitle(html);
  const visible = extractVisibleBodyText(html);
  const headHtml = html.slice(0, 64_000);

  if (visible.length <= PARKED_VENDOR_MAX_VISIBLE_CHARS && PARKED_VENDOR_INFRA_RE.test(headHtml)) {
    return true;
  }

  if (title && visible.length <= PARKED_TITLE_MAX_VISIBLE_CHARS && PARKED_TITLE_RE.test(title)) {
    return true;
  }

  if (visible.length <= PARKED_MULTI_SIGNAL_MAX_VISIBLE_CHARS) {
    let matchedSignals = 0;
    for (const pattern of PARKED_BODY_PHRASE_PATTERNS) {
      if (pattern.test(visible)) {
        matchedSignals += 1;
        if (matchedSignals >= 2) return true;
      }
    }
  }

  return false;
}

function buildRobotsSummary(
  decision: RobotsAccessDecision | undefined,
  origin: string | null,
  homepageAllowed: boolean,
): WebOriginRobotsSummary | undefined {
  const cached = origin ? cachedRobotsRule(origin) : undefined;
  if (!decision && !cached) return undefined;
  const homepageOnly = decision?.homepageOnly ?? cached?.homepageOnly ?? false;
  const rawDelay = decision?.crawlDelayMs ?? cached?.crawlDelayMs ?? 0;
  const crawlDelayMs =
    Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.min(Math.trunc(rawDelay), 3_600_000) : 0;
  const disallow = cached?.disallow ?? [];
  const allow = cached?.allow ?? [];
  const subpagesAllowed =
    homepageAllowed &&
    !homepageOnly &&
    (!disallow.some((pattern) => pattern === '/' || pattern === '/*') || allow.length > 0);
  const rawSitemaps =
    decision?.sitemaps ??
    (origin ? cachedSitemaps(origin) : undefined) ??
    cached?.sitemaps ??
    [];
  const sitemapUrls = origin
    ? rawSitemaps
        .filter((u) => {
          const parsed = URL.parse(u);
          return Boolean(
            parsed &&
              parsed.protocol === 'https:' &&
              parsed.origin === origin &&
              !parsed.search &&
              !parsed.hash &&
              !parsed.username &&
              !parsed.password,
          );
        })
        .slice(0, MAX_WEB_ORIGIN_SITEMAPS)
    : [];
  return {
    homepageAllowed,
    subpagesAllowed,
    crawlDelayMs,
    ...(sitemapUrls.length > 0 ? { sitemapUrls } : {}),
  };
}

interface RobotsDenialMapped {
  readonly status: WebOriginResolutionStatus;
  readonly detail: string;
  readonly crossSiteTargetDomain?: string;
  readonly robotsSummary?: WebOriginRobotsSummary;
  readonly wwwRetryable?: boolean;
}

/** 统一 robots 拒绝原因映射（S6，供入口 Phase B 与跳转 Phase C 复用同一份映射）。 */
function mapRobotsDenialToResolution(
  robots: RobotsAccessDecision,
  targetOrigin: string,
): RobotsDenialMapped {
  if (robots.reason === 'action_denied') {
    throw new ExternalHttpActionDeniedError();
  }
  if (robots.reason === 'crawl_delay') {
    throw new WebOriginCallerPolicyError('crawl_delay_budget_exceeded');
  }
  if (robots.reason === 'http_denied') {
    const detail =
      robots.antiBotKind === 'JS_CHALLENGE'
        ? 'robots_js_challenge'
        : robots.antiBotKind === 'CAPTCHA_OR_LOGIN_WALL'
          ? 'robots_captcha'
          : `http_${robots.httpStatus ?? 403}`;
    return {
      status: 'HTTP_BLOCKED',
      detail,
      robotsSummary: buildRobotsSummary(robots, robots.finalOrigin ?? targetOrigin, false),
    };
  }
  if (robots.reason === 'disallow') {
    return {
      status: 'ROBOTS_DISALLOWED',
      detail: 'robots_disallow',
      robotsSummary: buildRobotsSummary(robots, robots.finalOrigin ?? targetOrigin, false),
    };
  }
  if (robots.reason === 'redirect_or_dns_error') {
    if (robots.crossSiteTargetDomain) {
      return {
        status: 'CROSS_SITE_REDIRECT',
        detail: 'robots_cross_site_redirect',
        crossSiteTargetDomain: robots.crossSiteTargetDomain,
      };
    }
    if (robots.egressCode === 'too_many_redirects') {
      return {
        status: 'TOO_MANY_REDIRECTS',
        detail: 'too_many_redirects',
        wwwRetryable: true,
      };
    }
    if (robots.egressCode === 'dns_lookup_failed' || robots.egressCode === 'no_address') {
      if (isDefiniteDnsNonExistence(robots.egressCode, robots.dnsErrorKind)) {
        return {
          status: 'DNS_FAILED',
          detail: robots.egressCode === 'no_address' ? 'no_address' : 'dns_nxdomain',
          wwwRetryable: true,
        };
      }
      return {
        status: 'UNREACHABLE',
        detail: 'dns_temporary',
        wwwRetryable: false,
      };
    }
    return {
      status: 'INVALID_REDIRECT',
      detail: robots.egressCode ?? 'robots_redirect_error',
      wwwRetryable: true,
    };
  }
  if (robots.reason === 'egress_blocked') {
    if (
      robots.egressCode === 'response_too_large' ||
      robots.egressCode === 'invalid_content_encoding'
    ) {
      return {
        status: 'UNREACHABLE',
        detail: robots.egressCode,
      };
    }
    return {
      status: 'INVALID_REDIRECT',
      detail: robots.egressCode ?? 'egress_blocked',
    };
  }
  return {
    status: 'UNREACHABLE',
    detail: robots.reason,
  };
}

export function resolveWebOriginSeedInfo(domain: string, explicitSeedUrl?: string | null): {
  readonly cleanDomain: string | null;
  readonly siteDomain: string | null;
  readonly seedUrl: string | null;
  readonly isStandardApexSeed: boolean;
} {
  const cleanDomain = canonicalDomain(domain);
  if (!cleanDomain) {
    return { cleanDomain: null, siteDomain: null, seedUrl: null, isStandardApexSeed: false };
  }
  const siteDomain = registrableSiteDomain(cleanDomain);
  if (!siteDomain) {
    return { cleanDomain, siteDomain: null, seedUrl: null, isStandardApexSeed: false };
  }
  const defaultApexSeed = `https://${cleanDomain}/`;
  if (explicitSeedUrl && explicitSeedUrl.trim()) {
    const sanitizedExplicit = sanitizeSeedUrlForStorage(explicitSeedUrl.trim());
    if (sanitizedExplicit && registrableSiteDomain(sanitizedExplicit) === siteDomain) {
      const isStandardApexSeed =
        cleanDomain === siteDomain && sanitizedExplicit === `https://${siteDomain}/`;
      return { cleanDomain, siteDomain, seedUrl: sanitizedExplicit, isStandardApexSeed };
    }
  }
  const sanitizedDefault = sanitizeSeedUrlForStorage(defaultApexSeed);
  const isStandardApexSeed =
    cleanDomain === siteDomain && sanitizedDefault === `https://${siteDomain}/`;
  return { cleanDomain, siteDomain, seedUrl: sanitizedDefault, isStandardApexSeed };
}

function resolveInitialProbeCandidateUrl(
  originalSeedUrl: string,
  siteDomain: string,
  explicitSeedUrl?: string | null,
): string {
  if (!explicitSeedUrl || !explicitSeedUrl.trim()) return originalSeedUrl;
  const parsed = URL.parse(explicitSeedUrl.trim());
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return originalSeedUrl;
  }
  if (parsed.username || parsed.password) return originalSeedUrl;
  if (parsed.port && parsed.port !== '443' && parsed.port !== '80') return originalSeedUrl;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, '');
  if (!host || isLocalOrNonPublicHostName(host) || registrableSiteDomain(host) !== siteDomain) {
    return originalSeedUrl;
  }
  return `https://${host}${parsed.pathname || '/'}${parsed.search}`;
}

const resolveSeedUrl = resolveWebOriginSeedInfo;

function computeNextConsecutiveFailures(
  status: WebOriginResolutionStatus,
  previousEntry?: WebOriginEntry,
): number {
  if (status === 'LIVE') return 0;
  if (previousEntry && previousEntry.status !== 'LIVE') {
    return Math.min(10_000, previousEntry.consecutiveFailures + 1);
  }
  return 1;
}

function finalizeEntry(params: {
  readonly kind: WebOriginSiteKind;
  readonly regionTag?: string;
  readonly seedUrl: string;
  readonly canonicalOrigin: string | null;
  readonly entryUrl: string | null;
  readonly redirectChain: readonly WebOriginRedirectHop[];
  readonly status: WebOriginResolutionStatus;
  readonly statusDetail?: string;
  readonly crossSiteTargetDomain?: string;
  readonly robotsSummary?: WebOriginRobotsSummary;
  readonly previousEntry?: WebOriginEntry;
  readonly overrideTtlMs?: number;
  readonly nowMs: number;
  readonly preserveSubpageHistory?: boolean;
}): WebOriginEntry {
  const normalizedDetail = params.statusDetail
    ? normalizeDetailCode(params.statusDetail)
    : undefined;
  const isSubpageBlock =
    params.status === 'HTTP_BLOCKED' && Boolean(normalizedDetail?.startsWith('subpage_'));
  const priorSubpageHistory = extractActiveSubpageBlockHistory(params.previousEntry, params.nowMs);
  const resolvedAt = new Date(params.nowMs).toISOString();
  const nextSubpageHistory = isSubpageBlock
    ? {
        subpageBlockFailures: Math.min(10_000, (priorSubpageHistory?.subpageBlockFailures ?? 0) + 1),
        lastSubpageBlockedAt: resolvedAt,
      }
    : params.preserveSubpageHistory
      ? priorSubpageHistory
      : undefined;
  const baseConsecutiveFailures = computeNextConsecutiveFailures(params.status, params.previousEntry);
  const consecutiveFailures = isSubpageBlock
    ? Math.max(baseConsecutiveFailures, nextSubpageHistory!.subpageBlockFailures)
    : baseConsecutiveFailures;
  const expiresAt = computeWebOriginExpiresAt(
    params.status,
    consecutiveFailures,
    params.nowMs,
    normalizedDetail,
    params.overrideTtlMs !== undefined ? { overrideTtlMs: params.overrideTtlMs } : undefined,
  );
  const candidate: WebOriginEntry = {
    kind: params.kind,
    ...(params.kind === 'regional' && params.regionTag ? { regionTag: params.regionTag } : {}),
    seedUrl: params.seedUrl,
    canonicalOrigin: params.status === 'LIVE' ? params.canonicalOrigin : null,
    entryUrl: params.status === 'LIVE' ? params.entryUrl : null,
    redirectChain: params.redirectChain.slice(0, MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS),
    status: params.status,
    ...(normalizedDetail ? { statusDetail: normalizedDetail } : {}),
    ...(params.status === 'CROSS_SITE_REDIRECT' && params.crossSiteTargetDomain
      ? { crossSiteTargetDomain: params.crossSiteTargetDomain }
      : {}),
    ...(params.robotsSummary ? { robotsSummary: params.robotsSummary } : {}),
    resolvedAt,
    expiresAt,
    consecutiveFailures,
    ...(nextSubpageHistory ? nextSubpageHistory : {}),
    resolverVersion: CURRENT_ORIGIN_RESOLVER_VERSION,
  };
  return sanitizeWebOriginEntry(candidate) ?? candidate;
}

/**
 * 将客观探测结果按指定历史（本空间历史或共享缓存自身历史）重新计算 `consecutiveFailures` 与 `expiresAt`（M7），
 * 防止任一空间的失败历史改写共享缓存或其他空间的退避 TTL。
 * 同时在 `LIVE` 迁移时保留本空间 7 天内的子页拦截计数（M4），避免首页正常导致子页拦截永远停在 cf=1。
 */
export function applyWebOriginFailureHistory(
  entry: WebOriginEntry,
  previousEntry: WebOriginEntry | undefined,
  nowMs: number,
  options?: { readonly preserveSubpageHistory?: boolean },
): WebOriginEntry {
  const shouldPreserveSubpage = options?.preserveSubpageHistory !== false;
  const carriedSubpageHistory = shouldPreserveSubpage
    ? extractActiveSubpageBlockHistory(entry, nowMs) ??
      extractActiveSubpageBlockHistory(previousEntry, nowMs)
    : undefined;
  if (entry.status === 'LIVE') {
    if (!carriedSubpageHistory || entry.subpageBlockFailures !== undefined) {
      return shouldPreserveSubpage ? entry : stripWorkspaceLocalWebOriginFields(entry);
    }
    const withHistory: WebOriginEntry = {
      ...entry,
      ...carriedSubpageHistory,
    };
    return sanitizeWebOriginEntry(withHistory) ?? withHistory;
  }
  const consecutiveFailures = computeNextConsecutiveFailures(entry.status, previousEntry);
  if (
    entry.consecutiveFailures === consecutiveFailures &&
    (!carriedSubpageHistory || entry.subpageBlockFailures !== undefined)
  ) {
    return shouldPreserveSubpage ? entry : stripWorkspaceLocalWebOriginFields(entry);
  }
  const existingDurationMs =
    entry.statusDetail === 'rate_limit_long_cooldown'
      ? Math.max(100, Date.parse(entry.expiresAt) - Date.parse(entry.resolvedAt))
      : undefined;
  const expiresAt = computeWebOriginExpiresAt(
    entry.status,
    consecutiveFailures,
    nowMs,
    entry.statusDetail,
    existingDurationMs !== undefined ? { overrideTtlMs: existingDurationMs } : undefined,
  );
  const baseUpdated: WebOriginEntry = {
    ...(shouldPreserveSubpage ? entry : stripWorkspaceLocalWebOriginFields(entry)),
    consecutiveFailures,
    expiresAt,
    ...(carriedSubpageHistory && shouldPreserveSubpage ? carriedSubpageHistory : {}),
  };
  return sanitizeWebOriginEntry(baseUpdated) ?? baseUpdated;
}

const applyFailureHistory = applyWebOriginFailureHistory;

/**
 * 纯网络层规范网站入口解析状态机（全仓唯一解析实现）：
 * - 出网必填 ToolBroker 体系依赖（`reserveRobotsDelay`、`dispatchPhysicalWire`、`beforePhysicalWire`、`admitUrl`）；
 * - 同站判定复用 `same-site-redirect.ts`（PSL 含私有后缀 + 共享平台主机级退回 + 禁止非默认端口）；
 * - 遇到同站 `http://` 跳转仅改写为 `https://`，绝不发任何明文 HTTP 请求、不做明文回退；
 * - 最多 5 跳（第 6 跳拒绝）；每跳先过 SSRF 公网 IP 钉扎、策略准入、robots 检查与 Crawl-delay；
 * - 遇到 `401 / 403 / 429`、WAF/验证码/登录墙或 `robots Disallow: /` 立即停止，绝不改试 `www.`；
 * - 策略/预算/Crawl-delay 预算不足/本空间截止时间超时原样抛出，绝不落成站点状态。
 */
export async function resolveWebOriginFromSeed(
  input: ResolveWebOriginFromSeedInput,
): Promise<ResolveWebOriginFromSeedResult> {
  const deps = input.dependencies;
  assertBrokerEgressDependencies(deps);

  const requestHttp = deps.requestHttp ?? requestPublicHttp;
  const resolveUrl = deps.resolveUrl ?? resolvePublicHttpUrl;
  const evaluateRobots = deps.evaluateRobots ?? evaluateRobotsAccess;
  const readNow = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const kind: WebOriginSiteKind = input.kind ?? 'primary';

  deps.signal?.throwIfAborted();
  if (deps.authorizeExternalAction) {
    const allowed = await deps.authorizeExternalAction();
    deps.signal?.throwIfAborted();
    if (allowed !== true) {
      throw new ExternalHttpActionDeniedError();
    }
  }

  const resolvedSeed = resolveSeedUrl(input.domain, input.seedUrl);
  const originalSeedUrl =
    resolvedSeed.seedUrl ?? `https://${resolvedSeed.cleanDomain || 'invalid.invalid'}/`;

  const fail = (
    status: WebOriginResolutionStatus,
    statusDetail: string | undefined,
    redirectChain: readonly WebOriginRedirectHop[],
    extra: {
      readonly crossSiteTargetDomain?: string;
      readonly robotsSummary?: WebOriginRobotsSummary;
      readonly overrideTtlMs?: number;
    } = {},
  ): ResolveWebOriginFromSeedResult => ({
    entry: finalizeEntry({
      kind,
      regionTag: input.regionTag,
      seedUrl: originalSeedUrl,
      canonicalOrigin: null,
      entryUrl: null,
      redirectChain,
      status,
      statusDetail,
      crossSiteTargetDomain: extra.crossSiteTargetDomain,
      robotsSummary: extra.robotsSummary,
      previousEntry: input.previousEntry,
      overrideTtlMs: extra.overrideTtlMs,
      nowMs: readNow(),
    }),
  });

  if (!resolvedSeed.siteDomain || !resolvedSeed.seedUrl) {
    return fail('INVALID_REDIRECT', 'invalid_seed_domain', []);
  }

  const siteDomain = resolvedSeed.siteDomain;
  const bypassRobotsCache = Boolean(input.bypassRobotsCache ?? deps.bypassRobotsCache);
  const tier2SwitchEnabled = isCrawlBrowserIdentityFallbackEnabled();
  const tier2AllowedForCall = Boolean(input.enableTier2Fallback && tier2SwitchEnabled);
  const wasPreviouslyLive = Boolean(input.previouslyLive || input.previousEntry?.status === 'LIVE');
  const skipTier2EgressHealth = Boolean(
    input.excludeFromTier2EgressHealth ||
      input.previousEntry?.status === 'HTTP_BLOCKED' ||
      isWebOriginDueForBlockedRetry(input.previousEntry, readNow()),
  );

  const recordHonestEgressHealth = async (params: {
    readonly blocked: boolean;
    readonly majorWafVendor?: MajorWafVendor | null;
    readonly honestStatus?: number | null;
  }): Promise<void> => {
    if (!deps.tier2Store || skipTier2EgressHealth) return;
    try {
      const evaluation = await deps.tier2Store.recordHonestEgressOutcome({
        registrableDomain: siteDomain,
        blocked: params.blocked,
        majorWafVendor: params.majorWafVendor ?? null,
        wasPreviouslyLive,
        tier2Enabled: tier2SwitchEnabled,
        nowMs: readNow(),
      });
      if (evaluation.newlyTripped && evaluation.tripReason) {
        console.warn('[crawl-tier2] auto kill switch tripped (stop line 1)', {
          reason: evaluation.tripReason,
          egressBaselineBlockRate: evaluation.snapshot.egressBaselineBlockRate,
          egressWindowBlockRate: evaluation.snapshot.egressWindowBlockRate,
          liveRevisitBlockedCount: evaluation.snapshot.liveRevisitBlockedCount,
          liveRevisitTotal: evaluation.snapshot.liveRevisitTotal,
        });
        emitCrawlTier2AuditLog(
          {
            event: 'kill_switch_tripped',
            registrableDomain: siteDomain,
            workspaceId: deps.workspaceId ?? null,
            runId: deps.runId ?? null,
            honestStatus: params.honestStatus ?? null,
            wafVendorHint: params.majorWafVendor ?? null,
            robotsBasis: null,
            crawlDelayMs: null,
            pageSlot: null,
            pageRole: null,
            httpStatus: params.honestStatus ?? null,
            outcome: evaluation.tripReason,
            yieldedCompanyChannelCount: 0,
            yieldedNamedContactCount: 0,
            cooldownDays: null,
            egressBaselineBlockRate: evaluation.snapshot.egressBaselineBlockRate,
            egressWindowBlockRate: evaluation.snapshot.egressWindowBlockRate,
            tier2SecondaryBlockRate: evaluation.snapshot.tier2SecondaryBlockRate,
          },
          deps.onTier2Audit,
        );
      }
    } catch {
      // 出口健康记录失败不得影响常规 GlobalBot/1.0 抓取主链（第二档准入侧独立做 Redis Fail-Closed）。
    }
  };

  const emitTier2SkippedForIneligible = (
    honestStatus: number | null,
    outcome: string,
    wafVendorHint: string | null = null,
    robotsBasis: '200_allowed' | '404_absent' | null = null,
    crawlDelayMs: number | null = null,
  ): void => {
    if (!tier2AllowedForCall) return;
    emitCrawlTier2AuditLog(
      {
        event: 'skipped',
        registrableDomain: siteDomain,
        workspaceId: deps.workspaceId ?? null,
        runId: deps.runId ?? null,
        honestStatus,
        wafVendorHint,
        robotsBasis,
        crawlDelayMs,
        pageSlot: null,
        pageRole: null,
        httpStatus: honestStatus,
        outcome,
        yieldedCompanyChannelCount: 0,
        yieldedNamedContactCount: 0,
        cooldownDays: null,
        egressBaselineBlockRate: null,
        egressWindowBlockRate: null,
        tier2SecondaryBlockRate: null,
      },
      deps.onTier2Audit,
    );
  };

  // 第一档 ①：物理发包前先查真限流退避栅栏（Redis 不可读时 fail-closed 原样抛出，0 出网）。
  if (deps.crawlRateLimitFence) {
    const fence = await deps.crawlRateLimitFence.check(siteDomain, readNow());
    if (fence.active) {
      throw new CrawlRateLimitDeferredError({
        domain: fence.domain || siteDomain,
        nextRetryAtMs: fence.nextRetryAtMs,
        attempt: fence.attempt,
        httpStatus: fence.httpStatus,
      });
    }
  }

  const handleTrueRateLimit = async (
    httpStatus: number,
    retryAfterMs: number | undefined,
    crawlDelayMs: number | undefined,
    chain: readonly WebOriginRedirectHop[],
    robotsSummary?: WebOriginRobotsSummary,
    precomputedDecision?: CrawlRateLimitDecision,
  ): Promise<ResolveWebOriginFromSeedResult> => {
    const recordNowMs = readNow();
    const decision =
      precomputedDecision ??
      (deps.crawlRateLimitFence
        ? await deps.crawlRateLimitFence.recordRateLimit(siteDomain, {
            httpStatus,
            retryAfterMs,
            crawlDelayMs,
            nowMs: recordNowMs,
          })
        : computeCrawlRateLimitBackoff({
            domain: siteDomain,
            previousAttempt: 0,
            httpStatus,
            retryAfterMs,
            crawlDelayMs,
            nowMs: recordNowMs,
          }));
    if (decision.kind === 'defer') {
      throw new CrawlRateLimitDeferredError({
        domain: decision.domain,
        nextRetryAtMs: decision.nextRetryAtMs,
        attempt: decision.attempt,
        httpStatus: decision.httpStatus,
        retryAfterMs: decision.retryAfterMs,
      });
    }
    if (decision.kind === 'long_cooldown') {
      return fail(decision.terminalStatus, decision.terminalDetail, chain, {
        overrideTtlMs: decision.cooldownMs,
        robotsSummary,
      });
    }
    return fail(decision.terminalStatus, decision.terminalDetail, chain, {
      ...(decision.terminalTtlMs !== undefined ? { overrideTtlMs: decision.terminalTtlMs } : {}),
      robotsSummary,
    });
  };
  const lastOriginRequestAt = new Map<string, number>();

  const checkAuthorize = async (): Promise<void> => {
    deps.signal?.throwIfAborted();
    if (!deps.authorizeExternalAction) return;
    const allowed = await deps.authorizeExternalAction();
    deps.signal?.throwIfAborted();
    if (allowed !== true) {
      throw new ExternalHttpActionDeniedError();
    }
  };

  const callAdmitUrl = async (targetUrl: string): Promise<void> => {
    deps.signal?.throwIfAborted();
    try {
      await deps.admitUrl(targetUrl);
    } catch (error) {
      deps.signal?.throwIfAborted();
      throw new AdmitUrlPassthroughError(error);
    }
    deps.signal?.throwIfAborted();
  };

  const enforceLocalCrawlDelay = async (
    targetUrl: string,
    decision: RobotsAccessDecision,
  ): Promise<void> => {
    const delayMs = decision.crawlDelayMs ?? 0;
    if (!delayMs) return;
    const parsed = URL.parse(targetUrl);
    if (!parsed) return;
    const ok = await reserveRobotsCrawlDelay(targetUrl, {
      signal: deps.signal,
      previousRequestAt: lastOriginRequestAt.get(parsed.origin),
    });
    if (!ok) {
      throw new WebOriginCallerPolicyError('crawl_delay_budget_exceeded');
    }
  };

  const runCandidate = async (
    candidateUrl: string,
    allowWwwFallback: boolean,
    prefixApexFailureHop: boolean,
  ): Promise<ResolveWebOriginFromSeedResult> => {
    await checkAuthorize();
    const candidateParsed = new URL(candidateUrl);
    const candidateOrigin = candidateParsed.origin;

    const tryWwwFallback = async (): Promise<ResolveWebOriginFromSeedResult | null> => {
      if (!allowWwwFallback) return null;
      const wwwUrl = buildWwwCandidateUrl(candidateUrl);
      if (!wwwUrl) return null;
      return runCandidate(wwwUrl, false, true);
    };

    const withPrefix = (chain: readonly WebOriginRedirectHop[]): WebOriginRedirectHop[] => {
      if (!prefixApexFailureHop) return chain.slice(0, MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS);
      const prefixHop: WebOriginRedirectHop = { url: originalSeedUrl, status: 0 };
      if (chain.length < MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS) {
        return [prefixHop, ...chain];
      }
      return chain.slice(0, MAX_WEB_ORIGIN_REDIRECT_CHAIN_HOPS);
    };

    // Phase A: 初始候选先过 SSRF 公网 IP 钉扎与调用方策略准入
    try {
      await resolveUrl(candidateUrl);
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (isWorkspaceActionDeniedError(error) || isCallerPolicyOrBudgetError(error)) {
        throw error;
      }
      if (error instanceof EgressBlockedError) {
        if (error.code === 'dns_lookup_failed' || error.code === 'no_address') {
          if (isDefiniteDnsNonExistence(error.code, getEgressBlockedDnsErrorKind(error))) {
            const fallback = await tryWwwFallback();
            if (fallback) return fallback;
            return fail(
              'DNS_FAILED',
              error.code === 'no_address' ? 'no_address' : 'dns_nxdomain',
              withPrefix([]),
            );
          }
          // 暂时性 DNS 解析失败（EAI_AGAIN/SERVFAIL/DoH 抖动）不做 www 回退，不记 7 天死站。
          return fail('UNREACHABLE', 'dns_temporary', withPrefix([]));
        }
        return fail('INVALID_REDIRECT', error.code, withPrefix([]));
      }
      throw error;
    }

    // 入口策略准入（任何异常原样抛出，不落站点状态）
    await deps.admitUrl(candidateUrl);
    deps.signal?.throwIfAborted();

    // Phase B: Step 1 检查 /robots.txt（同站 <=5 跳、http->https 改写、双键写 robots 缓存）
    const hadCachedRobots = !bypassRobotsCache && cachedRobotsRule(candidateOrigin, readNow()) !== undefined;
    let robots: RobotsAccessDecision;
    try {
      robots = await evaluateRobots(candidateUrl, {
        scope: deps.scope,
        signal: deps.signal,
        resolve: resolveUrl,
        ...(deps.requestHttp ? { request: requestHttp } : {}),
        reserveDelay: deps.reserveRobotsDelay,
        authorizeExternalAction: deps.authorizeExternalAction,
        beforePhysicalWire: deps.beforePhysicalWire,
        dispatchPhysicalWire: deps.dispatchPhysicalWire,
        admitUrl: callAdmitUrl,
        ...(deps.crawlRateLimitFence ? { crawlRateLimitFence: deps.crawlRateLimitFence } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        ...(bypassRobotsCache ? { bypassCache: true } : {}),
      });
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (error instanceof AdmitUrlPassthroughError) throw error.original;
      if (isWorkspaceActionDeniedError(error) || isCallerPolicyOrBudgetError(error)) {
        throw error;
      }
      if (error instanceof EgressBlockedError) {
        if (error.code === 'too_many_redirects') {
          const fallback = await tryWwwFallback();
          if (fallback) return fallback;
          return fail('TOO_MANY_REDIRECTS', error.code, withPrefix([]));
        }
        if (error.code === 'dns_lookup_failed' || error.code === 'no_address') {
          if (isDefiniteDnsNonExistence(error.code, getEgressBlockedDnsErrorKind(error))) {
            const fallback = await tryWwwFallback();
            if (fallback) return fallback;
            return fail(
              'DNS_FAILED',
              error.code === 'no_address' ? 'no_address' : 'dns_nxdomain',
              withPrefix([]),
            );
          }
          return fail('UNREACHABLE', 'dns_temporary', withPrefix([]));
        }
        if (error.code === 'response_too_large' || error.code === 'invalid_content_encoding') {
          return fail('UNREACHABLE', error.code, withPrefix([]));
        }
        return fail('INVALID_REDIRECT', error.code, withPrefix([]));
      }
      const tlsFailure = isTlsError(error);
      if (tlsFailure) {
        const fallback = await tryWwwFallback();
        if (fallback) return fallback;
        return fail('TLS_INVALID', extractTransportStatusDetail(error, true), withPrefix([]));
      }
      if (isApexSocketRetryableError(error)) {
        const fallback = await tryWwwFallback();
        if (fallback) return fallback;
      }
      return fail('UNREACHABLE', extractTransportStatusDetail(error, false), withPrefix([]));
    }
    deps.signal?.throwIfAborted();
    if (!hadCachedRobots) {
      const stamp = Date.now();
      lastOriginRequestAt.set(candidateOrigin, stamp);
      if (robots.finalOrigin) {
        lastOriginRequestAt.set(robots.finalOrigin, stamp);
      }
    }

    if (!robots.allowed) {
      if (robots.reason === 'rate_limited') {
        return handleTrueRateLimit(
          robots.httpStatus ?? 429,
          robots.retryAfterMs,
          robots.crawlDelayMs,
          withPrefix([]),
          buildRobotsSummary(robots, robots.finalOrigin ?? candidateOrigin, false),
          robots.rateLimitDecision,
        );
      }
      // Preserve which initial candidate supplied the rule. A redirect
      // denial must never authorize a new attempt at the redirect target.
      if (robots.reason === 'crawl_delay') {
        throw new WebOriginCallerPolicyError('crawl_delay_budget_exceeded', undefined, undefined, candidateOrigin);
      }
      const mapped = mapRobotsDenialToResolution(robots, candidateOrigin);
      if (mapped.wwwRetryable) {
        const fallback = await tryWwwFallback();
        if (fallback) return fallback;
      }
      if (mapped.status === 'HTTP_BLOCKED') {
        const robotsMajorWaf: MajorWafVendor | undefined =
          robots.wafVendorHint === 'cloudflare' ||
          robots.wafVendorHint === 'akamai' ||
          robots.wafVendorHint === 'cloudfront' ||
          robots.wafVendorHint === 'azure'
            ? robots.wafVendorHint
            : undefined;
        await recordHonestEgressHealth({
          blocked: true,
          majorWafVendor: robotsMajorWaf,
          honestStatus: robots.httpStatus ?? null,
        });
        emitTier2SkippedForIneligible(
          robots.httpStatus ?? null,
          `robots_blocked:${robots.reason}`,
          robots.wafVendorHint ?? null,
          null,
          robots.crawlDelayMs ?? 0,
        );
      } else if (mapped.status === 'ROBOTS_DISALLOWED') {
        emitTier2SkippedForIneligible(
          null,
          'robots_disallowed',
          null,
          null,
          robots.crawlDelayMs ?? 0,
        );
      }
      return fail(mapped.status, mapped.detail, withPrefix([]), {
        crossSiteTargetDomain: mapped.crossSiteTargetDomain,
        robotsSummary: mapped.robotsSummary,
      });
    }

    if (robots.transportError && isTlsErrorCode(robots.transportErrorCode)) {
      const fallback = await tryWwwFallback();
      if (fallback) return fallback;
      return fail('TLS_INVALID', robots.transportErrorCode ?? 'tls_invalid', withPrefix([]));
    }

    await enforceLocalCrawlDelay(candidateUrl, robots);

    // Phase C: Step 2 首页受控 GET（解析与首页正文合在一次请求内，最多 5 跳）
    const hops: WebOriginRedirectHop[] = [];
    let previousUrl = candidateParsed;
    const visited = new Set<string>([stripUrlHash(candidateParsed)]);
    let currentHopUpgraded = false;
    let latestRobots: RobotsAccessDecision = robots;

    const pushSafeHop = (rawUrl: string, status: number, upgraded: boolean): void => {
      const safe = sanitizeHopUrlForStorage(rawUrl);
      if (!safe) return;
      hops.push({
        url: safe,
        status,
        ...(upgraded ? { upgradedToHttps: true } : {}),
      });
    };

    let response: PublicHttpResponse;
    try {
      response = await requestHttp(
        candidateUrl,
        {
          method: 'GET',
          headers: {
            'User-Agent': HTTP_GET_UA,
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          },
          timeoutMs,
          maxBytes: HOMEPAGE_GET_MAX_BYTES,
          maxRedirects: SAME_SITE_REDIRECT_MAX_HOPS,
        },
        {
          scope: deps.scope,
          signal: deps.signal,
          resolver: resolveUrl,
          authorizeExternalAction: deps.authorizeExternalAction,
          beforePhysicalWire: deps.beforePhysicalWire,
          dispatchPhysicalWire: deps.dispatchPhysicalWire,
          beforeRedirect: async (nextRaw: string, ctx?: PublicHttpRedirectContext) => {
            pushSafeHop(ctx?.fromUrl ?? previousUrl.href, ctx?.status ?? 302, currentHopUpgraded);
            lastOriginRequestAt.set(previousUrl.origin, Date.now());

            const next = URL.parse(nextRaw);
            if (
              !next ||
              next.username ||
              next.password ||
              (next.protocol !== 'http:' && next.protocol !== 'https:')
            ) {
              throw new OriginResolutionStopError('INVALID_REDIRECT', 'invalid_redirect');
            }
            if (isLocalOrNonPublicHostName(next.hostname)) {
              throw new OriginResolutionStopError('INVALID_REDIRECT', 'ssrf_blocked');
            }

            let target = next;
            let rewrittenHref: string | undefined;
            let nextUpgraded = false;

            if (next.protocol === 'http:') {
              if (next.port && next.port !== '443') {
                throw new OriginResolutionStopError('INVALID_REDIRECT', 'non_default_port');
              }
              const rewritten = rewriteSameSiteHttpRedirectToHttps(previousUrl, next, 'page');
              if (!rewritten) {
                const targetSite = registrableSiteDomain(next);
                if (targetSite && targetSite !== siteDomain) {
                  throw new OriginResolutionStopError(
                    'CROSS_SITE_REDIRECT',
                    'cross_site_redirect',
                    targetSite,
                  );
                }
                throw new OriginResolutionStopError('INVALID_REDIRECT', 'invalid_http_redirect');
              }
              const rewrittenKey = stripUrlHash(rewritten);
              if (visited.has(rewrittenKey)) {
                throw new OriginResolutionStopError('TOO_MANY_REDIRECTS', 'redirect_loop');
              }
              target = new URL(rewritten);
              rewrittenHref = target.href;
              nextUpgraded = true;
            } else {
              if (next.port) {
                throw new OriginResolutionStopError('INVALID_REDIRECT', 'non_default_port');
              }
              if (!isAdmissibleSameSiteRedirect(previousUrl, next)) {
                const targetSite = registrableSiteDomain(next);
                if (targetSite && targetSite !== siteDomain) {
                  throw new OriginResolutionStopError(
                    'CROSS_SITE_REDIRECT',
                    'cross_site_redirect',
                    targetSite,
                  );
                }
                throw new OriginResolutionStopError('INVALID_REDIRECT', 'invalid_redirect_host');
              }
              if (visited.has(stripUrlHash(next))) {
                throw new OriginResolutionStopError('TOO_MANY_REDIRECTS', 'redirect_loop');
              }
            }

            // 每跳先过 SSRF 公网 IP 钉扎、调用方策略准入，再查 robots
            await resolveUrl(target.href);
            await callAdmitUrl(target.href);

            const robotsStartedAt = Date.now();
            const hopHadCache = !bypassRobotsCache && cachedRobotsRule(target.origin, readNow()) !== undefined;
            const hopRobots = await evaluateRobots(target.href, {
              scope: deps.scope,
              signal: deps.signal,
              resolve: resolveUrl,
              ...(deps.requestHttp ? { request: requestHttp } : {}),
              reserveDelay: deps.reserveRobotsDelay,
              authorizeExternalAction: deps.authorizeExternalAction,
              beforePhysicalWire: deps.beforePhysicalWire,
              dispatchPhysicalWire: deps.dispatchPhysicalWire,
              admitUrl: callAdmitUrl,
              ...(deps.crawlRateLimitFence ? { crawlRateLimitFence: deps.crawlRateLimitFence } : {}),
              ...(deps.now ? { now: deps.now } : {}),
              ...(bypassRobotsCache ? { bypassCache: true } : {}),
            });
            deps.signal?.throwIfAborted();
            if (!hopHadCache) {
              const stamp = Date.now();
              lastOriginRequestAt.set(target.origin, stamp);
              if (hopRobots.finalOrigin) {
                lastOriginRequestAt.set(hopRobots.finalOrigin, stamp);
              }
            }
            if (!hopRobots.allowed) {
              if (hopRobots.reason === 'rate_limited') {
                const rlRes = await handleTrueRateLimit(
                  hopRobots.httpStatus ?? 429,
                  hopRobots.retryAfterMs,
                  hopRobots.crawlDelayMs,
                  withPrefix(hops),
                  buildRobotsSummary(hopRobots, hopRobots.finalOrigin ?? target.origin, false),
                  hopRobots.rateLimitDecision,
                );
                throw new OriginResolutionStopError(
                  rlRes.entry.status,
                  rlRes.entry.statusDetail,
                  rlRes.entry.crossSiteTargetDomain,
                  rlRes.entry.robotsSummary,
                );
              }
              const mapped = mapRobotsDenialToResolution(hopRobots, target.origin);
              throw new OriginResolutionStopError(
                mapped.status,
                mapped.detail,
                mapped.crossSiteTargetDomain,
                mapped.robotsSummary,
              );
            }

            await enforceLocalCrawlDelay(target.href, hopRobots);
            const robotsWaitMs = Date.now() - robotsStartedAt;
            latestRobots = hopRobots;
            previousUrl = target;
            visited.add(stripUrlHash(target));
            currentHopUpgraded = nextUpgraded;
            return {
              ...(robotsWaitMs > 0 ? { robotsWaitMs } : {}),
              ...(rewrittenHref ? { rewriteUrl: rewrittenHref } : {}),
            };
          },
        },
      );
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (error instanceof AdmitUrlPassthroughError) {
        throw error.original;
      }
      if (isWorkspaceActionDeniedError(error) || isCallerPolicyOrBudgetError(error)) {
        throw error;
      }
      if (error instanceof OriginResolutionStopError) {
        return fail(error.status, error.detail, withPrefix(hops), {
          crossSiteTargetDomain: error.crossSiteTargetDomain,
          robotsSummary: error.robotsSummary,
        });
      }
      if (error instanceof EgressBlockedError) {
        if (error.code === 'too_many_redirects') {
          return fail('TOO_MANY_REDIRECTS', error.code, withPrefix(hops));
        }
        if (error.code === 'dns_lookup_failed' || error.code === 'no_address') {
          if (isDefiniteDnsNonExistence(error.code, getEgressBlockedDnsErrorKind(error))) {
            return fail(
              'DNS_FAILED',
              error.code === 'no_address' ? 'no_address' : 'dns_nxdomain',
              withPrefix(hops),
            );
          }
          return fail('UNREACHABLE', 'dns_temporary', withPrefix(hops));
        }
        if (error.code === 'response_too_large' || error.code === 'invalid_content_encoding') {
          return fail('UNREACHABLE', error.code, withPrefix(hops));
        }
        return fail('INVALID_REDIRECT', error.code, withPrefix(hops));
      }

      const tlsFailure = isTlsError(error);
      if (hops.length === 0 && (tlsFailure || isApexSocketRetryableError(error))) {
        const fallback = await tryWwwFallback();
        if (fallback) return fallback;
      }
      return fail(
        tlsFailure ? 'TLS_INVALID' : 'UNREACHABLE',
        extractTransportStatusDetail(error, tlsFailure),
        withPrefix(hops),
      );
    }

    const honestFinishedAtMs = readNow();
    pushSafeHop(response.finalUrl, response.status, currentHopUpgraded);
    const finalChain = withPrefix(hops);
    const finalOriginForRobots = URL.parse(response.finalUrl)?.origin ?? null;
    const finalRobotsSummary = buildRobotsSummary(latestRobots, finalOriginForRobots, true);

    // 统一反爬与限流分类（规格 §2.0）：严格按 CAPTCHA/登录墙 -> JS挑战 -> 静态403 -> 真限流 分流
    const classifyNowMs = readNow();
    const antiBot = classifyAntiBotResponse({
      status: response.status,
      headers: response.headers,
      body: response.text,
      url: response.finalUrl,
      nowMs: classifyNowMs,
    });
    const majorWafVendor = detectMajorWafVendor(response.headers, response.text);

    if (antiBot.kind === 'TRUE_RATE_LIMIT') {
      emitTier2SkippedForIneligible(
        response.status,
        `true_rate_limit:${antiBot.reason}`,
        antiBot.wafVendorHint ?? majorWafVendor ?? null,
        latestRobots.robotsBasis ?? null,
        latestRobots.crawlDelayMs ?? 0,
      );
      return handleTrueRateLimit(
        response.status,
        antiBot.retryAfterMs,
        latestRobots.crawlDelayMs,
        finalChain,
        finalRobotsSummary,
      );
    }

    if (antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL') {
      await recordHonestEgressHealth({
        blocked: true,
        majorWafVendor,
        honestStatus: response.status,
      });
      emitTier2SkippedForIneligible(
        response.status,
        `anti_bot_captcha_or_login_wall:${antiBot.reason}`,
        antiBot.wafVendorHint ?? majorWafVendor ?? null,
        latestRobots.robotsBasis ?? null,
        latestRobots.crawlDelayMs ?? 0,
      );
      const detail =
        response.status === 401 || response.status === 407 || response.status === 451
          ? `http_${response.status}`
          : antiBot.blockSignal === 'login_wall'
            ? 'waf_login_wall'
            : 'waf_captcha';
      return fail('HTTP_BLOCKED', detail, finalChain, {
        robotsSummary: finalRobotsSummary,
      });
    }

    if (antiBot.kind === 'JS_CHALLENGE') {
      await recordHonestEgressHealth({
        blocked: true,
        majorWafVendor,
        honestStatus: response.status,
      });
      emitTier2SkippedForIneligible(
        response.status,
        `anti_bot_js_challenge:${antiBot.reason}`,
        antiBot.wafVendorHint ?? majorWafVendor ?? null,
        latestRobots.robotsBasis ?? null,
        latestRobots.crawlDelayMs ?? 0,
      );
      return fail('HTTP_BLOCKED', 'js_challenge', finalChain, {
        robotsSummary: finalRobotsSummary,
      });
    }

    if (antiBot.kind === 'STATIC_403') {
      const admission = evaluateTier2StaticAdmission({
        honestStatus: response.status,
        antiBot,
        robots: latestRobots,
        seedUrl: candidateUrl,
        finalUrl: response.finalUrl,
        responseHeaders: response.headers,
        responseBody: response.text,
      });
      const isTier2Candidate =
        admission.eligible &&
        evaluateTier2PolicyExclusions(siteDomain, input.tier2Context).allowed;
      // 主控裁定：停手线 1 基线和滑动窗口只统计常规诚实请求访问「此前没被判拦截」的站，
      // 绝不把第二档候选站自己的 403 算进去（不进分子也不进分母）；
      // 此前已确认 LIVE 的站点复访新变 403 仍照常计入停手线 1b，防止漏报正常站被封。
      if (!isTier2Candidate || wasPreviouslyLive) {
        await recordHonestEgressHealth({
          blocked: true,
          majorWafVendor,
          honestStatus: response.status,
        });
      }
      if (tier2AllowedForCall) {
        if (!admission.eligible) {
          emitTier2SkippedForIneligible(
            response.status,
            admission.reason,
            admission.wafVendorHint ?? majorWafVendor ?? null,
            latestRobots.robotsBasis ?? null,
            latestRobots.crawlDelayMs ?? 0,
          );
        } else {
          const t2Result = await executeTier2BrowserIdentityFallback({
            registrableDomain: siteDomain,
            targetUrl: response.finalUrl,
            honestStatus: response.status,
            wafVendorHint: admission.wafVendorHint ?? majorWafVendor ?? 'unknown',
            robotsBasis: admission.robotsBasis!,
            crawlDelayMs: latestRobots.crawlDelayMs ?? 0,
            honestFinishedAtMs,
            workspaceId: deps.workspaceId,
            runId: deps.runId,
            companyContext: input.tier2Context,
            tier2Store: deps.tier2Store,
            requestHttp: deps.requestHttp,
            resolveUrl,
            evaluateRobots,
            reserveRobotsDelay: deps.reserveRobotsDelay,
            authorizeExternalAction: deps.authorizeExternalAction,
            admitUrl: deps.admitUrl,
            beforePhysicalWire: deps.beforePhysicalWire,
            dispatchPhysicalWire: deps.dispatchPhysicalWire,
            signal: deps.signal,
            timeoutMs,
            now: readNow,
            sleep: deps.tier2Sleep,
            onAudit: deps.onTier2Audit,
          });
          if (t2Result.kind === 'rescued') {
            return {
              entry: finalizeEntry({
                kind,
                regionTag: input.regionTag,
                seedUrl: originalSeedUrl,
                canonicalOrigin: null,
                entryUrl: null,
                redirectChain: finalChain,
                status: 'HTTP_BLOCKED',
                statusDetail: 'tier2_rescued_403',
                robotsSummary: finalRobotsSummary,
                previousEntry: input.previousEntry,
                nowMs: readNow(),
              }),
              tier2RescuedPages: {
                homepage: t2Result.homepage,
                ...(t2Result.contactLegal ? { contactLegal: t2Result.contactLegal } : {}),
              },
            };
          }
          if (t2Result.kind === 'secondary_blocked') {
            return {
              entry: finalizeEntry({
                kind,
                regionTag: input.regionTag,
                seedUrl: originalSeedUrl,
                canonicalOrigin: null,
                entryUrl: null,
                redirectChain: finalChain,
                status: 'HTTP_BLOCKED',
                statusDetail: 'tier2_secondary_blocked',
                robotsSummary: finalRobotsSummary,
                previousEntry: input.previousEntry,
                nowMs: readNow(),
              }),
              ...(t2Result.homepage
                ? {
                    tier2RescuedPages: {
                      homepage: t2Result.homepage,
                      secondaryBlockedOnPage2: true,
                    },
                  }
                : {}),
            };
          }
        }
      }
      return fail('HTTP_BLOCKED', 'http_403', finalChain, {
        robotsSummary: finalRobotsSummary,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      return fail('INVALID_REDIRECT', 'redirect_missing_location', finalChain);
    }

    if (!response.ok) {
      return fail('UNREACHABLE', `http_${response.status}`, finalChain);
    }

    // 2xx 响应：WAF/验证码/登录墙挑战记为 HTTP_BLOCKED 即停；停放出售壳或软 404 记为 UNREACHABLE
    const assessed = assessStaticPage(response.text, response.finalUrl);
    if (assessed.decision === 'denied') {
      if (assessed.blockSignal) {
        await recordHonestEgressHealth({
          blocked: true,
          majorWafVendor,
          honestStatus: response.status,
        });
        return fail('HTTP_BLOCKED', `waf_${assessed.blockSignal}`, finalChain, {
          robotsSummary: finalRobotsSummary,
        });
      }
      await recordHonestEgressHealth({
        blocked: false,
        majorWafVendor,
        honestStatus: response.status,
      });
      return fail('UNREACHABLE', 'error_page', finalChain);
    }

    if (isParkedHomepageHtml(response.text)) {
      await recordHonestEgressHealth({
        blocked: false,
        majorWafVendor,
        honestStatus: response.status,
      });
      return fail('UNREACHABLE', 'parked_domain', finalChain);
    }

    const finalParsed = URL.parse(response.finalUrl);
    const canonicalOrigin = finalParsed?.origin ?? null;
    if (
      !canonicalOrigin ||
      !isValidCanonicalOrigin(canonicalOrigin) ||
      registrableSiteDomain(canonicalOrigin) !== siteDomain
    ) {
      return fail('INVALID_REDIRECT', 'invalid_canonical_origin', finalChain);
    }

    // LIVE 成功：清理该域真限流退避栅栏计数并写入停手线 1 正常样本
    const liveNowMs = readNow();
    await deps.crawlRateLimitFence?.clearOnSuccess(siteDomain, liveNowMs).catch(() => undefined);
    await recordHonestEgressHealth({
      blocked: false,
      majorWafVendor,
      honestStatus: response.status,
    });

    const entryUrl = derivePersistedEntryUrl(response.finalUrl, canonicalOrigin);
    const entry = finalizeEntry({
      kind,
      regionTag: input.regionTag,
      seedUrl: originalSeedUrl,
      canonicalOrigin,
      entryUrl,
      redirectChain: finalChain,
      status: 'LIVE',
      robotsSummary: buildRobotsSummary(latestRobots, canonicalOrigin, true),
      previousEntry: input.previousEntry,
      nowMs: liveNowMs,
    });

    return {
      entry,
      ...(input.prefetchHomepageHtml
        ? {
            prefetchedHomepage: {
              html: response.text,
              finalUrl: response.finalUrl,
              status: response.status,
              fetchedAt: entry.resolvedAt,
              headers: response.headers,
            },
          }
        : {}),
    };
  };

  const initialCandidateUrl = resolveInitialProbeCandidateUrl(
    originalSeedUrl,
    siteDomain,
    input.seedUrl,
  );
  return runCandidate(initialCandidateUrl, true, false);
}

/** 判断下游故障是否属于允许触发「单次被动重新解析」的条件（严禁对 401/403/429/WAF/robots/禁联触发）。 */
export function shouldTriggerPassiveReResolve(trigger: PassiveReResolveTrigger): boolean {
  switch (trigger.kind) {
    case 'connection_error':
    case 'dns_error':
    case 'tls_error':
    case 'http_404':
    case 'http_410':
    case 'cross_origin_permanent_redirect':
      return true;
    case 'http_401':
    case 'http_403':
    case 'http_429':
    case 'waf_blocked':
    case 'robots_disallowed':
    case 'suppressed':
      return false;
  }
}

export function isHttpBlockTrigger(trigger: PassiveReResolveTrigger): boolean {
  return (
    trigger.kind === 'http_401' ||
    trigger.kind === 'http_403' ||
    trigger.kind === 'http_429' ||
    trigger.kind === 'waf_blocked'
  );
}

/** 将 `SourceDomainHealthTracker` 的硬拦截信号映射为 `PassiveReResolveTrigger`（M5）。 */
export function blockSignalToPassiveReResolveTrigger(
  signal: 'http_401' | 'http_403' | 'http_429' | 'captcha' | 'login_wall' | 'waf',
  scope: 'homepage' | 'subpage' = 'homepage',
): PassiveReResolveTrigger {
  switch (signal) {
    case 'http_401':
      return { kind: 'http_401', httpStatus: 401, scope };
    case 'http_403':
      return { kind: 'http_403', httpStatus: 403, scope };
    case 'http_429':
      return { kind: 'http_429', httpStatus: 429, scope };
    case 'captcha':
      return { kind: 'waf_blocked', detail: 'waf_captcha', scope };
    case 'login_wall':
      return { kind: 'waf_blocked', detail: 'waf_login_wall', scope };
    case 'waf':
      return { kind: 'waf_blocked', detail: 'waf_waf', scope };
  }
}

/** 根据已观测到的 401/403/429/WAF 拦截构造新的 `HTTP_BLOCKED` 记录（两阶段：首次 6–24h，二次起 72h；不发任何探测请求）。 */
export function buildObservedHttpBlockedEntry(
  previous: WebOriginEntry | undefined,
  domain: string,
  trigger: PassiveReResolveTrigger,
  nowMs = Date.now(),
): WebOriginEntry {
  const resolvedSeed = resolveSeedUrl(domain, previous?.seedUrl);
  const seedUrl =
    previous?.seedUrl ?? resolvedSeed.seedUrl ?? `https://${domain.trim().toLowerCase()}/`;
  const rawDetail =
    trigger.detail ?? (trigger.httpStatus ? `http_${trigger.httpStatus}` : trigger.kind);
  // 子页上观测到的拦截标记为 `subpage_*`，在契约层（isWebOriginEntryShareable）即禁止进入任何跨空间共享缓存，
  // 仅保留在本空间 `web_origins`（M4：两阶段冷却，首次 6–24h，首页恢复 LIVE 后子页再次被拦升 cf>=2 锁 72h）。
  const detail =
    trigger.scope === 'subpage' && !rawDetail.startsWith('subpage_')
      ? `subpage_${rawDetail}`
      : rawDetail;
  return finalizeEntry({
    kind: previous?.kind ?? 'primary',
    regionTag: previous?.regionTag,
    seedUrl,
    canonicalOrigin: null,
    entryUrl: null,
    redirectChain: previous?.redirectChain ?? [],
    status: 'HTTP_BLOCKED',
    statusDetail: detail,
    robotsSummary: previous?.robotsSummary,
    previousEntry: previous,
    nowMs,
    preserveSubpageHistory: true,
  });
}

export function buildUpdatedCompanyWebOrigins(
  existing: CompanyWebOriginsAttribute | undefined | null,
  primary: WebOriginEntry,
  nowMs: number,
): CompanyWebOriginsAttribute {
  const candidate: CompanyWebOriginsAttribute = {
    schemaVersion: WEB_ORIGINS_SCHEMA_VERSION,
    primary,
    ...(existing?.alternates?.length ? { alternates: existing.alternates } : {}),
  };
  return (
    mergeCompanyWebOrigins(existing, candidate, nowMs) ??
    sanitizeWebOriginsNamespace(candidate) ??
    candidate
  );
}

const buildUpdatedWebOrigins = buildUpdatedCompanyWebOrigins;

/** 判断规范入口解析是否通过裸域技术失败后的 `www.` 回退定位到了 `www.<domain>`。 */
export function didWebOriginUseWwwFallback(entry: WebOriginEntry | undefined | null): boolean {
  if (!entry || entry.status !== 'LIVE' || !entry.canonicalOrigin) return false;
  const firstHop = entry.redirectChain[0];
  if (!firstHop || firstHop.status !== 0) return false;
  const seedHost = URL.parse(entry.seedUrl)?.hostname.toLowerCase();
  const canonicalHost = URL.parse(entry.canonicalOrigin)?.hostname.toLowerCase();
  return Boolean(seedHost && canonicalHost && canonicalHost === `www.${seedHost}`);
}

const defaultSingleflight = new WebOriginSingleflight();

/**
 * 面向买家 `CanonicalCompany` 的统一规范网站入口读写门面：
 * 1. 先检查当前空间禁联（绝不把禁联结果写进跨空间缓存或污染站点状态）；
 * 2. 读取 `attributes.web_origins`（未过期且非 forceRefresh 时 0 请求返回）；
 * 3. 标准裸域未命中时，经进程内 Singleflight + 跨空间零 PII 共享缓存合并（只合并客观结果）；
 * 4. 仍未命中则调用 `resolveWebOriginFromSeed` 完成单次解析，分别按本空间历史写回租户 DB，
 *    按共享条目自身历史写入跨空间缓存（仅允许客观终态白名单）。
 */
export async function ensureCompanyWebOrigin(
  input: EnsureCompanyWebOriginInput,
): Promise<EnsureCompanyWebOriginResult> {
  const deps = input.dependencies;
  assertBrokerEgressDependencies(deps);

  const nowMs = (deps.now ?? Date.now)();
  deps.signal?.throwIfAborted();

  // 租户禁联前置闸：任何缓存读取与网络探测前先检查本空间禁联
  if (deps.authorizeExternalAction) {
    try {
      const allowed = await deps.authorizeExternalAction();
      deps.signal?.throwIfAborted();
      if (allowed !== true) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (isWorkspaceActionDeniedError(error)) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      throw error;
    }
  }

  let existingWebOrigins = sanitizeWebOriginsNamespace(input.existingWebOrigins);
  let dbWebsiteUrl: string | null = null;
  let detectedImportedBuyer: boolean | undefined = input.isImportedBuyer;
  const hasFreshPassedCache =
    !input.forceRefresh &&
    Boolean(existingWebOrigins) &&
    isWebOriginEntryFresh(existingWebOrigins!.primary, nowMs);
  if (
    input.prisma &&
    input.workspaceId &&
    input.companyId &&
    (!hasFreshPassedCache || !input.seedUrl)
  ) {
    const loaded = await input.prisma.withWorkspace(input.workspaceId, (tx) =>
      loadCompanyWebOriginsFromDb(tx, input.workspaceId!, input.companyId!),
    );
    if (loaded?.suppressed) {
      return { kind: 'suppressed', reason: 'suppression_action_gate' };
    }
    if (loaded) {
      existingWebOrigins ??= loaded.webOrigins;
      dbWebsiteUrl = loaded.websiteUrl;
      if (detectedImportedBuyer === undefined) {
        detectedImportedBuyer = loaded.isImportedBuyer;
      }
    }
  }

  const effectiveSeedInput = input.seedUrl ?? dbWebsiteUrl;
  const seedInfo = resolveSeedUrl(input.domain, effectiveSeedInput);
  const canReadSharedCache =
    Boolean(input.sharedCache) &&
    seedInfo.isStandardApexSeed &&
    input.skipSharedCache !== true &&
    detectedImportedBuyer !== true;
  const canWriteSharedCache = canReadSharedCache && detectedImportedBuyer === false;

  // 1. 命中本空间持久化缓存（有效期内零出网）
  if (
    !input.forceRefresh &&
    existingWebOrigins &&
    isWebOriginEntryFresh(existingWebOrigins.primary, nowMs) &&
    (!seedInfo.siteDomain ||
      registrableSiteDomain(existingWebOrigins.primary.seedUrl) === seedInfo.siteDomain)
  ) {
    return {
      kind: 'resolved',
      entry: existingWebOrigins.primary,
      webOrigins: existingWebOrigins,
      source: 'persisted_cache',
    };
  }

  const persistToWorkspaceDb = async (
    nextWebOrigins: CompanyWebOriginsAttribute,
  ): Promise<boolean> => {
    if (!input.prisma || !input.workspaceId || !input.companyId) return true;
    return input.prisma.withWorkspace(input.workspaceId, (tx) =>
      saveCompanyWebOriginsToDb(tx, input.workspaceId!, input.companyId!, nextWebOrigins),
    );
  };

  // 2. 纯裸域标准探测查跨空间零 PII 共享缓存（S1：已过期的本空间旧条目由新鲜共享条目覆盖）
  if (canReadSharedCache && !input.forceRefresh && seedInfo.siteDomain) {
    const cachedEntry = await input.sharedCache!.get(seedInfo.siteDomain, nowMs);
    if (cachedEntry) {
      const nextWebOrigins = buildUpdatedWebOrigins(existingWebOrigins, cachedEntry, nowMs);
      const saved = await persistToWorkspaceDb(nextWebOrigins);
      if (!saved) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      return {
        kind: 'resolved',
        entry: nextWebOrigins.primary,
        webOrigins: nextWebOrigins,
        source: 'shared_cache',
      };
    }
  }

  // 3. Singleflight 并发合并实时探测（M7：不带本空间 previousEntry，且只合并客观可共享结果；M2：未证实非导入买家不走跨空间 singleflight）
  const sf = input.singleflight === null ? null : (input.singleflight ?? defaultSingleflight);
  const sfKey =
    seedInfo.isStandardApexSeed &&
    input.skipSharedCache !== true &&
    detectedImportedBuyer === false &&
    seedInfo.siteDomain
      ? `shared:${seedInfo.siteDomain}`
      : `ws:${input.workspaceId ?? 'anon'}:${seedInfo.seedUrl ?? input.domain}`;

  const excludeFromTier2EgressHealth = Boolean(
    input.excludeFromTier2EgressHealth ||
      existingWebOrigins?.primary.status === 'HTTP_BLOCKED' ||
      isWebOriginDueForBlockedRetry(existingWebOrigins?.primary, nowMs),
  );
  const runProbe = async (): Promise<ResolveWebOriginFromSeedResult> =>
    resolveWebOriginFromSeed({
      domain: input.domain,
      seedUrl: effectiveSeedInput,
      prefetchHomepageHtml: input.prefetchHomepageHtml,
      ...(input.enableTier2Fallback ? { enableTier2Fallback: true } : {}),
      ...(existingWebOrigins?.primary.status === 'LIVE' ? { previouslyLive: true } : {}),
      ...(excludeFromTier2EgressHealth ? { excludeFromTier2EgressHealth: true } : {}),
      ...(input.tier2Context ? { tier2Context: input.tier2Context } : {}),
      dependencies: deps,
    });

  let probeResult: ResolveWebOriginFromSeedResult;
  let coalesced = false;
  try {
    if (sf && !input.forceRefresh) {
      const sfOutcome = await sf.run(sfKey, runProbe, deps.signal, {
        canCoalesceResult: (outcome) => isWebOriginEntryShareable(outcome.entry),
      });
      probeResult = sfOutcome.value;
      coalesced = sfOutcome.coalesced;
    } else {
      probeResult = await runProbe();
    }
  } catch (error) {
    deps.signal?.throwIfAborted();
    if (isWorkspaceActionDeniedError(error)) {
      return { kind: 'suppressed', reason: 'suppression_action_gate' };
    }
    throw error;
  }

  // 本空间记录按本空间自身历史累计 consecutiveFailures 并落库（再次过租户禁联门）
  const workspaceEntry = applyFailureHistory(probeResult.entry, existingWebOrigins?.primary, nowMs);
  const nextWebOrigins = buildUpdatedWebOrigins(existingWebOrigins, workspaceEntry, nowMs);
  const saved = await persistToWorkspaceDb(nextWebOrigins);
  if (!saved) {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }

  // 仅当纯裸域标准探测、非单飞 follower、确认非导入买家且产出客观可共享终态时，按共享条目自身历史写入跨空间缓存（M2/M7）
  if (
    !coalesced &&
    canWriteSharedCache &&
    seedInfo.siteDomain &&
    isWebOriginEntryShareable(probeResult.entry)
  ) {
    const previousShared =
      (await input.sharedCache!.getHistoryEntry?.(seedInfo.siteDomain, nowMs)) ??
      (await input.sharedCache!.get(seedInfo.siteDomain, nowMs));
    const sharedEntry = applyFailureHistory(
      probeResult.entry,
      previousShared ?? undefined,
      nowMs,
      { preserveSubpageHistory: false },
    );
    await input.sharedCache!.set(seedInfo.siteDomain, sharedEntry, nowMs);
  }

  return {
    kind: 'resolved',
    entry: nextWebOrigins.primary,
    webOrigins: nextWebOrigins,
    source: coalesced ? 'shared_cache' : 'live_probe',
    // 跨空间并发合并（coalesced）只共享零 PII 的 WebOriginEntry，绝不跨空间传递原始 HTML。
    ...(!coalesced && probeResult.prefetchedHomepage
      ? { prefetchedHomepage: probeResult.prefetchedHomepage }
      : {}),
    ...(!coalesced && probeResult.tier2RescuedPages
      ? { tier2RescuedPages: probeResult.tier2RescuedPages }
      : {}),
  };
}

/**
 * 有效期内下游抓取失败后的被动处理：
 * - 若遇到 401/403/429 或 WAF 挑战：严禁重解析换主机，直接记为 `HTTP_BLOCKED`（冷却 3 天）并停止；
 * - 若遇到连接/DNS/TLS 失败、404/410 或跨 Origin 301/308：每个可注册域单次运行最多被动重解析 1 次。
 */
export async function reResolveCompanyWebOriginOnFailure(
  input: ReResolveOnFailureInput,
): Promise<EnsureCompanyWebOriginResult> {
  const deps = input.dependencies;
  assertBrokerEgressDependencies(deps);

  const nowMs = (deps.now ?? Date.now)();
  deps.signal?.throwIfAborted();

  if (input.trigger.kind === 'suppressed') {
    return { kind: 'suppressed', reason: 'suppression_action_gate' };
  }

  if (deps.authorizeExternalAction) {
    try {
      const allowed = await deps.authorizeExternalAction();
      deps.signal?.throwIfAborted();
      if (allowed !== true) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
    } catch (error) {
      deps.signal?.throwIfAborted();
      if (isWorkspaceActionDeniedError(error)) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      throw error;
    }
  }

  const existing = sanitizeWebOriginsNamespace(input.existingWebOrigins);
  const seedInfo = resolveSeedUrl(input.domain, input.seedUrl);

  // 反例锁死：401/403/429/WAF 直接转 HTTP_BLOCKED 停手，零重探请求
  if (isHttpBlockTrigger(input.trigger)) {
    let resolvedExisting = existing;
    let detectedImportedBuyer: boolean | undefined = input.isImportedBuyer;
    if (
      input.prisma &&
      input.workspaceId &&
      input.companyId &&
      (!resolvedExisting || (input.trigger.scope !== 'subpage' && detectedImportedBuyer === undefined))
    ) {
      const loaded = await input.prisma.withWorkspace(input.workspaceId, (tx) =>
        loadCompanyWebOriginsFromDb(tx, input.workspaceId!, input.companyId!),
      );
      if (loaded?.suppressed) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
      if (loaded) {
        resolvedExisting ??= loaded.webOrigins;
        if (detectedImportedBuyer === undefined) {
          detectedImportedBuyer = loaded.isImportedBuyer;
        }
      }
    }
    const blockedEntry = buildObservedHttpBlockedEntry(
      resolvedExisting?.primary,
      input.domain,
      input.trigger,
      nowMs,
    );
    const nextWebOrigins = buildUpdatedWebOrigins(resolvedExisting, blockedEntry, nowMs);
    if (input.prisma && input.workspaceId && input.companyId) {
      const saved = await input.prisma.withWorkspace(input.workspaceId, (tx) =>
        saveCompanyWebOriginsToDb(tx, input.workspaceId!, input.companyId!, nextWebOrigins),
      );
      if (!saved) {
        return { kind: 'suppressed', reason: 'suppression_action_gate' };
      }
    }
    if (
      input.trigger.scope !== 'subpage' &&
      input.sharedCache &&
      seedInfo.isStandardApexSeed &&
      seedInfo.siteDomain &&
      input.skipSharedCache !== true &&
      detectedImportedBuyer === false &&
      isWebOriginEntryShareable(blockedEntry)
    ) {
      const previousShared =
        (await input.sharedCache.getHistoryEntry?.(seedInfo.siteDomain, nowMs)) ??
        (await input.sharedCache.get(seedInfo.siteDomain, nowMs));
      const sharedBlockedEntry = applyFailureHistory(
        blockedEntry,
        previousShared ?? undefined,
        nowMs,
        { preserveSubpageHistory: false },
      );
      await input.sharedCache.set(seedInfo.siteDomain, sharedBlockedEntry, nowMs);
    }
    return {
      kind: 'resolved',
      entry: nextWebOrigins.primary,
      webOrigins: nextWebOrigins,
      source: 'persisted_cache',
    };
  }

  if (!shouldTriggerPassiveReResolve(input.trigger)) {
    if (existing) {
      return {
        kind: 'resolved',
        entry: existing.primary,
        webOrigins: existing,
        source: 'persisted_cache',
      };
    }
    return ensureCompanyWebOrigin(input);
  }

  const domainGuardKey = seedInfo.siteDomain ?? input.domain.trim().toLowerCase();
  if (input.reResolvedDomains?.has(domainGuardKey) && existing) {
    return {
      kind: 'resolved',
      entry: existing.primary,
      webOrigins: existing,
      source: 'persisted_cache',
    };
  }
  input.reResolvedDomains?.add(domainGuardKey);

  return ensureCompanyWebOrigin({
    ...input,
    forceRefresh: true,
  });
}

type ResolverCallInput<
  TBase extends { readonly dependencies: WebOriginResolverDependencies },
  TDefaultDeps extends WebOriginResolverDependencies | undefined,
> = TDefaultDeps extends WebOriginResolverDependencies
  ? Omit<TBase, 'dependencies'> & { readonly dependencies?: Partial<WebOriginResolverDependencies> }
  : TBase;

/**
 * 面向类式依赖注入的轻量封装，供 Nest/Worker 服务或测试复用共享缓存与 Singleflight：
 * 构造时若未提供完整 `defaultDependencies`，则每次调用都必须在类型层显式传入必填的 Broker 依赖（M8）。
 */
export class CompanyWebOriginResolver<
  TDefaultDeps extends WebOriginResolverDependencies | undefined = undefined,
> {
  readonly sharedCache: WebOriginSharedCache | null;
  readonly singleflight: WebOriginSingleflight;
  readonly defaultDependencies: TDefaultDeps;

  constructor(
    options: {
      readonly sharedCache?: WebOriginSharedCache | null;
      readonly singleflight?: WebOriginSingleflight;
      readonly defaultDependencies?: TDefaultDeps;
    } = {},
  ) {
    this.sharedCache = options.sharedCache ?? null;
    this.singleflight = options.singleflight ?? new WebOriginSingleflight();
    this.defaultDependencies = options.defaultDependencies as TDefaultDeps;
  }

  resolveFromSeed(
    input: ResolverCallInput<ResolveWebOriginFromSeedInput, TDefaultDeps>,
  ): Promise<ResolveWebOriginFromSeedResult> {
    return resolveWebOriginFromSeed({
      ...input,
      dependencies: mergeResolverDependencies(this.defaultDependencies, input.dependencies),
    });
  }

  ensureCompanyOrigin(
    input: ResolverCallInput<EnsureCompanyWebOriginInput, TDefaultDeps>,
  ): Promise<EnsureCompanyWebOriginResult> {
    return ensureCompanyWebOrigin({
      ...input,
      sharedCache: input.sharedCache === undefined ? this.sharedCache : input.sharedCache,
      singleflight: input.singleflight === undefined ? this.singleflight : input.singleflight,
      dependencies: mergeResolverDependencies(this.defaultDependencies, input.dependencies),
    });
  }

  reResolveOnFailure(
    input: ResolverCallInput<ReResolveOnFailureInput, TDefaultDeps>,
  ): Promise<EnsureCompanyWebOriginResult> {
    return reResolveCompanyWebOriginOnFailure({
      ...input,
      sharedCache: input.sharedCache === undefined ? this.sharedCache : input.sharedCache,
      singleflight: input.singleflight === undefined ? this.singleflight : input.singleflight,
      dependencies: mergeResolverDependencies(this.defaultDependencies, input.dependencies),
    });
  }
}
