/**
 * 共用本地邮箱反混淆模块（纯函数、无网络请求、无 LLM、不执行 JS）。
 *
 * 按产品负责人 2026-12-07 决定，覆盖所有可在本地确定性还原的邮箱混淆：
 * - Cloudflare Email Obfuscation：`data-cfemail="<hex>"` 与 `/cdn-cgi/l/email-protection#<hex>`
 *   （含 DOM 原位还原、原始 HTML 及缓存 Markdown 抽取）；
 * - HTML 实体编码（十进制 `&#64;`、十六进制 `&#x40;`、命名实体 `&commat;`/`&period;` 等，
 *   含实体编码的 `mailto:` 链接及百分号编码 `mailto:`）；
 * - 文本混淆：`[at]`/`(at)`/`{at}`/`[@]`/`(ät)`/`[arroba]`/`[arobase]`、`[dot]`/`(dot)`/`{dot}`/`[.]`/`(punkt)` 等；
 * - 2A 固定模板型客户端 JS 混淆：WordPress EAE/EEB ROT13（`.__eae_r13` / `__eae_open` / `data-enc-email`）
 *   与 EAE Pro ROT47、TYPO3 `linkTo_UnCryptMailto` / `data-mailto-token`、Joomla `cloak` /
 *   `<joomla-hidden-mail>`、Drupal `SpamSpan`、`atob` Base64 `mailto`、常见简单字符串拼接；
 * - 4A CSS 视觉混淆与邮箱内隐藏干扰字：`unicode-bidi: bidi-override; direction: rtl` 与 `<bdo dir="rtl">`
 *   倒序邮箱、邮箱内部 `display:none`/`visibility:hidden`/`hidden` 蜜罐干扰字剔除（绝不伤整块隐藏区域）、
 *   `data-user`/`data-domain` 属性拼接与静态 `::before`/`::after` `content:` 还原；
 * - 4B SPA 内嵌 JSON：`__NEXT_DATA__`、Next.js `self.__next_f.push`、`__NUXT_DATA__` / `window.__NUXT__`、
 *   内联 `application/json` 与 JSON-LD（严格限定同主域或明确公司联系字段，拦截第三方邮箱与监控 DSN）。
 *
 * 不做：CleanTalk 等服务端打码（防过云端人机校验）、真动态 JS 渲染（2B）、图片 OCR、自定义字体映射。
 * 还原结果直接交给现有明文邮箱分类、归属、禁联与验证链路，不设特殊通道。
 */

import { decodeHtmlEntities } from '../adapters/html-visible-text';
import {
  buildDomDeobfuscationContext,
  extractCssAndDomObfuscatedEmails,
  extractObfuscatedEmailsFromElementsReadOnly,
  parseStaticCssEmailHints,
  restoreCssAndDomEmailsInContainer,
  stripInlineHiddenDecoysInContainer,
  type DomDeobfuscationContext,
  type ExtractElementsObfuscatedOptions,
} from './email-deobfuscation-css';
import {
  decodeBase64EmailSnippet,
  decodeEebEncEmail,
  decodeJoomlaHiddenMail,
  decodeRot13,
  decodeRot47,
  decodeTypo3Mailto,
  decodeTypo3String,
  extractJoomlaCloakFromScript,
  extractJsObfuscatedEmails,
  extractSimpleConcatEmailsFromScript,
} from './email-deobfuscation-js';
import {
  extractEmbeddedJsonEmails,
  type ExtractEmbeddedJsonOptions,
} from './email-deobfuscation-json';
import {
  extractHtmlMailtoEmails,
  LEFT_BOUNDARY,
  MAX_HTML_SCAN_CHARS,
  MAX_TEXT_SCAN_CHARS,
  normalizeCandidateEmail,
  PLAIN_EMAIL_RE,
  RIGHT_BOUNDARY,
  safeDecodeURIComponent,
  toSafeHrefEmail,
  type NormalizeEmailOptions,
} from './email-deobfuscation-primitives';

