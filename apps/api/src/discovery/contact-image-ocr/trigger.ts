import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import type { LegalPageKind } from '../impressum/find-legal-pages';
import {
  DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD,
  DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD,
  MAX_CONTACT_IMAGES_PER_PAGE,
} from './config';
import {
  estimateVectorSvgGlyphCount,
  extractSvgElementPlainText,
  isSafeRasterizableSvg,
  normalizeInlineSvgMarkup,
} from './svg-text';

/**
 * 联系图片候选触发器（只识别可能是联系方式的图片，严控误触发与合规红线）：
 *  - 范围：联系页（contact）、Impressum/法定披露页（impressum）主区域及页脚，以及其他官网页的页脚
 *    （`footer` / `address` / `[role="contentinfo"]`）；
 *  - 触发条件（满足任一即可，且同时受负向黑名单与合理像素范围约束）：
 *      1) `nearby_label`：紧邻前文/同格标签含 E-Mail / Mail / Tel / Phone / Telefon / Kontakt / Contact 等；
 *      2) `filename_alt_title`：文件名、`alt` 或 `title` 含联系方式图形特征；
 *      3) `text_line_dimensions`：显式宽高符合单行文字条图范围（宽 80–650px、高 16–60px、宽高比 2.8–25）；
 *  - 强排除：验证码（CAPTCHA，合规红线）、图标/Logo/徽章/国旗/社媒/支付/认证/地图/QR/头像/1×1 像素、
 *    指向首页或外域的链接图、含 `<text>` 的内联 `<svg>`（已走明文直读，不走 OCR）；
 *  - 同类明文跳过阈值：邮箱 ≥ 1 时跳过邮箱专指图，电话 ≥ 1 时跳过电话专指图，两者均 ≥ 1 时整页跳过；
 *  - 硬上限：每页最多 3 张。
 */

export type TriggerReason = 'nearby_label' | 'filename_alt_title' | 'text_line_dimensions';
export type CandidateHintModality = 'email' | 'phone' | 'both';

export interface ContactImageCandidate {
  readonly kind: 'http_img' | 'data_uri_img' | 'inline_svg_vector';
  /** 去重键（规范化 URL 或内联内容哈希）。 */
  readonly key: string;
  /** 外部图 URL，或 `inline:data_uri` / `inline:svg`。 */
  readonly imageUrl: string;
  /** 仅 `data_uri_img` 有值。 */
  readonly dataUri?: string;
  /** 仅 `inline_svg_vector` 有值（已安全校验并补齐 xmlns）。 */
  readonly inlineSvgMarkup?: string;
  readonly pageUrl: string;
  readonly pageKind: LegalPageKind;
  readonly region: 'contact_body' | 'impressum_body' | 'footer';
  readonly reasons: readonly TriggerReason[];
  readonly modality: CandidateHintModality;
  readonly declaredWidth?: number;
  readonly declaredHeight?: number;
  readonly score: number;
  readonly dimensionTriggeredOnly: boolean;
  readonly requireTextStrip?: boolean;
}

export interface SelectContactImageCandidatesOptions {
  readonly pageUrl: string;
  readonly pageKind: LegalPageKind;
  readonly companyDomain: string;
  readonly existingEmailsCount?: number;
  readonly existingPhonesCount?: number;
  readonly emailSkipThreshold?: number;
  readonly phoneSkipThreshold?: number;
  readonly maxImagesPerPage?: number;
}

const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu;

/** 严禁 OCR 任何验证码图片（合规红线）。 */
const CAPTCHA_RE =
  /\b(?:captcha|recaptcha|hcaptcha|turnstile|securimage|verify[-_ ]?human|bot[-_ ]?check|human[-_ ]?check|antispam[-_ ]?code|security[-_ ]?code)\b/iu;

