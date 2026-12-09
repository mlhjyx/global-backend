import {
  extractJsonLdFacts,
  extractTitle,
  extractVisibleBodyText,
} from '../discovery/streaming/raw-html-parser';
import type { StaticPageBlockSignal } from './static-page-evidence';

/**
 * 统一反爬与限流响应分类（规格 §2.0）：
 * 在收到 HTTP 响应（/robots.txt、入口解析首页、子页抓取、渲染后 HTML）时输出互斥分类，
 * 避免仅靠状态码把 Vercel/CF 假 429/503 挑战页误当成真限流，或把真限流一刀切封死 72 小时。
 */
export type AntiBotKind =
  | 'CAPTCHA_OR_LOGIN_WALL'
  | 'JS_CHALLENGE'
  | 'STATIC_403'
  | 'TRUE_RATE_LIMIT'
  | 'ORDINARY_ERROR_OR_OK';

export interface AntiBotClassification {
  readonly kind: AntiBotKind;
  readonly reason: string;
  readonly blockSignal?: StaticPageBlockSignal;
  readonly retryAfterMs?: number;
  readonly wafVendorHint?: string;
  readonly challengeHeaderDetected?: boolean;
}

export interface AntiBotResponseInput {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: string;
  readonly url?: string;
  readonly redirectLocation?: string | null;
  readonly isRobotsTxt?: boolean;
  readonly nowMs?: number;
}

const MAX_BODY_INSPECT_CHARS = 120_000;
const MAX_PARSED_RETRY_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const CROSS_SITE_CAPTCHA_HOSTS = [
  'validate.perfdrive.com',
  'captcha-delivery.com',
  'challenges.cloudflare.com',
] as const;

const CAPTCHA_TITLE_EXACT_RE =
  /^(?:captcha|bot\s+verification|human\s+verification|security\s+check|shieldsquare\s+captcha)$/iu;

const CAPTCHA_EXPLICIT_RE =
  /\b(?:captcha\s+required|(?:complete|solve)\s+(?:the\s+)?captcha|bot\s+verification|verif(?:y|ying)\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|confirm(?:ing)?\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|are\s+you\s+a\s+robot|complete\s+the\s+security\s+check|shieldsquare\s+captcha|radware\s+captcha|datadome\s+captcha)\b/iu;

