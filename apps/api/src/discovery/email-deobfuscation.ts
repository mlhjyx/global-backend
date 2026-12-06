/**
 * 共用本地邮箱反混淆模块（纯函数、无网络请求、无 LLM）。
 *
 * 按产品负责人 2026-12-07 决定，覆盖所有可在本地确定性还原的邮箱混淆：
 * - Cloudflare Email Obfuscation：`data-cfemail="<hex>"` 与 `/cdn-cgi/l/email-protection#<hex>`
 *   （含 DOM 原位还原、原始 HTML 及缓存 Markdown 抽取）；
 * - HTML 实体编码（十进制 `&#64;`、十六进制 `&#x40;`、命名实体 `&commat;`/`&period;` 等，
 *   含实体编码的 `mailto:` 链接及百分号编码 `mailto:`）；
 * - 文本混淆：`[at]`/`(at)`/`{at}`/`[@]`/`(ät)`/`[arroba]`/`[arobase]`、`[dot]`/`(dot)`/`{dot}`/`[.]`/`(punkt)` 等。
 *
 * 防误判约束：
 * - 必须具备完整「本地部分 + @ + 域名 + 顶级域」结构，且文本混淆形态要求域名通过 ICANN 公共后缀校验；
 * - 裸词 `at` 绝不与字面 `.` 组合（避免把 `"visit us at example.com"` 误判成邮箱），仅在域名同时使用混淆点时才触发，
 *   且双裸词（`at` + `dot`/`punkt`）额外拦截常见英文/德文正文虚词与单字符域标签；
 * - 所有正则量词均按 RFC 上限有界，并在词边界使用 Unicode 拉丁/变音符负向断言（避免 `müller(at)…` 被截断成 `ller@…`）；
 * - 不做需额外发请求的服务端打码（如 CleanTalk），也不做图片 OCR。
 *
 * 还原结果直接交给现有明文邮箱分类、归属、禁联与验证链路，不设特殊通道。
 */

import { parse as parseDomain } from 'tldts';
import { decodeHtmlEntities } from '../adapters/html-visible-text';

export { decodeHtmlEntities };

const MAX_HTML_SCAN_CHARS = 3_000_000;
const MAX_TEXT_SCAN_CHARS = 1_000_000;
const MAX_CF_HEX_LEN = 512;

const STRICT_LOCAL_RE = /^[a-z0-9_%+-](?:[a-z0-9._%+-]{0,62}[a-z0-9_%+-])?$/u;
const STRICT_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const STRICT_TLD_RE = /^(?:[a-z]{2,24}|xn--[a-z0-9-]{2,59})$/u;
const ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|svg|webp|ico|bmp|tiff?|css|js|mjs|cjs|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/iu;

const CF_EMAIL_HREF_RE = /\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})/iu;
const CF_EMAIL_SCAN_RE =
  /(?:\bdata-cfemail\s*=\s*(?:["']([0-9a-f]{4,512})["']|([0-9a-f]{4,512})(?=[\s/>]))|\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512}))/giu;
const CF_PLACEHOLDER_TEXT_RE = /^\[?email[\s\u00a0]+protected\]?$/iu;
const MD_CF_PLACEHOLDER_LINK_RE =
  /\[\\?\[?email[\s\u00a0]+protected\\?\]?\]\((?:https?:\/\/[^)\s]{1,256})?\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})\)/giu;
const RAW_CF_LINK_RE =
  /(?:https?:\/\/[^\s)>"']{1,256})?\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})/giu;

const ANCHOR_HREF_RE =
  /<a\b[^<>]{0,2048}\bhref\s*=\s*(?:"([^"]{1,1024})"|'([^']{1,1024})')/giu;

// 与 contact-extractor.ts 保持一致：避免在重音/变音拉丁字母词中间切出错误邮箱（müller(at)… 绝不变成 ller@…）。
const WORD_CHARS = String.raw`\p{Script=Latin}\p{M}\p{N}`;
const APOSTROPHES = String.raw`\u0027\u2019\u02BC\u00B4\u2018\u0060\uFF07`;
const FORMAT = String.raw`\p{Cf}*`;
const LEFT_BOUNDARY =
  String.raw`(?<![${WORD_CHARS}._%+-]${FORMAT})(?<![${WORD_CHARS}]${FORMAT}[${APOSTROPHES}]${FORMAT})`;
const RIGHT_BOUNDARY = String.raw`(?![${WORD_CHARS}-])`;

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
const PLAIN_EMAIL_RE = new RegExp(
  String.raw`${LEFT_BOUNDARY}[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}${RIGHT_BOUNDARY}`,
  'gu',
);

