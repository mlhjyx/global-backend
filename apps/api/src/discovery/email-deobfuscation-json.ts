/**
 * 4B SPA 内嵌 JSON 状态邮箱提取（`__NEXT_DATA__`、Next.js App Router `self.__next_f.push`、
 * `__NUXT_DATA__` / `PINIA_COLADA` 扁平数组、`window.__NUXT__` / `window.__INITIAL_STATE__`、
 * 内联 `<script type="application/json">` 与 `<script type="application/ld+json">`）。
 *
 * 严格防第三方误归属约束：
 * - 只保留以下两类邮箱：
 *   1. 与本公司主域一致（或子域）的邮箱（且不在监控/遥测/DSN/第三方子树中）；
 *   2. JSON 中明确属于本公司联系字段的邮箱（排除 author/creator/partner/vendor/agency/
 *      review/testimonial/user/member/sentry/dsn 等子树，以及第三方 SaaS/监控域名）。
 * - 拒绝带协议头的 URL userinfo（如 `https://hex@rum.company.io/2`）与 16+ 位十六进制本地部分。
 * - 所有扫描与递归均有严格深度/节点上限，防 ReDoS 与深层嵌套炸弹。
 */

import { decodeHtmlEntities } from '../adapters/html-visible-text';
import {
  decodeMailtoValue,
  isSameOrSubdomain,
  isTelemetryOrHexEmail,
  MAX_HTML_SCAN_CHARS,
  normalizeCandidateEmail,
  normalizeDomainHost,
  PLAIN_EMAIL_RE,
} from './email-deobfuscation-primitives';

const MAX_JSON_SCRIPTS = 48;
const MAX_JSON_SCRIPT_CHARS = 512_000;
const MAX_JSON_DEPTH = 20;
const MAX_JSON_NODES = 12_000;
const MAX_NEXT_FLIGHT_CHUNKS = 64;

const VALID_EMAIL_OPTS = { requireIcannTld: true, rejectWwwHost: true } as const;

const SCRIPT_TAG_RE = /<script\b([^<>]{0,1024})>([\s\S]{1,524288}?)<\/script[^>]*>/giu;
const SCRIPT_TYPE_ATTR_RE = /\btype\s*=\s*(?:"([^"]{1,128})"|'([^']{1,128})')/iu;
const SCRIPT_ID_ATTR_RE = /\bid\s*=\s*(?:"([^"]{1,128})"|'([^']{1,128})')/iu;

const BLOCKED_SCRIPT_ID_RE =
  /(?:error[-_]?monitoring|sentry|bugsnag|datadog|rollbar|analytics|telemetry|gtag|pixel|consent|cookie)/iu;

const WINDOW_STATE_RE =
  /\bwindow\.(?:__NUXT__|__NEXT_DATA__|__INITIAL_STATE__|__PRELOADED_STATE__|__APOLLO_STATE__|__APP_STATE__)\s*=\s*/gu;