export {
  buildDomDeobfuscationContext,
  decodeBase64EmailSnippet,
  decodeEebEncEmail,
  decodeHtmlEntities,
  decodeJoomlaHiddenMail,
  decodeRot13,
  decodeRot47,
  decodeTypo3Mailto,
  decodeTypo3String,
  extractCssAndDomObfuscatedEmails,
  extractEmbeddedJsonEmails,
  extractHtmlMailtoEmails,
  extractJsObfuscatedEmails,
  extractObfuscatedEmailsFromElementsReadOnly,
  normalizeCandidateEmail,
  parseStaticCssEmailHints,
  restoreCssAndDomEmailsInContainer,
  stripInlineHiddenDecoysInContainer,
  type DomDeobfuscationContext,
  type ExtractElementsObfuscatedOptions,
  type ExtractEmbeddedJsonOptions,
  type NormalizeEmailOptions,
};

const MAX_CF_HEX_LEN = 512;

const CF_EMAIL_HREF_RE = /\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})/iu;
const CF_EMAIL_SCAN_RE =
  /(?:\bdata-cfemail\s*=\s*(?:["']([0-9a-f]{4,512})["']|([0-9a-f]{4,512})(?=[\s/>]))|\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512}))/giu;
const CF_PLACEHOLDER_TEXT_RE = /^\[?email[\s\u00a0]+protected\]?$/iu;
const MD_CF_PLACEHOLDER_LINK_RE =
  /\[\\?\[?email[\s\u00a0]+protected\\?\]?\]\((?:https?:\/\/[^)\s]{1,256})?\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})\)/giu;
