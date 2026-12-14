/**
 * 4A CSS 视觉混淆与隐藏干扰字本地还原，以及 DOM 原位还原（供 official-contact-page、
 * footer-contact-capture 与 raw-html 路径复用）：
 * - `unicode-bidi: bidi-override; direction: rtl`（内联样式、`<style>` 类、`style[data-eae-name]`、
 *   `.__eae_cssd`）及 `<bdo dir="rtl">` 倒序邮箱还原；仅 `direction: rtl` 不反转；
 * - 邮箱字符串内部 `display:none` / `visibility:hidden` / `hidden` 干扰字与注释节点剔除：
 *   严格只剔除位于或紧贴有效邮箱边界且污染该邮箱的内联隐藏节点，绝不删整块隐藏区域
 *   （移动端菜单、折叠联系卡、自身含完整邮箱的隐藏节点一律按现有行为保留）；
 * - `data-user` / `data-domain` / `data-tld` / `data-mail-user` / `data-email` 等属性拼接；
 * - 静态 `<style>` 中的 `::before` / `::after` `content:`（支持字面量、CSS 十六进制转义与 `attr()`，
 *   跳过 `@media`/`@supports`/`@container` 及 `:hover`/`:focus` 交互伪类）；
 * - 同步在 DOM 中原位还原 2A 模板（Joomla `cloak` / `<joomla-hidden-mail>`、WP `.__eae_r13` /
 *   `__eae_open` / ROT47 / `data-enc-email`、TYPO3 `linkTo_UnCryptMailto` / `data-mailto-token`、
 *   Drupal `.spamspan`、`atob`）。
 */

import { parseHTML } from 'linkedom';
import { decodeHtmlEntities } from '../adapters/html-visible-text';
import {
  decodeBase64EmailSnippet,
  decodeEebEncEmail,
  decodeJoomlaHiddenMail,
  decodeRot13,
  decodeRot47,
  decodeTypo3Mailto,
  detectEaeRot47Functions,
  detectTypo3ScriptOffset,
  extractFnCallStringArgs,
  extractJoomlaCloakFromScript,
  unescapeJsStringLiteral,
} from './email-deobfuscation-js';
import {
  decodeMailtoValue,
  isTelemetryOrHexEmail,
  MAX_HTML_SCAN_CHARS,
  normalizeCandidateEmail,
  PLAIN_EMAIL_RE,
  reverseCodePoints,
  toSafeHrefEmail,
  type NormalizeEmailOptions,
} from './email-deobfuscation-primitives';

const MAX_STYLE_BLOCKS = 64;
const MAX_STYLE_CHARS = 512_000;
const MAX_PSEUDO_RULES = 128;
const MAX_MATCHED_PER_RULE = 200;
const MAX_HIDDEN_DECOY_TEXT_LEN = 64;
const MAX_DOM_NODES_PER_PASS = 4_000;

const VALID_EMAIL_OPTS = { requireIcannTld: true, rejectWwwHost: true } as const;

const SKIP_ANCESTOR_SELECTOR = 'script,style,template,noscript';

const INLINE_DECOY_TAGS = new Set([
  'SPAN', 'I', 'B', 'EM', 'STRONG', 'SMALL', 'FONT', 'S', 'U', 'SUP', 'SUB',
  'ABBR', 'BDI', 'DEL', 'INS', 'MARK', 'LABEL', 'CITE', 'CODE', 'VAR', 'Q',
  'KBD', 'SAMP', 'DATA', 'TIME', 'WBR',
]);

const INLINE_FLOW_TAGS = new Set([
  ...INLINE_DECOY_TAGS,
  'BDO', 'BIG', 'TT', 'DFN',
]);

const BLOCK_OR_BREAK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'BUTTON', 'DD', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY',
  'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL', 'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT',
]);

const ALWAYS_HIDDEN_UTILITY_CLASSES = new Set(['d-none', 'hidden', 'u-hidden']);
const GLUED_DECOY_RE = /^[a-z0-9._%+-]{1,32}$/iu;

const INLINE_BIDI_OVERRIDE_RE = /(?:^|;)\s*unicode-bidi\s*:\s*bidi-override\b/iu;
const INLINE_DIR_RTL_RE = /(?:^|;)\s*direction\s*:\s*rtl\b/iu;
const INLINE_DISPLAY_NONE_RE = /(?:^|;)\s*display\s*:\s*none\b/iu;
const INLINE_VISIBILITY_HIDDEN_RE = /(?:^|;)\s*visibility\s*:\s*hidden\b/iu;

const SIMPLE_CLASS_SELECTOR_RE = /^\.([A-Za-z_-][A-Za-z0-9_-]{1,64})$/u;
const MAX_SAFE_SELECTOR_LEN = 256;
const MAX_COMPOUND_SELECTOR_PARTS = 8;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isCssIdentStart(code: number): boolean {
  return isAsciiLetter(code) || code === 95 || code === 45; // _ or -
}

function isCssIdentChar(code: number): boolean {
  return isCssIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * 线性时间校验安全简单 CSS 选择器（`tag` 可选，后接 1 个或多个 `.cls` / `#id` / `[attr]` /
 * `[attr="val"]`），绝不放行 `:hover`/`:focus`/组合子，且无正则回溯风险。
 */
function isSafeSimpleCssSelector(sel: string, allowCompound: boolean): boolean {
  const len = sel.length;
  if (len < 2 || len > MAX_SAFE_SELECTOR_LEN) return false;
  let i = 0;

  // 可选前置标签名（如 `span.foo`、`a[data-user]`）
  if (isAsciiLetter(sel.charCodeAt(i))) {
    const tagStart = i;
    i += 1;
    while (i < len) {
      const c = sel.charCodeAt(i);
      if (isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 45) i += 1;
      else break;
    }
    if (i - tagStart > 32) return false;
  }

  let parts = 0;
  const maxParts = allowCompound ? MAX_COMPOUND_SELECTOR_PARTS : 1;

  while (i < len) {
    parts += 1;
    if (parts > maxParts) return false;
    const ch = sel[i]!;

    if (ch === '.' || ch === '#') {
      i += 1;
      if (i >= len || !isCssIdentStart(sel.charCodeAt(i))) return false;
      const identStart = i;
      i += 1;
      while (i < len && isCssIdentChar(sel.charCodeAt(i))) i += 1;
      if (i - identStart > 64) return false;
      continue;
    }

    if (ch === '[') {
      i += 1;
      const attrStart = i;
      while (i < len && isCssIdentChar(sel.charCodeAt(i))) i += 1;
      if (i === attrStart || i - attrStart > 64 || i >= len) return false;

      if (sel[i] === '=') {
        i += 1;
        if (i >= len) return false;
        const valChar = sel[i]!;
        if (valChar === '"' || valChar === "'") {
          i += 1;
          const valStart = i;
          while (i < len && sel[i] !== valChar && sel[i] !== ']') i += 1;
          if (i >= len || sel[i] !== valChar || i - valStart > 64) return false;
          i += 1;
        } else {
          const valStart = i;
          while (i < len) {
            const vc = sel[i]!;
            if (vc === ']' || vc === '[' || vc === '"' || vc === "'" || /\s/u.test(vc)) break;
            i += 1;
          }
          if (i - valStart > 64) return false;
        }
      }

      if (i >= len || sel[i] !== ']') return false;
      i += 1;
      continue;
    }

    return false;
  }

  return parts >= 1;
}

function splitPseudoSuffix(sel: string): { baseSelector: string; pseudo: 'before' | 'after' } | null {
  const lower = sel.toLowerCase();
  if (lower.endsWith('::before')) {
    return { baseSelector: sel.slice(0, -8).trim(), pseudo: 'before' };
  }
  if (lower.endsWith(':before')) {
    return { baseSelector: sel.slice(0, -7).trim(), pseudo: 'before' };
  }
  if (lower.endsWith('::after')) {
    return { baseSelector: sel.slice(0, -7).trim(), pseudo: 'after' };
  }
  if (lower.endsWith(':after')) {
    return { baseSelector: sel.slice(0, -6).trim(), pseudo: 'after' };
  }
  return null;
}

const EMAIL_CONTEXT_ATTR_HINT_RE = /(?:mail|email|crypted|contact|obfusc)/iu;
const SPAMSPAN_DOT_RE = /\s*(?:\[dot\]|\(dot\)|\{dot\}|\[punkt\]|\(punkt\)|\[point\]|\(point\)|\[punto\]|\(punto\))\s*/giu;

export type PseudoContentPart =
  | { readonly type: 'literal'; readonly value: string }
  | { readonly type: 'attr'; readonly name: string };

export interface StaticPseudoRule {
  readonly baseSelector: string;
  readonly pseudo: 'before' | 'after';
  readonly parts: readonly PseudoContentPart[];
  readonly hasAttr: boolean;
}

export interface StaticCssEmailHints {
  readonly bidiSelectors: readonly string[];
  readonly hiddenClasses: ReadonlySet<string>;
  readonly pseudoRules: readonly StaticPseudoRule[];
}

export interface DomDeobfuscationContext {
  readonly cssHints: StaticCssEmailHints;
  readonly rot47Fns: readonly string[];
  readonly typo3OffsetHint: number | null;
  readonly hasEebRot13Hint: boolean;
  readonly joomlaById: ReadonlyMap<string, string>;
}

function unescapeCssString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const hexMatch = /^[0-9a-f]{1,6}[ \t]?/iu.exec(raw.slice(i + 1, i + 8));
    if (hexMatch) {
      const code = Number.parseInt(hexMatch[0].trim(), 16);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
        out += String.fromCodePoint(code);
      }
      i += hexMatch[0].length;
    } else {
      out += raw[i + 1]!;
      i += 1;
    }
  }
  return out;
}