// 双裸词（`at` + `dot`/`punkt`）下过滤普通英文/德文正文高频词，避免 `"working at a dot com"` 等误判。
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
  'registered', 'published', 'listed', 'shown', 'online', 'open', 'close', 'back', 'down', 'again',
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'und', 'oder',
  'mit', 'von', 'vom', 'zu', 'zum', 'zur', 'im', 'am', 'bei', 'auf', 'aus', 'nach', 'wir', 'sie',
  'uns', 'ihr', 'ist', 'sind', 'war', 'nicht',
]);

const BARE_PROSE_DOMAIN_STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'our', 'your', 'my', 'his', 'her', 'its', 'their', 'one',
  'two', 'new', 'old', 'big', 'small', 'red', 'blue', 'green', 'black', 'white', 'polka', 'single',
  'double', 'first', 'last', 'next', 'dot', 'com', 'net', 'org', 'www', 'der', 'die', 'das', 'ein',
  'eine',
]);

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface NormalizeEmailOptions {
  /** 要求域名具备有效 ICANN 公共后缀与可注册主域（用于文本启发式防误判）。 */
  requireIcannTld?: boolean;
  /** 拒绝 `www.` 开头的域名（防把 `"contact us (at) www.example.com"` 误判为邮箱）。 */
  rejectWwwHost?: boolean;
}

/** 严格校验并归一候选邮箱（ASCII、RFC 长度上限、排除资源文件名）。 */
export function normalizeCandidateEmail(
  raw: string,
  options: NormalizeEmailOptions = {},
): string | null {
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 254 || ASSET_EXT_RE.test(value)) return null;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || local.includes('..') || !STRICT_LOCAL_RE.test(local)) return null;
  if (/^[0-9.]+$/u.test(local) || /%[0-9a-f]{2}/iu.test(local)) return null;
  if (options.rejectWwwHost && domain.startsWith('www.')) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || labels.length > 8) return null;
  if (!labels.every((label) => STRICT_DOMAIN_LABEL_RE.test(label))) return null;
  if (!STRICT_TLD_RE.test(labels[labels.length - 1]!)) return null;
  if (options.requireIcannTld) {
    const parsed = parseDomain(domain, { allowIcannDomains: true, allowPrivateDomains: false });
    if (!parsed.isIcann || !parsed.domain) return null;
  }
  return value;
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

/**
 * 在已解析的 DOM 中原位还原 Cloudflare 混淆邮箱：
 * - `a[href*="/cdn-cgi/l/email-protection"]` 改写为 `href="mailto:<email>"`（保留非占位的链接文案，
 *   让下游 `businessEmailLinks` 等标签校验照常生效）；
 * - `[data-cfemail]` 节点的文本替换为明文邮箱并移除混淆属性。
 */
export function restoreCfEmailsInDocument(document: Document): number {
  let restored = 0;
  for (const anchor of Array.from(document.querySelectorAll('a[href*="/cdn-cgi/l/email-protection"]'))) {
    if (anchor.closest('script,style,template,noscript')) continue;
    const email = decodeCfEmailElement(anchor);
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
  for (const node of Array.from(document.querySelectorAll('[data-cfemail]'))) {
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
 * 从 HTML 的 `<a href="…">` 中读取 `mailto:` 邮箱，自动解码 HTML 实体（含 `mailto:` 本身被实体编码的形态）
 * 与百分号编码；不扫描 `<script>`/`<style>` 正文。
 */
export function extractHtmlMailtoEmails(html: string, cap = 60): string[] {
  if (!html) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_CHARS);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of bounded.matchAll(ANCHOR_HREF_RE)) {
    const rawHref = match[1] ?? match[2] ?? '';
    if (!rawHref) continue;
    const decodedHref = decodeHtmlEntities(rawHref).trim();
    if (!/^mailto:/iu.test(decodedHref)) continue;
    const body = decodedHref.slice('mailto:'.length).split('?', 1)[0] ?? '';
    for (const part of body.split(/[,;]/u)) {
      const email = normalizeCandidateEmail(safeDecodeURIComponent(part));
      if (!email || seen.has(email)) continue;
      seen.add(email);
      out.push(email);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/** 从 HTML 显式属性/链接中提取本地可还原的邮箱（Cloudflare 混淆 + 实体/百分号编码 `mailto:`）。 */
export function extractDeobfuscatedEmailsFromHtml(html: string, cap = 60): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string) => {
    if (seen.has(email) || out.length >= cap) return;
    seen.add(email);
    out.push(email);
  };
  for (const email of extractHtmlMailtoEmails(html, cap)) push(email);
  for (const email of extractCfEmails(html, cap)) push(email);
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
    if (local && domain) push(local, domain);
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

  const hasEntities = bounded.includes('&') && ENTITY_HINT_RE.test(bounded);
  const decoded = hasEntities ? decodeHtmlEntities(bounded) : bounded;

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