const RAW_CF_LINK_RE =
  /(?:https?:\/\/[^\s)>"']{1,256})?\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})/giu;

// 仅允许同一行内的少量空格，防止跨行把两段无关文字拼成邮箱。
const HS = String.raw`[ \t]{0,3}`;
const HS_REQ = String.raw`[ \t]{1,3}`;
const INNER_HS = String.raw`[ \t]{0,2}`;

const AT_WORD = String.raw`(?:at|ät|@|arobase|arroba)`;
const DOT_WORD = String.raw`(?:dot|\.|punkt|point|punto)`;

const BRACKETED_AT =
  String.raw`(?:\[${INNER_HS}${AT_WORD}${INNER_HS}\]|\(${INNER_HS}${AT_WORD}${INNER_HS}\)|\{${INNER_HS}${AT_WORD}${INNER_HS}\})`;
const BRACKETED_DOT =
  String.raw`(?:\[${INNER_HS}${DOT_WORD}${INNER_HS}\]|\(${INNER_HS}${DOT_WORD}${INNER_HS}\)|\{${INNER_HS}${DOT_WORD}${INNER_HS}\})`;
const BARE_AT = String.raw`${HS_REQ}(?:at|ät)${HS_REQ}`;
const BARE_DOT = String.raw`${HS_REQ}(?:dot|punkt)${HS_REQ}`;

const LOCAL_ATOM = String.raw`[a-z0-9_%+-]{1,32}`;
const LOCAL_SEP = String.raw`(?:\.|${HS}${BRACKETED_DOT}${HS})`;
const LOCAL_PART = String.raw`${LOCAL_ATOM}(?:${LOCAL_SEP}${LOCAL_ATOM}){0,4}`;
const DOMAIN_LABEL = String.raw`[a-z0-9-]{1,63}`;

// 规则 1：显式括号 @ 记号（`[at]`/`(at)`/`{at}`/`[@]`/`(ät)` 等），域名点可为字面 `.`、括号点或裸词 `dot`/`punkt`。
const BRACKETED_AT_EMAIL_RE = new RegExp(
  String.raw`${LEFT_BOUNDARY}(?<local>${LOCAL_PART})${HS}${BRACKETED_AT}${HS}` +
    String.raw`(?<domain>${DOMAIN_LABEL}(?:(?:\.|${HS}${BRACKETED_DOT}${HS}|${BARE_DOT})${DOMAIN_LABEL}){1,5})${RIGHT_BOUNDARY}`,
  'giu',
);

// 规则 2：字面 `@` + 括号点（`info@acme[dot]de`、`john[dot]doe@acme.de`）。
const LITERAL_AT_BRACKETED_DOT_RE = new RegExp(
  String.raw`${LEFT_BOUNDARY}(?<local>${LOCAL_PART})@` +
    String.raw`(?<domain>${DOMAIN_LABEL}(?:(?:\.|${HS}${BRACKETED_DOT}${HS})${DOMAIN_LABEL}){1,5})${RIGHT_BOUNDARY}`,
  'giu',
);

// 规则 3：裸词 `at`/`ät` + 至少一个混淆点（绝不匹配 `visit us at example.com`）。
const BARE_AT_OBFUSCATED_DOT_RE = new RegExp(
  String.raw`${LEFT_BOUNDARY}(?<local>${LOCAL_PART})${BARE_AT}` +
    String.raw`(?<domain>${DOMAIN_LABEL}(?:(?:\.|${HS}${BRACKETED_DOT}${HS}|${BARE_DOT})${DOMAIN_LABEL}){1,5})${RIGHT_BOUNDARY}`,
  'giu',
);

const BRACKETED_DOT_TEST_RE = new RegExp(BRACKETED_DOT, 'iu');
const BARE_DOT_TEST_RE = new RegExp(BARE_DOT, 'iu');
const LOCAL_DOT_REPLACE_RE = new RegExp(String.raw`${HS}${BRACKETED_DOT}${HS}`, 'giu');
const DOMAIN_DOT_REPLACE_RE = new RegExp(
  String.raw`${HS}${BRACKETED_DOT}${HS}|${BARE_DOT}`,
  'giu',
);

const ENTITY_HINT_RE = /&(?:#\d{2,4}|#x[0-9a-f]{2,4}|commat|period|colon|plus|lowbar|hyphen|dash);/iu;

// 双裸词（`at` + `dot`/`punkt`）下过滤普通英文/德文正文高频词（不含合法业务邮箱本地部如 members/partners/shop/order/online），
// 避免 `"working at a dot com"` / `"engineers at ... dot de"` 等误判。
const BARE_PROSE_LOCAL_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'so', 'as', 'at', 'by', 'for', 'from', 'in', 'into',
  'of', 'on', 'onto', 'to', 'up', 'out', 'off', 'over', 'with', 'without', 'is', 'am', 'are',
  'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'can', 'could', 'will', 'would',
  'should', 'may', 'might', 'must', 'have', 'has', 'had', 'not', 'no', 'yes', 'it', 'its', 'this',
  'that', 'these', 'those', 'we', 'us', 'our', 'you', 'your', 'me', 'my', 'he', 'him', 'his',
  'she', 'her', 'they', 'them', 'their', 'here', 'there', 'now', 'then', 'just', 'also', 'only',
  'more', 'most', 'all', 'any', 'some', 'each', 'every', 'both', 'few', 'many', 'such', 'own',
  'look', 'looks', 'looked', 'looking', 'work', 'works', 'worked', 'working', 'aim', 'aimed',
  'start', 'started', 'stop', 'stopped', 'meet', 'meets', 'meeting', 'stay', 'live', 'living',
  'visit', 'see', 'read', 'found', 'find', 'check', 'click', 'available', 'located', 'based',
  'registered', 'published', 'listed', 'shown', 'open', 'close', 'back', 'down', 'again',
  'buy', 'join', 'call', 'reach', 'engineer', 'engineers', 'expert',
  'experts', 'specialist', 'specialists', 'developer', 'developers', 'researcher', 'researchers',
  'scientist', 'scientists', 'user', 'users', 'staff', 'people', 'colleagues', 'everyone', 'anyone',
  'today', 'tomorrow', 'stand', 'booth', 'hall', 'show',
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'und', 'oder',
  'mit', 'von', 'vom', 'zu', 'zum', 'zur', 'im', 'am', 'bei', 'auf', 'aus', 'nach', 'wir', 'sie',
  'uns', 'ihr', 'ist', 'sind', 'war', 'nicht',
]);

// 既可作正文词又可作合法邮箱本地部的词：仅在明显句中正文语境下拦截，保留独立或冒号/引导词后的邮箱。
const BARE_AT_AMBIGUOUS_LOCAL_WORDS = new Set([
  'shop', 'store', 'order', 'online', 'member', 'members', 'partner', 'partners',
  'customer', 'customers', 'client', 'clients', 'event', 'events', 'fair', 'expo', 'conference',
]);