/** 线性解析 CSS `content:` 表达式中的静态字面量与 `attr(...)`。 */
function parseStaticCssContent(rawValue: string): PseudoContentPart[] | null {
  const value = rawValue.replace(/\s*!important\s*$/iu, '').trim();
  if (!value || /^(?:none|normal|open-quote|close-quote|no-open-quote|no-close-quote)$/iu.test(value)) {
    return null;
  }
  const parts: PseudoContentPart[] = [];
  let i = 0;
  const len = Math.min(value.length, 512);
  while (i < len) {
    while (i < len && /\s/u.test(value[i]!)) i += 1;
    if (i >= len) break;
    const ch = value[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      const start = i;
      while (i < len) {
        if (value[i] === '\\') {
          i += 2;
          continue;
        }
        if (value[i] === quote) break;
        i += 1;
      }
      if (i >= len || value[i] !== quote) return null;
      parts.push({ type: 'literal', value: unescapeCssString(value.slice(start, i)) });
      i += 1;
      continue;
    }
    if (ch === 'a' || ch === 'A') {
      const m = /^attr\(\s*([A-Za-z0-9_-]{1,64})\s*\)/iu.exec(value.slice(i, i + 80));
      if (!m) return null;
      parts.push({ type: 'attr', name: m[1]! });
      i += m[0].length;
      continue;
    }
    // 遇到 counter()/url()/slash alt-text 等动态或非静态语法即放弃
    return null;
  }
  return parts.length > 0 ? parts : null;
}

function splitCssDeclarations(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  let start = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  const len = Math.min(body.length, 8_192);
  const pushPair = (segment: string) => {
    const colon = segment.indexOf(':');
    if (colon <= 0) return;
    const prop = segment.slice(0, colon).trim().toLowerCase();
    const val = segment.slice(colon + 1).trim();
    if (prop && val) decls.set(prop, val);
  };
  for (let i = 0; i < len; i += 1) {
    const ch = body[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === ';' && parenDepth === 0) {
      pushPair(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < len) pushPair(body.slice(start, len));
  return decls;
}

function splitCssSelectors(selectorList: string): string[] {
  const out: string[] = [];
  let start = 0;
  let bracket = 0;
  let paren = 0;
  let quote: string | null = null;
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === ',' && bracket === 0 && paren === 0) {
      const s = selectorList.slice(start, i).trim();
      if (s) out.push(s);
      start = i + 1;
      if (out.length >= 64) break;
    }
  }
  const tail = selectorList.slice(start).trim();
  if (tail && out.length < 64) out.push(tail);
  return out;
}

/**
 * 线性时间单遍 CSS 扫描器：剥除注释与 `@media`/`@supports`/`@container`/`@keyframes` 嵌套块，
 * 仅提取顶层规则中的 `bidi-override + rtl`、隐藏单类与静态 `::before`/`::after` `content:`。
 */
