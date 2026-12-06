import { parseHTML } from 'linkedom';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { decodeObfuscatedEmails } from '../email-deobfuscation';
import { MAX_INLINE_SVG_BYTES } from './config';

/**
 * 内联 `<svg>` 联系方式解析与安全检查：
 *  1) 含 `<text>` 节点的内联 `<svg>` 按明文直接读取（不走 OCR、零额外网络请求）；
 *     特别处理 `<text><tspan>info</tspan><tspan>@acme.de</tspan></text>` 的无缝拼接，
 *     避免 `stripHtml` 在标签边界插空格把邮箱打断。
 *  2) 不含 `<text>` 的纯矢量路径 `<svg>`（如文字转曲 `<path>`）由本模块校验安全边界
 *     （禁止外部引用 / XXE / 脚本 / foreignObject / 超大体积），再交本地光栅化 + OCR。
 */

const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu;
const UNSAFE_SVG_RE =
  /<!\s*(?:DOCTYPE|ENTITY)\b|<\s*(?:script|foreignObject|iframe|object|embed|image)\b|\bon[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|file:|ftp:|javascript:)|url\s*\(\s*["']?\s*(?:https?:|\/\/|file:|ftp:)|@import\b/iu;

export interface InlineSvgTextContacts {
  readonly rawTexts: readonly string[];
  readonly emails: readonly string[];
  readonly phones: readonly string[];
}

function isHiddenSvgNode(node: Element): boolean {
  if (node.closest('script,style,template,noscript')) return true;
  if (node.hasAttribute('hidden')) return true;
  const style = node.getAttribute('style') ?? '';
  if (HIDDEN_STYLE_RE.test(style)) return true;
  return false;
}

function collectTextNodeContent(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    const val = node.nodeValue ?? '';
    if (val) out.push(val);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = (el.tagName ?? '').toLowerCase();
  if (tag === 'title' || tag === 'desc' || tag === 'metadata' || tag === 'script' || tag === 'style') {
    return;
  }
  if (isHiddenSvgNode(el)) return;
  // `<tspan dy="14">` 等换行偏置视为独立行，否则直接拼接（防 `info`+`@acme.de` 被拆开）。
  const dy = (el.getAttribute('dy') ?? '').trim();
  const dyNumeric = dy ? Number.parseFloat(dy) : Number.NaN;
  const needsLineBreak = tag === 'tspan' && Number.isFinite(dyNumeric) && Math.abs(dyNumeric) >= 8;
  if (needsLineBreak && out.length > 0) out.push('\n');
  for (const child of Array.from(el.childNodes ?? [])) {
    collectTextNodeContent(child, out);
  }
}

/**
 * 读取单个 `<svg>` 元素内所有可见 `<text>` 节点的明文内容。
 * 返回空串表示该 `<svg>` 没有明文 `<text>`（可能是纯图标或文字转曲矢量图）。
 */
export function extractSvgElementPlainText(svg: Element): string {
  if (isHiddenSvgNode(svg)) return '';
  const textNodes = Array.from(svg.querySelectorAll('text'));
  if (textNodes.length === 0) return '';
  const lines: string[] = [];
  for (const textEl of textNodes) {
    if (isHiddenSvgNode(textEl)) continue;
    const chunks: string[] = [];
    collectTextNodeContent(textEl, chunks);
    const joined = decodeHtmlEntities(chunks.join(''))
      .replace(/[ \t\r\f\v]+/gu, ' ')
      .replace(/\s*\n\s*/gu, '\n')
      .trim();
    if (joined) lines.push(joined);
  }
  return lines.join('\n').trim();
}

/**
 * 从已解析的 DOM 容器（或整个 Document）提取所有内联 `<svg><text>` 的明文联系方式（不走 OCR）。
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

/** 从原始 HTML 字符串提取所有内联 `<svg><text>` 的明文联系方式（不走 OCR）。 */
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
  count += svg.querySelectorAll('polygon, polyline, glyph, use').length;
  return count;
}

/**
 * 校验外部/内联 SVG 字节是否可安全送入本地光栅化（阻断 XXE、外部资源抓取、脚本与超大体积）。
 */
export function isSafeRasterizableSvg(svgMarkup: string): boolean {
  if (!svgMarkup) return false;
  const byteLen = Buffer.byteLength(svgMarkup, 'utf8');
  if (byteLen === 0 || byteLen > MAX_INLINE_SVG_BYTES) return false;
  if (!/<svg\b/iu.test(svgMarkup)) return false;
  if (UNSAFE_SVG_RE.test(svgMarkup)) return false;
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