const CAPTCHA_INTERSTITIAL_WIDGET_RE =
  /(?:waf-nc-h5-mask|(?:client-api|cdn)\.arkoselabs\.com|\barkoselabs\b|funcaptcha\.com|\bFunCaptcha\b|(?:static|api|gcaptcha4?)\.geetest\.com|\binitGeetest4?\b|\bgeetest_(?:captcha|challenge)\b|captcha-delivery\.com|validate\.perfdrive\.com|_pxcaptcha|\bpx-captcha\b|captcha\.px-(?:cdn|cloud)\.net|client\.px-cloud\.net|turing\.captcha\.qcloud\.com|captcha\.gtimg\.com|o\.alicdn\.com\/captcha-frontend\/|g\.alicdn\.com\/AWSC\/AWSC\/awsc\.js|\bAliyunCaptcha\b|\bTencentCaptcha\b|\.awswaf\.com\/[^"'\s>]{1,120}\/captcha\.js|\bAwsWafCaptcha\b|\baws-waf-captcha\b|press\s*(?:&amp;|&|and)\s*hold\b[^<]{0,60}(?:human|robot|confirm))/iu;

/**
 * 第三方嵌入式验证码脚本域、调用 API 与控件（全类别覆盖）：
 * - reCAPTCHA v2/v3/Enterprise（google.com / gstatic.com / recaptcha.net + grecaptcha.*）
 * - hCaptcha（hcaptcha.com + hcaptcha.*）
 * - Cloudflare Turnstile（challenges.cloudflare.com/turnstile + turnstile.*）
 * - Friendly Captcha / MTCaptcha / Lemin / CaptchaFox / Altcha / Prosopo
 * 注：在 2xx 正常业务页上保持 M1 保护不误杀联系表单页；在 401/403/407/429/451/503 上一律判为 CAPTCHA_OR_LOGIN_WALL。
 */
const CAPTCHA_EMBED_WIDGET_RE =
  /(?:\b(?:cf-turnstile|h-captcha|g-recaptcha|frc-captcha|mtcaptcha|lemin-cropped-captcha|altcha-widget)\b|challenges\.cloudflare\.com\/turnstile|\bturnstile\.(?:render|execute)\b|(?:google\.com|gstatic\.com|recaptcha\.net)\/recaptcha\/(?:api|enterprise)\.js|\/recaptcha\/(?:api|enterprise)\.js|\bgrecaptcha(?:\.enterprise)?\.(?:ready|execute|render|getResponse)\b|(?:js\.|newassets\.|assets\.)?hcaptcha\.com\/|\bhcaptcha\.(?:render|execute|getResponse)\b|friendlycaptcha\.(?:com|eu)\/|service\.mtcaptcha\.com\/|api\.leminnow\.com\/|captchafox\.com\/|prosopo\.io\/)/iu;

const LOGIN_WALL_HEAD_RE =
  /\b(?:login\s+required|sign\s+in\s+to\s+continue|please\s+(?:log|sign)\s+in\s+to\s+(?:view|access|continue)|members[- ]only\s+login|member\s+login\s+required)\b/iu;

const LOGIN_WALL_TITLE_EXACT_RE =
  /^(?:log\s*in|sign\s*in|member\s+login|ledenlogin|mitglieder[- ]?login|authwall|authentication\s+required)$/iu;

const CLOUDFLARE_CHALLENGE_TITLE_RE =
  /^(?:just\s+a\s+moment|one\s+more\s+step|einen\s+moment\s+bitte|un\s+instant|un\s+momento)(?:\.\.\.|…)?$/iu;

const CLOUDFLARE_CHALLENGE_HTML_RE =
  /(?:\/cdn-cgi\/challenge-platform(?!\/(?:h\/[a-z0-9]+\/)?scripts\/jsd\/)|_cf_chl_opt|\bcf-chl-widget\b|\bcf-challenge\b)/iu;

const CLOUDFLARE_CHECKING_TEXT_RE =
  /\b(?:checking\s+your\s+browser|checking\s+if\s+the\s+site\s+connection\s+is\s+secure)\b/iu;

const VERCEL_CHECKPOINT_RE =
  /(?:vercel\s+security\s+checkpoint|\/_vercel\/security\/)/iu;

const IMPERVA_CHALLENGE_HTML_RE =
  /(?:_incapsula_resource|\breese84\b)/iu;

const IMPERVA_CHALLENGE_TEXT_RE =
  /\bpardon\s+our\s+interruption\b/iu;

const KASADA_CHALLENGE_HTML_RE =
  /(?:\bKPSDK\b|\/ips\.js(?:[?"'\s>]|$))/iu;

const AKAMAI_CHALLENGE_HTML_RE =
  /(?:sec-if-cpt-container|\/_sec\/cp_challenge\/|\bsec-cpt\b|\/_sec\/verify|\bbm-verify\b)/iu;

const AWS_WAF_CHALLENGE_HTML_RE =
  /(?:\.awswaf\.com\/[^"'\s>]{1,120}\/challenge\.js|token\.awswaf\.com|\bAwsWafIntegration\b)/iu;

const DDOS_GUARD_CHALLENGE_HTML_RE =
  /(?:\/\.well-known\/ddos-guard\/|check\.ddos-guard\.net|ddos-guard\.net\/js-sdk|\bddg_l1_)/iu;

const OTHER_ANTI_BOT_VENDOR_CHALLENGE_HTML_RE =
  /(?:\/_px[a-z0-9_-]{1,32}\/init\.js|\bwindow\._pxAppId\b|\bTSPD\/101\b|\/TSPD\/|\b_imp_apg_r_\b|\bf5_cspm\b|\b__uzma\b|\/uzm\.js|queue-it\.net\/|queueclient\.min\.js|\bqrator_jsr\b|\bqrator_jsid\b|stormwall\.pro|\bswp_cookie\b|bunny\.net\/shield|\bbunny[-_]shield\b|\banubis_challenge\b|\bgoaway-challenge\b|\bsitelock_challenge\b|\bsp-challenge\b|blazingfast\.io|\bbitmitigate\b|\bacw_sc__v2\b|\beo_challenge\b|\byjs_js_challenge\b)/iu;

const GENERIC_JS_COOKIE_PROMPT_RE =
  /(?:enable\s+javascript\s+and\s+cookies(?:\s+to\s+continue)?|javascript\s+and\s+cookies\s+must\s+be\s+enabled|please\s+enable\s+cookies\s+and\s+javascript|please\s+wait\s+while\s+we\s+verify\s+your\s+request|checking\s+your\s+request)/iu;

const COOKIE_WRITE_RE = /\bdocument\.cookie\s*(?:\+=|=)/giu;
const REFRESH_OR_NAV_RE =
  /\b(?:(?:window\.|self\.|top\.)?location(?:\.(?:reload|replace|assign)\s*\(|\s*\.href\s*=|\s*=)|history\.go\s*\(\s*0\s*\)|document\.forms\[[^\]]{1,32}\]\.submit\s*\()/iu;
const META_REFRESH_RE = /<meta\b[^>]{0,200}http-equiv\s*=\s*["']?refresh["']?/iu;
const OBFUSCATED_COOKIE_EVAL_RE = /\b(?:eval\s*\(\s*atob\s*\(|String\.fromCharCode\s*\()/iu;

/**
 * 线性时间 O(N) 检测「脚本写 Cookie 后刷新/自跳」类动态 JS 挑战（无多项式回溯风险）：
 * 仅用于 401/403/407/429/451/503 或薄 2xx 插页，不用于正常 2xx 业务页。
 */
export function hasJsCookieRefreshChallenge(html: string): boolean {
  if (!html) return false;
  const slice = html.slice(0, 64_000);
  if (!/<script\b/iu.test(slice)) return false;
  const hasMetaRefresh = META_REFRESH_RE.test(slice);
  COOKIE_WRITE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let inspected = 0;
  while ((match = COOKIE_WRITE_RE.exec(slice)) !== null && inspected < 12) {
    inspected += 1;
    if (hasMetaRefresh) return true;
    const start = Math.max(0, match.index - 200);
    const end = Math.min(slice.length, match.index + 600);
    const around = slice.slice(start, end);
    if (REFRESH_OR_NAV_RE.test(around) || OBFUSCATED_COOKIE_EVAL_RE.test(around)) {
      return true;
    }
  }
  return false;
}

const SUCURI_CHALLENGE_HTML_RE =
  /(?:\bsucuri_cloudproxy_js\b|\bsucuri_cloudproxy_uuid)/iu;

const POW_CHALLENGE_TEXT_RE =
  /(?:making\s+sure\s+you(?:'|’)?re\s+not\s+a\s+bot|making\s+sure\s+you\s+are\s+not\s+a\s+bot|\bsicherheits[üu]berpr[üu]fung\b|\bestablishing\s+a\s+secure\s+connection\b)/iu;

const DATADOME_JS_CHALLENGE_RE =
  /(?:\bdd\s*=\s*\{|(?:geo|interstitial)\.captcha-delivery\.com|js\.datadome\.co(?!\/tags\.js\b))/iu;

const PERMANENT_SUSPENSION_503_RE =
  /(?:account\s+suspended|this\s+account\s+has\s+been\s+suspended|domena\s+zosta[łl]a\s+zablokowana|domain\s+suspended|site\s+suspended|website\s+disabled|account\s+disabled|hosting\s+account\s+suspended|bandwidth\s+limit\s+exceeded|this\s+domain\s+is\s+parked)/iu;

const HTML_MARKUP_RE =
  /<(?:!doctype|html|head|body|title|script|div|form|iframe|meta)\b/iu;

function hasHeaderPrefix(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  prefix: string,
): boolean {
  if (!headers) return false;
  const lower = prefix.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (!key.toLowerCase().startsWith(lower)) continue;
    if (typeof value === 'string' && value.length > 0) return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

const ORDINARY_FORM_FIELD_RE =
  /<(?:textarea|select)\b|<input\b(?![^>]*\btype\s*=\s*["']?(?:hidden|submit|button|image|reset)\b)/giu;

/** 判断页面是否包含正常业务交互表单（`<form>` 且至少 2 个普通输入项，如联系/询盘表单）。 */
function hasNormalInteractiveForm(html: string): boolean {
  if (!/<form\b/iu.test(html)) return false;
  let fields = 0;
  ORDINARY_FORM_FIELD_RE.lastIndex = 0;
  while (ORDINARY_FORM_FIELD_RE.exec(html) !== null) {
    fields += 1;
    if (fields >= 2) return true;
  }
  return false;
}

function readHeader(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const direct = headers[name];
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct) && direct.length > 0 && typeof direct[0] === 'string') {
    return direct[0];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
      return value[0];
    }
  }
  return undefined;
}

/**
 * 解析 HTTP `Retry-After` 响应头（支持非负整数/小数秒与 HTTP-date）。
 * 无法解析时返回 `undefined`，由上层回退到指数退避阶梯。
 */
export function parseRetryAfterHeaderMs(
  value: string | readonly string[] | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return MAX_PARSED_RETRY_AFTER_MS;
    return Math.min(Math.max(0, Math.ceil(seconds * 1_000)), MAX_PARSED_RETRY_AFTER_MS);
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  return Math.min(Math.max(0, parsedMs - nowMs), MAX_PARSED_RETRY_AFTER_MS);
}

/** 判断 URL 或跳转目标是否指向已知跨站人工验证码域名。 */
export function isCrossSiteCaptchaHost(
  urlOrLocation: string | null | undefined,
  baseUrl?: string,
): boolean {
  if (!urlOrLocation) return false;
  const trimmed = urlOrLocation.trim();
  if (!trimmed) return false;
  const parsed = URL.parse(trimmed, baseUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return CROSS_SITE_CAPTCHA_HOSTS.some(
    (captchaHost) => host === captchaHost || host.endsWith(`.${captchaHost}`),
  );
}

function detectStatic403VendorHint(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
  bodySlice: string,
): string {
  const server = readHeader(headers, 'server')?.toLowerCase() ?? '';
  const amznWaf = readHeader(headers, 'x-amzn-waf-action')?.toLowerCase() ?? '';
  const cfRay = readHeader(headers, 'cf-ray');
  const datadome = readHeader(headers, 'x-datadome');
  const azureRef = readHeader(headers, 'x-azure-ref');
  const amzCfId = readHeader(headers, 'x-amz-cf-id');
  const akamaiGrn = readHeader(headers, 'akamai-grn');

  if (amznWaf) return 'aws_waf';
  if (datadome) return 'datadome';
  if (akamaiGrn || server.includes('akamai') || /reference\s*#[\da-f.]+/iu.test(bodySlice)) {
    return 'akamai';
  }
  if (amzCfId || server.includes('cloudfront') || /generated by cloudfront/iu.test(bodySlice)) {
    return 'cloudfront';
  }
  if (azureRef || /azure\s+front\s+door|the request is blocked\./iu.test(bodySlice)) {
    return 'azure';
  }
  if (cfRay || server.includes('cloudflare') || /cloudflare\s+ray\s+id|error\s+1020/iu.test(bodySlice)) {
    return 'cloudflare';
  }
  if (server.includes('nginx')) return 'nginx';
  if (server.includes('apache')) return 'apache';
  return 'unknown';
}

function hasSubstantiveJsonLd(bodySlice: string): boolean {
  if (!bodySlice.toLowerCase().includes('application/ld+json')) return false;
  try {
    const facts = extractJsonLdFacts(bodySlice);
    return (
      facts.products.length > 0 ||
      facts.descriptions.some((text) => text.trim().length >= 80)
    );
  } catch {
    return false;
  }
}

export function classifyAntiBotResponse(
  input: AntiBotResponseInput,
): AntiBotClassification {
  const { status, headers, url, redirectLocation, isRobotsTxt = false } = input;
  const nowMs = input.nowMs ?? Date.now();
  const retryAfterMs = parseRetryAfterHeaderMs(readHeader(headers, 'retry-after'), nowMs);
  const fullBody = typeof input.body === 'string' ? input.body : '';
  const bodySlice = fullBody.slice(0, MAX_BODY_INSPECT_CHARS);
  const is2xx = status >= 200 && status < 300;
  const isChallengeCapableError =
    status === 401 ||
    status === 403 ||
    status === 407 ||
    status === 429 ||
    status === 451 ||
    status === 503;

  // 1. 跨站验证码跳转与明确反爬响应头（无论状态码均可直接判定）
  const locationHeader = redirectLocation ?? (status >= 300 && status < 400 ? readHeader(headers, 'location') : undefined);
  if (isCrossSiteCaptchaHost(locationHeader, url) || isCrossSiteCaptchaHost(url)) {
    return {
      kind: 'CAPTCHA_OR_LOGIN_WALL',
      reason: 'cross_site_captcha_redirect',
      blockSignal: 'captcha',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const amznWaf = readHeader(headers, 'x-amzn-waf-action')?.trim().toLowerCase();
  if (amznWaf === 'captcha') {
    return {
      kind: 'CAPTCHA_OR_LOGIN_WALL',
      reason: 'header_amzn_captcha',
      blockSignal: 'captcha',
      wafVendorHint: 'aws_waf',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const cfMitigated = readHeader(headers, 'cf-mitigated')?.trim().toLowerCase();
  const vercelMitigated = readHeader(headers, 'x-vercel-mitigated')?.trim().toLowerCase();

  // 非 2xx 且非拦截/限流状态码（如 3xx 普通跳转、404/410、500/502/504/520）：
  // 除非显式携带 WAF 挑战头，否则不扫描 404/错误页模板中的页脚 reCAPTCHA 或被动脚本，避免误封正常站点。
  if (!is2xx && !isChallengeCapableError) {
    if (cfMitigated && cfMitigated.includes('challenge')) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'header_cf_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'cloudflare',
        challengeHeaderDetected: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (vercelMitigated && vercelMitigated.includes('challenge')) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'header_vercel_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'vercel',
        challengeHeaderDetected: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (amznWaf === 'challenge') {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'header_amzn_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'aws_waf',
        challengeHeaderDetected: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    return {
      kind: 'ORDINARY_ERROR_OR_OK',
      reason:
        status === 404 || status === 410
          ? 'http_not_found'
          : status >= 500
            ? 'http_5xx'
            : 'http_ordinary',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const hasHtml = bodySlice.length > 0 && HTML_MARKUP_RE.test(bodySlice);
  const hasScript = hasHtml && /<script\b/iu.test(bodySlice);
  const hasNormalForm = hasHtml && hasNormalInteractiveForm(bodySlice);
  const cleanTitle = hasHtml
    ? (extractTitle(bodySlice) ?? '').replace(/\s+/gu, ' ').trim()
    : '';
  // 对完整有界响应做可见正文提取，避免 120KB 截断切在 <head>/<style>/<script> 中间误判正常业务页为薄页验证码。
  const visible = hasHtml
    ? extractVisibleBodyText(fullBody)
    : bodySlice.replace(/\s+/gu, ' ').trim();
  const head = visible.slice(0, 600);
  const substantive = is2xx && hasHtml ? hasSubstantiveJsonLd(fullBody) : false;

  const datadomeHeader = readHeader(headers, 'x-datadome')?.trim().toLowerCase();
  if (
    datadomeHeader &&
    /captcha-delivery\.com/iu.test(bodySlice) &&
    (isChallengeCapableError ||
      (!hasNormalForm && fullBody.length < 40_000 && visible.length < 1000 && !substantive))
  ) {
    return {
      kind: 'CAPTCHA_OR_LOGIN_WALL',
      reason: 'header_datadome_captcha',
      blockSignal: 'captcha',
      wafVendorHint: 'datadome',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (bodySlice.length > 0 && (!isRobotsTxt || hasHtml || isChallengeCapableError)) {
    const explicitCaptchaText =
      CAPTCHA_TITLE_EXACT_RE.test(cleanTitle) ||
      CAPTCHA_EXPLICIT_RE.test(cleanTitle) ||
      (visible.length < 3000 && CAPTCHA_EXPLICIT_RE.test(head));
    if (explicitCaptchaText) {
      return {
        kind: 'CAPTCHA_OR_LOGIN_WALL',
        reason: 'html_captcha',
        blockSignal: 'captcha',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    const interstitialCaptchaWidget =
      CAPTCHA_INTERSTITIAL_WIDGET_RE.test(bodySlice) &&
      (isChallengeCapableError ||
        (!hasNormalForm && fullBody.length < 40_000 && visible.length < 1000 && !substantive));
    // M1：2xx 正常页面上的嵌入式验证码控件（g-recaptcha / h-captcha / cf-turnstile）只作观察信号，
    // 绝不把带 reCAPTCHA 的正常联系/询盘表单页判成验证码墙；
    // 仅在 401/403/407/429/451/503（且非含正常表单的大正文页）或 2xx 明确 Cloudflare 挑战插页时才判验证码拦截。
    const embedCaptchaWidget =
      CAPTCHA_EMBED_WIDGET_RE.test(bodySlice) &&
      ((isChallengeCapableError && !(hasNormalForm && visible.length >= 1000)) ||
        (is2xx &&
          !hasNormalForm &&
          !substantive &&
          visible.length < 500 &&
          (CLOUDFLARE_CHALLENGE_TITLE_RE.test(cleanTitle) ||
            CLOUDFLARE_CHECKING_TEXT_RE.test(`${cleanTitle} ${head}`))));
    if (interstitialCaptchaWidget || embedCaptchaWidget) {
      return {
        kind: 'CAPTCHA_OR_LOGIN_WALL',
        reason: 'html_captcha_widget',
        blockSignal: 'captcha',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    const explicitLoginWall =
      LOGIN_WALL_HEAD_RE.test(cleanTitle) ||
      (visible.length < 3000 && LOGIN_WALL_HEAD_RE.test(visible.slice(0, 500))) ||
      (visible.length < 1200 && !substantive && LOGIN_WALL_TITLE_EXACT_RE.test(cleanTitle));
    if (explicitLoginWall) {
      return {
        kind: 'CAPTCHA_OR_LOGIN_WALL',
        reason: 'html_login_wall',
        blockSignal: 'login_wall',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  }

  if (status === 401 || status === 407 || status === 451) {
    return {
      kind: 'CAPTCHA_OR_LOGIN_WALL',
      reason: `http_${status}`,
      blockSignal: status === 451 ? 'waf' : 'login_wall',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  // 2. JS_CHALLENGE — 无显式验证码的动态 JS/PoW 挑战（含伪装 200/403/429/503，以及 /robots.txt 假 200）
  if (cfMitigated && cfMitigated.includes('challenge')) {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_cf_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'cloudflare',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (vercelMitigated && vercelMitigated.includes('challenge')) {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_vercel_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'vercel',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (amznWaf === 'challenge') {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_amzn_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'aws_waf',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const hasKasadaHeader = hasHeaderPrefix(headers, 'x-kpsdk-');
  if (hasKasadaHeader && isChallengeCapableError) {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_kasada_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'kasada',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const rawServerHeader = readHeader(headers, 'server')?.toLowerCase() ?? '';
  if (isChallengeCapableError && rawServerHeader.includes('ddos-guard')) {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_ddos_guard_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'ddos_guard',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const hasPerimeterXHeaderEarly = hasHeaderPrefix(headers, 'x-px-');
  if (isChallengeCapableError && hasPerimeterXHeaderEarly) {
    return {
      kind: 'JS_CHALLENGE',
      reason: 'header_perimeterx_challenge',
      blockSignal: 'waf',
      wafVendorHint: 'perimeterx',
      challengeHeaderDetected: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  const isThin2xxInterstitial =
    is2xx && fullBody.length < 40_000 && visible.length < 500 && !substantive;

  const canInspectJsChallengeBody =
    bodySlice.length > 0 &&
    (!isRobotsTxt || hasHtml || isChallengeCapableError) &&
    (isChallengeCapableError || (visible.length < 1500 && !substantive));

  if (canInspectJsChallengeBody) {
    if (
      CLOUDFLARE_CHALLENGE_TITLE_RE.test(cleanTitle) ||
      CLOUDFLARE_CHECKING_TEXT_RE.test(cleanTitle) ||
      (visible.length < 1500 && CLOUDFLARE_CHECKING_TEXT_RE.test(head)) ||
      ((isChallengeCapableError || (is2xx && visible.length < 500 && !substantive)) &&
        CLOUDFLARE_CHALLENGE_HTML_RE.test(bodySlice))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_cloudflare_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'cloudflare',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      VERCEL_CHECKPOINT_RE.test(cleanTitle) ||
      ((isChallengeCapableError || isThin2xxInterstitial || visible.length < 1000) &&
        VERCEL_CHECKPOINT_RE.test(bodySlice))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_vercel_checkpoint',
        blockSignal: 'waf',
        wafVendorHint: 'vercel',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      ((isChallengeCapableError || isThin2xxInterstitial) &&
        IMPERVA_CHALLENGE_HTML_RE.test(bodySlice)) ||
      (visible.length < 1200 &&
        (IMPERVA_CHALLENGE_TEXT_RE.test(cleanTitle) || IMPERVA_CHALLENGE_TEXT_RE.test(head)))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_imperva_interstitial',
        blockSignal: 'waf',
        wafVendorHint: 'imperva',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (isChallengeCapableError || isThin2xxInterstitial) &&
      hasScript &&
      KASADA_CHALLENGE_HTML_RE.test(bodySlice)
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_kasada_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'kasada',
        ...(hasKasadaHeader ? { challengeHeaderDetected: true } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (isChallengeCapableError || isThin2xxInterstitial) &&
      AKAMAI_CHALLENGE_HTML_RE.test(bodySlice)
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_akamai_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'akamai',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    const serverHeader = readHeader(headers, 'server')?.toLowerCase() ?? '';
    if (
      (isChallengeCapableError && serverHeader.includes('ddos-guard')) ||
      ((isChallengeCapableError || isThin2xxInterstitial) && DDOS_GUARD_CHALLENGE_HTML_RE.test(bodySlice))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_ddos_guard_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'ddos_guard',
        ...(serverHeader.includes('ddos-guard') ? { challengeHeaderDetected: true } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (isChallengeCapableError || isThin2xxInterstitial) &&
      AWS_WAF_CHALLENGE_HTML_RE.test(bodySlice)
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_aws_waf_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'aws_waf',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    const hasPerimeterXHeader = hasHeaderPrefix(headers, 'x-px-');
    if (
      (isChallengeCapableError && hasPerimeterXHeader) ||
      ((isChallengeCapableError || isThin2xxInterstitial) &&
        OTHER_ANTI_BOT_VENDOR_CHALLENGE_HTML_RE.test(bodySlice))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_vendor_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: hasPerimeterXHeader ? 'perimeterx' : 'anti_bot_vendor',
        ...(hasPerimeterXHeader ? { challengeHeaderDetected: true } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (isChallengeCapableError || isThin2xxInterstitial) &&
      hasScript &&
      (SUCURI_CHALLENGE_HTML_RE.test(bodySlice) ||
        (serverHeader.includes('sucuri/cloudproxy') &&
          /location\.reload|javascript\s+is\s+required/iu.test(bodySlice)))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_sucuri_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'sucuri',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (isChallengeCapableError || isThin2xxInterstitial) &&
      !hasNormalForm &&
      (hasJsCookieRefreshChallenge(bodySlice) ||
        (visible.length < 1500 && GENERIC_JS_COOKIE_PROMPT_RE.test(`${cleanTitle} ${head}`)))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_js_cookie_refresh_challenge',
        blockSignal: 'waf',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      (POW_CHALLENGE_TEXT_RE.test(cleanTitle) ||
        (visible.length < 1500 && POW_CHALLENGE_TEXT_RE.test(head))) &&
      (isChallengeCapableError || (visible.length < 1000 && (hasScript || POW_CHALLENGE_TEXT_RE.test(cleanTitle))))
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_pow_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'anubis_pow',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      datadomeHeader &&
      (isChallengeCapableError || (fullBody.length < 40_000 && visible.length < 300 && !substantive)) &&
      DATADOME_JS_CHALLENGE_RE.test(bodySlice)
    ) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'header_datadome_js_challenge',
        blockSignal: 'waf',
        wafVendorHint: 'datadome',
        challengeHeaderDetected: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  }

  // 3. STATIC_403 — 纯静态 403（零验证码、零动态挑战）
  if (status === 403) {
    return {
      kind: 'STATIC_403',
      reason: 'http_403_static',
      blockSignal: 'waf',
      wafVendorHint: detectStatic403VendorHint(headers, bodySlice),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  // 4. TRUE_RATE_LIMIT — 无挑战特征的真 429 或瞬时过载 503
  // M3 保守兜底：无 Retry-After 且正文是含 <script> 的 HTML 时按挑战拦截处理，避免误把未知厂商挑战页当真限流连撞 3 次。
  if (status === 429) {
    if (retryAfterMs === undefined && hasHtml && hasScript) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_429_script_challenge',
        blockSignal: 'waf',
      };
    }
    return {
      kind: 'TRUE_RATE_LIMIT',
      reason: retryAfterMs !== undefined ? 'http_429_retry_after' : 'http_429_rate_limit',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (status === 503) {
    if (retryAfterMs !== undefined) {
      return {
        kind: 'TRUE_RATE_LIMIT',
        reason: 'http_503_retry_after',
        retryAfterMs,
      };
    }
    const permanentlySuspended =
      PERMANENT_SUSPENSION_503_RE.test(cleanTitle) ||
      PERMANENT_SUSPENSION_503_RE.test(visible.slice(0, 1500));
    if (permanentlySuspended) {
      return {
        kind: 'ORDINARY_ERROR_OR_OK',
        reason: 'http_503_suspended',
      };
    }
    if (hasHtml && hasScript) {
      return {
        kind: 'JS_CHALLENGE',
        reason: 'html_503_script_challenge',
        blockSignal: 'waf',
      };
    }
    return {
      kind: 'TRUE_RATE_LIMIT',
      reason: 'http_503_rate_limit',
    };
  }

  // 5. ORDINARY_ERROR_OR_OK
  return {
    kind: 'ORDINARY_ERROR_OR_OK',
    reason: is2xx
      ? 'http_ok'
      : status === 404 || status === 410
        ? 'http_not_found'
        : status >= 500
          ? 'http_5xx'
          : 'http_ordinary',
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}