export function parseStaticCssEmailHints(
  styleBlocks: readonly { text: string; eaeName?: string | null }[],
): StaticCssEmailHints {
  const bidiSet = new Set<string>(['.__eae_cssd']);
  const hiddenClasses = new Set<string>();
  const pseudoRules: StaticPseudoRule[] = [];

  for (const block of styleBlocks.slice(0, MAX_STYLE_BLOCKS)) {
    if (block.eaeName && /^[A-Za-z_-][A-Za-z0-9_-]{1,64}$/u.test(block.eaeName)) {
      bidiSet.add(`.${block.eaeName}`);
    }
    const css = block.text.slice(0, MAX_STYLE_CHARS);
    if (!/(?:bidi-override|display\s*:\s*none|visibility\s*:\s*hidden|content\s*:)/iu.test(css)) {
      continue;
    }

    let i = 0;
    const len = css.length;
    const skipComment = () => {
      i += 2;
      while (i + 1 < len && !(css[i] === '*' && css[i + 1] === '/')) i += 1;
      i = i + 1 < len ? i + 2 : len;
    };
    const skipQuoted = (quote: string) => {
      i += 1;
      while (i < len) {
        if (css[i] === '\\') i += 2;
        else if (css[i] === quote) {
          i += 1;
          return;
        } else {
          i += 1;
        }
      }
    };
    const skipBraceBlock = () => {
      let depth = 1;
      i += 1;
      while (i < len && depth > 0) {
        const ch = css[i]!;
        if (ch === '/' && css[i + 1] === '*') {
          skipComment();
          continue;
        }
        if (ch === '"' || ch === "'") {
          skipQuoted(ch);
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        i += 1;
      }
    };

    while (i < len) {
      while (i < len && /\s/u.test(css[i]!)) i += 1;
      if (i >= len) break;
      if (css[i] === '/' && css[i + 1] === '*') {
        skipComment();
        continue;
      }
      // 跳过 @media / @supports / @container / @keyframes / @import 等 @-规则，防响应式类误判为全局隐藏
      if (css[i] === '@') {
        while (i < len && css[i] !== '{' && css[i] !== ';') {
          if (css[i] === '/' && css[i + 1] === '*') skipComment();
          else if (css[i] === '"' || css[i] === "'") skipQuoted(css[i]!);
          else i += 1;
        }
        if (i < len && css[i] === '{') skipBraceBlock();
        else if (i < len && css[i] === ';') i += 1;
        continue;
      }

      // 读取顶层选择器直到 `{`
      const selStart = i;
      while (i < len && css[i] !== '{' && css[i] !== '}') {
        if (css[i] === '/' && css[i + 1] === '*') skipComment();
        else if (css[i] === '"' || css[i] === "'") skipQuoted(css[i]!);
        else i += 1;
      }
      if (i >= len || css[i] !== '{') {
        i += 1;
        continue;
      }
      const rawSelector = css.slice(selStart, i).replace(/\/\*[\s\S]*?\*\//gu, '').trim();
      const bodyStart = i + 1;
      skipBraceBlock();
      const rawBody = css.slice(bodyStart, Math.max(bodyStart, i - 1)).replace(/\/\*[\s\S]*?\*\//gu, '');
      if (!rawSelector || !rawBody) continue;

      const decls = splitCssDeclarations(rawBody);
      const isBidi =
        /^bidi-override(?:\s*!important)?$/iu.test(decls.get('unicode-bidi') ?? '') &&
        /^rtl(?:\s*!important)?$/iu.test(decls.get('direction') ?? '');
      const isHidden =
        /^none(?:\s*!important)?$/iu.test(decls.get('display') ?? '') ||
        /^hidden(?:\s*!important)?$/iu.test(decls.get('visibility') ?? '');
      const rawContent = decls.get('content');

      if (!isBidi && !isHidden && !rawContent) continue;

      for (const sel of splitCssSelectors(rawSelector)) {
        if (isBidi && isSafeSimpleCssSelector(sel, false) && bidiSet.size < 64) {
          bidiSet.add(sel);
        }
        if (isHidden) {
          const cls = SIMPLE_CLASS_SELECTOR_RE.exec(sel);
          if (cls?.[1] && hiddenClasses.size < 256) hiddenClasses.add(cls[1]);
        }
        if (rawContent && pseudoRules.length < MAX_PSEUDO_RULES) {
          const pseudoInfo = splitPseudoSuffix(sel);
          if (!pseudoInfo) continue;
          const { baseSelector, pseudo } = pseudoInfo;
          if (!isSafeSimpleCssSelector(baseSelector, true)) continue;
          const parts = parseStaticCssContent(rawContent);
          if (!parts) continue;
          const hasAttr = parts.some((p) => p.type === 'attr');
          const literalJoined = parts
            .filter((p): p is { readonly type: 'literal'; readonly value: string } => p.type === 'literal')
            .map((p) => p.value)
            .join('');
          if (!hasAttr && (!literalJoined || literalJoined.length > 128 || !/[@.a-z0-9]/iu.test(literalJoined))) {
            continue;
          }
          pseudoRules.push({ baseSelector, pseudo, parts, hasAttr });
        }
      }
    }
  }

  return {
    bidiSelectors: [...bidiSet],
    hiddenClasses,
    pseudoRules,
  };
}

function getElementClasses(el: Element): string[] {
  const raw = el.getAttribute('class') ?? '';
  if (!raw) return [];
  return raw.trim().split(/\s+/u).filter(Boolean);
}

function isHiddenStyleOrClass(el: Element, hiddenClasses: ReadonlySet<string>): boolean {
  if (el.hasAttribute('hidden')) return true;
  const style = el.getAttribute('style') ?? '';
  if (style && (INLINE_DISPLAY_NONE_RE.test(style) || INLINE_VISIBILITY_HIDDEN_RE.test(style))) {
    return true;
  }
  for (const cls of getElementClasses(el)) {
    if (ALWAYS_HIDDEN_UTILITY_CLASSES.has(cls) || hiddenClasses.has(cls)) return true;
  }
  return false;
}

function hasCompleteEmail(text: string): boolean {
  if (!text.includes('@')) return false;
  PLAIN_EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(PLAIN_EMAIL_RE)) {
    if (normalizeCandidateEmail(m[0], VALID_EMAIL_OPTS)) return true;
  }
  return false;
}

function hasBlockOrAnchorDescendant(el: Element): boolean {
  for (const child of Array.from(el.children ?? [])) {
    const tag = (child.tagName ?? '').toUpperCase();
    if (tag === 'A' || BLOCK_OR_BREAK_TAGS.has(tag)) return true;
    if (hasBlockOrAnchorDescendant(child)) return true;
  }
  return false;
}

/**
 * 判断节点是否为「可剔除的内联隐藏干扰字」候选：
 * 必须是内联标签、被隐藏、不含块级或链接子节点、文本短且自身不含完整邮箱。
 * 整块隐藏区域（移动端菜单、折叠联系卡、自身含邮箱的隐藏 span）一律返回 false。
 */
function isCandidateHiddenDecoy(el: Element, hiddenClasses: ReadonlySet<string>): boolean {
  const tag = (el.tagName ?? '').toUpperCase();
  if (!INLINE_DECOY_TAGS.has(tag)) return false;
  if (!isHiddenStyleOrClass(el, hiddenClasses)) return false;
  const text = el.textContent ?? '';
  if (text.length > MAX_HIDDEN_DECOY_TEXT_LEN) return false;
  if (hasCompleteEmail(text)) return false;
  if (hasBlockOrAnchorDescendant(el)) return false;
  return true;
}

interface InlineRunTextSeg {
  readonly kind: 'text';
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface InlineRunDecoySeg {
  readonly kind: 'hidden' | 'comment';
  readonly node: Node;
  readonly pos: number;
  readonly text: string;
}

type InlineRunSegment = InlineRunTextSeg | InlineRunDecoySeg;

function findValidEmailSpans(
  text: string,
  emailOpts: NormalizeEmailOptions = VALID_EMAIL_OPTS,
): Array<{ start: number; end: number; email: string }> {
  const spans: Array<{ start: number; end: number; email: string }> = [];
  if (!text.includes('@')) return spans;
  PLAIN_EMAIL_RE.lastIndex = 0;
  for (const m of text.matchAll(PLAIN_EMAIL_RE)) {
    const email = normalizeCandidateEmail(m[0], emailOpts);
    if (!email || isTelemetryOrHexEmail(email)) continue;
    const start = m.index ?? 0;
    spans.push({ start, end: start + m[0].length, email });
  }
  return spans;
}

function consolidateEmailInTextSegments(
  textSegs: readonly InlineRunTextSeg[],
  span: { start: number; end: number; email: string },
): void {
  const overlapping = textSegs.filter((seg) => seg.end > span.start && seg.start < span.end);
  if (overlapping.length <= 1) return;
  for (let idx = 0; idx < overlapping.length; idx += 1) {
    const seg = overlapping[idx]!;
    const prefix = span.start > seg.start ? seg.text.slice(0, span.start - seg.start) : '';
    const suffix = span.end < seg.end ? seg.text.slice(span.end - seg.start) : '';
    if (idx === 0) {
      seg.node.nodeValue = `${prefix}${span.email}${suffix}`;
    } else {
      seg.node.nodeValue = `${prefix}${suffix}`;
    }
  }
}

const LEADING_INLINE_LABEL_RE =
  /^(?:e-?\s*mail(?:\s*address)?|mail|contact|kontakt|contacto|contatti|contato|correo|courriel|adresse)$/iu;

function collectOwnVisibleText(el: Element, hiddenClasses: ReadonlySet<string>, depth = 0): string {
  if (depth > 12) return '';
  let out = '';
  for (const child of Array.from(el.childNodes ?? [])) {
    if (child.nodeType === 3) {
      out += child.nodeValue ?? '';
    } else if (child.nodeType === 1) {
      const childEl = child as Element;
      const tag = (childEl.tagName ?? '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') continue;
      if (isCandidateHiddenDecoy(childEl, hiddenClasses)) continue;
      out += collectOwnVisibleText(childEl, hiddenClasses, depth + 1);
    }
  }
  return out;
}

/**
 * 仅在给定容器内的邮箱片段内部剔除内联隐藏干扰字（display:none / visibility:hidden / hidden）
 * 与切分邮箱的 HTML 注释节点。整块隐藏区域绝对保留。
 */
export function stripInlineHiddenDecoysInContainer(
  container: Element,
  hiddenClasses: ReadonlySet<string>,
  checkReversed = false,
): string[] {
  const restoredEmails: string[] = [];
  const seenEmails = new Set<string>();
  const flowContainers: Element[] = [container];
  let visited = 0;

  const enqueueBlocks = (root: Element) => {
    for (const child of Array.from(root.children ?? [])) {
      visited += 1;
      if (visited > MAX_DOM_NODES_PER_PASS) return;
      const tag = (child.tagName ?? '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') continue;
      if (!INLINE_FLOW_TAGS.has(tag)) {
        flowContainers.push(child);
      }
      enqueueBlocks(child);
    }
  };
  enqueueBlocks(container);

  for (const block of flowContainers) {
    // 收集该流式容器内的连续内联片段（遇块级子节点断开，不跨块合并）
    const runs: InlineRunSegment[][] = [[]];
    let visibleCursor = 0;

    const pushBreak = () => {
      if (runs[runs.length - 1]!.length > 0) {
        runs.push([]);
        visibleCursor = 0;
      }
    };

    const walkInline = (parent: Node, depth: number) => {
      if (depth > 24) return;
      for (const child of Array.from(parent.childNodes ?? [])) {
        if (child.nodeType === 3) {
          const text = child.nodeValue ?? '';
          if (!text) continue;
          const start = visibleCursor;
          visibleCursor += text.length;
          runs[runs.length - 1]!.push({ kind: 'text', node: child, start, end: visibleCursor, text });
        } else if (child.nodeType === 8) {
          runs[runs.length - 1]!.push({ kind: 'comment', node: child, pos: visibleCursor, text: '' });
        } else if (child.nodeType === 1) {
          const el = child as Element;
          const tag = (el.tagName ?? '').toUpperCase();
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') {
            continue;
          }
          if (!INLINE_FLOW_TAGS.has(tag)) {
            pushBreak();
            continue;
          }
          if (isCandidateHiddenDecoy(el, hiddenClasses)) {
            runs[runs.length - 1]!.push({
              kind: 'hidden',
              node: el,
              pos: visibleCursor,
              text: el.textContent ?? '',
            });
            continue;
          }
          const ownText = (el.textContent ?? '').trim();
          if ((tag === 'LABEL' && !ownText.includes('@')) || (el.children.length === 0 && LEADING_INLINE_LABEL_RE.test(ownText))) {
            pushBreak();
            continue;
          }
          // 若子内联容器自身已包含子标签（如嵌套分拆 span 或内含隐藏干扰字）且其自身可见文本
          // 已经构成完整邮箱，则作为独立 run 边界处理，避免前置兄弟标签（如 <span>Email</span>）无缝粘连。
          const currentRun = runs[runs.length - 1]!;
          const prevSeg = currentRun[currentRun.length - 1];
          const prevGlued =
            prevSeg?.kind === 'hidden' ||
            (prevSeg?.kind === 'text' && /[._+-]$/u.test(prevSeg.text));
          if (
            !prevGlued &&
            el.children.length > 0 &&
            (el.textContent ?? '').includes('@') &&
            findValidEmailSpans(collectOwnVisibleText(el, hiddenClasses)).length > 0
          ) {
            pushBreak();
            walkInline(el, depth + 1);
            pushBreak();
            continue;
          }
          walkInline(el, depth + 1);
        }
      }
    };

    walkInline(block, 0);

    for (const run of runs) {
      const decoys = run.filter((s): s is InlineRunDecoySeg => s.kind !== 'text');
      if (!decoys.length && run.length < 2) continue;
      const textSegs = run.filter((s): s is InlineRunTextSeg => s.kind === 'text');
      if (textSegs.length === 0) continue;

      const visibleText = textSegs.map((s) => s.text).join('');
      if (!visibleText.includes('@')) continue;

      let emailSpans = findValidEmailSpans(visibleText);
      let isReversedMatch = false;
      if (emailSpans.length === 0 && checkReversed) {
        const rev = reverseCodePoints(visibleText);
        const revSpans = findValidEmailSpans(rev);
        if (revSpans.length > 0) {
          isReversedMatch = true;
          const totalCodePoints = Array.from(visibleText).length;
          emailSpans = revSpans.map((sp) => ({
            start: totalCodePoints - sp.end,
            end: totalCodePoints - sp.start,
            email: sp.email,
          }));
        }
      }
      if (emailSpans.length === 0) continue;

      const triggeredSpans = new Set<number>();
      // Only join a complete address split inside one inline flow. Never concatenate
      // a preceding label or another complete address across sibling tags.
      if (!isReversedMatch) {
        for (const [i, span] of emailSpans.entries()) {
          const parts = textSegs.filter(seg => seg.end > span.start && seg.start < span.end);
          if (parts.length > 1 && parts.some(seg => seg.text.trim() === '@')) triggeredSpans.add(i);
        }
      }
      for (const decoy of decoys) {
        let shouldRemove = false;
        for (let si = 0; si < emailSpans.length; si += 1) {
          const sp = emailSpans[si]!;
          if (decoy.pos > sp.start && decoy.pos < sp.end) {
            // 严格位于有效邮箱内部（正中插字/注释）
            shouldRemove = true;
            triggeredSpans.add(si);
            break;
          }
          if (
            decoy.kind === 'hidden' &&
            (decoy.pos === sp.start || decoy.pos === sp.end) &&
            decoy.text.length > 0 &&
            GLUED_DECOY_RE.test(decoy.text)
          ) {
            // 紧贴邮箱首尾无空格且字符会粘连污染该邮箱
            shouldRemove = true;
            triggeredSpans.add(si);
            break;
          }
        }
        if (shouldRemove) {
          decoy.node.parentNode?.removeChild(decoy.node);
        }
      }

      if (triggeredSpans.size > 0) {
        for (const si of triggeredSpans) {
          const sp = emailSpans[si]!;
          if (!isReversedMatch) {
            consolidateEmailInTextSegments(textSegs, sp);
          }
          if (!seenEmails.has(sp.email)) {
            seenEmails.add(sp.email);
            restoredEmails.push(sp.email);
          }
        }
      }
    }
  }

  return restoredEmails;
}

function buildDataAttrEmail(el: Element, hasCssAttrRule: boolean): string | null {
  const get = (name: string) => decodeHtmlEntities(el.getAttribute(name) ?? '').trim();

  // 1. 显式成对属性：data-user / data-local / data-mail-user / data-email-user + data-domain / data-host (+ data-tld)
  const explicitUser =
    get('data-user') || get('data-local') || get('data-mail-user') || get('data-email-user');
  const explicitDomain =
    get('data-domain') || get('data-mail-domain') || get('data-email-domain') || get('data-host');
  const tld = get('data-tld') || get('data-mail-tld') || get('data-email-tld');

  if (explicitUser && explicitDomain) {
    const fullDomain = tld && !explicitDomain.endsWith(`.${tld}`) ? `${explicitDomain}.${tld}` : explicitDomain;
    const direct = normalizeCandidateEmail(`${explicitUser}@${fullDomain}`, VALID_EMAIL_OPTS);
    if (direct && !isTelemetryOrHexEmail(direct)) return direct;
  }

  // 2. data-name + data-domain + data-tld（经典 3 属性 .cryptedmail），或具备明确 CSS/邮箱上下文的 2 属性
  const dataName = get('data-name');
  if (dataName && explicitDomain && !/\s/u.test(dataName)) {
    const hasEmailContext =
      Boolean(tld) ||
      hasCssAttrRule ||
      EMAIL_CONTEXT_ATTR_HINT_RE.test(el.getAttribute('class') ?? '') ||
      EMAIL_CONTEXT_ATTR_HINT_RE.test(el.getAttribute('href') ?? '') ||
      EMAIL_CONTEXT_ATTR_HINT_RE.test(el.getAttribute('onclick') ?? '');
    if (hasEmailContext) {
      const fullDomain = tld && !explicitDomain.endsWith(`.${tld}`) ? `${explicitDomain}.${tld}` : explicitDomain;
      const direct = normalizeCandidateEmail(`${dataName}@${fullDomain}`, VALID_EMAIL_OPTS);
      if (direct && !isTelemetryOrHexEmail(direct)) return direct;
    }
  }

  // 3. 单值属性：data-email / data-mail / data-mailto（绝不碰 CleanTalk data-original-string）
  for (const attr of ['data-email', 'data-mail', 'data-mailto']) {
    const val = get(attr);
    if (!val || val.length > 256) continue;
    const replaced = val.replace(/\[at\]|\(at\)/giu, '@').replace(/\s*(?:\[dot\]|\(dot\))\s*/giu, '.');
    const candidate = decodeMailtoValue(replaced, VALID_EMAIL_OPTS);
    if (candidate && !isTelemetryOrHexEmail(candidate)) return candidate;
  }

  return null;
}

function isRtlOverrideElement(el: Element, bidiSelectors: ReadonlySet<string>): boolean {
  if ((el.tagName ?? '').toUpperCase() === 'BDO' && /^rtl$/iu.test((el.getAttribute('dir') ?? '').trim())) {
    return true;
  }
  const style = el.getAttribute('style') ?? '';
  if (style && INLINE_BIDI_OVERRIDE_RE.test(style) && INLINE_DIR_RTL_RE.test(style)) {
    return true;
  }
  for (const cls of getElementClasses(el)) {
    if (bidiSelectors.has(`.${cls}`)) return true;
  }
  const id = el.getAttribute('id');
  if (id && bidiSelectors.has(`#${id}`)) return true;
  return false;
}

function resolvePseudoText(el: Element, parts: readonly PseudoContentPart[]): string {
  let out = '';
  for (const part of parts) {
    if (part.type === 'literal') {
      out += part.value;
    } else {
      out += decodeHtmlEntities(el.getAttribute(part.name) ?? '');
    }
  }
  return out;
}

function setRestoredAnchorOrText(el: Element, email: string): void {
  const safeEmail = toSafeHrefEmail(email);
  if (!safeEmail) return;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'A') {
    el.setAttribute('href', `mailto:${safeEmail}`);
    const curText = (el.textContent ?? '').trim();
    if (!curText || curText === '#' || /^\[?email[\s\u00a0]+protected\]?$/iu.test(curText)) {
      el.textContent = safeEmail;
    }
  } else {
    el.textContent = safeEmail;
  }
}

/** 从 Document 的 `<style>` 与 `<script>` 收集只读上下文（不修改任何脚本/样式节点）。 */
export function buildDomDeobfuscationContext(document: Document): DomDeobfuscationContext {
  const styleBlocks: Array<{ text: string; eaeName?: string | null }> = [];
  for (const styleEl of Array.from(document.querySelectorAll('style')).slice(0, MAX_STYLE_BLOCKS)) {
    styleBlocks.push({
      text: styleEl.textContent ?? '',
      eaeName: styleEl.getAttribute('data-eae-name'),
    });
  }
  const cssHints = parseStaticCssEmailHints(styleBlocks);

  const rot47Set = new Set<string>();
  let typo3OffsetHint: number | null = null;
  let hasEebRot13Hint = false;
  const joomlaById = new Map<string, string>();

  let scannedScripts = 0;
  for (const scriptEl of Array.from(document.querySelectorAll('script'))) {
    if (scriptEl.hasAttribute('src')) continue;
    const type = (scriptEl.getAttribute('type') ?? '').trim().toLowerCase();
    if (type === 'application/json' || type === 'application/ld+json') continue;
    scannedScripts += 1;
    if (scannedScripts > 96) break;
    const body = scriptEl.textContent ?? '';
    if (!body || body.length > 128_000) continue;

    for (const fn of detectEaeRot47Functions(body)) rot47Set.add(fn);
    if (typo3OffsetHint === null) typo3OffsetHint = detectTypo3ScriptOffset(body);
    if (!hasEebRot13Hint && /(?:email-encoder|eeb[_-]|__eae_decode|str_rot13|\brot13\b|charCodeAt\s*\(\s*0\s*\)\s*\+\s*13)/iu.test(body)) {
      hasEebRot13Hint = true;
    }
    if (/\baddy[A-Za-z0-9_$]*/u.test(body)) {
      const cloak = extractJoomlaCloakFromScript(body);
      for (const [id, email] of cloak.byElementId) {
        if (!joomlaById.has(id)) joomlaById.set(id, email);
      }
    }
  }

  return {
    cssHints,
    rot47Fns: [...rot47Set],
    typo3OffsetHint,
    hasEebRot13Hint,
    joomlaById,
  };
}

function decodeHandlerAttrEmail(
  attrValue: string,
  ctx: DomDeobfuscationContext,
): string | null {
  const value = decodeHtmlEntities(attrValue).trim();
  if (!value || value.length > 1_024) return null;

  // 1. EAE __eae_open / __eae_decode / rot13
  const eaeM = /\b(?:__eae_open|__eae_decode|str_rot13|rot13)\s*\(\s*(?:"([^"\\]{5,512})"|'([^'\\]{5,512})')\s*\)/iu.exec(value);
  if (eaeM) {
    const email = decodeMailtoValue(decodeRot13(eaeM[1] ?? eaeM[2] ?? ''), VALID_EMAIL_OPTS);
    if (email && !isTelemetryOrHexEmail(email)) return email;
  }

  // 2. EAE Pro ROT47（线性扫描调用参数，不构造动态 RegExp）
  for (const fn of ctx.rot47Fns) {
    for (const arg of extractFnCallStringArgs(value, fn, 4)) {
      const email = decodeMailtoValue(
        decodeRot47(unescapeJsStringLiteral(arg)),
        VALID_EMAIL_OPTS,
      );
      if (email && !isTelemetryOrHexEmail(email)) return email;
    }
  }

  // 3. TYPO3 linkTo_UnCryptMailto
  const typoM = /\blinkTo_UnCryptMailto\s*\(\s*(?:"([^"\\]{6,512})"|'([^'\\]{6,512})')(?:\s*,\s*(-?\d{1,2}))?\s*\)/iu.exec(value);
  if (typoM) {
    const explicitOffset = typoM[3] ? Number.parseInt(typoM[3], 10) : null;
    const email = decodeTypo3Mailto(typoM[1] ?? typoM[2] ?? '', explicitOffset, ctx.typo3OffsetHint);
    if (email) return email;
  }

  // 4. atob(...)
  const atobM = /\b(?:window\.)?atob\s*\(\s*(?:"([A-Za-z0-9+/=\s]{8,1024})"|'([A-Za-z0-9+/=\s]{8,1024})')\s*\)/iu.exec(value);
  if (atobM) {
    const decoded = decodeBase64EmailSnippet(atobM[1] ?? atobM[2] ?? '');
    if (decoded[0]) return decoded[0];
  }

  return null;
}

/**
 * 在指定 DOM 容器（整棵 document.body 或单个 footer/address 容器）中原位还原
 * 2A DOM 模板与 4A CSS/RTL/内联蜜罐/属性/伪元素邮箱，并返回所有还原出的邮箱列表。
 */
export function restoreCssAndDomEmailsInContainer(
  container: Element,
  ctx: DomDeobfuscationContext,
): string[] {
  const restored: string[] = [];
  const seen = new Set<string>();
  const record = (email: string | null) => {
    if (!email || seen.has(email) || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    restored.push(email);
  };

  // 1. Joomla `#cloak<id>` 原位替换（清除 spambot 占位文案）
  for (const [cloakId, email] of ctx.joomlaById) {
    const target = container.querySelector(`#${cloakId.replace(/[^A-Za-z0-9_-]/gu, '')}`);
    if (!target || target.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    target.textContent = email;
    record(email);
  }

  // 2. Joomla 4/5 `<joomla-hidden-mail first="..." last="...">`
  for (const el of Array.from(container.querySelectorAll('joomla-hidden-mail'))) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    const email = decodeJoomlaHiddenMail(el.getAttribute('first') ?? '', el.getAttribute('last') ?? '');
    if (!email) continue;
    el.textContent = email;
    record(email);
  }

  // 3. WordPress `.__eae_r13`（ROT13 文本节点）
  for (const el of Array.from(container.querySelectorAll('.__eae_r13'))) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    stripInlineHiddenDecoysInContainer(el, ctx.cssHints.hiddenClasses, false);
    const decoded = decodeRot13((el.textContent ?? '').trim());
    const email = decodeMailtoValue(decoded, VALID_EMAIL_OPTS);
    if (!email) continue;
    el.textContent = email;
    el.classList?.remove('__eae_r13');
    record(email);
  }

  // 4. Drupal `.spamspan`（读取 .u 和 .d，忽略 .t 锚文本与 .h 头信息）
  for (const el of Array.from(container.querySelectorAll('.spamspan'))) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    const uNode = el.querySelector('.u');
    const dNode = el.querySelector('.d');
    if (!uNode || !dNode) continue;
    const u = decodeHtmlEntities(uNode.textContent ?? '').replace(SPAMSPAN_DOT_RE, '.').replace(/\s+/gu, '');
    const d = decodeHtmlEntities(dNode.textContent ?? '').replace(SPAMSPAN_DOT_RE, '.').replace(/\s+/gu, '');
    const email = normalizeCandidateEmail(`${u}@${d}`, VALID_EMAIL_OPTS);
    if (!email) continue;
    el.textContent = email;
    record(email);
  }

  // 5. `onclick` / `href`（EAE、ROT47、TYPO3、atob）与 `data-mailto-token` / `data-enc-email`
  for (const el of Array.from(
    container.querySelectorAll('a[href], [onclick], [data-mailto-token], [data-enc-email]'),
  )) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    let email: string | null = null;

    const token = el.getAttribute('data-mailto-token');
    if (token) {
      const vec = el.getAttribute('data-mailto-vector');
      const offset = vec ? Number.parseInt(vec, 10) : null;
      email = decodeTypo3Mailto(token, Number.isInteger(offset) ? offset : null, ctx.typo3OffsetHint);
    }
    if (!email) {
      const encEmail = el.getAttribute('data-enc-email');
      if (encEmail) email = decodeEebEncEmail(encEmail, ctx.hasEebRot13Hint);
    }
    if (!email) {
      const href = el.getAttribute('href');
      if (href && /(?:__eae_|rot13|linkTo_UnCryptMailto|atob\s*\()/iu.test(href) ||
          (href && ctx.rot47Fns.some((fn) => href.includes(fn)))) {
        email = decodeHandlerAttrEmail(href, ctx);
      }
    }
    if (!email) {
      const onclick = el.getAttribute('onclick');
      if (onclick) email = decodeHandlerAttrEmail(onclick, ctx);
    }

    if (email) {
      setRestoredAnchorOrText(el, email);
      record(email);
    }
  }

  // 6. 4A 邮箱内部隐藏干扰字剔除（不伤整块隐藏区域）
  for (const email of stripInlineHiddenDecoysInContainer(container, ctx.cssHints.hiddenClasses, false)) {
    record(email);
  }

  // 7. 4A RTL 倒序邮箱（<bdo dir="rtl">、内联 bidi-override+rtl、CSS bidi 类、.__eae_cssd）
  const bidiSelectorSet = new Set(ctx.cssHints.bidiSelectors);
  const rtlCandidates = new Set<Element>();
  for (const bdo of Array.from(container.querySelectorAll('bdo[dir]'))) rtlCandidates.add(bdo);
  for (const styled of Array.from(container.querySelectorAll('[style*="bidi"], [style*="BIDI"], [style*="Bidi"]'))) {
    rtlCandidates.add(styled);
  }
  for (const sel of ctx.cssHints.bidiSelectors) {
    try {
      for (const node of Array.from(container.querySelectorAll(sel)).slice(0, MAX_MATCHED_PER_RULE)) {
        rtlCandidates.add(node);
      }
    } catch {
      // 忽略 linkedom 不支持的选择器
    }
  }
  for (const el of rtlCandidates) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    if (!isRtlOverrideElement(el, bidiSelectorSet)) continue;
    stripInlineHiddenDecoysInContainer(el, ctx.cssHints.hiddenClasses, true);
    const rawText = (el.textContent ?? '').trim();
    if (!rawText || rawText.length > 512 || !rawText.includes('@')) continue;
    const reversed = reverseCodePoints(rawText);
    const revSpans = findValidEmailSpans(reversed);
    if (revSpans.length === 0) continue;
    // 若原文本本身已是正常有效邮箱（例如误包进 <bdo dir="rtl">），不破坏原文本
    const origSpans = findValidEmailSpans(rawText);
    if (origSpans.length > 0) continue;
    el.textContent = reversed;
    el.classList?.remove('__eae_cssd');
    for (const sp of revSpans) record(sp.email);
  }

  // 8. 4A 静态 `::before` / `::after` CSS `content:`（含 attr() 与字面量拼接）
  const pseudoMap = new Map<Element, { before: string; after: string; hasAttr: boolean }>();
  for (const rule of ctx.cssHints.pseudoRules) {
    let matched: Element[];
    try {
      matched = Array.from(container.querySelectorAll(rule.baseSelector)).slice(0, MAX_MATCHED_PER_RULE);
    } catch {
      continue;
    }
    for (const el of matched) {
      if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
      const val = resolvePseudoText(el, rule.parts);
      if (!val) continue;
      const entry = pseudoMap.get(el) ?? { before: '', after: '', hasAttr: false };
      if (rule.pseudo === 'before') entry.before = val;
      else entry.after = val;
      if (rule.hasAttr) entry.hasAttr = true;
      pseudoMap.set(el, entry);
    }
  }

  const cssAttrElements = new Set<Element>();
  for (const [el, pseudo] of pseudoMap) {
    if (pseudo.hasAttr) cssAttrElements.add(el);
    const selfText = (el.textContent ?? '').trim();
    if (selfText.length > 256) continue;
    const combined = `${pseudo.before}${selfText}${pseudo.after}`.trim();
    let spans = findValidEmailSpans(combined);
    if (spans.length === 0 && isRtlOverrideElement(el, bidiSelectorSet)) {
      spans = findValidEmailSpans(reverseCodePoints(combined));
    }
    if (spans.length > 0) {
      setRestoredAnchorOrText(el, spans[0]!.email);
      for (const sp of spans) record(sp.email);
      continue;
    }
    // 场景：`<span>support<span class="at-sym"></span>acme-pumps.de</span>`（伪元素只提供 `@` 或局部片段）
    const inserted = `${pseudo.before}${pseudo.after}`;
    if ((inserted.includes('@') || inserted.includes('.')) && el.parentElement && !selfText) {
      const parent = el.parentElement;
      const beforeParentText = parent.textContent ?? '';
      if (beforeParentText.length <= 1024) {
        const origSet = new Set(findValidEmailSpans(beforeParentText).map((s) => s.email));
        el.textContent = inserted;
        const afterSpans = findValidEmailSpans(parent.textContent ?? '');
        const newlyAdded = afterSpans.filter((s) => !origSet.has(s.email));
        if (newlyAdded.length > 0) {
          for (const sp of newlyAdded) record(sp.email);
          // 合并拆散文本，避免 stripHtml 在 <span> 边界插空格
          for (const sp of newlyAdded) {
            const pText = parent.textContent ?? '';
            if (pText.includes(sp.email) && parent.children.length <= 4 && !parent.querySelector('a,div,p,ul,li')) {
              parent.textContent = pText;
              break;
            }
          }
        } else {
          el.textContent = '';
        }
      }
    }
  }

  // 9. 4A `data-user` / `data-domain` / `data-tld` / `data-email` 等属性拼接
  for (const el of Array.from(
    container.querySelectorAll(
      '[data-user], [data-local], [data-mail-user], [data-email-user], [data-name][data-domain], [data-email], [data-mail], [data-mailto]',
    ),
  )) {
    if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
    const email = buildDataAttrEmail(el, cssAttrElements.has(el));
    if (!email) continue;
    const curText = (el.textContent ?? '').trim();
    if (!curText || (el.tagName ?? '').toUpperCase() === 'A') {
      setRestoredAnchorOrText(el, email);
    }
    record(email);
  }

  return restored;
}