/** 明确不是联系方式文字图的常见网页图像（Logo / 图标 / 社媒 / 认证徽章 / 支付 / 地图 / 像素点）。 */
const NON_CONTACT_GRAPHIC_RE =
  /(?:^|[/_.\s-])(?:logo|logotype|watermark|wordmark|brand|favicon|icons?\d*|ico|ic|glyph|symbol|sprite|flag|flags|lang|language|social|facebook|fb|linkedin|twitter|instagram|youtube|youtu|xing|whatsapp|tiktok|pinterest|wechat|weibo|vimeo|banner|hero|slider|slide|carousel|bg|background|avatar|portrait|headshot|photo|pic(?:ture)?|team|staff|employee|product|gallery|thumb|thumbnail|cert|certificate|certification|iso\d*|tuv|tuev|din|ce[-_]?mark|rohs|badge|seal|award|winner|partner|sponsor|client|customer|member|payment|credit[-_]?card|visa|mastercard|amex|paypal|stripe|klarna|sepa|dhl|ups|fedex|dpd|map|maps|google[-_]?maps|pin|marker|qr[-_]?code|qrcode|barcode|arrow|chevron|caret|close|menu|hamburger|search|magnifier|spinner|loader|loading|pixel|spacer|blank|placeholder|cookie|gdpr|trustpilot|trusted[-_]?shops|ekomi|provenexpert|kununu|google[-_]?play|app[-_]?store|download|powered[-_]?by|made[-_]?in|btn|button|cta|divider|separator|line|shadow|gradient|wave|pattern|envelope|handset|phone[-_]?ico|mail[-_]?ico|my[-_]?account|wording)(?:$|[/_.\s-])/iu;

const BLOCKED_IMAGE_HOSTS_RE =
  /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|facebook\.com|fbcdn\.net|linkedin\.com|licdn\.com|twitter\.com|twimg\.com|instagram\.com|youtube\.com|ytimg\.com|vimeo\.com|gravatar\.com|trustpilot\.com|trustedshops\.com|w3\.org|shields\.io|cookiebot\.com|onetrust\.com|hubspot\.com|intercom\.io|hotjar\.com|clarity\.ms)$/iu;

/**
 * S2：受信任静态资源 CDN 后缀白名单。
 * 联系图片优先抓取同站域名（`companyDomain` 及其子域）；第三方主机仅放行此静态资源 CDN 白名单，
 * 拦截任意未知第三方主机，减少不必要的外域抓取与追踪暴露。
 */
const ALLOWED_IMAGE_CDN_HOST_SUFFIXES: readonly string[] = [
  'cloudfront.net',
  'cdn.cloudflare.net',
  'imagedelivery.net',
  'akamaized.net',
  'fastly.net',
  'wp.com',
  'wordpress.com',
  'cdn.shopify.com',
  'squarespace-cdn.com',
  'wixstatic.com',
  'website-files.com',
  'jimcdn.com',
  'ionos.com',
  'strato.de',
  'ctfassets.net',
  'imgix.net',
  'res.cloudinary.com',
  'b-cdn.net',
  'azureedge.net',
  'storage.googleapis.com',
  'amazonaws.com',
  'jsdelivr.net',
  'unpkg.com',
];

function isAllowedContactImageHost(imgHost: string, companyDomain: string): {
  readonly allowed: boolean;
  readonly sameSite: boolean;
} {
  const host = imgHost.toLowerCase().replace(/^www\./u, '');
  if (!host || BLOCKED_IMAGE_HOSTS_RE.test(host)) {
    return { allowed: false, sameSite: false };
  }
  if (companyDomain && (host === companyDomain || host.endsWith(`.${companyDomain}`))) {
    return { allowed: true, sameSite: true };
  }
  if (
    ALLOWED_IMAGE_CDN_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    )
  ) {
    return { allowed: true, sameSite: false };
  }
  return { allowed: false, sameSite: false };
}

