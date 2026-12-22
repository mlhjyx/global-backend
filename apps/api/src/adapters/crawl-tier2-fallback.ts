import { setTimeout as sleepDelay } from 'node:timers/promises';
import {
  classifyAntiBotResponse,
  hasJsCookieRefreshChallenge,
  isCrossSiteCaptchaHost,
  type AntiBotClassification,
} from './anti-bot-classifier';
import {
  EgressBlockedError,
  ExternalHttpActionDeniedError,
  requestPublicHttp,
  type DispatchPhysicalWire,
  type PublicHttpRedirectContext,
  type PublicHttpResponse,
} from './guarded-http';
import { isPdfDocumentUrl } from './pdf-url-guard';
import { cachedRobotsRule, evaluateRobotsAccess, type RobotsAccessDecision } from './robots';
import { matchedRobotsExceptionDomain } from './robots-allowlist';
import {
  isAdmissibleSameSiteRedirect,
  isCompanyWebsiteEvidenceUrl,
  isLocalOrNonPublicHostName,
  registrableSiteDomain,
  rewriteSameSiteHttpRedirectToHttps,
} from './same-site-redirect';
import { assessStaticPage, RENDER_REASON } from './static-page-evidence';
import { resolvePublicHttpUrl, type PublicUrlResolver } from './url-guard';
import { isChinesePeerCompanyCandidate } from '../discovery/company-normalization';
import { extractStatutoryDirectorsFromHtml } from '../discovery/impressum/statutory-director-extract';
import { isSharedOrNonCompanyDomain } from '../discovery/shared-company-domains';
import { remainingFetchBudget } from '../discovery/streaming/fetch-deadline';
import {
  extractHtmlChannelsAndLinks,
  extractTitle,
  extractVisibleBodyText,
  isPdfBodyContent,
} from '../discovery/streaming/raw-html-parser';
import { isHomepageOrLocaleRootPath } from '../discovery/web-origin/web-origin-contract';
import {
  isCrawlBrowserIdentityFallbackEnabled,
  resolveCrawlTier2ExcludedDomains,
  TIER2_MAX_PAGES_PER_DOMAIN,
  type CrawlTier2HealthSnapshot,
  type CrawlTier2Store,
  type MajorWafVendor,
} from '../execution-limits/crawl-tier2-store';
import {
  RateLimitAcquireTimeoutError,
  RateLimitStoreUnavailableError,
} from '../execution-limits/redis-rate-limit-store';
import { isHardWafOrErrorText, isWafOrStubWebsiteSummary } from '../shared-facts';

/**
 * 第二档桌面浏览器导航头（对齐 R4 实测 Chrome 157 口径，零 TLS 指纹篡改，走同一 `requestPublicHttp` 受控栈）。
 */
export const TIER2_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' as const;

const TIER2_BROWSER_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7' as const;

const TIER2_BROWSER_SEC_CH_UA =
  '"Google Chrome";v="157", "Chromium";v="157", "Not_A Brand";v="24"' as const;

const TIER2_PAGE_MAX_BYTES = 3_000_000;
const TIER2_DEFAULT_TIMEOUT_MS = 12_000;
/** 主控裁定：第二档跟随同站跳转最多 2 跳（单页最多 3 次物理请求），超 2 跳即停。 */
export const TIER2_MAX_REDIRECT_HOPS = 2 as const;
/** 建议 2：预留至少 3 秒网络读取预算；剩余时间不够等待页间隔加 3 秒时直接跳过，避免浪费 7 天锁或丢弃第 1 页。 */
const TIER2_MIN_PAGE_FETCH_BUDGET_MS = 3_000;
const TIER2_WAF_STUB_MAX_VISIBLE_CHARS = 1_500;
const TIER2_EMPTY_SPA_MAX_VISIBLE_CHARS = 100;

const UNIVERSAL_EXCLUDED_TIER2_SUFFIXES: readonly string[] = [
  'linkedin.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
  'youtube.com', 'tiktok.com', 'xing.com', 'pinterest.com', 'reddit.com',
  'wikipedia.org', 'wikidata.org', 'wikimedia.org', 'bloomberg.com', 'reuters.com',
  'zoominfo.com', 'apollo.io', 'rocketreach.co', 'signalhire.com', 'lusha.com',
  'glassdoor.com', 'indeed.com', 'opencorporates.com', 'yelp.com', 'trustpilot.com',
  'amazon.com', 'alibaba.com', '1688.com', 'made-in-china.com', 'globalsources.com',
  'tradekey.com', 'ec21.com', 'google.com', 'bing.com', 'yahoo.com', 'baidu.com',
  'qcc.com', 'qichacha.com', 'tianyancha.com', 'europa.eu',
];

/**
 * 条件三纵深拦截表（按类别覆盖）：
 * 1. 所有第三方验证码脚本域与调用 API（reCAPTCHA v2/v3/Enterprise、hCaptcha、Turnstile、GeeTest、Arkose/FunCaptcha、
 *    FriendlyCaptcha、MTCaptcha、Lemin、CaptchaFox、Altcha、Prosopo、Tencent/Aliyun CAPTCHA、AWS WAF Captcha、
 *    DataDome、PerimeterX/HUMAN、Radware/ShieldSquare）；
 * 2. 常见反爬/WAF 挑战服务商特征（Cloudflare、DDoS-Guard、AWS WAF、Imperva/Incapsula、Vercel、Akamai Challenge、
 *    Kasada、PerimeterX、Shape/F5、Sucuri、Radware、Queue-it、Qrator、StormWall、Bunny Shield、Anubis/GoAway、
 *    StackPath/SiteLock、BitMitigate/BlazingFast、Aliyun/Tencent/Wangsu WAF）；
 * 3. 通用浏览器/JS/Cookie 校验提示文案（脚本写 Cookie 后刷新由线性时间 `hasJsCookieRefreshChallenge` 独立检测）。
 */
const TIER2_DISQUALIFYING_CHALLENGE_BODY_RE =
  /(?:\/cdn-cgi\/challenge-platform|_cf_chl_opt|\bcf-chl-widget\b|\bcf-challenge\b|\bcf-turnstile\b|challenges\.cloudflare\.com\/turnstile|\bturnstile\.(?:render|execute)\b|\bg-recaptcha\b|(?:google\.com|gstatic\.com|recaptcha\.net)\/recaptcha\/(?:api|enterprise)\.js|\/recaptcha\/(?:api|enterprise)\.js|\bgrecaptcha(?:\.enterprise)?\.(?:ready|execute|render|getResponse)\b|\bh-captcha\b|(?:js\.|newassets\.|assets\.)?hcaptcha\.com\/|\bhcaptcha\.(?:render|execute|getResponse)\b|(?:static|api|gcaptcha4?)\.geetest\.com|\binitGeetest4?\b|\bgeetest_(?:captcha|challenge)\b|(?:client-api|cdn)\.arkoselabs\.com|\barkoselabs\b|funcaptcha\.com|\bFunCaptcha\b|friendlycaptcha\.(?:com|eu)\/|\bfrc-captcha\b|service\.mtcaptcha\.com\/|\bmtcaptcha\b|api\.leminnow\.com\/|\blemin-cropped-captcha\b|captchafox\.com\/|\baltcha-widget\b|prosopo\.io\/|turing\.captcha\.qcloud\.com|captcha\.gtimg\.com|o\.alicdn\.com\/captcha-frontend\/|g\.alicdn\.com\/AWSC\/AWSC\/awsc\.js|\bAliyunCaptcha\b|\bTencentCaptcha\b|captcha-delivery\.com|validate\.perfdrive\.com|\bshieldsquare\s+captcha\b|\bradware\s+captcha\b|\.awswaf\.com\/[^"'\s>]{1,120}\/(?:challenge|captcha)\.js|token\.awswaf\.com|\bAwsWafIntegration\b|\bAwsWafCaptcha\b|\baws-waf-captcha\b|\/\.well-known\/ddos-guard\/|check\.ddos-guard\.net|ddos-guard\.net\/js-sdk|\bddg_l1_|_incapsula_resource|\breese84\b|\bpardon\s+our\s+interruption\b|vercel\s+security\s+checkpoint|\/_vercel\/security\/|sec-if-cpt-container|\/_sec\/cp_challenge\/|\bsec-cpt\b|\/_sec\/verify|\bbm-verify\b|\bKPSDK\b|\/ips\.js(?:[?"'\s>]|$)|_pxcaptcha|\bpx-captcha\b|captcha\.px-(?:cdn|cloud)\.net|client\.px-cloud\.net|\/_px[a-z0-9_-]{1,32}\/init\.js|\bwindow\._pxAppId\b|\bTSPD\/101\b|\/TSPD\/|\b_imp_apg_r_\b|\bf5_cspm\b|\bsucuri_cloudproxy_js\b|\bsucuri_cloudproxy_uuid|\b__uzma\b|\/uzm\.js|queue-it\.net\/|queueclient\.min\.js|\bqrator_jsr\b|\bqrator_jsid\b|stormwall\.pro|\bswp_cookie\b|bunny\.net\/shield|\bbunny[-_]shield\b|\banubis_challenge\b|\bgoaway-challenge\b|\bsitelock_challenge\b|\bsp-challenge\b|blazingfast\.io|\bbitmitigate\b|\bacw_sc__v2\b|\beo_challenge\b|\byjs_js_challenge\b|making\s+sure\s+you(?:'|’)?re\s+not\s+a\s+bot|making\s+sure\s+you\s+are\s+not\s+a\s+bot|checking\s+your\s+(?:browser|request)|\bsicherheits[üu]berpr[üu]fung\b|\bestablishing\s+a\s+secure\s+connection\b|enable\s+javascript\s+and\s+cookies(?:\s+to\s+continue)?|javascript\s+and\s+cookies\s+must\s+be\s+enabled|please\s+enable\s+cookies\s+and\s+javascript|please\s+wait\s+while\s+we\s+verify\s+your\s+request)/iu;