function readTextSkippingHiddenDecoys(
  root: Element,
  hiddenClasses: ReadonlySet<string>,
  maxChars = 512,
): string {
  const parts: string[] = [];
  let len = 0;
  const walk = (parent: Node, depth: number) => {
    if (depth > 20 || len > maxChars) return;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (len > maxChars) return;
      if (child.nodeType === 3) {
        const v = child.nodeValue ?? '';
        if (v) {
          parts.push(v);
          len += v.length;
        }
      } else if (child.nodeType === 1) {
        const el = child as Element;
        const tag = (el.tagName ?? '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') continue;
        if (isCandidateHiddenDecoy(el, hiddenClasses)) continue;
        walk(el, depth + 1);
      }
    }
  };
  walk(root, 0);
  return parts.join('');
}

function extractInlineHiddenDecoyEmailsReadOnly(
  block: Element,
  hiddenClasses: ReadonlySet<string>,
  emailOpts: NormalizeEmailOptions,
  allowedElement?: (el: Element) => boolean,
): string[] {
  const runs: InlineRunSegment[][] = [[]];
  let visibleCursor = 0;
  let visited = 0;

  const pushBreak = () => {
    if (runs[runs.length - 1]!.length > 0) {
      runs.push([]);
      visibleCursor = 0;
    }
  };

  const walkInline = (parent: Node, depth: number) => {
    if (depth > 20 || visited > 256) return;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      visited += 1;
      if (visited > 256) return;
      if (child.nodeType === 3) {
        const text = child.nodeValue ?? '';
        if (!text) continue;
        const start = visibleCursor;
        visibleCursor += text.length;
        runs[runs.length - 1]!.push({ kind: 'text', node: child, start, end: visibleCursor, text });
      } else if (child.nodeType === 8) {
        runs[runs.length - 1]!.push({ kind: 'comment', node: child, pos: visibleCursor, text: '' });
      } else if (child.nodeType === 1) {
        const el = child as Element;
        if (allowedElement && !allowedElement(el)) {
          pushBreak();
          continue;
        }
        const tag = (el.tagName ?? '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') continue;
        if (!INLINE_FLOW_TAGS.has(tag)) {
          pushBreak();
          continue;
        }
        if (isCandidateHiddenDecoy(el, hiddenClasses)) {
          runs[runs.length - 1]!.push({
            kind: 'hidden',
            node: el,
            pos: visibleCursor,
            text: el.textContent ?? '',
          });
          continue;
        }
        walkInline(el, depth + 1);
      }
    }
  };

  walkInline(block, 0);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    const decoys = run.filter((s): s is InlineRunDecoySeg => s.kind !== 'text');
    if (decoys.length === 0) continue;
    const textSegs = run.filter((s): s is InlineRunTextSeg => s.kind === 'text');
    if (textSegs.length === 0) continue;

    const visibleText = textSegs.map((s) => s.text).join('');
    if (!visibleText.includes('@') || visibleText.length > 2_048) continue;

    const emailSpans = findValidEmailSpans(visibleText, emailOpts);
    if (emailSpans.length === 0) continue;

    for (const decoy of decoys) {
      for (const sp of emailSpans) {
        const inside = decoy.pos > sp.start && decoy.pos < sp.end;
        const glued =
          decoy.kind === 'hidden' &&
          (decoy.pos === sp.start || decoy.pos === sp.end) &&
          decoy.text.length > 0 &&
          GLUED_DECOY_RE.test(decoy.text);
        if ((inside || glued) && !seen.has(sp.email)) {
          seen.add(sp.email);
          out.push(sp.email);
        }
      }
    }
  }
  return out;
}

