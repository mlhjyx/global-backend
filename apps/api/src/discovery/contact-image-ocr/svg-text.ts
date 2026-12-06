import { parseHTML } from 'linkedom';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { decodeObfuscatedEmails } from '../email-deobfuscation';
import { MAX_INLINE_SVG_BYTES } from './config';

/**
 * 内联 `<svg>` 联系方式解析与安全检查（M1 + S5）：
 *  1) 含可见 `<text>` 节点的内联 `<svg>` 按明文直接读取（不走 OCR、零额外网络请求）；
 *     特别处理 `<text><tspan>info</tspan><tspan>@acme.de</tspan></text>` 的无缝拼接，
 *     同时排除 `<defs>`/`<symbol>`/`<mask>`/`<clipPath>`/`opacity=0`/`font-size=0`/画布外等不可见蜜罐文本（S5）。
 *  2) 纯矢量 `<svg>` 采用**默认拒绝的元素与属性白名单**（M1）：
 *     仅放行基础几何与文本标签，禁止任何命名空间前缀标签、`<image>`/`<feImage>`/`<use>`/`<pattern>`/`<script>`/`<foreignObject>`、
 *     任意 `href`/`xlink:href`/`src`/`on*` 及实体编码后的外部/内联资源引用。
 */

const HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/iu;

const NON_RENDERED_SVG_CONTAINER_TAGS = new Set([
  'defs',
  'symbol',
  'mask',
  'clippath',
  'pattern',
  'title',
  'desc',
  'metadata',
  'script',
  'style',
  'template',
  'noscript',
  'foreignobject',
  'marker',
  'filter',
]);

/** M1 默认拒绝白名单：仅允许安全纯矢量图元与文本标签（不含 image / feImage / use / pattern / filter / script / foreignObject / style / a）。 */
const ALLOWED_RASTER_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
]);