const BLOCKED_EXT_RE = /\.(?:ico|pdf|mp4|webm|mov|mp3|js|css|json|xml|zip|woff2?|ttf|eot)(?:[?#]|$)/iu;

const EMAIL_LABEL_RE =
  /(?:^|[\s([>:;|/·•-])(?:e[- ]?mail(?:\s*(?:adresse|address))?|mail(?:adresse)?|courriel|correo(?:\s+electr[oó]nico)?|e[- ]?posta|pec)\s*[:=\-–—]?\s*$/iu;

const PHONE_LABEL_RE =
  /(?:^|[\s([>:;|/·•-])(?:tel(?:efon|ephone|efono|éfone|éphone|efonnummer)?\.?|phone(?:\s*no\.?)?|fon\.?|t[ée]l\.?|rufnummer|hotline|call(?:\s+us)?|phone\s+number|telefonnummer)\s*[:=\-–—]?\s*$/iu;

const GENERIC_CONTACT_LABEL_RE =
  /(?:^|[\s([>:;|/·•-])(?:kontakt(?:daten)?|contact(?:\s*(?:us|info|details))?|contatt[oi]|contacto|impressum|reach\s+us)\s*[:=\-–—]?\s*$/iu;

const EMAIL_ATTR_RE =
  /(?:^|[/_.\s-])(?:e[-_]?mail|email[-_]?(?:addr(?:ess)?|adresse|img|image|pic|text|info|contact)?|mail[-_]?(?:addr(?:ess)?|adresse|box|img|image|text)|courriel|correo|eposta)(?:$|[/_.\s-])/iu;

const PHONE_ATTR_RE =
  /(?:^|[/_.\s-])(?:tel(?:efon|ephone|efono|num(?:ber|mer)?)?|phone(?:[-_]?(?:num(?:ber)?|img|image|text))?|fon|hotline|call[-_]?us)(?:$|[/_.\s-])/iu;

const GENERIC_CONTACT_ATTR_RE =
  /(?:^|[/_.\s-])(?:kontakt(?:daten|info)?|contact[-_]?(?:info|data|details|text|img|image|box)|impressum[-_]?(?:mail|tel|contact|daten))(?:$|[/_.\s-])/iu;

/** 纯传真（Fax）图片/标签排除，避免把 Fax 号码图形当成联系电话去下载和 OCR。 */
const FAX_MARKER_RE = /(?:^|[/_.\s:-])(?:tele)?(?:fax|faks)(?:$|[/_.\s:-])/iu;

// linkedom retains the original case of attributes on some legacy HTML documents.
function attr(el: Element, name: string): string | null {
  const direct = el.getAttribute(name);
  if (direct !== null) return direct;
  const key = el.getAttributeNames().find(key => key.toLowerCase() === name.toLowerCase());
  return key ? el.getAttribute(key) : null;
}

// Do not restore scripts, text, links, or arbitrary nested content to the page snapshot.
export function restoreContactImageFallbacks(document: Document, pageUrl: string): void {
  const base = URL.parse(pageUrl);
  if (!base) return;
  for (const img of document.querySelectorAll('noscript > img')) {
    const parent = img.parentElement!;
    const src = attr(img, 'src');
    const alt = attr(img, 'alt') ?? '';
    if (!src || !/(?:e-?mail|phone|telefon|メールアドレス)/iu.test(alt) || hasCaptchaContext(img, alt)) continue;
    const target = URL.parse(src, base);
    if (!target || target.origin !== base.origin || target.username || target.password) continue;
    const strip = document.createElement('img');
    strip.setAttribute('src', target.href);
    for (const key of ['alt', 'width', 'height', 'title', 'style', 'class', 'id', 'hidden']) {
      const value = attr(img, key);
      if (value !== null) strip.setAttribute(key, value);
    }
    parent.before(strip);
  }
}

function isHiddenNode(el: Element): boolean {
  if (el.closest('script,style,template,noscript')) return true;
  let curr: Element | null = el;
  let hops = 0;
  while (curr && hops < 6) {
    if (attr(curr, 'hidden') !== null) return true;
    const style = attr(curr, 'style') ?? '';
    if (HIDDEN_STYLE_RE.test(style)) return true;
    curr = curr.parentElement;
    hops += 1;
  }
  return false;
}

function parsePixelDimension(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/iu.exec(trimmed);
  if (!match) return undefined;
  const num = Number.parseFloat(match[1]!);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : undefined;
}

function extractDeclaredDimensions(el: Element): { width?: number; height?: number } {
  let width = parsePixelDimension(attr(el, 'width'));
  let height = parsePixelDimension(attr(el, 'height'));
  const style = attr(el, 'style') ?? '';
  if (width === undefined) {
    const sw = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)\s*px\b/iu.exec(style);
    if (sw) width = Math.round(Number.parseFloat(sw[1]!));
  }
  if (height === undefined) {
    const sh = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)\s*px\b/iu.exec(style);
    if (sh) height = Math.round(Number.parseFloat(sh[1]!));
  }
  if ((width === undefined || height === undefined) && el.tagName.toLowerCase() === 'svg') {
    const vb = (attr(el, 'viewBox') ?? attr(el, 'viewbox') ?? '').trim();
    const parts = vb.split(/[\s,]+/u).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2]! > 0 && parts[3]! > 0) {
      width ??= Math.round(parts[2]!);
      height ??= Math.round(parts[3]!);
    }
  }
  return { width, height };
}

/** 紧邻前文（同一行/前兄弟/前表头单元格，窗口 ≤ 64 字符），避免大容器内 Logo 蹭到远处 Email 字样。 */
function extractImmediatePrecedingLabelText(el: Element): string {
  const chunks: string[] = [];
  let sibling: ChildNode | null = el.previousSibling;
  let steps = 0;
  while (sibling && steps < 4) {
    const text = (sibling.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (text) {
      chunks.unshift(text);
      if (chunks.join(' ').length >= 48) break;
    }
    sibling = sibling.previousSibling;
    steps += 1;
  }

  // 若当前元素本身是单元格（<td>/<dd>）里的唯一内容，回看紧邻的 <th>/<dt>/前一 <td>
  if (chunks.length === 0 && el.parentElement) {
    const parent = el.parentElement;
    const pTag = parent.tagName.toLowerCase();
    if (pTag === 'td' || pTag === 'dd' || pTag === 'span' || pTag === 'a' || pTag === 'div') {
      const prevEl = parent.previousElementSibling;
      if (prevEl) {
        const prevTag = prevEl.tagName.toLowerCase();
        if (['th', 'td', 'dt', 'label', 'span', 'strong', 'b', 'p'].includes(prevTag)) {
          const prevText = (prevEl.textContent ?? '').replace(/\s+/gu, ' ').trim();
          if (prevText && prevText.length <= 64) chunks.push(prevText);
        }
      }
    }
  }

  return decodeHtmlEntities(chunks.join(' ')).trim().slice(-64);
}

function classifyLabelModality(labelText: string): CandidateHintModality | null {
  if (!labelText) return null;
  const emailHit = EMAIL_LABEL_RE.test(labelText);
  const phoneHit = PHONE_LABEL_RE.test(labelText);
  if (emailHit && phoneHit) return 'both';
  if (emailHit) return 'email';
  if (phoneHit) return 'phone';
  if (GENERIC_CONTACT_LABEL_RE.test(labelText)) return 'both';
  return null;
}

function urlBasename(rawUrl: string): string {
  try {
    const pathname = decodeURIComponent(new URL(rawUrl).pathname);
    return pathname.split('/').filter(Boolean).at(-1) ?? '';
  } catch {
    return rawUrl.split(/[?#]/u, 1)[0]?.split('/').filter(Boolean).at(-1) ?? '';
  }
}

function classifyAttributeModality(
  basename: string,
  alt: string,
  title: string,
): CandidateHintModality | null {
  const combined = `${basename} ${alt} ${title}`.trim();
  if (!combined) return null;
  const emailHit = EMAIL_ATTR_RE.test(combined) ||
    /^mail(?:[0-9]{1,3}|[-_][a-f0-9]{8,})?\./iu.test(basename) ||
    /メールアドレス/u.test(alt);
  const phoneHit = PHONE_ATTR_RE.test(combined);
  if (emailHit && phoneHit) return 'both';
  if (emailHit) return 'email';
  if (phoneHit) return 'phone';
  if (GENERIC_CONTACT_ATTR_RE.test(combined)) return 'both';
  return null;
}

function isTextLineDimensions(width?: number, height?: number): boolean {
  if (width === undefined || height === undefined || height <= 0) return false;
  const ratio = width / height;
  // 高度下限 16px：剔除 12px 细分隔横线图（真实联系文字图即便 11px 字号含留白也在 18–48px）
  return width >= 80 && width <= 650 && height >= 16 && height <= 60 && ratio >= 2.8 && ratio <= 25.0;
}

function passesDeclaredDimensionSanity(width?: number, height?: number): boolean {
  if (width === undefined && height === undefined) return true;
  // 若仅给出了单个维度，过滤极小图标（< 10px 高或 < 50px 宽）和巨型横幅（> 900px 宽或 > 220px 高）
  if (width !== undefined && (width < 55 || width > 900)) return false;
  if (height !== undefined && (height < 10 || height > 220)) return false;
  if (width !== undefined && height !== undefined) {
    const ratio = width / height;
    if (ratio < 1.6 || ratio > 30.0) return false;
  }
  return true;
}

function isLinkToHomeOrExternalSite(el: Element, base: URL, companyDomain: string): boolean {
  const anchor = el.closest('a');
  if (!anchor) return false;
  const rawHref = (attr(anchor, 'href') ?? '').trim();
  if (!rawHref) return false;
  // 已带 mailto: 或 tel: 时，联系方式已在明文 href 中，无需 OCR 该图标/图片
  if (/^(?:mailto|tel):/iu.test(rawHref)) {
    const target = rawHref.split(/[?#]/u, 1)[0]!.replace(/%40/giu, '@');
    return /^mailto:/iu.test(target) ? /[^:\s@]+@[^\s@]+/u.test(target) : target.replace(/\D/gu, '').length >= 5;
  }
  try {
    const target = new URL(rawHref, base);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
    const targetHost = target.hostname.toLowerCase().replace(/^www\./u, '');
    const ownHost = companyDomain.toLowerCase().replace(/^www\./u, '');
    // 指向外域（伙伴/社媒/认证/建站商 Logo）或指向本站首页 `/`（站点 Logo）→ 排除
    if (targetHost !== ownHost && !targetHost.endsWith(`.${ownHost}`)) return true;
    if (target.pathname === '/' || /^\/(?:index\.(?:html?|php)|home\/?)$/iu.test(target.pathname)) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function hasCaptchaContext(el: Element, combinedMeta: string): boolean {
  if (CAPTCHA_RE.test(combinedMeta)) return true;
  let curr: Element | null = el.parentElement;
  let depth = 0;
  while (curr && depth < 3) {
    const ctx = `${attr(curr, 'id') ?? ''} ${attr(curr, 'class') ?? ''}`;
    if (CAPTCHA_RE.test(ctx)) return true;
    curr = curr.parentElement;
    depth += 1;
  }
  return false;
}

function shouldSkipForModality(
  modality: CandidateHintModality,
  skipEmail: boolean,
  skipPhone: boolean,
): boolean {
  if (skipEmail && skipPhone) return true;
  if (modality === 'email' && skipEmail) return true;
  if (modality === 'phone' && skipPhone) return true;
  return false;
}

function mergeModality(a: CandidateHintModality | null, b: CandidateHintModality | null): CandidateHintModality {
  if (!a && !b) return 'both';
  if (!a) return b!;
  if (!b) return a;
  return a === b ? a : 'both';
}

/**
 * 扫描官网页面 HTML（联系页 / Impressum / 页脚），选出最多 3 张高置信联系图片候选。
 * 纯函数，无网络 I/O。
 */
export function selectContactImageCandidates(
  html: string,
  opts: SelectContactImageCandidatesOptions,
): ContactImageCandidate[] {
  if (!html || !/<(?:img|svg)\b/iu.test(html)) return [];

  const emailSkipThreshold = opts.emailSkipThreshold ?? DEFAULT_PLAINTEXT_EMAIL_SKIP_THRESHOLD;
  const phoneSkipThreshold = opts.phoneSkipThreshold ?? DEFAULT_PLAINTEXT_PHONE_SKIP_THRESHOLD;
  const skipEmail = (opts.existingEmailsCount ?? 0) >= emailSkipThreshold;
  const skipPhone = (opts.existingPhonesCount ?? 0) >= phoneSkipThreshold;
  if (skipEmail && skipPhone) return [];

  const maxImages = Math.max(0, Math.min(opts.maxImagesPerPage ?? MAX_CONTACT_IMAGES_PER_PAGE, MAX_CONTACT_IMAGES_PER_PAGE));
  if (maxImages === 0) return [];

  let base: URL;
  try {
    base = new URL(opts.pageUrl);
  } catch {
    return [];
  }

  const { document } = parseHTML(html.slice(0, 3_000_000));
  restoreContactImageFallbacks(document, opts.pageUrl);
  const fullBodyEligible = opts.pageKind === 'contact' || opts.pageKind === 'impressum';

  const footerNodes = Array.from(
    document.querySelectorAll('footer, address, [role="contentinfo"]'),
  ).filter((node) => !isHiddenNode(node));

  const elementRegions = new Map<Element, ContactImageCandidate['region']>();

  if (fullBodyEligible) {
    const bodyRegion: ContactImageCandidate['region'] =
      opts.pageKind === 'impressum' ? 'impressum_body' : 'contact_body';
    for (const el of Array.from(document.querySelectorAll('img, svg'))) {
      if (isHiddenNode(el)) continue;
      // 跳过顶栏导航与页头 Logo 区（除非位于明确联系块内）
      if (el.closest('header, nav, [role="navigation"], [role="banner"]')) continue;
      elementRegions.set(el, bodyRegion);
    }
  }
  for (const footer of footerNodes) {
    for (const el of Array.from(footer.querySelectorAll('img, svg'))) {
      if (isHiddenNode(el)) continue;
      elementRegions.set(el, 'footer');
    }
  }

  if (elementRegions.size === 0) return [];

  const candidates: ContactImageCandidate[] = [];
  const seenKeys = new Set<string>();
  const companyDomain = opts.companyDomain.toLowerCase().replace(/^www\./u, '');

  for (const [el, region] of elementRegions) {
    const tag = el.tagName.toLowerCase();
    const { width, height } = extractDeclaredDimensions(el);

    // 尺寸合理性前置校验（剔除 16×16/32×32 小图标、1×1 追踪像素、巨型横幅）
    if (!passesDeclaredDimensionSanity(width, height)) continue;

    // 跳过包裹在 mailto:/tel:/首页 Logo/外域徽章链接里的图片
    if (isLinkToHomeOrExternalSite(el, base, companyDomain)) continue;

    const alt = decodeHtmlEntities(attr(el, 'alt') ?? '').trim();
    const title = decodeHtmlEntities(attr(el, 'title') ?? '').trim();
    const ariaLabel = decodeHtmlEntities(attr(el, 'aria-label') ?? '').trim();
    const elId = (attr(el, 'id') ?? '').trim();
    const elClass = (attr(el, 'class') ?? '').trim();

    if (tag === 'svg') {
      // 含 `<text>` 的内联 SVG 已按明文直接读取，绝不送 OCR。
      if (extractSvgElementPlainText(el)) continue;

      const svgMeta = `${alt} ${title} ${ariaLabel} ${elId} ${elClass}`;
      if (hasCaptchaContext(el, svgMeta)) continue;
      if (NON_CONTACT_GRAPHIC_RE.test(svgMeta)) continue;

      // 简单信封/电话/箭头矢量图标只有 1–4 个子路径；文字转曲的邮箱/电话 SVG 至少 8+ 子路径。
      if (estimateVectorSvgGlyphCount(el) < 8) continue;

      // 矢量 SVG 若无显式宽高且无 viewBox，避免误抓未知尺寸的装饰矢量。
      if (width === undefined || height === undefined) continue;

      const nearbyText = extractImmediatePrecedingLabelText(el);
      const labelModality = classifyLabelModality(nearbyText);
      const attrModality = classifyAttributeModality('', ariaLabel || alt, title);
      // 纯传真矢量图（标注了 Fax 且未标注 Tel/Phone/Mail/Contact）直接排除
      if (!labelModality && !attrModality && (FAX_MARKER_RE.test(svgMeta) || FAX_MARKER_RE.test(nearbyText))) {
        continue;
      }
      const dimMatch = isTextLineDimensions(width, height);

      const reasons: TriggerReason[] = [];
      if (labelModality) reasons.push('nearby_label');
      if (attrModality) reasons.push('filename_alt_title');
      if (dimMatch) reasons.push('text_line_dimensions');
      if (reasons.length === 0) continue;

      const modality = mergeModality(labelModality, attrModality);
      if (shouldSkipForModality(modality, skipEmail, skipPhone)) continue;

      const rawSvg = el.toString();
      if (!isSafeRasterizableSvg(rawSvg)) continue;
      const normalizedSvg = normalizeInlineSvgMarkup(rawSvg, width, height);
      const hash = createHash('sha256').update(normalizedSvg, 'utf8').digest('hex').slice(0, 16);
      const key = `inline_svg:${hash}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const score =
        (labelModality ? 50 : 0) +
        (attrModality ? 45 : 0) +
        (dimMatch ? 20 : 0) +
        10; // 内联零请求加分

      candidates.push({
        kind: 'inline_svg_vector',
        key,
        imageUrl: `inline:svg#${hash}`,
        inlineSvgMarkup: normalizedSvg,
        pageUrl: opts.pageUrl,
        pageKind: opts.pageKind,
        region,
        reasons,
        modality,
        declaredWidth: width,
        declaredHeight: height,
        score,
        dimensionTriggeredOnly: reasons.length === 1 && reasons[0] === 'text_line_dimensions',
      });
      continue;
    }

    // `<img>` 元素：若 src 是懒加载占位 data:image/svg+xml（或空占位），优先读取真实 data-src / data-lazy-src。
    const directSrc = decodeHtmlEntities(attr(el, 'src') ?? '').trim();
    const lazySrc = decodeHtmlEntities(
      attr(el, 'data-src') ?? attr(el, 'data-lazy-src') ?? attr(el, 'data-original') ?? '',
    ).trim();
    const isLazyPlaceholderSrc =
      /^data:image\/svg\+xml\b/iu.test(directSrc) ||
      el.hasAttribute('data-lazyloaded') ||
      /^data:image\/gif;base64,R0lGODlhAQAB/iu.test(directSrc);
    const rawSrc = isLazyPlaceholderSrc && lazySrc ? lazySrc : directSrc || lazySrc;
    if (!rawSrc) continue;
    // 无 data-src 的纯空/单矩形占位 data:image/svg+xml 直接跳过
    if (/^data:image\/svg\+xml\b/iu.test(rawSrc)) {
      const decodedSvg = rawSrc.includes(';base64,')
        ? Buffer.from(rawSrc.split(';base64,')[1] ?? '', 'base64').toString('utf8')
        : (() => {
            try {
              return decodeURIComponent(rawSrc.split(',')[1] ?? '');
            } catch {
              return '';
            }
          })();
      if (!/<(?:path|text|polygon|polyline)\b/iu.test(decodedSvg)) continue;
    }

    const isDataUri = /^data:image\//iu.test(rawSrc);
    let resolvedUrl: string;
    let basename = '';
    let sameHostBonus: number;

    if (isDataUri) {
      resolvedUrl = 'inline:data_uri';
      sameHostBonus = 10;
    } else {
      let parsed: URL;
      try {
        parsed = new URL(rawSrc, base);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (parsed.username || parsed.password) continue;
      if (BLOCKED_EXT_RE.test(parsed.pathname)) continue;
      const hostCheck = isAllowedContactImageHost(parsed.hostname, companyDomain);
      if (!hostCheck.allowed) continue;
      resolvedUrl = parsed.toString();
      basename = urlBasename(resolvedUrl);
      sameHostBonus = hostCheck.sameSite ? 12 : 2;
    }

    const combinedMeta = `${basename} ${alt} ${title} ${ariaLabel} ${elId} ${elClass}`;
    if (hasCaptchaContext(el, combinedMeta)) continue;

    // 显式排除图标/Logo/徽章/社媒/认证/地图等非联系方式文字图
    // Only relax the ambiguous staff/client words for explicit email strips.
    // Logo, product, captcha and all other exclusions still apply.
    const emailStrip = /e-?mail[ -]?(?:address|adresse)/iu.test(alt + ' ' + title);
    const graphicMeta = emailStrip
      ? combinedMeta.replace(/\be-?mail client\b/giu, '').replace(/^staff(?=\.)/iu, '')
      : combinedMeta;
    const nonContactHit = NON_CONTACT_GRAPHIC_RE.test(graphicMeta);
    const attrModality = classifyAttributeModality(basename, alt || ariaLabel, title);
    // 例如 `mail-icon.png` 同时命中 `mail` 与 `icon`：必须按非文字图标剔除！
    if (nonContactHit) continue;

    const nearbyText = extractImmediatePrecedingLabelText(el);
    const labelModality = classifyLabelModality(nearbyText);
    // 纯传真图片（文件名/alt/title 或紧邻标签仅标 Fax，未同时标 Tel/Phone/Mail/Contact）直接排除
    if (!labelModality && !attrModality && (FAX_MARKER_RE.test(combinedMeta) || FAX_MARKER_RE.test(nearbyText))) {
      continue;
    }
    const dimMatch = isTextLineDimensions(width, height);

    const reasons: TriggerReason[] = [];
    if (labelModality) reasons.push('nearby_label');
    if (attrModality) reasons.push('filename_alt_title');
    if (dimMatch) reasons.push('text_line_dimensions');
    if (reasons.length === 0) continue;

    const modality = mergeModality(labelModality, attrModality);
    if (shouldSkipForModality(modality, skipEmail, skipPhone)) continue;

    const key = isDataUri
      ? `data_uri:${createHash('sha256').update(rawSrc, 'utf8').digest('hex').slice(0, 16)}`
      : `http_img:${resolvedUrl}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const score =
      (labelModality ? 50 : 0) +
      (attrModality ? 45 : 0) +
      (dimMatch ? 20 : 0) +
      sameHostBonus +
      (region === 'impressum_body' ? 5 : region === 'contact_body' ? 4 : 2);

    candidates.push({
      kind: isDataUri ? 'data_uri_img' : 'http_img',
      key,
      ...(graphicMeta !== combinedMeta ? { requireTextStrip: true } : {}),
      imageUrl: isDataUri ? `inline:data_uri#${key.slice(-16)}` : resolvedUrl,
      ...(isDataUri ? { dataUri: rawSrc } : {}),
      pageUrl: opts.pageUrl,
      pageKind: opts.pageKind,
      region,
      reasons,
      modality,
      declaredWidth: width,
      declaredHeight: height,
      score,
      dimensionTriggeredOnly: reasons.length === 1 && reasons[0] === 'text_line_dimensions',
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  return candidates.slice(0, maxImages);
}
