/**
 * 2A 固定模板型客户端 JS 邮箱混淆的纯静态本地还原（不执行 JS、无 eval、线性词法解析防 ReDoS）：
 * - WordPress Email Address Encoder / Email Encoder Bundle：ROT13（.__eae_r13 / __eae_open /
 *   __eae_decode / data-enc-email）与 EAE Pro 动态函数名 ROT47；
 * - TYPO3 `linkTo_UnCryptMailto` / `decryptCharcode` / `data-mailto-token` + `data-mailto-vector`；
 * - Joomla `cloak`（`addy...` 字符串拼接脚本）与 Joomla 4/5 `<joomla-hidden-mail first="..." last="...">`；
 * - `atob` / Base64 形式的 `mailto:` 与邮箱；
 * - 常见简单 JS 拼接（`document.write` / `.innerHTML` / `location.href`、局部串变量拼接、
 *   `String.fromCharCode`、`unescape` / `decodeURIComponent`、`['u','d'].join('@')`、
 *   `'...'.split('').reverse().join('')`）。
 */

import { decodeHtmlEntities } from '../adapters/html-visible-text';
import {
  decodeMailtoValue,
  extractHtmlMailtoEmails,
  isTelemetryOrHexEmail,
  MAX_HTML_SCAN_CHARS,
  normalizeCandidateEmail,
  PLAIN_EMAIL_RE,
  reverseCodePoints,
  safeDecodeURIComponent,
} from './email-deobfuscation-primitives';

const MAX_SCRIPT_BLOCKS = 96;
const MAX_SCRIPT_CHARS = 128_000;
const MAX_SIMPLE_CONCAT_SCRIPT_CHARS = 16_384;
const MAX_EXPR_CHARS = 4_096;
const MAX_EXPR_TOKENS = 128;

const SCRIPT_BLOCK_RE = /<script\b([^<>]{0,1024})>([\s\S]{1,131072}?)<\/script[^>]*>/giu;
const EAE_ROT47_MOD_RE = /\+\s*47\s*\)\s*%\s*94/gu;
const EAE_ROT47_FN_CANDIDATE_RE =
  /(?:(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]{1,64})\s*=\s*function\s*\(|function\s+([A-Za-z_$][A-Za-z0-9_$]{1,64})\s*\()/gu;
const TYPO3_SCRIPT_OFFSET_RE = /decryptString\s*\(\s*[A-Za-z_$][A-Za-z0-9_$]{0,32}\s*,\s*(-?\d{1,2})\s*\)/gu;
const TYPO3_EXPLICIT_CALL_RE =
  /\bdecryptString\s*\(\s*(?:"([^"\\]{6,512})"|'([^'\\]{6,512})')\s*,\s*(-?\d{1,2})\s*\)/gu;
const TYPO3_LINK_RE =
  /\blinkTo_UnCryptMailto\s*\(\s*(?:"([^"\\]{6,512})"|'([^'\\]{6,512})'|&quot;([^&]{6,512})&quot;|&#0*39;([^&]{6,512})&#0*39;|&#x0*27;([^&]{6,512})&#x0*27;)(?:\s*,\s*(-?\d{1,2}))?\s*\)/giu;
const TYPO3_TOKEN_TAG_RE = /<[a-z][a-z0-9-]{0,24}\b[^<>]{0,1024}\bdata-mailto-token\s*=\s*(?:"([^"]{6,512})"|'([^']{6,512})')[^<>]{0,1024}>/giu;
const TYPO3_VECTOR_ATTR_RE = /\bdata-mailto-vector\s*=\s*(?:"(-?\d{1,2})"|'(-?\d{1,2})'|(-?\d{1,2})(?=[\s/>]))/iu;

const EAE_CALL_RE =
  /\b(?:__eae_open|__eae_decode|str_rot13|rot13)\s*\(\s*(?:"([^"\\]{5,512})"|'([^'\\]{5,512})'|&quot;([^&]{5,512})&quot;|&#0*39;([^&]{5,512})&#0*39;|&#x0*27;([^&]{5,512})&#x0*27;)\s*\)/giu;

const EEB_ATTR_RE = /\bdata-enc-email\s*=\s*(?:"([^"]{4,256})"|'([^']{4,256})')/giu;
const EEB_ROT13_HINT_RE =
  /(?:email-encoder|eeb[_-]|__eae_decode|str_rot13|\brot13\b|charCodeAt\s*\(\s*0\s*\)\s*\+\s*13)/iu;

const JOOMLA_HIDDEN_MAIL_RE = /<joomla-hidden-mail\b([^<>]{1,2048})>/giu;
const ATTR_FIRST_RE = /\bfirst\s*=\s*(?:"([^"]{1,512})"|'([^']{1,512})')/iu;
const ATTR_LAST_RE = /\blast\s*=\s*(?:"([^"]{1,512})"|'([^']{1,512})')/iu;