export type CrawlTier2AuditEvent =
  | 'admitted'
  | 'skipped'
  | 'page_fetched'
  | 'secondary_blocked_14d'
  | 'kill_switch_tripped';

/**
 * 严格零 PII 结构化审计日志字段（规格 §2.5（6））：
 * 零正文、零邮箱、零人名、零带参路径。
 */
export interface CrawlTier2AuditRecord {
  readonly event: CrawlTier2AuditEvent;
  readonly registrableDomain: string;
  readonly workspaceId: string | null;
  readonly runId: string | null;
  readonly honestStatus: number | null;
  readonly wafVendorHint: string | null;
  readonly robotsBasis: '200_allowed' | '404_absent' | null;
  readonly crawlDelayMs: number | null;
  readonly pageSlot: 1 | 2 | null;
  readonly pageRole: 'homepage' | 'contact_legal' | null;
  readonly httpStatus: number | null;
  readonly outcome: string;
  readonly yieldedCompanyChannelCount: number;
  readonly yieldedNamedContactCount: number;
  readonly cooldownDays: 7 | 14 | null;
  readonly egressBaselineBlockRate: number | null;
  readonly egressWindowBlockRate: number | null;
  readonly tier2SecondaryBlockRate: number | null;
}

export interface Tier2CompanyContext {
  readonly country?: string | null;
  readonly companyAttributes?: unknown;
  readonly excluded?: boolean;
  readonly excludedDomains?: readonly string[];
  readonly workspaceTargetCountries?: readonly string[];
  readonly targetMarketLabels?: readonly string[];
}

export interface Tier2FetchedPage {
  readonly html: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly fetchedAt: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type Tier2FallbackExecutionResult =
  | {
      readonly kind: 'rescued';
      readonly homepage: Tier2FetchedPage;
      readonly contactLegal?: Tier2FetchedPage;
      readonly yieldedCompanyChannelCount: number;
      readonly yieldedNamedContactCount: number;
    }
  | {
      readonly kind: 'secondary_blocked';
      readonly blockedPageSlot: 1 | 2;
      readonly reason: string;
      readonly httpStatus?: number;
      /** 仅在第 1 页已成功、第 2 页遭遇二次封禁时保留已合法取得的第 1 页内容。 */
      readonly homepage?: Tier2FetchedPage;
    }
  | {
      readonly kind: 'skipped';
      readonly reason: string;
    };

export interface Tier2StaticAdmissionResult {
  readonly eligible: boolean;
  readonly reason: string;
  readonly robotsBasis?: '200_allowed' | '404_absent';
  readonly wafVendorHint?: string;
}

class Tier2SecondaryBlockRedirectError extends Error {
  constructor(readonly reason: string, readonly httpStatus?: number) {
    super(`tier2_secondary_block_redirect:${reason}`);
    this.name = 'Tier2SecondaryBlockRedirectError';
  }
}

class Tier2RedirectStopError extends Error {
  constructor(readonly reason: string) {
    super(`tier2_redirect_stop:${reason}`);
    this.name = 'Tier2RedirectStopError';
  }
}

class Tier2WireGateError extends Error {
  constructor(readonly reason: string) {
    super(`tier2_wire_gate:${reason}`);
    this.name = 'Tier2WireGateError';
  }
}

/**
 * 必修 1：只有首页 `/` 或短语种/地区根路径（如 `/en/`、`/de-de/`）且无查询串的入口才能触发第二档；
 * 任何带业务子路径（如 `/products/widget`）或带 `?query` 的入口一律禁止触发。
 */
export function isTier2EligibleHomepageSeedUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return false;
  }
  if (parsed.search !== '') {
    return false;
  }
  return isHomepageOrLocaleRootPath(parsed.pathname || '/');
}

function readHeaderLower(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const direct = headers[name];
  if (typeof direct === 'string') return direct.trim().toLowerCase();
  if (Array.isArray(direct) && typeof direct[0] === 'string') return direct[0].trim().toLowerCase();
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (typeof v === 'string') return v.trim().toLowerCase();
    if (Array.isArray(v) && typeof v[0] === 'string') return v[0].trim().toLowerCase();
  }
  return undefined;
}

function hasHeaderWithPrefix(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  prefix: string,
): boolean {
  if (!headers) return false;
  const lower = prefix.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (!k.toLowerCase().startsWith(lower)) continue;
    if (typeof v === 'string' && v.length > 0) return true;
    if (Array.isArray(v) && v.length > 0) return true;
  }
  return false;
}

function sanitizeAuditToken(raw: string | null | undefined, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\?.*$/u, '')
    .slice(0, maxLen);
  if (!cleaned || cleaned.includes('@')) return null;
  return cleaned;
}

function roundRate(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(6));
}

export function buildTier2BrowserHeaders(options?: {
  readonly secFetchSite?: 'none' | 'same-origin' | 'same-site';
}): Record<string, string> {
  return {
    'User-Agent': TIER2_BROWSER_USER_AGENT,
    Accept: TIER2_BROWSER_ACCEPT,
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Upgrade-Insecure-Requests': '1',
    'Sec-CH-UA': TIER2_BROWSER_SEC_CH_UA,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': options?.secFetchSite ?? 'none',
    'Sec-Fetch-User': '?1',
  };
}