const NEXT_FLIGHT_START_RE = /\b(?:self|window)\.__next_f\.push\s*\(\s*\[\s*\d+\s*,\s*"/gu;

/** 明确的第三方/监控/用户/作者/合作方子树键名（命中后整棵子树跳过）。 */
const BLOCKED_SUBTREE_TOKENS = new Set([
  'sentry', 'dsn', 'bugsnag', 'rollbar', 'datadog', 'telemetry', 'monitoring', 'analytics',
  'tracking', 'logrocket', 'intercom', 'zendesk', 'hubspot', 'crisp', 'drift', 'errormonitoring',
  'appmonitoring', 'errorreporting', 'author', 'authors', 'creator', 'creators', 'developer',
  'developers', 'agency', 'webagency', 'webmaster', 'designer', 'vendor', 'vendors', 'partner',
  'partners', 'distributor', 'distributors', 'dealer', 'dealers', 'reseller', 'resellers',
  'sponsor', 'sponsors', 'advertiser', 'advertisers', 'testimonial', 'testimonials', 'review',
  'reviews', 'comment', 'comments', 'user', 'users', 'member', 'members', 'customer', 'customers',
  'client', 'clients', 'subscriber', 'subscribers', 'applicant', 'applicants', 'candidate',
  'candidates', 'thirdparty', 'contributor', 'contributors', 'publisheragency', 'createdby',
]);

/** 明确的公司联系邮箱字段名（跨子域/集团域也认可为显式公司联系字段）。 */
const EXPLICIT_COMPANY_EMAIL_KEYS = new Set([
  'companyemail', 'contactemail', 'organizationemail', 'orgemail', 'businessemail', 'officeemail',
  'salesemail', 'supportemail', 'customerserviceemail', 'customersupportemail', 'clientsupportemail',
  'serviceemail', 'inquiryemail', 'enquiryemail', 'infoemail', 'generalemail', 'officialemail',
  'impressumemail', 'legalemail', 'footeremail', 'primaryemail', 'publicemail', 'storeemail',
  'shopemail', 'corporateemail', 'hqemail', 'headquartersemail', 'replytoemail', 'helpemail',
]);

/** 通用邮箱键名（需处于明确的公司/站点/联系/页脚上下文且不在无关数组中才跨域放行）。 */
const GENERIC_EMAIL_KEYS = new Set(['email', 'emails', 'emailaddress', 'mail', 'mailto', 'e_mail']);

/** 明确属于公司/站点/联系/页脚/法定声明的对象上下文键名。 */
const COMPANY_CONTEXT_TOKENS = new Set([
  'company', 'organization', 'organisation', 'org', 'contact', 'contacts', 'contactinfo',
  'contactdetails', 'contactpoint', 'contactpoints', 'site', 'siteconfig', 'siteinfo',
  'sitesettings', 'sitesetting', 'settings', 'global', 'footer', 'header', 'imprint', 'impressum',
  'legal', 'headquarters', 'hq', 'office', 'offices', 'branch', 'branches', 'location',
  'locations', 'store', 'shop', 'business', 'brand', 'merchant', 'seller', 'companyinfo',
  'about', 'aboutus', 'contactus', 'support', 'customerservice', 'customersupport',
]);

/** 第三方基础设施、建站平台、社媒、监控与通用示例域名（跨域字段一律拦截）。 */
const THIRD_PARTY_PLATFORM_DOMAINS = new Set([
  'sentry.io', 'sentry.wixpress.com', 'sentry-next.wixpress.com', 'wixpress.com', 'wix.com',
  'shopify.com', 'myshopify.com', 'wordpress.org', 'wordpress.com', 'squarespace.com',
  'webflow.com', 'webflow.io', 'cloudflare.com', 'google.com', 'gstatic.com', 'googleapis.com',
  'facebook.com', 'fb.com', 'meta.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com',
  'youtube.com', 'tiktok.com', 'w3.org', 'schema.org', 'jquery.com', 'jsdelivr.net', 'unpkg.com',
  'github.com', 'npmjs.org', 'hubspot.com', 'mailchimp.com', 'zendesk.com', 'intercom.io',
  'freshdesk.com', 'stripe.com', 'paypal.com', 'cookiebot.com', 'onetrust.com', 'usercentrics.eu',
  'complianz.io', 'borlabs.io', 'trustpilot.com', 'gravatar.com', 'typekit.net', 'vimeo.com',
  'bugsnag.com', 'datadoghq.com', 'rollbar.com', 'newrelic.com',
]);

const JSONLD_COMPANY_TYPES_RE = /(?:organization|corporation|localbusiness|contactpoint|store|manufacturer)/iu;
const JSONLD_PERSON_TYPE_RE = /(?:^|[:/#])person$/iu;

export interface ExtractEmbeddedJsonOptions {
  /** 目标公司主域（用于同域归属校验）。 */
  readonly domain?: string | null;
  /** 最多返回的邮箱数量（默认 40）。 */
  readonly cap?: number;
  /** 是否跳过 JSON-LD 中的 Person 节点（公司级渠道应跳过；默认 true）。 */
  readonly excludeJsonLdPerson?: boolean;
}

function splitIdentifierTokens(key: string): string[] {
  const spaced = key.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase();
  const compact = key.replace(/[^a-z0-9]/giu, '').toLowerCase();
  const parts = spaced.split(/[^a-z0-9]+/u).filter(Boolean);
  if (compact && !parts.includes(compact)) parts.push(compact);
  return parts;
}

function normalizeKeyCompact(key: string): string {
  return key.replace(/[^a-z0-9]/giu, '').toLowerCase();
}

function isBlockedSubtreeKey(key: string): boolean {
  const tokens = splitIdentifierTokens(key);
  return tokens.some((t) => BLOCKED_SUBTREE_TOKENS.has(t));
}

function isCompanyContextKey(key: string): boolean {
  const tokens = splitIdentifierTokens(key);
  return tokens.some((t) => COMPANY_CONTEXT_TOKENS.has(t));
}

function isThirdPartyPlatformHost(email: string): boolean {
  const host = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  if (THIRD_PARTY_PLATFORM_DOMAINS.has(host)) return true;
  for (const blocked of THIRD_PARTY_PLATFORM_DOMAINS) {
    if (host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function isJsonLdPersonNode(obj: Record<string, unknown>): boolean {
  const t = obj['@type'];
  if (typeof t === 'string') return JSONLD_PERSON_TYPE_RE.test(t);
  if (Array.isArray(t)) return t.some((v) => typeof v === 'string' && JSONLD_PERSON_TYPE_RE.test(v));
  return false;
}

function isJsonLdCompanyNode(obj: Record<string, unknown>): boolean {
  const t = obj['@type'];
  if (typeof t === 'string') return JSONLD_COMPANY_TYPES_RE.test(t);
  if (Array.isArray(t)) return t.some((v) => typeof v === 'string' && JSONLD_COMPANY_TYPES_RE.test(v));
  return false;
}

/** 从单个 JSON 字符串值提取候选邮箱（严禁匹配 URL userinfo）。 */
function extractEmailsFromJsonString(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096 || !trimmed.includes('@')) return [];
  if (/^(?:https?|ftp|wss?|postgres|redis|mongodb|amqp):\/\//iu.test(trimmed)) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string | null) => {
    if (!email || seen.has(email) || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    out.push(email);
  };

  // 1. 整体就是邮箱或 `mailto:<email>`
  const direct = decodeMailtoValue(trimmed, VALID_EMAIL_OPTS);
  if (direct) {
    push(direct);
    return out;
  }

  // 2. 字符串内包含显式 `mailto:` 或文本邮箱（例如 JSON 里的富文本/RSC HTML 片段），跳过 `://` 后的 userinfo
  const decoded = trimmed.includes('&') ? decodeHtmlEntities(trimmed) : trimmed;
  if (/mailto:/iu.test(decoded)) {
    for (const m of decoded.matchAll(/mailto:([^"'>\s<\\]{4,256})/giu)) {
      push(decodeMailtoValue(m[1] ?? '', VALID_EMAIL_OPTS));
    }
  }
  for (const m of decoded.matchAll(PLAIN_EMAIL_RE)) {
    const start = m.index ?? 0;
    const before = decoded.slice(Math.max(0, start - 10), start);
    if (/:\/\/$/u.test(before) || /:\/\/[^\s"'<>]*$/u.test(before)) continue;
    push(normalizeCandidateEmail(m[0], VALID_EMAIL_OPTS));
  }
  return out;
}

interface WalkContext {
  readonly companyDomain: string | null;
  readonly excludeJsonLdPerson: boolean;
  readonly isJsonLd: boolean;
  readonly devalueRoot: readonly unknown[] | null;
  readonly visitedDevalueIndices: Set<number>;
  readonly out: string[];
  readonly seen: Set<string>;
  readonly cap: number;
  visited: number;
}

function admitEmail(
  email: string,
  currentKey: string,
  inCompanyContext: boolean,
  inGenericArray: boolean,
  wctx: WalkContext,
): void {
  if (wctx.seen.has(email) || wctx.out.length >= wctx.cap || isTelemetryOrHexEmail(email)) return;

  // 门禁 A：与本公司主域一致（且已避开被拦子树、URL userinfo 与监控 DSN）
  if (wctx.companyDomain && isSameOrSubdomain(email, wctx.companyDomain)) {
    wctx.seen.add(email);
    wctx.out.push(email);
    return;
  }

  // 门禁 B：JSON 中明确属于本公司联系字段（跨域时拦截第三方平台与列表项）
  if (isThirdPartyPlatformHost(email)) return;
  const compactKey = normalizeKeyCompact(currentKey);
  if (EXPLICIT_COMPANY_EMAIL_KEYS.has(compactKey) && !inGenericArray) {
    wctx.seen.add(email);
    wctx.out.push(email);
    return;
  }
  if ((GENERIC_EMAIL_KEYS.has(compactKey) || compactKey === 'href') && inCompanyContext && !inGenericArray) {
    wctx.seen.add(email);
    wctx.out.push(email);
  }
}

function walkJsonNode(
  node: unknown,
  currentKey: string,
  inCompanyContext: boolean,
  inGenericArray: boolean,
  depth: number,
  wctx: WalkContext,
): void {
  if (
    depth > MAX_JSON_DEPTH ||
    wctx.visited >= MAX_JSON_NODES ||
    wctx.out.length >= wctx.cap ||
    node === null ||
    node === undefined
  ) {
    return;
  }
  wctx.visited += 1;

  if (typeof node === 'string') {
    // 跳过明显的链接键非 mailto URL
    const compact = normalizeKeyCompact(currentKey);
    if (compact === 'href' && !/^mailto:/iu.test(node.trim())) return;
    if (compact === 'dsn' || compact === 'url' || compact === 'uri' || compact === 'endpoint') return;
    for (const email of extractEmailsFromJsonString(node)) {
      admitEmail(email, currentKey, inCompanyContext, inGenericArray, wctx);
    }
    return;
  }

  if (typeof node !== 'object') return;

  if (Array.isArray(node)) {
    // 仅对元素较多的对象数组标为泛化列表（例如 partners / items / users）；contactPoint 或单条联系数组不拦
    const objCount = node.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).length;
    const nextInGenericArray =
      inGenericArray ||
      (!wctx.devalueRoot && !isCompanyContextKey(currentKey) && objCount >= 1 && !GENERIC_EMAIL_KEYS.has(normalizeKeyCompact(currentKey)));
    for (let idx = 0; idx < node.length; idx += 1) {
      if (wctx.visited >= MAX_JSON_NODES || wctx.out.length >= wctx.cap) return;
      let item: unknown = node[idx];
      if (
        wctx.devalueRoot &&
        typeof item === 'number' &&
        Number.isInteger(item) &&
        item >= 0 &&
        item < wctx.devalueRoot.length &&
        !wctx.visitedDevalueIndices.has(item)
      ) {
        wctx.visitedDevalueIndices.add(item);
        item = wctx.devalueRoot[item];
      }
      walkJsonNode(item, currentKey, inCompanyContext, nextInGenericArray, depth + 1, wctx);
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  if (wctx.isJsonLd && wctx.excludeJsonLdPerson && isJsonLdPersonNode(obj)) {
    return;
  }
  const nextCompanyCtx = inCompanyContext || (wctx.isJsonLd && isJsonLdCompanyNode(obj));

  for (const [key, rawVal] of Object.entries(obj)) {
    if (wctx.visited >= MAX_JSON_NODES || wctx.out.length >= wctx.cap) return;
    if (key === '@context') continue;
    const compactKey = normalizeKeyCompact(key);
    const isExplicitCompanyKey = EXPLICIT_COMPANY_EMAIL_KEYS.has(compactKey) || isCompanyContextKey(key);
    if (!isExplicitCompanyKey && isBlockedSubtreeKey(key)) continue;

    // 支持 Nuxt 3 / Pinia `devalue` 扁平数组索引解引用（如 `{ email: 3 }` -> `root[3]`）
    let value: unknown = rawVal;
    if (
      wctx.devalueRoot &&
      typeof rawVal === 'number' &&
      Number.isInteger(rawVal) &&
      rawVal >= 0 &&
      rawVal < wctx.devalueRoot.length
    ) {
      if (wctx.visitedDevalueIndices.has(rawVal)) continue;
      wctx.visitedDevalueIndices.add(rawVal);
      value = wctx.devalueRoot[rawVal];
    }

    const childCompanyCtx = nextCompanyCtx || isCompanyContextKey(key);
    walkJsonNode(value, key, childCompanyCtx, inGenericArray, depth + 1, wctx);
  }
}

/** 线性时间平衡括号扫描器，从 `window.__NUXT__ = { ... }` 中截取合法 JSON 对象/数组文本。 */
function extractBalancedJsonLiteral(text: string, startIndex: number): string | null {
  let i = startIndex;
  const len = Math.min(text.length, startIndex + MAX_JSON_SCRIPT_CHARS);
  while (i < len && /\s/u.test(text[i]!)) i += 1;
  if (i >= len) return null;
  const open = text[i]!;
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';

  let depth = 0;
  let quote: string | null = null;
  const begin = i;
  for (; i < len; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"') {
      quote = '"';
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(begin, i + 1);
    }
  }
  return null;
}

/** 线性时间读取从起始引号后开始的双引号 JSON 字符串内容（防 ReDoS）。 */
function readDoubleQuotedJsonPayload(text: string, contentStart: number, maxLen = 131_072): string | null {
  const limit = Math.min(text.length, contentStart + maxLen);
  let i = contentStart;
  while (i < limit) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return text.slice(contentStart, i);
    }
    i += 1;
  }
  return null;
}

/** 解析 Next.js App Router `self.__next_f.push([1, "..."])` 荷载中的同域/显式联系邮箱。 */
function extractNextFlightEmails(scriptBody: string, wctx: WalkContext): void {
  if (!scriptBody.includes('__next_f.push')) return;
  NEXT_FLIGHT_START_RE.lastIndex = 0;
  let chunks = 0;
  let m: RegExpExecArray | null;
  while ((m = NEXT_FLIGHT_START_RE.exec(scriptBody)) !== null) {
    chunks += 1;
    if (chunks > MAX_NEXT_FLIGHT_CHUNKS || wctx.out.length >= wctx.cap) break;
    const rawQuoted = readDoubleQuotedJsonPayload(scriptBody, m.index + m[0].length);
    if (!rawQuoted) continue;
    NEXT_FLIGHT_START_RE.lastIndex = m.index + m[0].length + rawQuoted.length + 1;
    let payload: string;
    try {
      payload = JSON.parse(`"${rawQuoted}"`) as string;
    } catch {
      continue;
    }
    if (!payload.includes('@')) continue;

    // 尝试解析 Next.js Flight 行中的 JSON 段（如 `2b:["$","a",null,{"href":"mailto:..."}]`）
    for (const line of payload.split('\n')) {
      if (!line.includes('@') || wctx.out.length >= wctx.cap) continue;
      const colon = line.indexOf(':');
      const jsonStart = colon >= 0 && colon <= 12 ? colon + 1 : 0;
      const candidate = line.slice(jsonStart).trim();
      if (candidate.startsWith('{') || candidate.startsWith('[')) {
        try {
          const parsed: unknown = JSON.parse(candidate);
          walkJsonNode(parsed, '', false, false, 0, wctx);
          continue;
        } catch {
          // 回退到安全字符串提取（仅接受同域或显式 mailto）
        }
      }
      if (wctx.companyDomain) {
        for (const email of extractEmailsFromJsonString(line)) {
          if (isSameOrSubdomain(email, wctx.companyDomain)) {
            admitEmail(email, '', false, false, wctx);
          }
        }
      }
    }
  }
}

/**
 * 从 HTML 中提取 4B SPA 内嵌 JSON 与 JSON-LD 里的本公司邮箱。
 */
export function extractEmbeddedJsonEmails(
  html: string,
  options: ExtractEmbeddedJsonOptions = {},
): string[] {
  if (!html || !/<script\b/iu.test(html)) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_CHARS);
  const companyDomain = normalizeDomainHost(options.domain);
  const cap = options.cap ?? 40;
  const excludeJsonLdPerson = options.excludeJsonLdPerson ?? true;

  const out: string[] = [];
  const seen = new Set<string>();

  SCRIPT_TAG_RE.lastIndex = 0;
  let processedScripts = 0;

  for (const m of bounded.matchAll(SCRIPT_TAG_RE)) {
    if (out.length >= cap) break;
    const attrs = m[1] ?? '';
    if (/\bsrc\s*=/iu.test(attrs)) continue;
    const body = m[2] ?? '';
    if (!body || body.length > MAX_JSON_SCRIPT_CHARS || !body.includes('@')) continue;

    const typeMatch = SCRIPT_TYPE_ATTR_RE.exec(attrs);
    const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? '').trim().toLowerCase().split(';', 1)[0]!.trim();
    const idMatch = SCRIPT_ID_ATTR_RE.exec(attrs);
    const scriptId = (idMatch?.[1] ?? idMatch?.[2] ?? '').trim();

    if (scriptId && BLOCKED_SCRIPT_ID_RE.test(scriptId)) continue;

    const isJsonLd = scriptType === 'application/ld+json';
    const isAppJson =
      scriptType === 'application/json' ||
      scriptId === '__NEXT_DATA__' ||
      scriptId === '__NUXT_DATA__' ||
      scriptId === 'PINIA_COLADA';

    if (isJsonLd || isAppJson) {
      processedScripts += 1;
      if (processedScripts > MAX_JSON_SCRIPTS) break;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.trim());
      } catch {
        continue;
      }
      const isDevalue =
        !isJsonLd &&
        Array.isArray(parsed) &&
        (scriptId === '__NUXT_DATA__' || scriptId === 'PINIA_COLADA' || (Array.isArray(parsed[0]) && typeof parsed[0][0] === 'string'));
      const wctx: WalkContext = {
        companyDomain,
        excludeJsonLdPerson,
        isJsonLd,
        devalueRoot: isDevalue ? (parsed as unknown[]) : null,
        visitedDevalueIndices: new Set<number>(),
        out,
        seen,
        cap,
        visited: 0,
      };
      if (isDevalue) {
        // Nuxt 3 / Pinia 扁平数组：从入口对象索引开始按语义键遍历，同时对根数组内的同域独立邮箱做同域门禁
        const rootArr = parsed as unknown[];
        const entryObj = rootArr.find((el) => el && typeof el === 'object' && !Array.isArray(el));
        if (entryObj) {
          walkJsonNode(entryObj, '', false, false, 0, wctx);
        } else {
          walkJsonNode(parsed, '', false, false, 0, wctx);
        }
      } else {
        walkJsonNode(parsed, '', false, false, 0, wctx);
      }
      continue;
    }

    // 非 application/json 脚本：仅处理显式 SPA 状态注入（window.__NUXT__ / window.__INITIAL_STATE__ / self.__next_f.push）
    if (body.includes('__next_f.push')) {
      processedScripts += 1;
      if (processedScripts > MAX_JSON_SCRIPTS) break;
      const wctx: WalkContext = {
        companyDomain,
        excludeJsonLdPerson,
        isJsonLd: false,
        devalueRoot: null,
        visitedDevalueIndices: new Set<number>(),
        out,
        seen,
        cap,
        visited: 0,
      };
      extractNextFlightEmails(body, wctx);
      continue;
    }

    if (/window\.__(?:NUXT|NEXT_DATA|INITIAL_STATE|PRELOADED_STATE|APOLLO_STATE|APP_STATE)__/u.test(body)) {
      processedScripts += 1;
      if (processedScripts > MAX_JSON_SCRIPTS) break;
      WINDOW_STATE_RE.lastIndex = 0;
      for (const wm of body.matchAll(WINDOW_STATE_RE)) {
        const start = (wm.index ?? 0) + wm[0].length;
        const jsonLit = extractBalancedJsonLiteral(body, start);
        if (!jsonLit) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonLit);
        } catch {
          continue;
        }
        const wctx: WalkContext = {
          companyDomain,
          excludeJsonLdPerson,
          isJsonLd: false,
          devalueRoot: null,
          visitedDevalueIndices: new Set<number>(),
          out,
          seen,
          cap,
          visited: 0,
        };
        walkJsonNode(parsed, '', false, false, 0, wctx);
      }
    }
  }

  return out;
}