// 圆括号 `(at)` 搭配字面点号（无混淆点）时绝对拦截的代词/虚词/动词（如 `"Meet us (at) hall3.messe.de"`）。
const PAREN_AT_ALWAYS_STOPWORDS = new Set([
  'a', 'an', 'the', 'us', 'me', 'you', 'we', 'they', 'him', 'her', 'them', 'it', 'this', 'that',
  'here', 'there', 'now', 'today', 'available', 'located', 'based',
  'meet', 'visit', 'find', 'join', 'stay', 'work', 'working', 'look', 'looking', 'see', 'read',
  'check', 'click', 'buy', 'register', 'hosted', 'held', 'shown', 'listed',
  'uns', 'wir', 'sie', 'hier', 'dort', 'jetzt', 'heute',
]);

// 可作真实邮箱本地部（如 `Online-Shop: shop (at) ...`、`online (at) ...`）但在正文动词后属于自然语言（如 `Order online (at) ...`）的词。
const PAREN_AT_PROSE_CONTEXT_STOPWORDS = new Set([
  'online', 'shop', 'order', 'live', 'open',
]);

const CONTACT_INTRO_BEFORE_LOCAL_RE =
  /(?:e-?mail|mail|contact|kontakt|write\s+to|send\s+to|reach(?:\s+us)?|an|unter)\s+$/iu;

const PROSE_DETERMINER_BEFORE_LOCAL_RE =
  /\b(?:our|your|their|my|his|her|the|these|those|many|all|some)\s+$/iu;

const PROSE_CONTINUATION_AFTER_DOMAIN_RE =
  /^[ \t]+(?:for|to|with|in|on|at|and|or|from|by|of|as|today|now|here|partner|network|spares|details|more)\b/u;

const BARE_PROSE_DOMAIN_STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'our', 'your', 'my', 'his', 'her', 'its', 'their', 'one',
  'two', 'new', 'old', 'big', 'small', 'red', 'blue', 'green', 'black', 'white', 'polka', 'single',
  'double', 'first', 'last', 'next', 'dot', 'com', 'net', 'org', 'www', 'der', 'die', 'das', 'ein',
  'eine',
]);

export interface ExtractHtmlEmailsOptions {
  /** 返回邮箱数量上限（默认 60）。 */
  readonly cap?: number;
  /** 目标公司主域（供 4B SPA 内嵌 JSON 做同域与防第三方误归属校验）。 */
  readonly domain?: string | null;
  /** 扫描 JSON-LD 时是否跳过 Person 节点（默认 true）。 */
  readonly excludeJsonLdPerson?: boolean;
}

export interface RestoreDocumentOptions {
  /** 目标公司主域（供 4B SPA 内嵌 JSON 归属校验）。 */
  readonly domain?: string | null;
  /** 原始 HTML（用于 4B SPA 内嵌 JSON 与脚本提取；缺省时由 document 序列化兜底）。 */
  readonly rawHtml?: string;
  /** 仅在指定容器内做原位还原（如页脚容器，不修改页面其余 DOM）。 */
  readonly containers?: readonly Element[];
  /** 扫描 JSON-LD 时是否跳过 Person 节点（默认 true）。 */
  readonly excludeJsonLdPerson?: boolean;
}

/**
 * Cloudflare Email Obfuscation（`data-cfemail` / `/cdn-cgi/l/email-protection#<hex>`）：
 * 首字节为 XOR key，其余字节逐字节异或还原。
 */
export function decodeCfEmail(encoded: string): string | null {
  const hex = encoded.trim().toLowerCase();
  if (
    hex.length < 4 ||
    hex.length > MAX_CF_HEX_LEN ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/u.test(hex)
  ) {
    return null;
  }
  const key = Number.parseInt(hex.slice(0, 2), 16);
  let decoded = '';
  for (let i = 2; i < hex.length; i += 2) {
    const code = Number.parseInt(hex.slice(i, i + 2), 16) ^ key;
    if (code < 0x20 || code > 0x7e) return null;
    decoded += String.fromCharCode(code);
  }
  const withoutScheme = decoded.trim().replace(/^mailto:/iu, '');
  const addressPart = withoutScheme.split('?', 1)[0] ?? '';
  return normalizeCandidateEmail(safeDecodeURIComponent(addressPart));
}