/** 识别停手线 1 关注的两大类网关池中的四大网关（Cloudflare / Akamai / CloudFront / Azure）。 */
export function detectMajorWafVendor(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  body?: string,
): MajorWafVendor | null {
  const server = readHeaderLower(headers, 'server') ?? '';
  const cfRay = readHeaderLower(headers, 'cf-ray');
  const cfMitigated = readHeaderLower(headers, 'cf-mitigated');
  if (cfRay || cfMitigated || server.includes('cloudflare')) return 'cloudflare';

  const akamaiGrn = readHeaderLower(headers, 'akamai-grn');
  if (akamaiGrn || hasHeaderWithPrefix(headers, 'x-akamai-') || server.includes('akamai')) {
    return 'akamai';
  }

  const amzCfId = readHeaderLower(headers, 'x-amz-cf-id');
  const amznWaf = readHeaderLower(headers, 'x-amzn-waf-action');
  if (amzCfId || amznWaf || server.includes('cloudfront')) return 'cloudfront';

  const azureRef = readHeaderLower(headers, 'x-azure-ref');
  if (azureRef) return 'azure';

  if (body) {
    const slice = body.slice(0, 8_192);
    if (/errors\.edgesuite\.net|reference\s*#[\da-f.]+/iu.test(slice)) return 'akamai';
    if (/generated\s+by\s+cloudfront/iu.test(slice)) return 'cloudfront';
    if (/azure\s+(?:waf|front\s+door)/iu.test(slice)) return 'azure';
    if (/cloudflare\s+ray\s+id|error\s+1020/iu.test(slice)) return 'cloudflare';
  }
  return null;
}

/**
 * 纵深防御校验（条件三）：确认 403 响应零命中任何 JS 挑战、验证码或登录墙特征。
 */
export function hasAnyTier2DisqualifyingChallengeOrCaptcha(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  body?: string,
): boolean {
  const cfMitigated = readHeaderLower(headers, 'cf-mitigated');
  if (cfMitigated) return true;
  const vercelMitigated = readHeaderLower(headers, 'x-vercel-mitigated');
  if (vercelMitigated) return true;
  const amznWaf = readHeaderLower(headers, 'x-amzn-waf-action');
  if (amznWaf === 'challenge' || amznWaf === 'captcha') return true;
  if (hasHeaderWithPrefix(headers, 'x-kpsdk-')) return true;
  if (hasHeaderWithPrefix(headers, 'x-px-')) return true;

  const server = readHeaderLower(headers, 'server') ?? '';
  if (server.includes('ddos-guard')) return true;

  const datadome = readHeaderLower(headers, 'x-datadome');
  const slice = typeof body === 'string' ? body.slice(0, 120_000) : '';
  if (datadome && (!slice || /datadome|captcha-delivery\.com|interstitial/iu.test(slice))) {
    return true;
  }
  if (slice && (TIER2_DISQUALIFYING_CHALLENGE_BODY_RE.test(slice) || hasJsCookieRefreshChallenge(slice))) {
    return true;
  }
  return false;
}

/**
 * 第二档三条件精确机器准入器（规格 §2.5（2），缺一不可）：
 * 1. 诚实身份首页（仅 `/` 或短语种根路径且无查询串）严格为 HTTP 403 且分类为 `STATIC_403`；
 * 2. robots.txt 明确允许 `*` 和 `GlobalBot` 两组（合法非 HTML 200 OK 或明确 404/410）；
 * 3. 零 JS 挑战、验证码或登录墙特征。
 */
export function evaluateTier2StaticAdmission(input: {
  readonly honestStatus: number;
  readonly antiBot: AntiBotClassification;
  readonly robots: RobotsAccessDecision;
  readonly seedUrl?: string;
  readonly finalUrl?: string;
  readonly responseHeaders?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly responseBody?: string;
}): Tier2StaticAdmissionResult {
  if (
    (input.seedUrl !== undefined && !isTier2EligibleHomepageSeedUrl(input.seedUrl)) ||
    (input.finalUrl !== undefined && !isTier2EligibleHomepageSeedUrl(input.finalUrl))
  ) {
    return {
      eligible: false,
      reason: 'non_homepage_seed',
      wafVendorHint: input.antiBot.wafVendorHint,
    };
  }
  if (input.honestStatus !== 403) {
    return { eligible: false, reason: `honest_status_${input.honestStatus}` };
  }
  if (input.antiBot.kind !== 'STATIC_403') {
    return {
      eligible: false,
      reason: `anti_bot_${input.antiBot.kind.toLowerCase()}`,
      wafVendorHint: input.antiBot.wafVendorHint,
    };
  }
  if (
    !input.robots.allowed ||
    !input.robots.robotsExplicitlyAllowed ||
    input.robots.homepageOnly ||
    (input.robots.robotsBasis !== '200_allowed' && input.robots.robotsBasis !== '404_absent')
  ) {
    return {
      eligible: false,
      reason: `robots_not_explicitly_allowed:${input.robots.reason}`,
      wafVendorHint: input.antiBot.wafVendorHint,
    };
  }
  if (hasAnyTier2DisqualifyingChallengeOrCaptcha(input.responseHeaders, input.responseBody)) {
    return {
      eligible: false,
      reason: 'disqualifying_challenge_or_captcha_marker',
      wafVendorHint: input.antiBot.wafVendorHint,
    };
  }
  return {
    eligible: true,
    reason: 'static_403_three_conditions_met',
    robotsBasis: input.robots.robotsBasis,
    wafVendorHint: input.antiBot.wafVendorHint ?? 'unknown',
  };
}

/** 策略与排除名单门禁（B2B 名录、非独立企业平台、中国同行、ICP/环境排除名单）。 */
export function evaluateTier2PolicyExclusions(
  registrableDomain: string,
  context?: Tier2CompanyContext,
  env: NodeJS.ProcessEnv = process.env,
): { readonly allowed: boolean; readonly reason?: string } {
  const domain = registrableDomain.trim().toLowerCase().replace(/^www\./u, '');
  if (!domain) return { allowed: false, reason: 'invalid_domain' };
  if (context?.excluded === true) {
    return { allowed: false, reason: 'excluded_by_caller' };
  }
  if (matchedRobotsExceptionDomain(domain, env)) {
    return { allowed: false, reason: 'excluded_b2b_directory' };
  }
  if (domain.endsWith('.gov') || domain.includes('.gov.')) {
    return { allowed: false, reason: 'excluded_gov_domain' };
  }
  if (UNIVERSAL_EXCLUDED_TIER2_SUFFIXES.some((s) => domain === s || domain.endsWith(`.${s}`))) {
    return { allowed: false, reason: 'excluded_platform_domain' };
  }
  if (isSharedOrNonCompanyDomain(domain)) {
    return { allowed: false, reason: 'excluded_shared_domain' };
  }

  const excludedList = [
    ...(context?.excludedDomains ?? []),
    ...resolveCrawlTier2ExcludedDomains(env),
  ]
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/^www\./u, '').replace(/\/.*$/u, ''))
    .filter(Boolean);
  if (excludedList.some((ex) => domain === ex || domain.endsWith(`.${ex}`))) {
    return { allowed: false, reason: 'excluded_domain_list' };
  }

  if (context && (context.country || context.companyAttributes !== undefined)) {
    const cnVerdict = isChinesePeerCompanyCandidate({
      country: context.country,
      domain,
      attributes: context.companyAttributes,
      workspaceTargetCountries: context.workspaceTargetCountries,
      targetMarketLabels: context.targetMarketLabels,
    });
    if (cnVerdict.isChinesePeer) {
      return { allowed: false, reason: `excluded_chinese_peer:${cnVerdict.reason ?? 'cn'}` };
    }
  }
  return { allowed: true };
}

export function emitCrawlTier2AuditLog(
  record: CrawlTier2AuditRecord,
  onAudit?: (record: CrawlTier2AuditRecord) => void,
): void {
  const clean: CrawlTier2AuditRecord = {
    event: record.event,
    registrableDomain: sanitizeAuditToken(record.registrableDomain, 253) ?? 'unknown',
    workspaceId: sanitizeAuditToken(record.workspaceId, 128),
    runId: sanitizeAuditToken(record.runId, 160),
    honestStatus: record.honestStatus,
    wafVendorHint: sanitizeAuditToken(record.wafVendorHint, 64),
    robotsBasis: record.robotsBasis,
    crawlDelayMs:
      typeof record.crawlDelayMs === 'number' && Number.isFinite(record.crawlDelayMs)
        ? Math.max(0, Math.trunc(record.crawlDelayMs))
        : null,
    pageSlot: record.pageSlot,
    pageRole: record.pageRole,
    httpStatus: record.httpStatus,
    outcome: sanitizeAuditToken(record.outcome, 120) ?? 'unknown',
    yieldedCompanyChannelCount: Math.max(0, Math.trunc(record.yieldedCompanyChannelCount)),
    yieldedNamedContactCount: Math.max(0, Math.trunc(record.yieldedNamedContactCount)),
    cooldownDays: record.cooldownDays,
    egressBaselineBlockRate: roundRate(record.egressBaselineBlockRate),
    egressWindowBlockRate: roundRate(record.egressWindowBlockRate),
    tier2SecondaryBlockRate: roundRate(record.tier2SecondaryBlockRate),
  };
  const line = `[crawl-tier2-audit] ${JSON.stringify(clean)}`;
  if (clean.event === 'kill_switch_tripped') {
    console.warn(line);
  } else {
    console.info(line);
  }
  try {
    onAudit?.(clean);
  } catch {
    /* Audit observer is strictly observational. */
  }
}

function isTier2WafStubHtml(html: string): boolean {
  if (!html) return false;
  const visible = extractVisibleBodyText(html);
  if (visible.length >= TIER2_WAF_STUB_MAX_VISIBLE_CHARS) return false;
  const titleText = extractTitle(html)?.trim();
  if (titleText && isHardWafOrErrorText(titleText)) return true;
  return isWafOrStubWebsiteSummary(visible);
}

function countSameSiteLinks(html: string, baseUrl: string, siteDomain: string): number {
  let count = 0;
  const re = /<a\b[^>]*?\shref\s*=\s*["']([^"'#]+)["']/giu;
  let match: RegExpExecArray | null;
  let scanned = 0;
  while ((match = re.exec(html)) !== null && scanned < 400) {
    scanned += 1;
    const rawHref = match[1]?.trim();
    if (!rawHref || /^(?:mailto:|tel:|javascript:)/iu.test(rawHref)) continue;
    const parsed = URL.parse(rawHref, baseUrl);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) continue;
    if (registrableSiteDomain(parsed) === siteDomain) {
      count += 1;
      if (count >= 2) return count;
    }
  }
  return count;
}