export interface ExtractElementsObfuscatedOptions {
  readonly cap?: number;
  readonly emailOpts?: NormalizeEmailOptions;
  readonly allowedElement?: (el: Element) => boolean;
  readonly checkBudget?: () => void;
}

/**
 * 只读版本：在给定的元素列表上提取所有本地可确定性还原的混淆邮箱，绝不修改 DOM
 * （供名录卡片抽取复用，不改变 pageDigest 与识别结果，也不泄露未混淆的普通明文邮箱）。
 * 覆盖：Joomla cloak / `<joomla-hidden-mail>`、WP `.__eae_r13` / `__eae_open` / ROT47 /
 * `data-enc-email`、TYPO3 `data-mailto-token` / `linkTo_UnCryptMailto`、Drupal `.spamspan`、
 * `atob`、RTL（`<bdo dir="rtl">` / `bidi-override` / `.__eae_cssd`）、邮箱内部隐藏干扰字/注释、
 * `data-*` 属性拼接与静态 CSS `::before`/`::after` `content:`。
 */
export function extractObfuscatedEmailsFromElementsReadOnly(
  elements: readonly Element[],
  ctx: DomDeobfuscationContext,
  options: ExtractElementsObfuscatedOptions = {},
): string[] {
  const cap = options.cap ?? 60;
  const emailOpts = options.emailOpts ?? VALID_EMAIL_OPTS;
  const allowedElement = options.allowedElement;
  const checkBudget = options.checkBudget;

  const out: string[] = [];
  const seen = new Set<string>();
  const record = (email: string | null | undefined) => {
    if (!email || seen.has(email) || out.length >= cap || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    out.push(email);
  };

  const bidiSelectorSet = new Set(ctx.cssHints.bidiSelectors);
  const pseudoRules = ctx.cssHints.pseudoRules;
  const hasPseudoRules = pseudoRules.length > 0;
  const hasJoomlaById = ctx.joomlaById.size > 0;
  const hasRot47Fns = ctx.rot47Fns.length > 0;

  for (let idx = 0; idx < elements.length && out.length < cap; idx += 1) {
    if (checkBudget && (idx & 31) === 0) checkBudget();
    const el = elements[idx]!;
    const tag = (el.tagName ?? '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') continue;

    // 1. Joomla `#cloak<id>`
    if (hasJoomlaById) {
      const id = el.getAttribute('id');
      if (id && ctx.joomlaById.has(id)) {
        record(ctx.joomlaById.get(id));
      }
    }

    // 2. Joomla 4/5 `<joomla-hidden-mail first="..." last="...">`
    if (tag === 'JOOMLA-HIDDEN-MAIL') {
      record(decodeJoomlaHiddenMail(el.getAttribute('first') ?? '', el.getAttribute('last') ?? ''));
      continue;
    }

    const cls = el.getAttribute('class') ?? '';

    // 3. WordPress `.__eae_r13`
    if (cls && cls.includes('__eae_r13')) {
      const rawText = readTextSkippingHiddenDecoys(el, ctx.cssHints.hiddenClasses, 512).trim();
      if (rawText) {
        record(decodeMailtoValue(decodeRot13(rawText), emailOpts));
      }
    }

    // 4. Drupal `.spamspan`
    if (cls && cls.includes('spamspan')) {
      const uNode = el.querySelector('.u');
      const dNode = el.querySelector('.d');
      if (
        uNode &&
        dNode &&
        (!allowedElement || (allowedElement(uNode) && allowedElement(dNode)))
      ) {
        const u = decodeHtmlEntities(uNode.textContent ?? '').replace(SPAMSPAN_DOT_RE, '.').replace(/\s+/gu, '');
        const d = decodeHtmlEntities(dNode.textContent ?? '').replace(SPAMSPAN_DOT_RE, '.').replace(/\s+/gu, '');
        record(normalizeCandidateEmail(`${u}@${d}`, emailOpts));
      }
    }

    // 5. TYPO3 `data-mailto-token` / EEB `data-enc-email` / `href` & `onclick` handlers
    const token = el.getAttribute('data-mailto-token');
    if (token) {
      const vec = el.getAttribute('data-mailto-vector');
      const offset = vec ? Number.parseInt(vec, 10) : null;
      record(decodeTypo3Mailto(token, Number.isInteger(offset) ? offset : null, ctx.typo3OffsetHint));
    }
    const encEmail = el.getAttribute('data-enc-email');
    if (encEmail) {
      record(decodeEebEncEmail(encEmail, ctx.hasEebRot13Hint));
    }
    const href = el.getAttribute('href');
    if (
      href &&
      (/(?:__eae_|rot13|linkTo_UnCryptMailto|atob\s*\()/iu.test(href) ||
        (hasRot47Fns && ctx.rot47Fns.some((fn) => href.includes(fn))))
    ) {
      record(decodeHandlerAttrEmail(href, ctx));
    }
    const onclick = el.getAttribute('onclick');
    if (onclick) {
      record(decodeHandlerAttrEmail(onclick, ctx));
    }

    // 6. 4A RTL 倒序邮箱（`<bdo dir="rtl">`、内联 `bidi-override+rtl`、CSS bidi 类、`.__eae_cssd`）
    if (isRtlOverrideElement(el, bidiSelectorSet)) {
      const rawText = readTextSkippingHiddenDecoys(el, ctx.cssHints.hiddenClasses, 512).trim();
      if (rawText && rawText.length <= 512 && rawText.includes('@')) {
        const origSpans = findValidEmailSpans(rawText, emailOpts);
        if (origSpans.length === 0) {
          const reversed = reverseCodePoints(rawText);
          for (const sp of findValidEmailSpans(reversed, emailOpts)) {
            record(sp.email);
          }
        }
      }
    }

    // 7. 4A 邮箱内部隐藏干扰字/注释（只读、仅在干扰字位于或紧贴有效邮箱时触发，不泄普通明文邮箱）
    if (!INLINE_FLOW_TAGS.has(tag)) {
      let hasCandidateChild = false;
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 8) {
          hasCandidateChild = true;
          break;
        }
        if (child.nodeType === 1) {
          const cEl = child as Element;
          const cTag = (cEl.tagName ?? '').toUpperCase();
          if (INLINE_FLOW_TAGS.has(cTag) && (isHiddenStyleOrClass(cEl, ctx.cssHints.hiddenClasses) || cEl.firstElementChild)) {
            hasCandidateChild = true;
            break;
          }
        }
      }
      if (hasCandidateChild) {
        for (const email of extractInlineHiddenDecoyEmailsReadOnly(
          el,
          ctx.cssHints.hiddenClasses,
          emailOpts,
          allowedElement,
        )) {
          record(email);
        }
      }
    }

    // 8. 4A 静态 `::before` / `::after` CSS `content:`（仅在页内存在相关规则时匹配）
    let hasCssAttrRule = false;
    if (hasPseudoRules) {
      let before = '';
      let after = '';
      for (const rule of pseudoRules) {
        let matched: boolean;
        try {
          matched = el.matches(rule.baseSelector);
        } catch {
          matched = false;
        }
        if (!matched) continue;
        const val = resolvePseudoText(el, rule.parts);
        if (!val) continue;
        if (rule.pseudo === 'before') before = val;
        else after = val;
        if (rule.hasAttr) hasCssAttrRule = true;
      }
      if (before || after) {
        const selfText = (el.textContent ?? '').trim();
        if (selfText.length <= 256) {
          const origSet = new Set(findValidEmailSpans(selfText, emailOpts).map((s) => s.email));
          const combined = `${before}${selfText}${after}`.trim();
          let spans = findValidEmailSpans(combined, emailOpts);
          if (spans.length === 0 && isRtlOverrideElement(el, bidiSelectorSet)) {
            spans = findValidEmailSpans(reverseCodePoints(combined), emailOpts);
          }
          for (const sp of spans) {
            if (!origSet.has(sp.email)) record(sp.email);
          }
          // 伪元素仅注入 `@` 或局部片段时，在父级文本拼接检查新出现的邮箱（只读，不改 DOM）
          const inserted = `${before}${after}`;
          if ((inserted.includes('@') || inserted.includes('.')) && el.parentElement && !selfText) {
            const parent = el.parentElement;
            if (!allowedElement || allowedElement(parent)) {
              const partsBefore: string[] = [];
              const partsAfter: string[] = [];
              let pLen = 0;
              for (let c = parent.firstChild; c && pLen <= 1024; c = c.nextSibling) {
                if (c === el) {
                  partsAfter.push(inserted);
                  pLen += inserted.length;
                } else {
                  const t = c.textContent ?? '';
                  partsBefore.push(t);
                  partsAfter.push(t);
                  pLen += t.length;
                }
              }
              if (pLen <= 1024) {
                const parentOrig = new Set(findValidEmailSpans(partsBefore.join(''), emailOpts).map((s) => s.email));
                for (const sp of findValidEmailSpans(partsAfter.join(''), emailOpts)) {
                  if (!parentOrig.has(sp.email)) record(sp.email);
                }
              }
            }
          }
        }
      }
    }

    // 9. 4A `data-user` / `data-domain` / `data-email` 等属性拼接
    if (
      el.hasAttribute('data-user') ||
      el.hasAttribute('data-local') ||
      el.hasAttribute('data-mail-user') ||
      el.hasAttribute('data-email-user') ||
      (el.hasAttribute('data-name') && el.hasAttribute('data-domain')) ||
      el.hasAttribute('data-email') ||
      el.hasAttribute('data-mail') ||
      el.hasAttribute('data-mailto')
    ) {
      record(buildDataAttrEmail(el, hasCssAttrRule));
    }
  }

  return out;
}