const ATOB_CALL_RE =
  /\b(?:window\.)?atob\s*\(\s*(?:"([A-Za-z0-9+/=\s]{8,1024})"|'([A-Za-z0-9+/=\s]{8,1024})'|&quot;([A-Za-z0-9+/=\s]{8,1024})&quot;|&#0*39;([A-Za-z0-9+/=\s]{8,1024})&#0*39;)\s*\)/giu;

const FROM_CHAR_CODE_RE = /String\.fromCharCode\s*\(\s*([0-9,\s]{11,1536})\s*\)/gu;
const UNESCAPE_CALL_RE =
  /\b(?:unescape|decodeURIComponent)\s*\(\s*(?:"([^"\\]{8,512})"|'([^'\\]{8,512})')\s*\)/giu;
const ARRAY_JOIN_AT_RE =
  /\[\s*(?:"([^"\\]{1,128})"|'([^'\\]{1,128})')\s*,\s*(?:"([^"\\]{3,253})"|'([^'\\]{3,253})')\s*\]\s*\.join\s*\(\s*(?:"@"|'@')\s*\)/gu;
const SPLIT_REVERSE_JOIN_RE =
  /(?:"([^"\\]{6,256})"|'([^'\\]{6,256})')\s*\.split\s*\(\s*(?:""|'')\s*\)\s*\.reverse\s*\(\s*\)\s*\.join\s*\(\s*(?:""|'')\s*\)/gu;

const JOOMLA_CLOAK_ID_RE = /getElementById\s*\(\s*(?:"(cloak[A-Za-z0-9_-]{1,80})"|'(cloak[A-Za-z0-9_-]{1,80})')\s*\)/gu;

const VALID_EMAIL_OPTS = { requireIcannTld: true, rejectWwwHost: true } as const;

export function decodeRot13(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += String.fromCharCode(((code - 65 + 13) % 26) + 65);
    } else if (code >= 97 && code <= 122) {
      out += String.fromCharCode(((code - 97 + 13) % 26) + 97);
    } else {
      out += input[i]!;
    }
  }
  return out;
}

export function decodeRot47(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    out += code >= 33 && code <= 126 ? String.fromCharCode(((code - 33 + 47) % 94) + 33) : input[i]!;
  }
  return out;
}

export function unescapeJsStringLiteral(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1]!;
    if (next === 'x' && i + 3 < raw.length && /^[0-9a-f]{2}$/iu.test(raw.slice(i + 2, i + 4))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 3;
    } else if (
      next === 'u' &&
      i + 5 < raw.length &&
      /^[0-9a-f]{4}$/iu.test(raw.slice(i + 2, i + 6))
    ) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else if (next === 'n') {
      out += '\n';
      i += 1;
    } else if (next === 'r') {
      out += '\r';
      i += 1;
    } else if (next === 't') {
      out += '\t';
      i += 1;
    } else {
      out += next;
      i += 1;
    }
  }
  return out;
}

/** TYPO3 `decryptCharcode` + `decryptString` 确定性凯撒移位还原。 */
export function decodeTypo3String(encoded: string, offset: number): string {
  if (!Number.isInteger(offset) || offset === 0 || Math.abs(offset) > 25) return encoded;
  const shiftRange = (code: number, start: number, end: number): string => {
    const span = end - start + 1;
    const shifted = (((code - start + offset) % span) + span) % span;
    return String.fromCharCode(start + shifted);
  };
  let out = '';
  for (let i = 0; i < encoded.length; i += 1) {
    const code = encoded.charCodeAt(i);
    if (code >= 0x2b && code <= 0x3a) out += shiftRange(code, 0x2b, 0x3a);
    else if (code >= 0x40 && code <= 0x5a) out += shiftRange(code, 0x40, 0x5a);
    else if (code >= 0x61 && code <= 0x7a) out += shiftRange(code, 0x61, 0x7a);
    else out += encoded[i]!;
  }
  return out;
}

/** 解码 TYPO3 `linkTo_UnCryptMailto` / `data-mailto-token` 密文（要求还原结果以 `mailto:` 开头）。 */
export function decodeTypo3Mailto(
  encoded: string,
  explicitOffset?: number | null,
  scriptOffsetHint?: number | null,
): string | null {
  const clean = decodeHtmlEntities(encoded).trim();
  if (clean.length < 10 || clean.length > 512) return null;

  const offsets: number[] = [];
  const addOffset = (n: number | null | undefined) => {
    if (typeof n !== 'number' || !Number.isInteger(n) || n === 0 || Math.abs(n) > 25) return;
    if (!offsets.includes(n)) offsets.push(n);
  };
  addOffset(explicitOffset);
  if (typeof explicitOffset === 'number') addOffset(-explicitOffset);
  addOffset(scriptOffsetHint);
  if (typeof scriptOffsetHint === 'number') addOffset(-scriptOffsetHint);
  for (const fallback of [-1, -2, -3, 1, 2, 3, -4, 4, -5, 5, -6, 6, -7, 7, -8, 8, -9, 9, -10, 10]) {
    addOffset(fallback);
  }

  for (const offset of offsets) {
    const dec = decodeTypo3String(clean, offset);
    if (!/^mailto:/iu.test(dec)) continue;
    const email = decodeMailtoValue(dec, VALID_EMAIL_OPTS);
    if (email && !isTelemetryOrHexEmail(email)) return email;
  }
  return null;
}

function hasDisallowedControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      code === 0xfffd
    ) {
      return true;
    }
  }
  return false;
}

/** 解码 Base64 形式的 `mailto:`、纯邮箱或小型 `<a href="mailto:...">` 片段。 */
export function decodeBase64EmailSnippet(rawB64: string): string[] {
  const compact = rawB64.replace(/\s+/gu, '');
  if (compact.length < 8 || compact.length > 1024 || !/^[A-Za-z0-9+/]+=*$/u.test(compact)) {
    return [];
  }
  let decoded: string;
  try {
    decoded = Buffer.from(compact, 'base64').toString('utf8');
  } catch {
    return [];
  }
  if (!decoded || hasDisallowedControlChars(decoded)) return [];
  const trimmed = decoded.trim();
  if (/^(?:https?|ftp|wss?):\/\//iu.test(trimmed)) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string | null) => {
    if (!email || seen.has(email) || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    out.push(email);
  };

  if (/^mailto:/iu.test(trimmed)) {
    push(decodeMailtoValue(trimmed, VALID_EMAIL_OPTS));
    return out;
  }
  const direct = normalizeCandidateEmail(trimmed, VALID_EMAIL_OPTS);
  if (direct) {
    push(direct);
    return out;
  }
  if (/<a\b/iu.test(trimmed) && /mailto:/iu.test(trimmed)) {
    for (const email of extractHtmlMailtoEmails(trimmed, 10)) {
      push(normalizeCandidateEmail(email, VALID_EMAIL_OPTS));
    }
    return out;
  }
  if (/mailto:/iu.test(trimmed)) {
    for (const m of trimmed.matchAll(/mailto:([^"'>\s<]{4,256})/giu)) {
      push(decodeMailtoValue(m[1] ?? '', VALID_EMAIL_OPTS));
    }
  }
  return out;
}

/** 解码 WordPress Email Encoder Bundle 的 `data-enc-email` 属性（防 `.fr`↔`.se` 误翻转）。 */
export function decodeEebEncEmail(raw: string, hasRot13Hint: boolean): string | null {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded || decoded.length > 256) return null;

  if (/\[at\]/iu.test(decoded)) {
    const directCandidate = decoded
      .replace(/\[at\]/giu, '@')
      .replace(/\s*\[dot\]\s*/giu, '.');
    const directEmail = normalizeCandidateEmail(directCandidate, VALID_EMAIL_OPTS);
    const rot13Email = normalizeCandidateEmail(decodeRot13(directCandidate), VALID_EMAIL_OPTS);
    if (hasRot13Hint) return rot13Email ?? directEmail;
    return directEmail ?? rot13Email;
  }

  if (decoded.includes('@')) {
    const directEmail = normalizeCandidateEmail(decoded, VALID_EMAIL_OPTS);
    if (directEmail) return directEmail;
    if (hasRot13Hint) return normalizeCandidateEmail(decodeRot13(decoded), VALID_EMAIL_OPTS);
    return null;
  }

  const fromB64 = decodeBase64EmailSnippet(decoded);
  return fromB64[0] ?? null;
}

/** 检测 EAE Pro 在 `<script>` 中生成的随机名 ROT47 解码函数（从 `+ 47) % 94` 向前就近定位外层函数名）。 */
export function detectEaeRot47Functions(html: string): string[] {
  if (!html.includes('47') || !html.includes('94')) return [];
  const fns: string[] = [];
  EAE_ROT47_MOD_RE.lastIndex = 0;
  for (const modMatch of html.matchAll(EAE_ROT47_MOD_RE)) {
    const end = modMatch.index ?? 0;
    const windowStr = html.slice(Math.max(0, end - 450), end);
    let lastFn: string | null = null;
    EAE_ROT47_FN_CANDIDATE_RE.lastIndex = 0;
    for (const fnMatch of windowStr.matchAll(EAE_ROT47_FN_CANDIDATE_RE)) {
      const name = fnMatch[1] ?? fnMatch[2];
      if (!name || name.startsWith('__eae_')) continue;
      lastFn = name;
    }
    if (lastFn && !fns.includes(lastFn)) {
      fns.push(lastFn);
      if (fns.length >= 8) return fns;
    }
  }
  return fns;
}

/** 从 `<script>` 中检测 TYPO3 `decryptString(s, offset)` 偏移提示。 */
export function detectTypo3ScriptOffset(html: string): number | null {
  if (!html.includes('decryptString')) return null;
  TYPO3_SCRIPT_OFFSET_RE.lastIndex = 0;
  const m = TYPO3_SCRIPT_OFFSET_RE.exec(html);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isInteger(n) && n !== 0 && Math.abs(n) <= 25 ? n : null;
}

function decodeFromCharCodeArgs(argsStr: string): string | null {
  const parts = argsStr.split(',');
  if (parts.length < 1 || parts.length > 256) return null;
  let out = '';
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^\d{1,3}$/u.test(trimmed)) return null;
    const code = Number.parseInt(trimmed, 10);
    if (code < 0x20 || code > 0x7e) return null;
    out += String.fromCharCode(code);
  }
  return out;
}

/**
 * 线性时间静态 JS 字符串拼接求值器（仅支持字面量、已绑定局部变量、`+`、
 * `String.fromCharCode`、`unescape`/`decodeURIComponent`、`atob`、`.split('').reverse().join('')`）。
 * 任何未知语法立即返回 null，绝不执行 JS，无回溯风险。
 */
function evalStaticJsStringExpr(expr: string, vars: ReadonlyMap<string, string>): string | null {
  if (!expr || expr.length > MAX_EXPR_CHARS) return null;
  let i = 0;
  const len = expr.length;
  let result = '';
  let tokenCount = 0;
  let expectOperand = true;

  const skipWs = () => {
    while (i < len && /\s/u.test(expr[i]!)) i += 1;
  };

  const readQuoted = (): string | null => {
    const quote = expr[i]!;
    if (quote !== "'" && quote !== '"') return null;
    i += 1;
    const start = i;
    while (i < len) {
      const ch = expr[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        const raw = expr.slice(start, i);
        i += 1;
        return unescapeJsStringLiteral(raw);
      }
      i += 1;
    }
    return null;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    if (!expectOperand) {
      if (expr[i] === '+') {
        i += 1;
        expectOperand = true;
        continue;
      }
      return null;
    }
    tokenCount += 1;
    if (tokenCount > MAX_EXPR_TOKENS) return null;

    const ch = expr[i]!;
    if (ch === "'" || ch === '"') {
      const lit = readQuoted();
      if (lit === null) return null;
      // 支持紧跟其后的 `.split('').reverse().join('')`
      skipWs();
      const tail = expr.slice(i);
      const revMatch =
        /^\.split\s*\(\s*(?:""|'')\s*\)\s*\.reverse\s*\(\s*\)\s*\.join\s*\(\s*(?:""|'')\s*\)/u.exec(
          tail,
        );
      if (revMatch) {
        i += revMatch[0].length;
        result += reverseCodePoints(lit);
      } else {
        result += lit;
      }
      expectOperand = false;
      continue;
    }

    if (ch === '[') {
      const rest = expr.slice(i);
      const joinMatch =
        /^\[\s*(?:"([^"\\]{1,128})"|'([^'\\]{1,128})')\s*,\s*(?:"([^"\\]{1,253})"|'([^'\\]{1,253})')\s*\]\s*\.join\s*\(\s*(?:"([^"\\]{0,4})"|'([^'\\]{0,4})')\s*\)/u.exec(
          rest,
        );
      if (!joinMatch) return null;
      const a = unescapeJsStringLiteral(joinMatch[1] ?? joinMatch[2] ?? '');
      const b = unescapeJsStringLiteral(joinMatch[3] ?? joinMatch[4] ?? '');
      const sep = unescapeJsStringLiteral(joinMatch[5] ?? joinMatch[6] ?? '');
      result += `${a}${sep}${b}`;
      i += joinMatch[0].length;
      expectOperand = false;
      continue;
    }

    if (/[A-Za-z_$]/u.test(ch)) {
      const rest = expr.slice(i);
      const fcc = /^String\.fromCharCode\s*\(\s*([0-9,\s]{1,1536})\s*\)/u.exec(rest);
      if (fcc) {
        const decoded = decodeFromCharCodeArgs(fcc[1]!);
        if (decoded === null) return null;
        result += decoded;
        i += fcc[0].length;
        expectOperand = false;
        continue;
      }
      const atobM = /^(?:window\.)?atob\s*\(\s*(?:"([A-Za-z0-9+/=\s]{4,1024})"|'([A-Za-z0-9+/=\s]{4,1024})')\s*\)/u.exec(rest);
      if (atobM) {
        const rawB64 = (atobM[1] ?? atobM[2] ?? '').replace(/\s+/gu, '');
        try {
          const dec = Buffer.from(rawB64, 'base64').toString('utf8');
          if (hasDisallowedControlChars(dec)) return null;
          result += dec;
        } catch {
          return null;
        }
        i += atobM[0].length;
        expectOperand = false;
        continue;
      }
      const unesc = /^(?:unescape|decodeURIComponent)\s*\(\s*(?:"([^"\\]{1,512})"|'([^'\\]{1,512})')\s*\)/u.exec(rest);
      if (unesc) {
        result += safeDecodeURIComponent(unescapeJsStringLiteral(unesc[1] ?? unesc[2] ?? ''));
        i += unesc[0].length;
        expectOperand = false;
        continue;
      }
      const idM = /^[A-Za-z_$][A-Za-z0-9_$]{0,64}/u.exec(rest);
      if (idM && vars.has(idM[0])) {
        result += vars.get(idM[0])!;
        i += idM[0].length;
        expectOperand = false;
        continue;
      }
      return null;
    }

    return null;
  }

  return expectOperand ? null : result;
}

function collectEmailsFromEvaluatedString(
  raw: string,
  out: string[],
  seen: Set<string>,
  cap: number,
): void {
  if (!raw || out.length >= cap) return;
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded) return;
  const push = (email: string | null) => {
    if (!email || seen.has(email) || out.length >= cap || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    out.push(email);
  };

  if (/<a\b/iu.test(decoded) && /mailto:/iu.test(decoded)) {
    for (const email of extractHtmlMailtoEmails(decoded, 15)) {
      push(normalizeCandidateEmail(email, VALID_EMAIL_OPTS));
    }
  }
  if (/mailto:/iu.test(decoded)) {
    for (const m of decoded.matchAll(/mailto:([^"'>\s<]{4,256})/giu)) {
      push(decodeMailtoValue(m[1] ?? '', VALID_EMAIL_OPTS));
    }
  }
  for (const m of decoded.matchAll(PLAIN_EMAIL_RE)) {
    // 跳过位于 URL 协议后的 userinfo（如 https://user@host）
    const start = m.index ?? 0;
    if (start >= 3 && decoded.slice(Math.max(0, start - 3), start) === '://') continue;
    push(normalizeCandidateEmail(m[0], VALID_EMAIL_OPTS));
  }
}

/** 扫描脚本块中的简单语句（按分号与换行切片，正确跳过引号内的分号）。 */
function splitJsStatements(script: string): string[] {
  const stmts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ';') {
      const piece = script.slice(start, i).trim();
      if (piece) stmts.push(piece);
      start = i + 1;
      if (stmts.length >= 256) break;
    }
  }
  const tail = script.slice(start).trim();
  if (tail && stmts.length < 256) stmts.push(tail);
  return stmts;
}

export interface JoomlaCloakExtraction {
  readonly byElementId: ReadonlyMap<string, string>;
  readonly emails: readonly string[];
}

/** 提取 Joomla 经典 `cloak` / `addy...` 脚本里的邮箱及对应的 DOM 占位节点 ID。 */
export function extractJoomlaCloakFromScript(script: string): JoomlaCloakExtraction {
  const byElementId = new Map<string, string>();
  const emails: string[] = [];
  const seen = new Set<string>();
  if (!script || script.length > MAX_SCRIPT_CHARS || !/\baddy[A-Za-z0-9_$]*/u.test(script)) {
    return { byElementId, emails };
  }

  const vars = new Map<string, string>();
  const addyVars = new Set<string>();

  for (const stmt of splitJsStatements(script)) {
    if (stmt.length > MAX_EXPR_CHARS) continue;
    const decl = /^(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]{0,64})\s*=\s*([\s\S]+)$/u.exec(stmt);
    if (decl) {
      const name = decl[1]!;
      const val = evalStaticJsStringExpr(decl[2]!, vars);
      if (val !== null && vars.size < 64) {
        vars.set(name, val);
        if (/^addy(?!_text)[A-Za-z0-9_$]*$/u.test(name)) addyVars.add(name);
      }
      continue;
    }
    const plusEq = /^([A-Za-z_$][A-Za-z0-9_$]{0,64})\s*\+=\s*([\s\S]+)$/u.exec(stmt);
    if (plusEq && vars.has(plusEq[1]!)) {
      const name = plusEq[1]!;
      const rhs = evalStaticJsStringExpr(plusEq[2]!, vars);
      if (rhs !== null) vars.set(name, vars.get(name)! + rhs);
      continue;
    }
    const assign = /^([A-Za-z_$][A-Za-z0-9_$]{0,64})\s*=\s*([\s\S]+)$/u.exec(stmt);
    if (assign && vars.has(assign[1]!)) {
      const name = assign[1]!;
      const val = evalStaticJsStringExpr(assign[2]!, vars);
      if (val !== null) vars.set(name, val);
    }
  }

  const cloakIds = new Set<string>();
  JOOMLA_CLOAK_ID_RE.lastIndex = 0;
  for (const m of script.matchAll(JOOMLA_CLOAK_ID_RE)) {
    const id = m[1] ?? m[2];
    if (id) cloakIds.add(id);
  }

  for (const name of addyVars) {
    const rawVal = vars.get(name);
    if (!rawVal) continue;
    const email = decodeMailtoValue(rawVal, VALID_EMAIL_OPTS);
    if (!email || isTelemetryOrHexEmail(email)) continue;
    if (!seen.has(email)) {
      seen.add(email);
      emails.push(email);
    }
    const suffix = name.slice('addy'.length);
    const matchingCloakId = `cloak${suffix}`;
    if (cloakIds.has(matchingCloakId)) {
      byElementId.set(matchingCloakId, email);
    } else if (cloakIds.size === 1) {
      const onlyId = [...cloakIds][0]!;
      if (!byElementId.has(onlyId)) byElementId.set(onlyId, email);
    }
  }

  return { byElementId, emails };
}

/** 解码单个 `<joomla-hidden-mail first="..." last="...">` 属性对。 */
export function decodeJoomlaHiddenMail(firstB64: string, lastB64: string): string | null {
  const decodePart = (b64: string): string | null => {
    const clean = b64.replace(/\s+/gu, '');
    if (!clean || clean.length > 512 || !/^[A-Za-z0-9+/]+=*$/u.test(clean)) return null;
    try {
      const s = Buffer.from(clean, 'base64').toString('utf8');
      if (hasDisallowedControlChars(s)) return null;
      return decodeHtmlEntities(s).trim();
    } catch {
      return null;
    }
  };
  const first = decodePart(firstB64);
  const last = decodePart(lastB64);
  if (!first || !last) return null;
  const email = normalizeCandidateEmail(`${first}@${last}`, VALID_EMAIL_OPTS);
  return email && !isTelemetryOrHexEmail(email) ? email : null;
}

/** 对单个轻量 inline `<script>` 求值 `document.write` / `innerHTML` / `location.href` 等简单拼接邮箱。 */
export function extractSimpleConcatEmailsFromScript(script: string, cap = 20): string[] {
  if (!script || script.length > MAX_SIMPLE_CONCAT_SCRIPT_CHARS) return [];
  if (
    !/(?:document\.write|innerHTML|location(?:\.href)?|mailto:|@|&#64;|&#x40;|fromCharCode|unescape|decodeURIComponent|\.join\s*\(|\.reverse\s*\()/iu.test(
      script,
    )
  ) {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const vars = new Map<string, string>();

  for (const stmt of splitJsStatements(script)) {
    if (out.length >= cap) break;
    if (stmt.length > MAX_EXPR_CHARS) continue;

    // 1. 局部变量绑定（供后续 document.write / location.href 拼接引用）
    const decl = /^(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]{0,64})\s*=\s*([\s\S]+)$/u.exec(stmt);
    if (decl) {
      const name = decl[1]!;
      const val = evalStaticJsStringExpr(decl[2]!, vars);
      if (val !== null) {
        if (vars.size < 32) vars.set(name, val);
        // 若变量本身是通过显式混淆原语拼出的邮箱（含 + / fromCharCode / reverse / join / unescape / atob / 实体）
        if (/[+]|fromCharCode|reverse|join|unescape|decodeURIComponent|atob|&#/iu.test(decl[2]!)) {
          collectEmailsFromEvaluatedString(val, out, seen, cap);
        }
      }
      continue;
    }

    // 2. document.write(...) / document.writeln(...)
    const docWrite = /^document\.write(?:ln)?\s*\(([\s\S]+)\)$/u.exec(stmt);
    if (docWrite) {
      const val = evalStaticJsStringExpr(docWrite[1]!, vars);
      if (val !== null) collectEmailsFromEvaluatedString(val, out, seen, cap);
      continue;
    }

    // 3. xxx.innerHTML = ... / location.href = ... / window.location = ...
    const sink =
      /(?:\.innerHTML|\b(?:window\.)?location(?:\.href)?|\bdocument\.location(?:\.href)?|\.href)\s*\+?=\s*([\s\S]+)$/u.exec(
        stmt,
      );
    if (sink) {
      const val = evalStaticJsStringExpr(sink[1]!, vars);
      if (val !== null) collectEmailsFromEvaluatedString(val, out, seen, cap);
    }
  }

  return out;
}

function isJsIdentChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

/**
 * 线性时间提取 `fnName("...")` / `fnName('...')` / HTML 实体引号调用的单个字符串参数，
 * 避免把函数名拼进动态 `new RegExp(...)`（无正则注入与不完全转义风险）。
 */
export function extractFnCallStringArgs(text: string, fnName: string, cap = 32): string[] {
  if (!text || !fnName) return [];
  const out: string[] = [];
  const len = text.length;
  const fnLen = fnName.length;
  let pos = 0;

  while (pos < len && out.length < cap) {
    const idx = text.indexOf(fnName, pos);
    if (idx < 0) break;
    pos = idx + fnLen;

    // 确认函数名左边界不在标识符中间
    if (idx > 0 && isJsIdentChar(text[idx - 1])) continue;

    let i = pos;
    while (i < len && /\s/u.test(text[i]!)) i += 1;
    if (i >= len || text[i] !== '(') continue;
    i += 1;
    while (i < len && /\s/u.test(text[i]!)) i += 1;
    if (i >= len) break;

    let rawArg: string | null = null;
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      const start = i;
      const limit = Math.min(len, start + 512);
      while (i < limit) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === quote) break;
        i += 1;
      }
      if (i < len && text[i] === quote && i - start >= 6) {
        rawArg = text.slice(start, i);
        i += 1;
      }
    } else if (ch === '&') {
      const entityMatch = /^(&quot;|&#0*39;|&#x0*27;)/iu.exec(text.slice(i, i + 12));
      if (entityMatch) {
        const delim = entityMatch[1]!;
        const start = i + delim.length;
        const closeIdx = text.indexOf(delim, start);
        if (closeIdx >= start + 6 && closeIdx - start <= 512) {
          rawArg = text.slice(start, closeIdx);
          i = closeIdx + delim.length;
        }
      }
    }

    if (rawArg === null) continue;
    while (i < len && /\s/u.test(text[i]!)) i += 1;
    if (i < len && text[i] === ')') {
      out.push(rawArg);
      pos = i + 1;
    }
  }

  return out;
}