export function classifyTier2PageResponse(
  response: PublicHttpResponse,
  siteDomain: string,
  nowMs = Date.now(),
): { readonly kind: 'ok' | 'secondary_blocked' | 'non_block_error'; readonly reason: string } {
  const antiBot = classifyAntiBotResponse({
    status: response.status,
    headers: response.headers,
    body: response.text,
    url: response.finalUrl,
    nowMs,
  });
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.status === 407 ||
    response.status === 429 ||
    response.status === 451
  ) {
    return { kind: 'secondary_blocked', reason: `http_${response.status}:${antiBot.reason}` };
  }
  if (
    antiBot.kind === 'CAPTCHA_OR_LOGIN_WALL' ||
    antiBot.kind === 'JS_CHALLENGE' ||
    antiBot.kind === 'STATIC_403' ||
    antiBot.kind === 'TRUE_RATE_LIMIT'
  ) {
    return { kind: 'secondary_blocked', reason: `${antiBot.kind.toLowerCase()}:${antiBot.reason}` };
  }
  if (!response.ok) {
    return { kind: 'non_block_error', reason: `http_${response.status}` };
  }
  if (!response.text || isPdfDocumentUrl(response.finalUrl) || isPdfBodyContent(response.text)) {
    return { kind: 'non_block_error', reason: 'empty_or_pdf' };
  }
  const assessed = assessStaticPage(response.text, response.finalUrl);
  if (assessed.decision === 'denied') {
    if (assessed.blockSignal) {
      return { kind: 'secondary_blocked', reason: `static_denied:${assessed.blockSignal}` };
    }
    return { kind: 'non_block_error', reason: 'error_page' };
  }
  if (assessed.decision === RENDER_REASON) {
    return { kind: 'secondary_blocked', reason: 'empty_spa_shell' };
  }
  if (isTier2WafStubHtml(response.text)) {
    return { kind: 'secondary_blocked', reason: 'waf_stub_html' };
  }
  if (
    !assessed.substantive &&
    assessed.visible.length < 1_000 &&
    hasAnyTier2DisqualifyingChallengeOrCaptcha(response.headers, response.text)
  ) {
    return { kind: 'secondary_blocked', reason: 'disqualifying_challenge_or_captcha' };
  }
  const visibleLen = assessed.visible.length;
  if (
    !assessed.substantive &&
    visibleLen < TIER2_EMPTY_SPA_MAX_VISIBLE_CHARS &&
    /<script\b/iu.test(response.text) &&
    countSameSiteLinks(response.text, response.finalUrl, siteDomain) === 0
  ) {
    return { kind: 'secondary_blocked', reason: 'empty_spa_shell_no_links' };
  }
  return { kind: 'ok', reason: 'ok' };
}

function normalizeUrlCompare(raw: string): string {
  const parsed = URL.parse(raw);
  if (!parsed) return raw.trim().toLowerCase().replace(/\/+$/u, '');
  parsed.hash = '';
  return parsed.href.toLowerCase().replace(/\/+$/u, '');
}

/** 仅从第 1 页首页 HTML 内已发现的同站链接中挑选最多 1 个最高价值联系/法务页，绝不盲猜路径。 */
export function selectTier2ContactLegalUrl(
  homepageHtml: string,
  homepageFinalUrl: string,
  registrableDomain: string,
  country?: string | null,
  verifiedOrigins?: readonly string[],
): string | null {
  const channels = extractHtmlChannelsAndLinks(
    homepageHtml,
    homepageFinalUrl,
    registrableDomain,
    country,
    verifiedOrigins,
  );
  const homeNorm = normalizeUrlCompare(homepageFinalUrl);
  const candidates = [
    channels.contactPageUrl,
    channels.statutoryDisclosureUrl,
    channels.impressumUrl,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = URL.parse(candidate);
    if (!parsed || parsed.protocol !== 'https:' || parsed.port) continue;
    if (isPdfDocumentUrl(parsed.href)) continue;
    if (!isAdmissibleSameSiteRedirect(homepageFinalUrl, parsed.href)) continue;
    if (normalizeUrlCompare(parsed.href) === homeNorm) continue;
    return parsed.href;
  }
  return null;
}

function countYieldedFromPages(
  pages: readonly Tier2FetchedPage[],
  registrableDomain: string,
  verifiedOrigins: readonly string[],
  country?: string | null,
): { readonly companyChannelCount: number; readonly namedContactCount: number } {
  const channels = new Set<string>();
  const directors = new Set<string>();
  for (const page of pages) {
    const extracted = extractHtmlChannelsAndLinks(
      page.html,
      page.finalUrl,
      registrableDomain,
      country,
      verifiedOrigins,
    );
    for (const email of extracted.roleEmails) channels.add(`email:${email.trim().toLowerCase()}`);
    for (const phone of extracted.phones) channels.add(`phone:${phone.replace(/\s+/gu, '')}`);
    for (const social of extracted.socialLinks) channels.add(`social:${social.trim().toLowerCase()}`);
    for (const wa of extracted.whatsappNumbers ?? []) {
      channels.add(`whatsapp:${wa.trim().toLowerCase()}`);
    }
    for (const im of extracted.imHandles ?? []) {
      channels.add(`im:${im.channel}:${im.value.trim().toLowerCase()}`);
    }
    if (extracted.supplierPortalUrl) {
      channels.add(`portal:${extracted.supplierPortalUrl.trim().toLowerCase()}`);
    }
    for (const director of extractStatutoryDirectorsFromHtml(page.html, page.finalUrl)) {
      const key = director.name.trim().toLowerCase();
      if (key) directors.add(key);
    }
  }
  return {
    companyChannelCount: channels.size,
    namedContactCount: directors.size,
  };
}

function isRedisUnavailableError(error: unknown): boolean {
  if (error instanceof RateLimitStoreUnavailableError) return true;
  if (error && typeof error === 'object') {
    const rec = error as { name?: unknown; code?: unknown };
    return (
      rec.name === 'RateLimitStoreUnavailableError' ||
      rec.code === 'RATE_LIMIT_STORE_UNAVAILABLE'
    );
  }
  return false;
}

function stripHashHref(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}

export interface ExecuteTier2BrowserFallbackInput {
  readonly registrableDomain: string;
  readonly targetUrl: string;
  readonly honestStatus: number;
  readonly wafVendorHint: string;
  readonly robotsBasis: '200_allowed' | '404_absent';
  readonly crawlDelayMs: number;
  /** 阻塞 1：诚实首页 403 响应完成的时刻，用于在第二档第 1 页前严格等待 max(5s, Crawl-delay) 并接入共享域间隔。 */
  readonly honestFinishedAtMs?: number;
  readonly workspaceId?: string;
  readonly runId?: string;
  readonly companyContext?: Tier2CompanyContext;
  readonly tier2Store?: CrawlTier2Store;
  readonly requestHttp?: typeof requestPublicHttp;
  readonly resolveUrl?: PublicUrlResolver;
  readonly evaluateRobots?: typeof evaluateRobotsAccess;
  readonly reserveRobotsDelay?: (url: string, ms: number, fetchedAt: number) => Promise<void>;
  readonly authorizeExternalAction?: () => Promise<boolean>;
  readonly admitUrl: (url: string) => Promise<void>;
  readonly beforePhysicalWire: () => Promise<void>;
  readonly dispatchPhysicalWire: DispatchPhysicalWire;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly onAudit?: (record: CrawlTier2AuditRecord) => void;
}

/**
 * 第二档受控单次浏览器身份兜底执行器（规格 §2.5）：
 * - 开关关闭或 Redis 不可用时严格 Fail-Closed，0 浏览器请求；
 * - 每次准入前查急停键、7 天单域互斥、每日 200 域、全局并发 <=2 / <=0.2 RPS；
 * - 强制 `disableConnectionPool: true`（`agent: false`）与刚发过 GlobalBot 的连接隔离；
 * - 硬帽最多 2 页（首页 + 首页内发现的 1 个联系/法务页），页间间隔 `max(5s, Crawl-delay)`；
 * - 任一页受阻立即停手并写 14 天冷却，累计满 20 域二次被封率 >50% 自动写急停键熔断。
 */