const CSS_DOM_FAST_HINT_RE =
  /(?:bidi-override|<bdo\b|__eae_r13|__eae_cssd|\bspamspan\b|data-user\s*=|data-domain\s*=|data-local\s*=|data-mail-user\s*=|data-email-user\s*=|data-email\s*=|data-mail\s*=|data-mailto\s*=|::?(?:before|after)[^}]{0,400}content\s*:|display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|\bd-none\b|<!--)/iu;

const INLINE_HIDDEN_NEAR_AT_HINT_RE =
  /(?:(?:display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|\bd-none\b|<!--)[^<]{0,80}(?:<\/[a-z]{1,12}>)?(?:<[a-z]{1,12}\b[^<>]{0,80}>)?[^<]{0,40}@|@[^<]{0,64}(?:<\/[a-z]{1,12}>)?<(?:span|i|b|em|strong|small|font|s|u|sup|sub|abbr|bdi|del|ins|mark|label)\b[^<>]{0,160}(?:display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|\bd-none\b)|@[^<]{0,64}<!--)/iu;

const STYLE_TAG_FAST_RE = /<style\b([^<>]{0,512})>([\s\S]{1,524288}?)<\/style[^>]*>/giu;
const EAE_NAME_ATTR_RE = /\bdata-eae-name\s*=\s*(?:"([^"]{1,64})"|'([^']{1,64})')/iu;