/** 从原始 HTML 或缓存 Markdown 中提取全部 Cloudflare 混淆邮箱（去重、小写）。 */
export function extractCfEmails(input: string, cap = 60): string[] {
  if (!input) return [];
  const bounded = input.slice(0, MAX_HTML_SCAN_CHARS);
  if (!/cfemail|email-protection#/iu.test(bounded)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of bounded.matchAll(CF_EMAIL_SCAN_RE)) {
    const hex = match[1] ?? match[2] ?? match[3];
    if (!hex) continue;
    const email = decodeCfEmail(hex);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
    if (out.length >= cap) break;
  }
  return out;
}

/** 从单个 DOM 节点（`[data-cfemail]` 或 `a[href*="/cdn-cgi/l/email-protection"]`）解码 CF 邮箱。 */
export function decodeCfEmailElement(el: Element): string | null {
  const attr = el.getAttribute('data-cfemail');
  if (attr) {
    const decoded = decodeCfEmail(attr);
    if (decoded) return decoded;
  }
  const href = el.getAttribute('href');
  if (href) {
    const match = CF_EMAIL_HREF_RE.exec(href);
    if (match?.[1]) {
      const decoded = decodeCfEmail(match[1]);
      if (decoded) return decoded;
    }
  }
  if (el.localName === 'a' || el.tagName?.toUpperCase() === 'A') {
    const nested = el.querySelector('[data-cfemail]')?.getAttribute('data-cfemail');
    if (nested) return decodeCfEmail(nested);
  }
  return null;
}

function restoreCfEmailsInRoot(root: Document | Element): number {
  let restored = 0;
  for (const anchor of Array.from(root.querySelectorAll('a[href*="/cdn-cgi/l/email-protection"]'))) {
    if (anchor.closest('script,style,template,noscript')) continue;
    const rawEmail = decodeCfEmailElement(anchor);
    const email = rawEmail ? toSafeHrefEmail(rawEmail) : null;
    if (!email) continue;
    anchor.setAttribute('href', `mailto:${email}`);
    const hasNestedCf = Boolean(anchor.querySelector('[data-cfemail]'));
    if (!hasNestedCf && !anchor.hasAttribute('data-cfemail')) {
      const text = (anchor.textContent ?? '').trim();
      if (CF_PLACEHOLDER_TEXT_RE.test(text)) {
        anchor.textContent = email;
      }
    }
    restored += 1;
  }
  for (const node of Array.from(root.querySelectorAll('[data-cfemail]'))) {
    if (node.closest('script,style,template,noscript')) continue;
    const email = decodeCfEmail(node.getAttribute('data-cfemail') ?? '');
    if (!email) continue;
    node.textContent = email;
    node.removeAttribute('data-cfemail');
    node.classList?.remove('__cf_email__');
    restored += 1;
  }
  return restored;
}

/**
 * 在已解析的 DOM 中原位还原 Cloudflare 混淆邮箱：
 * - `a[href*="/cdn-cgi/l/email-protection"]` 改写为 `href="mailto:<email>"`（保留非占位的链接文案，
 *   让下游 `businessEmailLinks` 等标签校验照常生效）；
 * - `[data-cfemail]` 节点的文本替换为明文邮箱并移除混淆属性。
 */
export function restoreCfEmailsInDocument(document: Document): number {
  return restoreCfEmailsInRoot(document);
}