export async function executeTier2BrowserIdentityFallback(
  input: ExecuteTier2BrowserFallbackInput,
): Promise<Tier2FallbackExecutionResult> {
  const env = input.env ?? process.env;
  const nowFn = input.now ?? Date.now;
  const sleepFn = input.sleep ?? ((ms, signal) => sleepDelay(ms, undefined, { signal }));
  const requestHttp = input.requestHttp ?? requestPublicHttp;
  const resolveUrl = input.resolveUrl ?? resolvePublicHttpUrl;
  const evaluateRobots = input.evaluateRobots ?? evaluateRobotsAccess;
  const timeoutMs = input.timeoutMs ?? TIER2_DEFAULT_TIMEOUT_MS;

  const emitAudit = (
    partial: Omit<
      CrawlTier2AuditRecord,
      'registrableDomain' | 'workspaceId' | 'runId' | 'honestStatus' | 'wafVendorHint' | 'robotsBasis' | 'crawlDelayMs'
    > & { readonly crawlDelayMs?: number | null },
  ): void => {
    emitCrawlTier2AuditLog(
      {
        registrableDomain: input.registrableDomain,
        workspaceId: input.workspaceId ?? null,
        runId: input.runId ?? null,
        honestStatus: input.honestStatus,
        wafVendorHint: input.wafVendorHint,
        robotsBasis: input.robotsBasis,
        crawlDelayMs: partial.crawlDelayMs ?? input.crawlDelayMs,
        ...partial,
      },
      input.onAudit,
    );
  };

  const skip = (
    outcome: string,
    snapshot?: CrawlTier2HealthSnapshot | null,
    pageSlot: 1 | 2 | null = null,
    pageRole: 'homepage' | 'contact_legal' | null = null,
  ): Tier2FallbackExecutionResult => {
    emitAudit({
      event: 'skipped',
      pageSlot,
      pageRole,
      httpStatus: null,
      outcome,
      yieldedCompanyChannelCount: 0,
      yieldedNamedContactCount: 0,
      cooldownDays: null,
      egressBaselineBlockRate: snapshot?.egressBaselineBlockRate ?? null,
      egressWindowBlockRate: snapshot?.egressWindowBlockRate ?? null,
      tier2SecondaryBlockRate: snapshot?.tier2SecondaryBlockRate ?? null,
    });
    return { kind: 'skipped', reason: outcome };
  };

  // 1. 开关硬门禁（默认关闭）
  if (!isCrawlBrowserIdentityFallbackEnabled(env)) {
    return { kind: 'skipped', reason: 'switch_disabled' };
  }

  input.signal?.throwIfAborted();

  // 1b. 必修 1 纵深兜底：只有首页 `/` 或短语种根路径且无查询串的入口才能进入第二档
  if (!isTier2EligibleHomepageSeedUrl(input.targetUrl)) {
    return skip('non_homepage_seed');
  }
  if (!isAdmissibleSameSiteRedirect(`https://${input.registrableDomain}/`, input.targetUrl)) {
    return skip('invalid_homepage_origin');
  }

  // 2. 本空间禁联门与排除名单（0 出网）
  if (input.authorizeExternalAction) {
    try {
      const allowed = await input.authorizeExternalAction();
      input.signal?.throwIfAborted();
      if (allowed !== true) {
        return skip('suppression_action_gate');
      }
    } catch {
      input.signal?.throwIfAborted();
      return skip('suppression_action_gate');
    }
  }

  const exclusion = evaluateTier2PolicyExclusions(
    input.registrableDomain,
    input.companyContext,
    env,
  );
  if (!exclusion.allowed) {
    return skip(exclusion.reason ?? 'excluded');
  }

  try {
    await input.admitUrl(input.targetUrl);
  } catch {
    input.signal?.throwIfAborted();
    return skip('source_policy_denied');
  }

  // 3. Redis Fail-Closed 门禁与预检（Redis 不可用一律视为关闭）
  const store = input.tier2Store;
  if (!store) {
    return skip('redis_unavailable');
  }

  let preflight;
  try {
    preflight = await store.preflight(input.registrableDomain, nowFn());
  } catch (error) {
    if (isRedisUnavailableError(error)) {
      return skip('redis_unavailable');
    }
    return skip('redis_error');
  }
  if (!preflight.allowed) {
    return skip(preflight.reason ?? 'preflight_denied');
  }

  let effectiveCrawlDelayMs = Math.max(0, Math.trunc(input.crawlDelayMs));
  const honestFinishedAtMs =
    typeof input.honestFinishedAtMs === 'number' && Number.isFinite(input.honestFinishedAtMs)
      ? input.honestFinishedAtMs
      : nowFn();
  let lastTier2WireFinishedAtMs = honestFinishedAtMs;

  // 建议 2：在占位与等待前检查剩余调用时间预算，避免不够完成第 1 页却白扣 7 天锁和当日配额
  const page1RequiredGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
  const remainingGapBeforePage1 = Math.max(
    0,
    page1RequiredGapMs - Math.max(0, nowFn() - honestFinishedAtMs),
  );
  if (
    remainingFetchBudget(input.signal, Infinity) <
    remainingGapBeforePage1 + TIER2_MIN_PAGE_FETCH_BUDGET_MS
  ) {
    return skip('insufficient_time_budget');
  }

  const enforceSameDomainGap = async (
    targetUrl: string,
    gapMs: number,
    sinceMs: number,
    useInjectedSleep: boolean,
  ): Promise<void> => {
    if (useInjectedSleep) {
      const elapsed = Math.max(0, nowFn() - sinceMs);
      if (gapMs > elapsed) {
        await sleepFn(gapMs - elapsed, input.signal);
      }
      input.signal?.throwIfAborted();
    }
    if (input.reserveRobotsDelay) {
      await input.reserveRobotsDelay(targetUrl, gapMs, sinceMs);
      input.signal?.throwIfAborted();
    }
    // 若 reserveRobotsDelay 未注入或为离线空桩，仍强制满足本地 max(minPageGapMs, Crawl-delay) 间隔
    const elapsedAfterReserve = Math.max(0, nowFn() - sinceMs);
    if (gapMs > elapsedAfterReserve) {
      await sleepDelay(gapMs - elapsedAfterReserve, undefined, { signal: input.signal });
    }
    input.signal?.throwIfAborted();
  };

  // 阻塞 1：诚实首页返回 403 后，先等 max(5 秒, Crawl-delay) 再发第二档请求，并接入同一套域间隔控制（同域共享时钟）
  try {
    await enforceSameDomainGap(input.targetUrl, page1RequiredGapMs, honestFinishedAtMs, false);
  } catch (error) {
    input.signal?.throwIfAborted();
    if (error instanceof ExternalHttpActionDeniedError) {
      return skip('suppression_action_gate');
    }
    if (isRedisUnavailableError(error)) {
      return skip('redis_unavailable');
    }
    if (error instanceof RateLimitAcquireTimeoutError) {
      return skip('domain_delay_timeout');
    }
    return skip('domain_delay_error');
  }

  interface Tier2WirePermit {
    release: () => Promise<void>;
  }

  const wrapIdempotentRelease = (release: () => Promise<void>): (() => Promise<void>) => {
    let done = false;
    return async () => {
      if (done) return;
      done = true;
      await release().catch(() => undefined);
    };
  };

  // 主控裁定 + 阻塞 2：每一次物理请求（首页、跳转每一跳、第二档期间未缓存 robots、第 2 页）都独立拿 0.2 RPS / 并发 <=2 槽；
  // 拿槽之后、发包之前原子复查急停键并扣减每日物理请求上限，发包结束立即释放槽位。
  const acquireTier2WirePermit = async (): Promise<Tier2WirePermit> => {
    input.signal?.throwIfAborted();
    const rawRelease = await store.acquireSlot(input.signal);
    const release = wrapIdempotentRelease(rawRelease);
    try {
      const gate = await store.consumePhysicalRequest(nowFn());
      if (!gate.allowed) {
        await release();
        throw new Tier2WireGateError(gate.reason ?? 'daily_request_cap_reached');
      }
      return { release };
    } catch (error) {
      await release();
      throw error;
    }
  };

  const tier2RobotsRequest: typeof requestPublicHttp = async (raw, options = {}, deps = {}) => {
    let pendingPermit: Tier2WirePermit | undefined = await acquireTier2WirePermit();
    const consumePermit = async (): Promise<Tier2WirePermit> => {
      if (pendingPermit) {
        const current = pendingPermit;
        pendingPermit = undefined;
        return current;
      }
      return acquireTier2WirePermit();
    };
    try {
      return await requestHttp(
        raw,
        {
          ...options,
          maxRedirects: Math.min(
            options.maxRedirects ?? TIER2_MAX_REDIRECT_HOPS,
            TIER2_MAX_REDIRECT_HOPS,
          ),
        },
        {
          ...deps,
          beforeRedirect: async (nextRaw, ctx) => {
            const hopStartedAt = Date.now();
            const innerDirective = deps.beforeRedirect
              ? await deps.beforeRedirect(nextRaw, ctx)
              : undefined;
            const nextTargetUrl = innerDirective?.rewriteUrl ?? nextRaw;
            const hopGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
            await enforceSameDomainGap(nextTargetUrl, hopGapMs, lastTier2WireFinishedAtMs, false);
            pendingPermit = await acquireTier2WirePermit();
            const waitedMs = Math.max(1, Date.now() - hopStartedAt);
            return {
              ...(innerDirective ?? {}),
              robotsWaitMs: Math.max(innerDirective?.robotsWaitMs ?? 0, waitedMs),
            };
          },
          dispatchPhysicalWire: async <T>(execute: (s?: AbortSignal) => Promise<T>): Promise<T> => {
            const permit = await consumePermit();
            try {
              return await (deps.dispatchPhysicalWire
                ? deps.dispatchPhysicalWire(execute)
                : input.dispatchPhysicalWire(execute));
            } finally {
              lastTier2WireFinishedAtMs = nowFn();
              await permit.release();
            }
          },
        },
      );
    } finally {
      if (pendingPermit) {
        const leftover = pendingPermit;
        pendingPermit = undefined;
        await leftover.release();
      }
    }
  };

  let page1Fetched: Tier2FetchedPage | undefined;
  let verifiedOrigins: readonly string[];
  let page1FinishedAtMs: number;

  const fetchTier2Page = async (
    url: string,
    secFetchSite: 'none' | 'same-origin' | 'same-site',
    initialPermit: Tier2WirePermit,
    page2Origins?: readonly string[],
  ): Promise<PublicHttpResponse> => {
    const startParsed = new URL(url);
    let prevUrl = startParsed;
    const visited = new Set<string>([stripHashHref(startParsed)]);
    let pendingPermit: Tier2WirePermit | undefined = initialPermit;

    const consumePermit = async (): Promise<Tier2WirePermit> => {
      if (pendingPermit) {
        const current = pendingPermit;
        pendingPermit = undefined;
        return current;
      }
      return acquireTier2WirePermit();
    };

    try {
      const response = await requestHttp(
        url,
        {
          method: 'GET',
          headers: buildTier2BrowserHeaders({ secFetchSite }),
          timeoutMs,
          maxBytes: TIER2_PAGE_MAX_BYTES,
          // 主控裁定：第二档跟随同站跳转最多 2 跳（单页最多 3 次物理请求），超过就停
          maxRedirects: TIER2_MAX_REDIRECT_HOPS,
          // 规格 §2.5（3）：强制独立短连接（agent: false），绝不复用刚发过 GlobalBot 请求的长连接
          disableConnectionPool: true,
        },
        {
          scope: undefined,
          signal: input.signal,
          resolver: resolveUrl,
          authorizeExternalAction: input.authorizeExternalAction,
          beforePhysicalWire: input.beforePhysicalWire,
          dispatchPhysicalWire: async <T>(execute: (s?: AbortSignal) => Promise<T>): Promise<T> => {
            const permit = await consumePermit();
            try {
              return await input.dispatchPhysicalWire(execute);
            } finally {
              lastTier2WireFinishedAtMs = nowFn();
              await permit.release();
            }
          },
          beforeRedirect: async (nextRaw: string, ctx?: PublicHttpRedirectContext) => {
            const redirectStartedAt = Date.now();
            if (isCrossSiteCaptchaHost(nextRaw, ctx?.fromUrl ?? prevUrl.href)) {
              throw new Tier2SecondaryBlockRedirectError('cross_site_captcha_redirect', ctx?.status);
            }
            const next = URL.parse(nextRaw);
            if (
              !next ||
              next.username ||
              next.password ||
              (next.protocol !== 'http:' && next.protocol !== 'https:')
            ) {
              throw new Tier2RedirectStopError('invalid_redirect');
            }
            if (isLocalOrNonPublicHostName(next.hostname)) {
              throw new Tier2RedirectStopError('ssrf_blocked');
            }

            let target = next;
            let rewrittenHref: string | undefined;
            if (next.protocol === 'http:') {
              const rewritten = rewriteSameSiteHttpRedirectToHttps(prevUrl, next, 'page');
              if (!rewritten || visited.has(stripHashHref(new URL(rewritten)))) {
                throw new Tier2RedirectStopError('http_redirect_blocked');
              }
              target = new URL(rewritten);
              rewrittenHref = target.href;
            } else {
              if (!isAdmissibleSameSiteRedirect(prevUrl, next)) {
                throw new Tier2RedirectStopError('cross_site_redirect');
              }
              if (visited.has(stripHashHref(next))) {
                throw new Tier2RedirectStopError('redirect_loop');
              }
            }

            // A contact-page redirect cannot establish another company origin.
            if (page2Origins && !isCompanyWebsiteEvidenceUrl(target.href, input.registrableDomain, {
              requireHttps: true, verifiedOrigins: page2Origins,
            })) {
              throw new Tier2RedirectStopError('unverified_contact_redirect');
            }
            await resolveUrl(target.href);
            await input.admitUrl(target.href);

            const hopRobotsCached = cachedRobotsRule(target.origin, nowFn()) !== undefined;
            if (!hopRobotsCached) {
              const preRobotsGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
              await enforceSameDomainGap(target.href, preRobotsGapMs, lastTier2WireFinishedAtMs, false);
            }
            const hopRobots = await evaluateRobots(target.href, {
              signal: input.signal,
              resolve: resolveUrl,
              request: tier2RobotsRequest,
              reserveDelay: input.reserveRobotsDelay,
              authorizeExternalAction: input.authorizeExternalAction,
              beforePhysicalWire: input.beforePhysicalWire,
              dispatchPhysicalWire: input.dispatchPhysicalWire,
              admitUrl: input.admitUrl,
              now: nowFn,
            });
            if (
              !hopRobots.allowed ||
              !hopRobots.robotsExplicitlyAllowed ||
              hopRobots.homepageOnly ||
              (hopRobots.robotsBasis !== '200_allowed' && hopRobots.robotsBasis !== '404_absent')
            ) {
              throw new Tier2RedirectStopError(`redirect_robots_denied:${hopRobots.reason}`);
            }
            if (typeof hopRobots.crawlDelayMs === 'number' && hopRobots.crawlDelayMs > effectiveCrawlDelayMs) {
              effectiveCrawlDelayMs = hopRobots.crawlDelayMs;
            }

            // 同站跳转下一跳前：等待同域间隔 max(5s, Crawl-delay) 并重新获取物理请求槽 + 复查急停键 + 扣减每日物理请求上限
            const hopGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
            await enforceSameDomainGap(target.href, hopGapMs, lastTier2WireFinishedAtMs, false);
            if (input.authorizeExternalAction && (await input.authorizeExternalAction()) !== true) {
              throw new ExternalHttpActionDeniedError();
            }
            pendingPermit = await acquireTier2WirePermit();

            prevUrl = target;
            visited.add(stripHashHref(target));
            const waitedMs = Math.max(1, Date.now() - redirectStartedAt);
            return {
              robotsWaitMs: waitedMs,
              ...(rewrittenHref ? { rewriteUrl: rewrittenHref } : {}),
            };
          },
        },
      );
      // Only the requested URL or the last fully admitted redirect can vouch for
      // the response. A different finalUrl cannot nominate itself as verified.
      const finalUrl = URL.parse(response.finalUrl);
      if (!finalUrl || stripHashHref(finalUrl) !== stripHashHref(prevUrl)) {
        throw new Tier2RedirectStopError('unverified_final_url');
      }
      return response;
    } finally {
      if (pendingPermit) {
        const leftover = pendingPermit;
        pendingPermit = undefined;
        await leftover.release();
      }
    }
  };

  const handleSecondaryBlock = async (
    pageSlot: 1 | 2,
    pageRole: 'homepage' | 'contact_legal',
    httpStatus: number | null,
    reason: string,
    rescuedHome?: Tier2FetchedPage,
  ): Promise<Tier2FallbackExecutionResult> => {
    await store.extendSecondaryBlockCooldown(input.registrableDomain).catch((error: unknown) => {
      console.warn('[crawl-tier2] failed to extend 14d secondary block cooldown in Redis', {
        registrableDomain: input.registrableDomain,
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
    let evalResult;
    try {
      evalResult = await store.recordTier2DomainOutcome({
        registrableDomain: input.registrableDomain,
        secondaryBlocked: true,
        nowMs: nowFn(),
      });
    } catch {
      evalResult = undefined;
    }
    const snap = evalResult?.snapshot;
    emitAudit({
      event: 'secondary_blocked_14d',
      pageSlot,
      pageRole,
      httpStatus,
      outcome: reason,
      yieldedCompanyChannelCount: 0,
      yieldedNamedContactCount: 0,
      cooldownDays: 14,
      egressBaselineBlockRate: snap?.egressBaselineBlockRate ?? null,
      egressWindowBlockRate: snap?.egressWindowBlockRate ?? null,
      tier2SecondaryBlockRate: snap?.tier2SecondaryBlockRate ?? null,
    });
    if (evalResult?.newlyTripped && evalResult.tripReason) {
      emitAudit({
        event: 'kill_switch_tripped',
        pageSlot,
        pageRole,
        httpStatus,
        outcome: evalResult.tripReason,
        yieldedCompanyChannelCount: 0,
        yieldedNamedContactCount: 0,
        cooldownDays: 14,
        egressBaselineBlockRate: snap?.egressBaselineBlockRate ?? null,
        egressWindowBlockRate: snap?.egressWindowBlockRate ?? null,
        tier2SecondaryBlockRate: snap?.tier2SecondaryBlockRate ?? null,
      });
    }
    return {
      kind: 'secondary_blocked',
      blockedPageSlot: pageSlot,
      reason,
      ...(httpStatus !== null ? { httpStatus } : {}),
      ...(rescuedHome ? { homepage: rescuedHome } : {}),
    };
  };

  // 4. 获取第 1 页首跳全局并发 (<=2) 与速率 (<=0.2 RPS) 令牌，原子占位 7 天单域互斥 + 每日硬帽，
  //    并在发包前再次原子核验急停键与每日物理请求上限（阻塞 2）
  let releasePage1Slot: (() => Promise<void>) | undefined;
  try {
    releasePage1Slot = wrapIdempotentRelease(await store.acquireSlot(input.signal));
  } catch (error) {
    input.signal?.throwIfAborted();
    if (isRedisUnavailableError(error)) return skip('redis_unavailable');
    if (error instanceof RateLimitAcquireTimeoutError) return skip('global_rate_limit_timeout');
    return skip('global_rate_limit_error');
  }

  // Page 1 执行块（首跳持全局 slot 直到首跳返回后立刻释放；后续每跳跳转独立申请新槽）
  try {
    let claim;
    try {
      claim = await store.claimAdmission(input.registrableDomain, nowFn());
    } catch (error) {
      if (isRedisUnavailableError(error)) return skip('redis_unavailable');
      return skip('redis_error');
    }
    if (!claim.admitted) {
      return skip(claim.reason ?? 'admission_denied');
    }

    const preSnap = await store.getHealthSnapshot().catch(() => null);
    emitAudit({
      event: 'admitted',
      pageSlot: null,
      pageRole: null,
      httpStatus: null,
      outcome: 'admitted_for_tier2',
      yieldedCompanyChannelCount: 0,
      yieldedNamedContactCount: 0,
      cooldownDays: 7,
      egressBaselineBlockRate: preSnap?.egressBaselineBlockRate ?? null,
      egressWindowBlockRate: preSnap?.egressWindowBlockRate ?? null,
      tier2SecondaryBlockRate: preSnap?.tier2SecondaryBlockRate ?? null,
    });

    // 发包前最后复核禁联门
    if (input.authorizeExternalAction && (await input.authorizeExternalAction()) !== true) {
      return skip('suppression_action_gate', preSnap, 1, 'homepage');
    }

    // 阻塞 2 + 主控裁定：拿槽且过禁联门后、实际发包之前，再读一次急停键并扣减每日物理请求上限
    try {
      const page1Gate = await store.consumePhysicalRequest(nowFn());
      if (!page1Gate.allowed) {
        return skip(page1Gate.reason ?? 'kill_switch_active', preSnap, 1, 'homepage');
      }
    } catch (error) {
      if (isRedisUnavailableError(error)) {
        return skip('redis_unavailable', preSnap, 1, 'homepage');
      }
      return skip('redis_error', preSnap, 1, 'homepage');
    }

    let page1Resp: PublicHttpResponse;
    try {
      page1Resp = await fetchTier2Page(input.targetUrl, 'none', { release: releasePage1Slot });
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof ExternalHttpActionDeniedError) {
        return skip('suppression_action_gate', preSnap, 1, 'homepage');
      }
      if (error instanceof Tier2SecondaryBlockRedirectError) {
        return handleSecondaryBlock(1, 'homepage', error.httpStatus ?? 302, error.reason);
      }
      if (error instanceof Tier2WireGateError) {
        return skip(error.reason, preSnap, 1, 'homepage');
      }
      if (isRedisUnavailableError(error)) {
        return skip('redis_unavailable', preSnap, 1, 'homepage');
      }
      if (error instanceof RateLimitAcquireTimeoutError) {
        return skip('global_rate_limit_timeout', preSnap, 1, 'homepage');
      }
      const errReason =
        error instanceof Tier2RedirectStopError
          ? error.reason
          : error instanceof EgressBlockedError
            ? error.code
            : 'transport_error';
      emitAudit({
        event: 'page_fetched',
        pageSlot: 1,
        pageRole: 'homepage',
        httpStatus: null,
        outcome: errReason,
        yieldedCompanyChannelCount: 0,
        yieldedNamedContactCount: 0,
        cooldownDays: 7,
        egressBaselineBlockRate: preSnap?.egressBaselineBlockRate ?? null,
        egressWindowBlockRate: preSnap?.egressWindowBlockRate ?? null,
        tier2SecondaryBlockRate: preSnap?.tier2SecondaryBlockRate ?? null,
      });
      return { kind: 'skipped', reason: errReason };
    } finally {
      page1FinishedAtMs = nowFn();
      lastTier2WireFinishedAtMs = page1FinishedAtMs;
    }

    const page1Check = classifyTier2PageResponse(page1Resp, input.registrableDomain, nowFn());
    if (page1Check.kind === 'secondary_blocked') {
      return handleSecondaryBlock(1, 'homepage', page1Resp.status, page1Check.reason);
    }
    if (page1Check.kind !== 'ok') {
      emitAudit({
        event: 'page_fetched',
        pageSlot: 1,
        pageRole: 'homepage',
        httpStatus: page1Resp.status,
        outcome: page1Check.reason,
        yieldedCompanyChannelCount: 0,
        yieldedNamedContactCount: 0,
        cooldownDays: 7,
        egressBaselineBlockRate: preSnap?.egressBaselineBlockRate ?? null,
        egressWindowBlockRate: preSnap?.egressWindowBlockRate ?? null,
        tier2SecondaryBlockRate: preSnap?.tier2SecondaryBlockRate ?? null,
      });
      return { kind: 'skipped', reason: page1Check.reason };
    }

    page1Fetched = {
      html: page1Resp.text,
      finalUrl: page1Resp.finalUrl,
      status: page1Resp.status,
      fetchedAt: new Date(nowFn()).toISOString(),
      headers: page1Resp.headers,
    };
    // This origin is local to this recovery, never a persisted LIVE assertion.
    verifiedOrigins = [new URL(page1Fetched.finalUrl).origin];
    const p1Yield = countYieldedFromPages(
      [page1Fetched],
      input.registrableDomain,
      verifiedOrigins,
      input.companyContext?.country,
    );
    emitAudit({
      event: 'page_fetched',
      pageSlot: 1,
      pageRole: 'homepage',
      httpStatus: page1Resp.status,
      outcome: 'ok',
      yieldedCompanyChannelCount: p1Yield.companyChannelCount,
      yieldedNamedContactCount: p1Yield.namedContactCount,
      cooldownDays: 7,
      egressBaselineBlockRate: preSnap?.egressBaselineBlockRate ?? null,
      egressWindowBlockRate: preSnap?.egressWindowBlockRate ?? null,
      tier2SecondaryBlockRate: preSnap?.tier2SecondaryBlockRate ?? null,
    });
  } finally {
    await releasePage1Slot?.();
  }

  // Page 2（硬帽总数 <= 2 页）：仅从第 1 页首页 HTML 中发现最多 1 个最高价值联系/法务页
  let page2Fetched: Tier2FetchedPage | undefined;
  const page2CandidateUrl =
    TIER2_MAX_PAGES_PER_DOMAIN >= 2
      ? selectTier2ContactLegalUrl(
          page1Fetched.html,
          page1Fetched.finalUrl,
          input.registrableDomain,
          input.companyContext?.country,
          verifiedOrigins,
        )
      : null;

  if (page2CandidateUrl) {
    const page2Parsed = URL.parse(page2CandidateUrl);
    const page2RobotsCached = page2Parsed ? cachedRobotsRule(page2Parsed.origin, nowFn()) : undefined;
    let page2RobotsSkipReason: string | null = null;
    let page2Robots: RobotsAccessDecision | null = null;

    if (!page2RobotsCached) {
      const preRobotsGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
      const remainingGapForRobots = Math.max(
        0,
        preRobotsGapMs - Math.max(0, nowFn() - lastTier2WireFinishedAtMs),
      );
      if (
        remainingFetchBudget(input.signal, Infinity) <
        remainingGapForRobots + TIER2_MIN_PAGE_FETCH_BUDGET_MS
      ) {
        page2RobotsSkipReason = 'page2_insufficient_time_budget';
      } else {
        try {
          await enforceSameDomainGap(page2CandidateUrl, preRobotsGapMs, lastTier2WireFinishedAtMs, false);
        } catch (error) {
          input.signal?.throwIfAborted();
          page2RobotsSkipReason = isRedisUnavailableError(error)
            ? 'redis_unavailable'
            : error instanceof RateLimitAcquireTimeoutError
              ? 'domain_delay_timeout'
              : 'page2_domain_delay_error';
        }
      }
    }

    // 1. 复核 robots.txt（* 与 GlobalBot 两组必须均明确允许第 2 页路径；未缓存时同样按物理请求计速/计日帽/查急停）
    if (!page2RobotsSkipReason) {
      try {
        page2Robots = await evaluateRobots(page2CandidateUrl, {
          signal: input.signal,
          resolve: resolveUrl,
          request: tier2RobotsRequest,
          reserveDelay: input.reserveRobotsDelay,
          authorizeExternalAction: input.authorizeExternalAction,
          beforePhysicalWire: input.beforePhysicalWire,
          dispatchPhysicalWire: input.dispatchPhysicalWire,
          admitUrl: input.admitUrl,
          now: nowFn,
        });
      } catch (error) {
        input.signal?.throwIfAborted();
        if (error instanceof Tier2WireGateError) {
          page2RobotsSkipReason = error.reason;
        } else if (isRedisUnavailableError(error)) {
          page2RobotsSkipReason = 'redis_unavailable';
        } else if (error instanceof RateLimitAcquireTimeoutError) {
          page2RobotsSkipReason = 'global_rate_limit_timeout';
        } else {
          page2Robots = null;
        }
      }
    }

    const page2RobotsOk = Boolean(
      !page2RobotsSkipReason &&
        page2Robots &&
        page2Robots.allowed &&
        page2Robots.robotsExplicitlyAllowed &&
        !page2Robots.homepageOnly &&
        (page2Robots.robotsBasis === '200_allowed' || page2Robots.robotsBasis === '404_absent'),
    );

    if (page2RobotsSkipReason) {
      skip(page2RobotsSkipReason, null, 2, 'contact_legal');
    } else if (page2RobotsOk) {
      if (
        typeof page2Robots?.crawlDelayMs === 'number' &&
        page2Robots.crawlDelayMs > effectiveCrawlDelayMs
      ) {
        effectiveCrawlDelayMs = page2Robots.crawlDelayMs;
      }

      // 2. 建议 2：时间预算不足以等完第 2 页时保留第 1 页直接返回，避免整家超时丢弃第 1 页
      const requiredGapMs = Math.max(store.config.minPageGapMs, effectiveCrawlDelayMs);
      const elapsedSinceLastWire = Math.max(0, nowFn() - lastTier2WireFinishedAtMs);
      const waitMs = Math.max(0, requiredGapMs - elapsedSinceLastWire);
      let canProceedPage2 = true;
      if (remainingFetchBudget(input.signal, Infinity) < waitMs + TIER2_MIN_PAGE_FETCH_BUDGET_MS) {
        skip('page2_insufficient_time_budget', null, 2, 'contact_legal');
        canProceedPage2 = false;
      }

      // 3. 严格等待页间隔 max(5 秒, Crawl-delay)（在全局并发槽外等待）
      if (canProceedPage2 && waitMs > 0) {
        await sleepFn(waitMs, input.signal);
        input.signal?.throwIfAborted();
      }

      // 4. 第 2 页拿槽前复查急停键（Redis 不可用 Fail-Closed）与禁联门、source_policy、共享域间隔
      if (canProceedPage2) {
        try {
          const ks = await store.isKillSwitchActive();
          if (ks.active) {
            skip('kill_switch_active', null, 2, 'contact_legal');
            canProceedPage2 = false;
          }
        } catch {
          skip('redis_unavailable', null, 2, 'contact_legal');
          canProceedPage2 = false;
        }
      }

      if (canProceedPage2 && input.authorizeExternalAction) {
        try {
          if ((await input.authorizeExternalAction()) !== true) {
            skip('suppression_action_gate', null, 2, 'contact_legal');
            canProceedPage2 = false;
          }
        } catch {
          input.signal?.throwIfAborted();
          skip('suppression_action_gate', null, 2, 'contact_legal');
          canProceedPage2 = false;
        }
      }

      if (canProceedPage2) {
        try {
          await input.admitUrl(page2CandidateUrl);
        } catch {
          input.signal?.throwIfAborted();
          skip('source_policy_denied', null, 2, 'contact_legal');
          canProceedPage2 = false;
        }
      }

      if (canProceedPage2 && input.reserveRobotsDelay) {
        try {
          await input.reserveRobotsDelay(page2CandidateUrl, requiredGapMs, lastTier2WireFinishedAtMs);
          input.signal?.throwIfAborted();
        } catch (error) {
          input.signal?.throwIfAborted();
          skip(
            isRedisUnavailableError(error)
              ? 'redis_unavailable'
              : error instanceof RateLimitAcquireTimeoutError
                ? 'domain_delay_timeout'
                : 'page2_domain_delay_error',
            null,
            2,
            'contact_legal',
          );
          canProceedPage2 = false;
        }
      }

      if (canProceedPage2) {
        let page2Permit: Tier2WirePermit | undefined;
        try {
          // 阻塞 2 + 主控裁定：拿到第 2 页全局并发槽之后、发包之前再次原子读急停键并扣减每日物理请求上限
          page2Permit = await acquireTier2WirePermit();
          const page1Origin = URL.parse(page1Fetched.finalUrl)?.origin;
          const page2Origin = URL.parse(page2CandidateUrl)?.origin;
          const secFetchSite =
            page1Origin && page2Origin && page1Origin === page2Origin
              ? 'same-origin'
              : 'same-site';
          const page2Resp = await fetchTier2Page(
            page2CandidateUrl, secFetchSite, page2Permit, verifiedOrigins,
          );
          const page2Check = classifyTier2PageResponse(
            page2Resp,
            input.registrableDomain,
            nowFn(),
          );
          if (page2Check.kind === 'secondary_blocked') {
            return handleSecondaryBlock(
              2,
              'contact_legal',
              page2Resp.status,
              page2Check.reason,
              page1Fetched,
            );
          }
          if (page2Check.kind === 'ok') {
            page2Fetched = {
              html: page2Resp.text,
              finalUrl: page2Resp.finalUrl,
              status: page2Resp.status,
              fetchedAt: new Date(nowFn()).toISOString(),
              headers: page2Resp.headers,
            };
          } else {
            const snap = await store.getHealthSnapshot().catch(() => null);
            emitAudit({
              event: 'page_fetched',
              pageSlot: 2,
              pageRole: 'contact_legal',
              httpStatus: page2Resp.status,
              outcome: page2Check.reason,
              yieldedCompanyChannelCount: 0,
              yieldedNamedContactCount: 0,
              cooldownDays: 7,
              crawlDelayMs: effectiveCrawlDelayMs,
              egressBaselineBlockRate: snap?.egressBaselineBlockRate ?? null,
              egressWindowBlockRate: snap?.egressWindowBlockRate ?? null,
              tier2SecondaryBlockRate: snap?.tier2SecondaryBlockRate ?? null,
            });
          }
        } catch (error) {
          input.signal?.throwIfAborted();
          if (error instanceof Tier2SecondaryBlockRedirectError) {
            return handleSecondaryBlock(
              2,
              'contact_legal',
              error.httpStatus ?? 302,
              error.reason,
              page1Fetched,
            );
          }
          const skipReason =
            error instanceof Tier2WireGateError
              ? error.reason
              : isRedisUnavailableError(error)
                ? 'redis_unavailable'
                : error instanceof RateLimitAcquireTimeoutError
                  ? 'global_rate_limit_timeout'
                  : error instanceof Tier2RedirectStopError
                    ? error.reason
                    : error instanceof EgressBlockedError
                      ? error.code
                      : 'page2_fetch_error';
          skip(skipReason, null, 2, 'contact_legal');
        } finally {
          await page2Permit?.release();
        }
      }
    } else {
      skip(`page2_robots_denied:${page2Robots?.reason ?? 'error'}`, null, 2, 'contact_legal');
    }
  }

  // 两页（或仅第 1 页）均未二次被封：记录停手线 2 正常结果并输出汇总审计
  const evalOk = await store
    .recordTier2DomainOutcome({
      registrableDomain: input.registrableDomain,
      secondaryBlocked: false,
      nowMs: nowFn(),
    })
    .catch(() => undefined);
  const allPages = page2Fetched ? [page1Fetched, page2Fetched] : [page1Fetched];
  const finalYield = countYieldedFromPages(
    allPages,
    input.registrableDomain,
    verifiedOrigins,
    input.companyContext?.country,
  );
  if (page2Fetched) {
    emitAudit({
      event: 'page_fetched',
      pageSlot: 2,
      pageRole: 'contact_legal',
      httpStatus: page2Fetched.status,
      outcome: 'ok',
      yieldedCompanyChannelCount: finalYield.companyChannelCount,
      yieldedNamedContactCount: finalYield.namedContactCount,
      cooldownDays: 7,
      crawlDelayMs: effectiveCrawlDelayMs,
      egressBaselineBlockRate: evalOk?.snapshot.egressBaselineBlockRate ?? null,
      egressWindowBlockRate: evalOk?.snapshot.egressWindowBlockRate ?? null,
      tier2SecondaryBlockRate: evalOk?.snapshot.tier2SecondaryBlockRate ?? null,
    });
  }
  if (evalOk?.newlyTripped && evalOk.tripReason) {
    console.warn('[crawl-tier2] auto kill switch tripped (stop line 2)', {
      reason: evalOk.tripReason,
      tier2TotalDomains: evalOk.snapshot.tier2TotalDomains,
      tier2SecondaryBlockedDomains: evalOk.snapshot.tier2SecondaryBlockedDomains,
      tier2SecondaryBlockRate: evalOk.snapshot.tier2SecondaryBlockRate,
    });
    emitAudit({
      event: 'kill_switch_tripped',
      pageSlot: page2Fetched ? 2 : 1,
      pageRole: page2Fetched ? 'contact_legal' : 'homepage',
      httpStatus: page2Fetched ? page2Fetched.status : page1Fetched.status,
      outcome: evalOk.tripReason,
      yieldedCompanyChannelCount: finalYield.companyChannelCount,
      yieldedNamedContactCount: finalYield.namedContactCount,
      cooldownDays: 7,
      crawlDelayMs: effectiveCrawlDelayMs,
      egressBaselineBlockRate: evalOk.snapshot.egressBaselineBlockRate,
      egressWindowBlockRate: evalOk.snapshot.egressWindowBlockRate,
      tier2SecondaryBlockRate: evalOk.snapshot.tier2SecondaryBlockRate,
    });
  }

  return {
    kind: 'rescued',
    homepage: page1Fetched,
    ...(page2Fetched ? { contactLegal: page2Fetched } : {}),
    yieldedCompanyChannelCount: finalYield.companyChannelCount,
    yieldedNamedContactCount: finalYield.namedContactCount,
  };
}
