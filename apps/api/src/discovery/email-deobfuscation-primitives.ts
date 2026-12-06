/**
 * 共用本地邮箱反混淆模块的基础原语（无循环依赖、纯函数、所有量词有界）。
 */

import { parse as parseDomain } from 'tldts';
import { decodeHtmlEntities } from '../adapters/html-visible-text';

export const MAX_HTML_SCAN_CHARS = 3_000_000;
export const MAX_TEXT_SCAN_CHARS = 1_000_000;

const STRICT_LOCAL_RE = /^[a-z0-9_%+-](?:[a-z0-9._%+-]{0,62}[a-z0-9_%+-])?$/u;
const STRICT_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const STRICT_TLD_RE = /^(?:[a-z]{2,24}|xn--[a-z0-9-]{2,59})$/u;
const ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|svg|webp|ico|bmp|tiff?|css|js|mjs|cjs|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/iu;

const HEX_TOKEN_LOCAL_RE = /^[0-9a-f]{16,}$/iu;
const TELEMETRY_HOST_RE =
  /(?:^|\.)(?:sentry\.io|sentry\.wixpress\.com|sentry-next\.wixpress\.com|wixpress\.com|bugsnag\.com|datadoghq\.com|ingest\.sentry\.io|ingest\.us\.sentry\.io|ingest\.de\.sentry\.io|rollbar\.com|newrelic\.com)$/iu;
const RUM_SUBDOMAIN_RE = /^rum\./iu;

const ANCHOR_HREF_RE =
  /<a\b[^<>]{0,2048}\bhref\s*=\s*(?:"([^"]{1,1024})"|'([^']{1,1024})')/giu;

// 与 contact-extractor.ts 保持一致：避免在重音/变音拉丁字母词中间切出错误邮箱（müller(at)… 绝不变成 ller@…）。
export const WORD_CHARS = String.raw`\p{Script=Latin}\p{M}\p{N}`;
export const APOSTROPHES = String.raw`\u0027\u2019\u02BC\u00B4\u2018\u0060\uFF07`;
export const FORMAT = String.raw`\p{Cf}*`;
export const LEFT_BOUNDARY =
  String.raw`(?<![${WORD_CHARS}._%+-]${FORMAT})(?<![${WORD_CHARS}]${FORMAT}[${APOSTROPHES}]${FORMAT})`;
export const RIGHT_BOUNDARY = String.raw`(?![${WORD_CHARS}-])`;

export const PLAIN_EMAIL_RE = new RegExp(
  String.raw`${LEFT_BOUNDARY}[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}${RIGHT_BOUNDARY}`,
  'gu',
);

export interface NormalizeEmailOptions {
  /** 要求域名具备有效 ICANN 公共后缀与可注册主域（用于文本启发式防误判）。 */
  requireIcannTld?: boolean;
  /** 拒绝 `www.` 开头的域名（防把 `"contact us (at) www.example.com"` 误判为邮箱）。 */
  rejectWwwHost?: boolean;
}

export function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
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

const SAFE_EMAIL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789._%+-@';

/**
 * 按严格 ASCII 白名单字符表重建已校验邮箱，确保写入 DOM `href="mailto:..."` 前
 * 不含任何 HTML 元字符（`< > " ' &`）或协议注入片段。
 */
export function toSafeHrefEmail(raw: string): string | null {
  const normalized = normalizeCandidateEmail(raw);
  if (!normalized) return null;
  let safe = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const idx = SAFE_EMAIL_ALPHABET.indexOf(normalized[i]!);
    if (idx < 0) return null;
    safe += SAFE_EMAIL_ALPHABET[idx]!;
  }
  return safe;
}

/** 将候选公司域名归一为小写无 `www.` 形式。 */
export function normalizeDomainHost(domain?: string | null): string | null {
  if (!domain) return null;
  const cleaned = domain.trim().toLowerCase().replace(/^https?:\/\//iu, '').split(/[/?#]/u, 1)[0] ?? '';
  const host = cleaned.replace(/^www\./u, '').replace(/\.$/u, '');
  if (!host || !host.includes('.') || host.length > 253) return null;
  return host;
}

/** 判断邮箱域名是否与目标公司主域相同或是其子域。 */
export function isSameOrSubdomain(email: string, companyDomain: string | null): boolean {
  if (!companyDomain) return false;
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const host = email.slice(at + 1).toLowerCase();
  return host === companyDomain || host.endsWith(`.${companyDomain}`);
}

/** 判断是否为 Sentry/RUM DSN 类监控令牌（16+ 位纯十六进制本地部分或监控域名）。 */
export function isTelemetryOrHexEmail(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 1) return true;
  const local = email.slice(0, at);
  const host = email.slice(at + 1).toLowerCase();
  if (HEX_TOKEN_LOCAL_RE.test(local)) return true;
  if (TELEMETRY_HOST_RE.test(host)) return true;
  if (RUM_SUBDOMAIN_RE.test(host) && /^[0-9a-f]{8,}$/iu.test(local)) return true;
  return false;
}

/** 解码 `mailto:` 或纯邮箱候选值（剥离 `mailto:`、`?query`，解 HTML 实体与百分号编码）。 */
export function decodeMailtoValue(
  raw: string,
  options: NormalizeEmailOptions = {},
): string | null {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded || decoded.length > 512) return null;
  // 拒绝带 URL 协议头的字符串（如 Sentry DSN `https://hex@host/2`）。
  if (/^(?:https?|ftp|wss?|postgres|redis|mongodb|amqp):\/\//iu.test(decoded)) return null;
  const withoutScheme = decoded.replace(/^mailto:\s*/iu, '');
  const addressPart = withoutScheme.split(/[?#]/u, 1)[0] ?? '';
  const firstPart = addressPart.split(/[,;]/u, 1)[0] ?? '';
  return normalizeCandidateEmail(safeDecodeURIComponent(firstPart), options);
}

/** 按 Unicode 码点反转字符串（用于 CSS `bidi-override; direction: rtl` / `<bdo dir="rtl">`）。 */
export function reverseCodePoints(input: string): string {
  return Array.from(input).reverse().join('');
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