function collectNonScriptTextLower(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node, depth: number) => {
    if (depth > 48) return;
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (v) parts.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = ((node as Element).tagName ?? '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') return;
    for (const child of Array.from(node.childNodes ?? [])) {
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return parts.join(' ').toLowerCase();
}

/**
 * 在已解析的 DOM（移除 `<script>`/`<style>` 前）中原位还原所有本地可解混淆邮箱：
 * CF + 2A 固定模板 JS + 4A CSS/RTL/邮箱内隐藏干扰字/属性/伪元素 + 4B SPA 内嵌 JSON。
 * 当传入 `options.containers` 时，仅在指定容器内做原位修改（例如页脚捕获），不改页面其余节点。
 */
export function restoreObfuscatedEmailsInDocument(
  document: Document,
  options: RestoreDocumentOptions = {},
): string[] {
  const ctx = buildDomDeobfuscationContext(document);
  const restored: string[] = [];
  const seen = new Set<string>();
  const record = (email: string) => {
    if (!email || seen.has(email)) return;
    seen.add(email);
    restored.push(email);
  };

  if (options.containers) {
    for (const container of options.containers) {
      restoreCfEmailsInRoot(container);
      for (const email of restoreCssAndDomEmailsInContainer(container, ctx)) {
        record(email);
      }
    }
    return restored;
  }

  restoreCfEmailsInRoot(document);
  const bodyOrRoot = document.body ?? document.documentElement;
  if (bodyOrRoot) {
    for (const email of restoreCssAndDomEmailsInContainer(bodyOrRoot, ctx)) {
      record(email);
    }

    // 2A 位于 body 内的 inline document.write / 拼接脚本：在脚本移除前于原位写入还原邮箱
    const inlineScriptEmails = new Set<string>();
    for (const scriptEl of Array.from(bodyOrRoot.querySelectorAll('script'))) {
      if (scriptEl.hasAttribute('src')) continue;
      const type = (scriptEl.getAttribute('type') ?? '').trim().toLowerCase();
      if (type === 'application/json' || type === 'application/ld+json') continue;
      const body = scriptEl.textContent ?? '';
      if (!body || body.length > 64_000) continue;

      const scriptFound: string[] = [];
      if (/\baddy[A-Za-z0-9_$]*/u.test(body)) {
        const joomla = extractJoomlaCloakFromScript(body);
        for (const email of joomla.emails) {
          if (!seen.has(email)) scriptFound.push(email);
        }
      }
      for (const email of extractSimpleConcatEmailsFromScript(body, 15)) {
        if (!seen.has(email) && !scriptFound.includes(email)) scriptFound.push(email);
      }
      if (scriptFound.length > 0 && scriptEl.parentNode) {
        const span = document.createElement('span');
        span.textContent = ` ${scriptFound.join(' ')} `;
        scriptEl.parentNode.insertBefore(span, scriptEl);
        for (const email of scriptFound) {
          inlineScriptEmails.add(email);
          record(email);
        }
      }
    }

    // 2A 剩余脚本邮箱（如 head 里的 atob/fromCharCode/unescape/join/reverse）+ 4B SPA 内嵌 JSON
    const sourceHtml = options.rawHtml ?? document.toString();
    const extraEmails: string[] = [];
    for (const email of extractJsObfuscatedEmails(sourceHtml, 40)) {
      if (!seen.has(email) && !inlineScriptEmails.has(email)) {
        extraEmails.push(email);
        record(email);
      }
    }
    for (const email of extractEmbeddedJsonEmails(sourceHtml, {
      domain: options.domain,
      cap: 40,
      excludeJsonLdPerson: options.excludeJsonLdPerson ?? true,
    })) {
      if (!seen.has(email) && !inlineScriptEmails.has(email)) {
        extraEmails.push(email);
        record(email);
      }
    }

    if (extraEmails.length > 0) {
      const existingText = collectNonScriptTextLower(bodyOrRoot);
      const missing = extraEmails.filter((email) => !existingText.includes(email));
      if (missing.length > 0) {
        const holder = document.createElement('div');
        holder.setAttribute('data-deobfuscated-emails', '1');
        for (const email of missing) {
          const safeEmail = toSafeHrefEmail(email);
          if (!safeEmail) continue;
          const link = document.createElement('a');
          link.setAttribute('href', `mailto:${safeEmail}`);
          link.textContent = safeEmail;
          holder.appendChild(link);
          holder.appendChild(document.createTextNode(' '));
        }
        bodyOrRoot.appendChild(holder);
      }
    }
  }

  return restored;
}

/**
 * 在缓存 Markdown 或纯文本中原位还原 Cloudflare `/cdn-cgi/l/email-protection#<hex>` 链接，
 * 让下游按邮箱周围上下文（如办公地址、业务引导文案）做判断时与明文页面行为一致。
 */
export function restoreCfEmailsInText(text: string): string {
  if (!text || !/email-protection#/iu.test(text)) return text;
  return text
    .replace(MD_CF_PLACEHOLDER_LINK_RE, (match, hex: string) => decodeCfEmail(hex) ?? match)
    .replace(RAW_CF_LINK_RE, (match, hex: string) => {
      const email = decodeCfEmail(hex);
      return email ? `mailto:${email}` : match;
    });
}

/**
 * 从 HTML 中提取全部本地可确定性还原的邮箱：
 * 实体/百分号编码 `mailto:` + Cloudflare + 2A 客户端 JS 模板 + 4A CSS/DOM 视觉混淆与蜜罐剔除 +
 * 4B SPA 内嵌 JSON（按 `domain` 与明确公司联系字段做防第三方过滤）。
 */
export function extractDeobfuscatedEmailsFromHtml(
  html: string,
  capOrOptions: number | ExtractHtmlEmailsOptions = 60,
): string[] {
  if (!html) return [];
  const opts: ExtractHtmlEmailsOptions =
    typeof capOrOptions === 'number' ? { cap: capOrOptions } : capOrOptions;
  const cap = opts.cap ?? 60;
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string) => {
    if (seen.has(email) || out.length >= cap) return;
    seen.add(email);
    out.push(email);
  };

  for (const email of extractHtmlMailtoEmails(html, cap)) push(email);
  for (const email of extractCfEmails(html, cap)) push(email);
  if (out.length < cap) {
    for (const email of extractJsObfuscatedEmails(html, cap - out.length)) push(email);
  }
  if (out.length < cap) {
    for (const email of extractCssAndDomObfuscatedEmails(html, cap - out.length)) push(email);
  }
  if (out.length < cap) {
    for (const email of extractEmbeddedJsonEmails(html, {
      domain: opts.domain,
      cap: cap - out.length,
      excludeJsonLdPerson: opts.excludeJsonLdPerson ?? true,
    })) {
      push(email);
    }
  }
  return out;
}

function collectTextObfuscatedEmails(text: string, out: string[], seen: Set<string>, cap: number): void {
  const push = (localRaw: string, domainRaw: string) => {
    if (out.length >= cap) return;
    const local = localRaw.replace(LOCAL_DOT_REPLACE_RE, '.').trim().toLowerCase();
    const domain = domainRaw.replace(DOMAIN_DOT_REPLACE_RE, '.').trim().toLowerCase();
    const email = normalizeCandidateEmail(`${local}@${domain}`, {
      requireIcannTld: true,
      rejectWwwHost: true,
    });
    if (!email || seen.has(email)) return;
    seen.add(email);
    out.push(email);
  };

  // 规则 1：显式括号 @ 记号（`info(at)acme.de`、`info [at] acme [dot] de` 等）
  for (const match of text.matchAll(BRACKETED_AT_EMAIL_RE)) {
    if (out.length >= cap) return;
    const local = match.groups?.local;
    const domain = match.groups?.domain;
    if (!local || !domain) continue;
    const hasObfuscatedDot =
      BRACKETED_DOT_TEST_RE.test(local) ||
      BRACKETED_DOT_TEST_RE.test(domain) ||
      BARE_DOT_TEST_RE.test(domain);
    // 仅有圆括号 `(at)` 加空格且无混淆点时：绝对虚词直接拦截；歧义词（online/shop/order）仅在正文动词后拦截（不伤 `shop (at) ...`、`online (at) ...`）
    if (!hasObfuscatedDot && /[ \t]\([ \t]{0,2}at[ \t]{0,2}\)[ \t]/iu.test(match[0])) {
      const lowerLocal = local.toLowerCase();
      if (PAREN_AT_ALWAYS_STOPWORDS.has(lowerLocal)) {
        continue;
      }
      if (PAREN_AT_PROSE_CONTEXT_STOPWORDS.has(lowerLocal)) {
        const matchIdx = match.index ?? 0;
        const prefix = text.slice(Math.max(0, matchIdx - 24), matchIdx);
        if (/[\p{L}][ \t]+$/u.test(prefix) && !CONTACT_INTRO_BEFORE_LOCAL_RE.test(prefix)) {
          continue;
        }
      }
    }
    push(local, domain);
  }

  // 规则 2：字面 `@` + 至少一个括号点（`info@acme[dot]de`、`john[dot]doe@acme.de`）
  for (const match of text.matchAll(LITERAL_AT_BRACKETED_DOT_RE)) {
    if (out.length >= cap) return;
    const local = match.groups?.local;
    const domain = match.groups?.domain;
    if (!local || !domain) continue;
    if (!BRACKETED_DOT_TEST_RE.test(local) && !BRACKETED_DOT_TEST_RE.test(domain)) continue;
    push(local, domain);
  }

  // 规则 3：裸词 `at`/`ät` + 至少一个混淆点（绝不放行 `visit us at example.com`）
  for (const match of text.matchAll(BARE_AT_OBFUSCATED_DOT_RE)) {
    if (out.length >= cap) return;
    const local = match.groups?.local;
    const domain = match.groups?.domain;
    if (!local || !domain) continue;
    const hasBracketedDot = BRACKETED_DOT_TEST_RE.test(domain) || BRACKETED_DOT_TEST_RE.test(local);
    const hasBareDot = BARE_DOT_TEST_RE.test(domain);
    if (!hasBracketedDot && !hasBareDot) continue;
    if (!hasBracketedDot) {
      // 双裸词形态：额外过滤正文虚词与单字符域标签
      const normalizedLocal = local.toLowerCase();
      const firstDomainLabel = domain
        .replace(DOMAIN_DOT_REPLACE_RE, '.')
        .toLowerCase()
        .split('.')[0] ?? '';
      if (
        BARE_PROSE_LOCAL_STOPWORDS.has(normalizedLocal) ||
        firstDomainLabel.length < 2 ||
        BARE_PROSE_DOMAIN_STOPWORDS.has(firstDomainLabel)
      ) {
        continue;
      }
      if (BARE_AT_AMBIGUOUS_LOCAL_WORDS.has(normalizedLocal)) {
        const matchIdx = match.index ?? 0;
        const prefix = text.slice(Math.max(0, matchIdx - 24), matchIdx);
        const suffix = text.slice(matchIdx + match[0].length, matchIdx + match[0].length + 24);
        const startsCapitalized = /^[A-Z][a-z]/u.test(local);
        if (
          PROSE_DETERMINER_BEFORE_LOCAL_RE.test(prefix) ||
          (startsCapitalized && PROSE_CONTINUATION_AFTER_DOMAIN_RE.test(suffix))
        ) {
          continue;
        }
      }
    }
    push(local, domain);
  }
}

/**
 * 文本混淆与 HTML 实体编码邮箱解码（`info [at] domain [dot] de`、`info(at)domain.de`、
 * `info@domain[dot]de`、`info&#64;domain.de`、`info&commat;domain&period;de` 等）。
 */
export function decodeObfuscatedEmails(text: string, cap = 60): string[] {
  if (!text) return [];
  const bounded = text.slice(0, MAX_TEXT_SCAN_CHARS);
  const out: string[] = [];
  const seen = new Set<string>();

  const hasEntities = bounded.includes('&') && (ENTITY_HINT_RE.test(bounded) || /&amp;/iu.test(bounded));
  let decoded = hasEntities ? decodeHtmlEntities(bounded) : bounded;
  if (hasEntities && decoded !== bounded && decoded.includes('&') && ENTITY_HINT_RE.test(decoded)) {
    decoded = decodeHtmlEntities(decoded);
  }

  // 若原始文本含 HTML 实体，提取实体解码后新出现的邮箱（如 `&#105;nfo&#64;acme.de`）。
  if (hasEntities && decoded !== bounded) {
    const rawPlain = new Set<string>();
    for (const match of bounded.matchAll(PLAIN_EMAIL_RE)) {
      const normalized = normalizeCandidateEmail(match[0]);
      if (normalized) rawPlain.add(normalized);
    }
    for (const match of decoded.matchAll(PLAIN_EMAIL_RE)) {
      const normalized = normalizeCandidateEmail(match[0], {
        requireIcannTld: true,
        rejectWwwHost: true,
      });
      if (!normalized || rawPlain.has(normalized) || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= cap) return out;
    }
  }

  collectTextObfuscatedEmails(decoded, out, seen, cap);
  return out;
}