const FORBIDDEN_RAW_SVG_PROLOG_RE =
  /<!\s*(?:DOCTYPE|ENTITY)\b|<\?\s*xml-stylesheet\b|<!\[CDATA\[/iu;

const FORBIDDEN_ATTR_VALUE_RE =
  /(?:javascript|vbscript|data|https?|file|ftp)\s*:|\/\/|url\s*\(|@import\b|expression\s*\(/iu;

const SVG_XMLNS_VALUE = 'http://www.w3.org/2000/svg';

export interface InlineSvgTextContacts {
  readonly rawTexts: readonly string[];
  readonly emails: readonly string[];
  readonly phones: readonly string[];
}

/** 解码 HTML/XML 命名与十进制/十六进制数字实体（先解命名实体再解数字实体，拦截 `&#104;ttp://` 与 `&amp;#104;ttp://`）。 */
function decodeXmlAndHtmlEntities(input: string): string {
  return decodeHtmlEntities(input)
    .replace(/&#x([0-9a-f]{1,6});?/giu, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d{1,7});?/gu, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

/** 线性移除 XML 注释（未闭合注释直接返回 null 拒绝），避免单次正则替换残留注释边界。 */
function stripXmlCommentsSafely(input: string): string | null {
  let result = input;
  let guard = 0;
  while (result.includes('<!--')) {
    guard += 1;
    if (guard > 64) return null;
    const start = result.indexOf('<!--');
    const end = result.indexOf('-->', start + 4);
    if (end < 0) return null;
    result = result.slice(0, start) + result.slice(end + 3);
  }
  if (result.includes('-->')) return null;
  return result;
}

function readStyleProperty(style: string, prop: string): string | null {
  if (!style) return null;
  const parts = style.split(';');
  let found: string | null = null;
  for (const part of parts) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    if (key === prop) {
      found = part.slice(colon + 1).replace(/!important\s*$/iu, '').trim();
    }
  }
  return found;
}

function isZeroOpacity(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().replace(/%$/u, '');
  if (!trimmed) return false;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) && num <= 0.01;
}

function isZeroFontSize(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return false;
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(px|pt|em|rem|%)?$/u.exec(trimmed);
  if (!match) return false;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return false;
  const unit = match[2] ?? 'px';
  if (unit === 'em' || unit === 'rem') return num <= 0.05;
  if (unit === '%') return num <= 1;
  return num < 1;
}

function isTransparentFillWithoutStroke(el: Element): boolean {
  const style = el.getAttribute('style') ?? '';
  const fill = (readStyleProperty(style, 'fill') ?? el.getAttribute('fill') ?? '').trim().toLowerCase();
  if (fill !== 'none' && fill !== 'transparent') return false;
  const stroke = (readStyleProperty(style, 'stroke') ?? el.getAttribute('stroke') ?? '').trim().toLowerCase();
  return !stroke || stroke === 'none' || stroke === 'transparent';
}

interface SvgCanvasBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function parseSvgCanvasBounds(svg: Element): SvgCanvasBounds | null {
  const vb = (svg.getAttribute('viewBox') ?? svg.getAttribute('viewbox') ?? '').trim();
  if (vb) {
    const parts = vb.split(/[\s,]+/u).map(Number);
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      parts[2]! > 0 &&
      parts[3]! > 0
    ) {
      return {
        minX: parts[0]!,
        minY: parts[1]!,
        maxX: parts[0]! + parts[2]!,
        maxY: parts[1]! + parts[3]!,
      };
    }
  }
  const w = Number.parseFloat((svg.getAttribute('width') ?? '').trim());
  const h = Number.parseFloat((svg.getAttribute('height') ?? '').trim());
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { minX: 0, minY: 0, maxX: w, maxY: h };
  }
  return null;
}

function parseFirstCoord(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const first = raw.trim().split(/[\s,]+/u)[0] ?? '';
  if (!first || first.endsWith('%')) return null;
  const num = Number.parseFloat(first);
  return Number.isFinite(num) ? num : null;
}

function parseTranslateOffset(transform: string | null | undefined): { dx: number; dy: number } {
  if (!transform) return { dx: 0, dy: 0 };
  let dx = 0;
  let dy = 0;
  const re = /translate\(\s*([+-]?\d+(?:\.\d+)?)(?:[\s,]+([+-]?\d+(?:\.\d+)?))?\s*\)/giu;
  for (const m of transform.matchAll(re)) {
    const x = Number.parseFloat(m[1]!);
    const y = m[2] !== undefined ? Number.parseFloat(m[2]!) : 0;
    if (Number.isFinite(x)) dx += x;
    if (Number.isFinite(y)) dy += y;
  }
  return { dx, dy };
}

function isHiddenSvgElement(node: Element, svgRoot: Element, bounds: SvgCanvasBounds | null): boolean {
  let curr: Element | null = node;
  let hops = 0;
  let totalDx = 0;
  let totalDy = 0;

  while (curr && hops < 12) {
    const tag = (curr.tagName ?? '').toLowerCase();
    if (NON_RENDERED_SVG_CONTAINER_TAGS.has(tag)) return true;
    if (curr.hasAttribute('hidden')) return true;
    if ((curr.getAttribute('aria-hidden') ?? '').trim().toLowerCase() === 'true') return true;
    const displayAttr = (curr.getAttribute('display') ?? '').trim().toLowerCase();
    if (displayAttr === 'none') return true;
    const visAttr = (curr.getAttribute('visibility') ?? '').trim().toLowerCase();
    if (visAttr === 'hidden' || visAttr === 'collapse') return true;

    const style = curr.getAttribute('style') ?? '';
    if (HIDDEN_STYLE_RE.test(style)) return true;
    if (isZeroOpacity(curr.getAttribute('opacity')) || isZeroOpacity(readStyleProperty(style, 'opacity'))) {
      return true;
    }
    if (
      isZeroOpacity(curr.getAttribute('fill-opacity')) ||
      isZeroOpacity(readStyleProperty(style, 'fill-opacity'))
    ) {
      return true;
    }
    if (
      isZeroFontSize(curr.getAttribute('font-size')) ||
      isZeroFontSize(readStyleProperty(style, 'font-size'))
    ) {
      return true;
    }

    const offset = parseTranslateOffset(curr.getAttribute('transform') ?? readStyleProperty(style, 'transform'));
    totalDx += offset.dx;
    totalDy += offset.dy;

    if (curr === svgRoot) break;
    curr = curr.parentElement;
    hops += 1;
  }

  if (isTransparentFillWithoutStroke(node)) return true;

  // 检查 `<text>` / `<tspan>` 坐标是否被推到画布外（常见蜜罐技巧：`x="-9999"`、`y="-500"`、`translate(-2000,0)`）
  const xAttr = parseFirstCoord(node.getAttribute('x'));
  const yAttr = parseFirstCoord(node.getAttribute('y'));
  const effX = (xAttr ?? 0) + totalDx;
  const effY = (yAttr ?? 0) + totalDy;
  if (xAttr !== null || totalDx !== 0) {
    if (effX < -50 || Math.abs(effX) > 10_000) return true;
    if (bounds && (effX < bounds.minX - 20 || effX > bounds.maxX + 20)) return true;
  }
  if (yAttr !== null || totalDy !== 0) {
    if (effY < -50 || Math.abs(effY) > 10_000) return true;
    if (bounds && (effY < bounds.minY - 20 || effY > bounds.maxY + 20)) return true;
  }

  return false;
}

function collectTextNodeContent(
  node: Node,
  svgRoot: Element,
  bounds: SvgCanvasBounds | null,
  out: string[],
): void {
  if (node.nodeType === 3) {
    const val = node.nodeValue ?? '';
    if (val) out.push(val);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = (el.tagName ?? '').toLowerCase();
  if (NON_RENDERED_SVG_CONTAINER_TAGS.has(tag)) {
    return;
  }
  if (isHiddenSvgElement(el, svgRoot, bounds)) return;
  // `<tspan dy="14">` 等换行偏置视为独立行，否则直接拼接（防 `info`+`@acme.de` 被拆开）。
  const dy = (el.getAttribute('dy') ?? '').trim();
  const dyNumeric = dy ? Number.parseFloat(dy) : Number.NaN;
  const needsLineBreak = tag === 'tspan' && Number.isFinite(dyNumeric) && Math.abs(dyNumeric) >= 8;
  if (needsLineBreak && out.length > 0) out.push('\n');
  for (const child of Array.from(el.childNodes ?? [])) {
    collectTextNodeContent(child, svgRoot, bounds, out);
  }
}

/**
 * 读取单个 `<svg>` 元素内所有可见 `<text>` 节点的明文内容（排除 defs/symbol/mask/opacity=0/font-size=0/画布外文本）。
 * 返回空串表示该 `<svg>` 没有可见明文 `<text>`（可能是纯图标或文字转曲矢量图）。
 */
export function extractSvgElementPlainText(svg: Element): string {
  const bounds = parseSvgCanvasBounds(svg);
  if (isHiddenSvgElement(svg, svg, bounds)) return '';
  if (svg.closest('script,style,template,noscript')) return '';
  const textNodes = Array.from(svg.querySelectorAll('text'));
  if (textNodes.length === 0) return '';
  const lines: string[] = [];
  for (const textEl of textNodes) {
    if (isHiddenSvgElement(textEl, svg, bounds)) continue;
    const chunks: string[] = [];
    collectTextNodeContent(textEl, svg, bounds, chunks);
    const joined = decodeHtmlEntities(chunks.join(''))
      .replace(/[ \t\r\f\v]+/gu, ' ')
      .replace(/\s*\n\s*/gu, '\n')
      .trim();
    if (joined) lines.push(joined);
  }
  return lines.join('\n').trim();
}

/**
 * 从已解析的 DOM 容器（或整个 Document）提取所有内联 `<svg><text>` 的可见明文联系方式（不走 OCR）。
 */
export function extractInlineSvgContactsFromRoot(
  root: Document | Element,
  pageUrl = 'https://example.invalid/',
): InlineSvgTextContacts {
  const svgs = Array.from(root.querySelectorAll('svg'));
  if (svgs.length === 0) {
    return { rawTexts: [], emails: [], phones: [] };
  }
  const rawTexts: string[] = [];
  for (const svg of svgs) {
    const text = extractSvgElementPlainText(svg);
    if (text) rawTexts.push(text);
  }
  if (rawTexts.length === 0) {
    return { rawTexts: [], emails: [], phones: [] };
  }
  const combined = rawTexts.join('\n');
  const publicContacts = extractPublicContacts([{ url: pageUrl, text: combined }], 30);
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const contact of publicContacts) {
    if (contact.type === 'email') emails.add(contact.value.toLowerCase());
    else if (contact.type === 'phone') phones.add(contact.value);
  }
  for (const email of decodeObfuscatedEmails(combined, 20)) {
    emails.add(email.toLowerCase());
  }
  return {
    rawTexts,
    emails: [...emails],
    phones: [...phones],
  };
}

/** 从原始 HTML 字符串提取所有内联 `<svg><text>` 的可见明文联系方式（不走 OCR）。 */
export function extractInlineSvgContactsFromHtml(
  html: string,
  pageUrl = 'https://example.invalid/',
): InlineSvgTextContacts {
  if (!html || !/<svg\b/iu.test(html) || !/<text\b/iu.test(html)) {
    return { rawTexts: [], emails: [], phones: [] };
  }
  const { document } = parseHTML(html.slice(0, 3_000_000));
  return extractInlineSvgContactsFromRoot(document as unknown as Document, pageUrl);
}

/**
 * 估算纯矢量 `<svg>` 的字形/子路径复杂度：
 * 简单信封/电话/箭头图标通常只有 1–4 个子路径（`M`/`m` 命令或基本图元），
 * 而把邮箱/电话文字转曲的 `<svg>` 至少包含 8+ 个字形子路径。
 */
export function estimateVectorSvgGlyphCount(svg: Element): number {
  let count = 0;
  for (const path of Array.from(svg.querySelectorAll('path'))) {
    const d = path.getAttribute('d') ?? '';
    const moveCommands = d.match(/[Mm]\s*-?\d/gu);
    count += moveCommands ? moveCommands.length : d.trim() ? 1 : 0;
  }
  count += svg.querySelectorAll('polygon, polyline').length;
  return count;
}

/**
 * 校验 SVG 是否可安全送入本地光栅化（M1 默认拒绝白名单）：
 *  - 体积 ≤ 128KB，拒绝 DOCTYPE / ENTITY / xml-stylesheet / CDATA；
 *  - 原始标签扫描 + DOM 树逐节点检查：拒绝一切带命名空间前缀的标签（如 `<s:image>`）与不在白名单内的标签
 *    （默认拒绝 `<image>`、`<feImage>`、`<use>`、`<pattern>`、`<filter>`、`<script>`、`<foreignObject>`、`<style>`、`<a>` 等）；
 *  - 逐属性检查（含实体深度解码后）：拒绝任何 `href` / `*:href`（含 `xlink:href`）/ `src` / `on*`，
 *    以及任何携带 `data:` / `http:` / `https:` / `file:` / `ftp:` / `//` / `url(` / `@import` / `javascript:` 的属性值
 *    （仅放行根 `<svg>` 的标准 `xmlns="http://www.w3.org/2000/svg"`）。
 */
export function isSafeRasterizableSvg(svgMarkup: string): boolean {
  if (!svgMarkup || typeof svgMarkup !== 'string') return false;
  const byteLen = Buffer.byteLength(svgMarkup, 'utf8');
  if (byteLen === 0 || byteLen > MAX_INLINE_SVG_BYTES) return false;
  if (FORBIDDEN_RAW_SVG_PROLOG_RE.test(svgMarkup)) return false;

  // 1) 原始 XML 文本层先安全剥离注释并做全标签白名单扫描（防止 HTML 解析器把命名空间/自闭合 XML 标签吞掉或改写）
  const withoutComments = stripXmlCommentsSafely(svgMarkup);
  if (withoutComments === null) return false;
  let sawSvgOpen = false;
  let tagCount = 0;
  const openTagRe = /<\s*([A-Za-z_][A-Za-z0-9_.:-]*)\b/gu;
  for (const match of withoutComments.matchAll(openTagRe)) {
    const rawTag = match[1]!;
    tagCount += 1;
    if (tagCount > 2000) return false;
    // 禁止任何带命名空间前缀的标签（例如 `<s:image>`、`<svg:image>`、`<fe:image>`）
    if (rawTag.includes(':')) return false;
    const lowerTag = rawTag.toLowerCase();
    if (!ALLOWED_RASTER_SVG_TAGS.has(lowerTag)) return false;
    if (lowerTag === 'svg') sawSvgOpen = true;
  }
  if (!sawSvgOpen) return false;

  // 原始文本层拦截任何形式（含实体编码后）的 href / xlink:href / src / data: / 外部协议引用
  const decodedRaw = decodeXmlAndHtmlEntities(withoutComments);
  if (/(?:^|[\s"'<])(?:[a-z0-9_-]+:)?(?:href|src)\s*=/iu.test(decodedRaw)) return false;

  // 2) DOM 树逐节点、逐属性校验（默认拒绝）
  const { document } = parseHTML(withoutComments);
  const svgEl = document.querySelector('svg');
  if (!svgEl) return false;

  const elements: Element[] = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
  for (const el of elements) {
    const rawTagName = (el.tagName ?? '').trim();
    if (!rawTagName || rawTagName.includes(':')) return false;
    const lowerTag = rawTagName.toLowerCase();
    if (!ALLOWED_RASTER_SVG_TAGS.has(lowerTag)) return false;

    const attrs = Array.from(el.attributes ?? []);
    for (const attr of attrs) {
      const attrName = (attr.name ?? '').trim().toLowerCase();
      if (!attrName) return false;
      const localAttr = attrName.includes(':') ? attrName.slice(attrName.indexOf(':') + 1) : attrName;

      // 任何 href / xlink:href / src / 事件处理器一律拒绝
      if (localAttr === 'href' || localAttr === 'src' || localAttr.startsWith('on')) {
        return false;
      }

      const decodedVal = decodeXmlAndHtmlEntities(attr.value ?? '').trim();

      // 仅允许标准 SVG 主命名空间声明；拒绝 xmlns:xlink 等其余命名空间（如 <s:image> 常用自定义 xmlns:s）
      if (attrName === 'xmlns') {
        if (decodedVal !== SVG_XMLNS_VALUE) return false;
        continue;
      }
      if (attrName.startsWith('xmlns:')) {
        return false;
      }

      if (FORBIDDEN_ATTR_VALUE_RE.test(decodedVal)) {
        return false;
      }
    }
  }

  return true;
}

/** 补齐内联 `<svg>` 的 `xmlns` 与显式尺寸（防止 librsvg 缺命名空间报错）。 */
export function normalizeInlineSvgMarkup(
  svgMarkup: string,
  fallbackWidth?: number,
  fallbackHeight?: number,
): string {
  let markup = svgMarkup.trim();
  if (!/\bxmlns\s*=/iu.test(markup)) {
    markup = markup.replace(/<svg\b/iu, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (
    fallbackWidth &&
    fallbackHeight &&
    !/\bwidth\s*=/iu.test(markup.slice(0, 300)) &&
    !/\bheight\s*=/iu.test(markup.slice(0, 300))
  ) {
    markup = markup.replace(
      /<svg\b/iu,
      `<svg width="${Math.round(fallbackWidth)}" height="${Math.round(fallbackHeight)}"`,
    );
  }
  return markup;
}