function hasHiddenClassNearAt(html: string, hiddenClasses: ReadonlySet<string>): boolean {
  if (hiddenClasses.size === 0) return false;
  let searchFrom = 0;
  let checked = 0;
  while (checked < 64) {
    const atIdx = html.indexOf('@', searchFrom);
    if (atIdx < 0) break;
    checked += 1;
    searchFrom = atIdx + 1;
    const windowStr = html.slice(Math.max(0, atIdx - 160), Math.min(html.length, atIdx + 160));
    if (!windowStr.includes('class')) continue;
    for (const cls of hiddenClasses) {
      if (windowStr.includes(cls)) return true;
    }
  }
  return false;
}

/**
 * 从原始 HTML 中提取 4A CSS 视觉混淆、内联隐藏干扰字清除后、属性拼接、伪元素、
 * `.__eae_r13` 与 `.spamspan` 邮箱（带轻量前置门控，常规无混淆大页面不触发额外 DOM 解析）。
 */
export function extractCssAndDomObfuscatedEmails(html: string, cap = 60): string[] {
  if (!html) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_CHARS);
  if (!CSS_DOM_FAST_HINT_RE.test(bounded)) return [];

  const hasExplicitObfHint =
    /(?:bidi-override|<bdo\b|__eae_r13|__eae_cssd|\bspamspan\b|data-user\s*=|data-domain\s*=|data-local\s*=|data-mail-user\s*=|data-email-user\s*=|data-email\s*=|data-mail\s*=|data-mailto\s*=)/iu.test(
      bounded,
    );
  const hasStylePseudoEmailHint =
    /<style\b/iu.test(bounded) &&
    /::?(?:before|after)[^{]{0,200}\{[^}]{0,400}content\s*:\s*[^;]{0,200}(?:attr\(|@|\\0*40)/iu.test(bounded);

  let needsDom = hasExplicitObfHint || hasStylePseudoEmailHint;
  if (!needsDom && bounded.includes('@')) {
    if (INLINE_HIDDEN_NEAR_AT_HINT_RE.test(bounded)) {
      needsDom = true;
    } else if (/<style\b/iu.test(bounded) && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(bounded)) {
      const styleBlocks: Array<{ text: string; eaeName?: string | null }> = [];
      STYLE_TAG_FAST_RE.lastIndex = 0;
      for (const sm of bounded.matchAll(STYLE_TAG_FAST_RE)) {
        const eaeM = EAE_NAME_ATTR_RE.exec(sm[1] ?? '');
        styleBlocks.push({ text: sm[2] ?? '', eaeName: eaeM?.[1] ?? eaeM?.[2] ?? null });
        if (styleBlocks.length >= MAX_STYLE_BLOCKS) break;
      }
      const hints = parseStaticCssEmailHints(styleBlocks);
      if (hasHiddenClassNearAt(bounded, hints.hiddenClasses)) {
        needsDom = true;
      }
    }
  }

  if (!needsDom) return [];

  const { document } = parseHTML(bounded);
  const doc = document as unknown as Document;
  const root = doc.body ?? doc.documentElement;
  if (!root) return [];

  const ctx = buildDomDeobfuscationContext(doc);
  return restoreCssAndDomEmailsInContainer(root, ctx).slice(0, cap);
}