/**
 * 从原始 HTML 中提取全部 2A 固定模板型客户端 JS 混淆邮箱（不执行 JS）。
 */
export function extractJsObfuscatedEmails(html: string, cap = 60): string[] {
  if (!html) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_CHARS);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (email: string | null) => {
    if (!email || seen.has(email) || out.length >= cap || isTelemetryOrHexEmail(email)) return;
    seen.add(email);
    out.push(email);
  };

  // 1. WordPress EAE `__eae_open` / `__eae_decode` & 显式 `rot13(...)`
  if (/__eae_(?:open|decode)|rot13\s*\(/iu.test(bounded)) {
    EAE_CALL_RE.lastIndex = 0;
    for (const m of bounded.matchAll(EAE_CALL_RE)) {
      const arg = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
      if (!arg) continue;
      const decoded = decodeRot13(decodeHtmlEntities(unescapeJsStringLiteral(arg)));
      push(decodeMailtoValue(decoded, VALID_EMAIL_OPTS));
      if (out.length >= cap) return out;
    }
  }

  // 2. WordPress EAE Pro 动态函数名 ROT47（线性扫描调用参数，不构造动态 RegExp）
  const rot47Fns = detectEaeRot47Functions(bounded);
  for (const fn of rot47Fns) {
    for (const arg of extractFnCallStringArgs(bounded, fn, cap)) {
      const decoded = decodeRot47(unescapeJsStringLiteral(decodeHtmlEntities(arg)));
      push(decodeMailtoValue(decoded, VALID_EMAIL_OPTS));
      if (out.length >= cap) return out;
    }
  }

  // 3. WordPress Email Encoder Bundle `data-enc-email`
  if (/data-enc-email\s*=/iu.test(bounded)) {
    const hasRot13Hint = EEB_ROT13_HINT_RE.test(bounded);
    EEB_ATTR_RE.lastIndex = 0;
    for (const m of bounded.matchAll(EEB_ATTR_RE)) {
      const val = m[1] ?? m[2] ?? '';
      push(decodeEebEncEmail(val, hasRot13Hint));
      if (out.length >= cap) return out;
    }
  }

  // 4. TYPO3 `linkTo_UnCryptMailto` / `data-mailto-token` / 显式 `decryptString`
  const typo3OffsetHint = detectTypo3ScriptOffset(bounded);
  if (/linkTo_UnCryptMailto|data-mailto-token|decryptString/iu.test(bounded)) {
    TYPO3_LINK_RE.lastIndex = 0;
    for (const m of bounded.matchAll(TYPO3_LINK_RE)) {
      const arg = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
      const explicitOffset = m[6] ? Number.parseInt(m[6], 10) : null;
      push(decodeTypo3Mailto(unescapeJsStringLiteral(arg), explicitOffset, typo3OffsetHint));
      if (out.length >= cap) return out;
    }
    TYPO3_TOKEN_TAG_RE.lastIndex = 0;
    for (const m of bounded.matchAll(TYPO3_TOKEN_TAG_RE)) {
      const token = m[1] ?? m[2] ?? '';
      const vecMatch = TYPO3_VECTOR_ATTR_RE.exec(m[0]);
      const vecRaw = vecMatch?.[1] ?? vecMatch?.[2] ?? vecMatch?.[3];
      const explicitOffset = vecRaw ? Number.parseInt(vecRaw, 10) : null;
      push(decodeTypo3Mailto(token, explicitOffset, typo3OffsetHint));
      if (out.length >= cap) return out;
    }
    TYPO3_EXPLICIT_CALL_RE.lastIndex = 0;
    for (const m of bounded.matchAll(TYPO3_EXPLICIT_CALL_RE)) {
      const arg = m[1] ?? m[2] ?? '';
      const offset = Number.parseInt(m[3] ?? '', 10);
      if (!arg || !Number.isInteger(offset) || offset === 0) continue;
      const dec = decodeTypo3String(unescapeJsStringLiteral(arg), offset);
      push(decodeMailtoValue(dec, VALID_EMAIL_OPTS));
      if (out.length >= cap) return out;
    }
  }

  // 5. Joomla 4/5 `<joomla-hidden-mail first="..." last="...">`
  if (/joomla-hidden-mail/iu.test(bounded)) {
    JOOMLA_HIDDEN_MAIL_RE.lastIndex = 0;
    for (const m of bounded.matchAll(JOOMLA_HIDDEN_MAIL_RE)) {
      const attrs = m[1] ?? '';
      const f = ATTR_FIRST_RE.exec(attrs);
      const l = ATTR_LAST_RE.exec(attrs);
      const first = f?.[1] ?? f?.[2];
      const last = l?.[1] ?? l?.[2];
      if (first && last) push(decodeJoomlaHiddenMail(first, last));
      if (out.length >= cap) return out;
    }
  }

  // 6. `atob(...)` / `window.atob(...)`（覆盖 `<script>`、`onclick`、`href="javascript:..."`）
  if (/\batob\s*\(/iu.test(bounded)) {
    ATOB_CALL_RE.lastIndex = 0;
    for (const m of bounded.matchAll(ATOB_CALL_RE)) {
      const b64 = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
      for (const email of decodeBase64EmailSnippet(b64)) push(email);
      if (out.length >= cap) return out;
    }
  }

  // 7. `<script>` 内的 Joomla `addy...`、简单字符串拼接、`String.fromCharCode`、`unescape`、`.join('@')`、`.reverse()`
  if (/<script\b/iu.test(bounded)) {
    SCRIPT_BLOCK_RE.lastIndex = 0;
    let scannedScripts = 0;
    for (const m of bounded.matchAll(SCRIPT_BLOCK_RE)) {
      const attrs = m[1] ?? '';
      if (/\bsrc\s*=/iu.test(attrs)) continue;
      if (/type\s*=\s*["']application\/(?:ld\+)?json["']/iu.test(attrs)) continue;
      scannedScripts += 1;
      if (scannedScripts > MAX_SCRIPT_BLOCKS) break;

      const body = m[2] ?? '';
      if (!body || body.length > MAX_SCRIPT_CHARS) continue;

      if (/\baddy[A-Za-z0-9_$]*/u.test(body)) {
        const joomla = extractJoomlaCloakFromScript(body);
        for (const email of joomla.emails) push(email);
      }

      for (const email of extractSimpleConcatEmailsFromScript(body, cap - out.length)) {
        push(email);
      }

      if (body.includes('fromCharCode')) {
        FROM_CHAR_CODE_RE.lastIndex = 0;
        for (const fcc of body.matchAll(FROM_CHAR_CODE_RE)) {
          const decoded = decodeFromCharCodeArgs(fcc[1] ?? '');
          if (decoded && (decoded.includes('@') || /mailto:/iu.test(decoded))) {
            collectEmailsFromEvaluatedString(decoded, out, seen, cap);
          }
        }
      }

      if (/unescape|decodeURIComponent/iu.test(body)) {
        UNESCAPE_CALL_RE.lastIndex = 0;
        for (const u of body.matchAll(UNESCAPE_CALL_RE)) {
          const rawArg = u[1] ?? u[2] ?? '';
          if (!/%40|%6d%61%69%6c%74%6f|@/iu.test(rawArg)) continue;
          const dec = safeDecodeURIComponent(unescapeJsStringLiteral(rawArg));
          collectEmailsFromEvaluatedString(dec, out, seen, cap);
        }
      }

      if (body.includes('.join(')) {
        ARRAY_JOIN_AT_RE.lastIndex = 0;
        for (const j of body.matchAll(ARRAY_JOIN_AT_RE)) {
          const local = unescapeJsStringLiteral(j[1] ?? j[2] ?? '');
          const domain = unescapeJsStringLiteral(j[3] ?? j[4] ?? '');
          push(normalizeCandidateEmail(`${local}@${domain}`, VALID_EMAIL_OPTS));
        }
      }

      if (body.includes('.reverse(')) {
        SPLIT_REVERSE_JOIN_RE.lastIndex = 0;
        for (const r of body.matchAll(SPLIT_REVERSE_JOIN_RE)) {
          const rev = reverseCodePoints(unescapeJsStringLiteral(r[1] ?? r[2] ?? ''));
          push(decodeMailtoValue(rev, VALID_EMAIL_OPTS));
        }
      }

      if (out.length >= cap) return out;
    }
  }

  return out;
}
