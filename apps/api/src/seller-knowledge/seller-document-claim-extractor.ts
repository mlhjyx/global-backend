/**
 * S2 卖方文档辅助事实抽取（构建在 S1a 强类型原句引用之上）：
 *
 * 硬边界（绝不妥协）：
 *  1. 任何候选事实（无论来自确定性规则还是可选模型建议）都必须经过
 *     `locateQuoteByteRange` + `documentClaimQuoteBytes` 服务端 UTF-8 精确字节复核；
 *     凡无法在当前分块原文字节内精确定位的幻觉/改写建议一律丢弃；
 *  2. 抽取产物只用于生成 `NEEDS_REVIEW` 草稿，绝不跳过人工审批门或 proofVersion=4；
 *  3. 行业泛化：覆盖光伏/储能/工业机电/精密制造/电子/通用 B2B 出口核心事实维度
 *     （认证、量化规格参数、产能与工艺能力、起订量、交期、出口市场、企业概况）。
 */
import type { ChunkSourceKind } from '../common/chunker';
import {
  documentClaimQuoteBytes,
  MAX_DOCUMENT_CLAIM_QUOTE_CHARS,
  MAX_DOCUMENT_CLAIM_STATEMENT_CHARS,
  validDocumentClaimStatement,
  validDocumentClaimType,
} from '../claim/document-claim-basis';
import {
  extractBareSignedNumbers,
  extractModelCodes,
  extractQuantities,
  hasValidQuoteBoundaries,
  isClaimGroundedInQuote,
  isMultiModelMarkdownTableQuote,
  quantitiesMatch,
  readChunkHeadingPath,
  type NormalizedQuantity,
} from '../company/claim-evidence-grounding';

export type AssistedDocumentClaimType =
  | 'certification'
  | 'param'
  | 'capability'
  | 'moq'
  | 'lead_time'
  | 'market'
  | 'company_fact';

export type DocumentClaimExtractionSource =
  | 'deterministic'
  | 'model_verified'
  | 'vision_transcribed'
  | 'ocr_transcribed';

export interface LocatedQuoteRange {
  readonly quote: string;
  readonly quoteStartByte: number;
  readonly quoteEndByte: number;
  readonly quoteDigest: string;
}

export interface ModelClaimSuggestion {
  readonly type: string;
  readonly statement: string;
  readonly quote: string;
  readonly confidence?: number;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
}

export interface ExtractedDocumentClaimCandidate {
  readonly type: string;
  readonly statement: string;
  readonly quote: string;
  readonly quoteStartByte: number;
  readonly quoteEndByte: number;
  readonly quoteDigest: string;
  readonly confidence: number;
  readonly extractionSource: DocumentClaimExtractionSource;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
}

export interface ProposalResult {
  readonly candidates: readonly ExtractedDocumentClaimCandidate[];
  readonly droppedModelSuggestions: number;
}

export interface GroundedDocumentProductInput {
  readonly name: string;
  readonly description?: string;
  readonly attributes?: Record<string, unknown>;
  readonly evidence?: string;
  readonly evidences?: readonly string[];
  readonly confidence: number;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageNumber?: number;
  readonly pageImageSha256?: string;
  readonly sourceChunkSeqs?: readonly number[];
  readonly conflicts?: readonly string[];
}

export interface GroundedDocumentChunkInput {
  readonly seq: number;
  readonly text: string;
  readonly meta?: unknown;
}

const DEFAULT_MAX_CANDIDATES = 12;
const HARD_MAX_CANDIDATES = 80;
const MIN_SEGMENT_CHARS = 12;
const PUA_ASCII_CHAR_RE = /[\uF020-\uF07E]/gu;
const PUA_ASCII_RUN_RE = /[\uF020-\uF07E]{4,}/gu;
const MARKDOWN_TRAILING_UNIT_CELL_RE =
  /\|\s*[-−–+±]?\d+(?:[.,]\d+)?(?:\s*(?:[-–~]|to)\s*[-−–+±]?\d+(?:[.,]\d+)?)?\s*\|[^|\n]*\|\s*(?:V|mV|µV|μV|VRMS|Vrms|mVp-p|mVpp|A|mA|µA|μA|uA|nA|W|mW|µW|μW|kW|MW|Hz|kHz|MHz|GHz|Pa|hPa|kPa|MPa|bar|mbar|psi|mm|cm|m|µm|μm|um|nm|kg|g|mg|°C|℃|°F|℉|K|%RH|%RH\/yr|%RH\/year|%|ms|µs|μs|us|ns|s|dps|°\/s|Ω|kΩ|MΩ|pF|nF|µF|μF|dB|dBA|ppm|°C\/W|℃\/W|°C\/bit|℃\/bit|mg\/°C|mg\/℃|Pa\/K|LSB\/g|LSB\/°|N[·.-]?m|Nm)\s*\|?$/iu;

/**
 * 解码 PDF 私有区字体映射（U+F020..U+F07E → ASCII 0x20..0x7E）：
 * 仅对连续 ≥4 字符的私有区串，或非空白字符占比 ≥40%（且至少 4 字）的行执行偏移解码；
 * 孤立的符号项目符（如 Wingdings 单字符或 U+F0B7）保持原样，避免误改正常文本。
 */
export function normalizePdfPuaAscii(text: string): string {
  if (!text || !/[\uF020-\uF07E]/u.test(text)) return text;
  const decodeChar = (ch: string): string => String.fromCharCode(ch.charCodeAt(0) - 0xf000);
  return text
    .split('\n')
    .map((line) => {
      if (!/[\uF020-\uF07E]/u.test(line)) return line;
      const nonWsLen = line.replace(/\s+/gu, '').length;
      const puaMatches = line.match(PUA_ASCII_CHAR_RE);
      const puaCount = puaMatches ? puaMatches.length : 0;
      if (puaCount >= 4 && nonWsLen > 0 && puaCount / nonWsLen >= 0.4) {
        return line.replace(PUA_ASCII_CHAR_RE, decodeChar);
      }
      return line.replace(PUA_ASCII_RUN_RE, (run) =>
        Array.from(run, decodeChar).join(''),
      );
    })
    .join('\n');
}

interface PatternRule {
  readonly type: AssistedDocumentClaimType;
  readonly pattern: RegExp;
  readonly confidence: number;
}

const DETERMINISTIC_RULES: readonly PatternRule[] = Object.freeze([
  {
    type: 'certification',
    pattern:
      /\b(?:IEC\s*6\d{4}(?:-\d+)?|ISO\s*(?:9001|14001|45001|13485|27001|50001)|IATF\s*16949|T[ÜU]V(?:\s*(?:Rheinland|S[ÜU]D|Nord))?|UL\s*\d{3,4}|CE\b|RoHS|REACH|MCS|ETL|CSA|BIS|INMETRO|Tier[- ]?1|PID[- ]?free)\b|认证|通过.*标准|盐雾|氨气腐蚀/iu,
    confidence: 0.92,
  },
  {
    type: 'moq',
    pattern: /\b(?:MOQ|minimum\s+order(?:\s+quantity)?|min\.?\s*order|20GP|40HQ|FCL|LCL)\b|最小起订量|起订量/iu,
    confidence: 0.88,
  },
  {
    type: 'lead_time',
    pattern: /\b(?:lead\s*time|delivery\s*(?:time|within)|dispatch\s*within|shipment\s*within|stock\s+in\s+(?:EU|Europe|Rotterdam|Germany))\b|交期|货期|交货周期|海外仓/iu,
    confidence: 0.86,
  },
  {
    type: 'capability',
    pattern:
      /\b(?:\d+(?:\.\d+)?\s*(?:GW|MW|GWh|MWh|tons?|units?|pcs)\s*(?:\/|\s*per\s*)(?:year|yr|annum|month)|annual\s+capacity|production\s+capacity|OEM\s*\/?\s*ODM|HJT|TOPCon|N-?type|heterojunction|automated\s+production|CNC|SMT)\b|年产能|产能达|生产线|异质结|代工|定制生产/iu,
    confidence: 0.85,
  },
  {
    type: 'param',
    pattern:
      /\b(?:(?:\d{1,3}(?:[, \u00A0\u2007\u2009\u202F]\d{3})+|\d{1,4})(?:\.\d+)?\s*(?:[-–~]\s*(?:\d{1,3}(?:[, \u00A0\u2007\u2009\u202F]\d{3})+|\d{1,4})(?:\.\d+)?)?\s*(?:Wp|kW|MW|mW|µW|μW|kV|mV|µV|μV|VRMS|Vrms|mVp-p|mVpp|mA|µA|μA|uA|nA|Hz|kHz|MHz|GHz|bar|mbar|MPa|kPa|hPa|Pa\/K|Pa|psi|mm|cm|µm|μm|um|nm|kg|mg\/°C|mg\/℃|mg|RPM|lm\/W|kVA|HP|kWh|MWh|m³\/h|L\/min|ms|µs|μs|us|ns|dps|°\/s|°C\/bit|℃\/bit|°C\/W|℃\/W|%RH\/year|%RH\/yr|%RH|N[·.-]?m|Nm|dBA|dB(?:\(A\))?|ppm|°C|℃|°F|℉)|(?:\d{1,3}(?:[, \u00A0\u2007\u2009\u202F]\d{3})+|\d{2,4})(?:\.\d+)?\s*(?:[-–~]\s*(?:\d{1,3}(?:[, \u00A0\u2007\u2009\u202F]\d{3})+|\d{2,4})(?:\.\d+)?)?\s*(?:W|V|A)|(?:efficiency|bifaciality|degradation|temperature\s+coefficient|warranty|IP6[5-9])\b[^\n]{0,40}\d+(?:\.\d+)?\s*(?:%|years?|yr|℃|°C))/iu,
    confidence: 0.84,
  },
  {
    type: 'market',
    pattern:
      /\b(?:export(?:ed|ing|s)?\s+to|serving\s+(?:over\s+)?\d+\s+countries|global\s+markets?|Europe|Germany|Italy|Spain|Brazil|LATAM|North\s+America|MENA|Middle\s+East|Southeast\s+Asia)\b|出口至|远销|覆盖.*国家|欧洲市场|拉美市场/iu,
    confidence: 0.78,
  },
  {
    type: 'company_fact',
    pattern:
      /\b(?:founded\s+in\s+(?:19|20)\d{2}|established\s+in\s+(?:19|20)\d{2}|listed\s+on|stock\s+code|headquartered\s+in|\d{2,6}\s*(?:sqm|m²|m2)\s*(?:factory|plant|facility))\b|成立于\s*(?:19|20)\d{2}|股票代码|上市公司|厂房面积|总部位于/iu,
    confidence: 0.76,
  },
]);

function locateExactQuoteByteRange(
  chunkText: string,
  chunkBytes: Buffer,
  quote: string,
  minStartByte: number,
): LocatedQuoteRange | null {
  const quoteBytes = Buffer.from(quote, 'utf8');
  if (quoteBytes.length === 0 || minStartByte < 0 || minStartByte >= chunkBytes.length) return null;

  let searchFrom = minStartByte;
  while (searchFrom < chunkBytes.length) {
    const start = chunkBytes.indexOf(quoteBytes, searchFrom);
    if (start < 0) return null;
    const end = start + quoteBytes.length;
    try {
      const verified = documentClaimQuoteBytes(chunkText, start, end);
      const startChar = chunkBytes.subarray(0, start).toString('utf8').length;
      const endChar = startChar + verified.quote.length;
      if (hasValidQuoteBoundaries(chunkText, startChar, endChar)) {
        return {
          quote: verified.quote,
          quoteStartByte: start,
          quoteEndByte: end,
          quoteDigest: verified.quoteDigest,
        };
      }
    } catch {
      // 当前偏移未落在合法 UTF-8 边界或超出长度上限，继续向后寻找下一处出现
    }
    searchFrom = start + 1;
  }
  return null;
}

const WS_FLEX_CHAR_RE = /[ \t\r\n\u00A0\u2007\u2009\u202F]/u;
const DASH_MINUS_CHAR_RE = /[-−–]/u;

function startsWithDashEquiv(text: string, token: string, offset: number): boolean {
  if (offset + token.length > text.length) return false;
  for (let k = 0; k < token.length; k += 1) {
    const a = text[offset + k]!;
    const b = token[k]!;
    if (a === b) continue;
    if (DASH_MINUS_CHAR_RE.test(a) && DASH_MINUS_CHAR_RE.test(b)) continue;
    return false;
  }
  return true;
}

function indexOfDashEquiv(text: string, token: string, fromIndex: number): number {
  const exact = text.indexOf(token, fromIndex);
  if (!DASH_MINUS_CHAR_RE.test(token)) return exact;
  const limit = text.length - token.length;
  for (let pos = Math.max(0, fromIndex); pos <= limit; pos += 1) {
    if (exact >= 0 && pos >= exact) return exact;
    if (startsWithDashEquiv(text, token, pos)) return pos;
  }
  return -1;
}

/**
 * 仅允许空白折叠差异的逐字定位：所有非空白字符必须与 chunkText 100% 逐字一致，
 * 不跨越空行（单次空白最多含 1 个换行符），并回填 chunkText 原始 UTF-8 精确字节区间与原文 quote。
 */
function locateWhitespaceFlexibleQuoteByteRange(
  chunkText: string,
  chunkBytes: Buffer,
  quote: string,
  minStartByte: number,
): LocatedQuoteRange | null {
  const trimmed = quote.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  if (tokens.length < 2) {
    return trimmed !== quote ? locateExactQuoteByteRange(chunkText, chunkBytes, trimmed, minStartByte) : null;
  }
  const maxSpanChars = Math.min(MAX_DOCUMENT_CLAIM_QUOTE_CHARS, trimmed.length * 3 + 128);
  const firstToken = tokens[0]!;
  let minStartChar = 0;
  if (minStartByte > 0) {
    // 向上对齐到合法 UTF-8 字符起点
    let alignedByte = minStartByte;
    while (alignedByte < chunkBytes.length && (chunkBytes[alignedByte]! & 0xc0) === 0x80) {
      alignedByte += 1;
    }
    if (alignedByte >= chunkBytes.length) return null;
    minStartChar = chunkBytes.subarray(0, alignedByte).toString('utf8').length;
  }

  let searchChar = minStartChar;
  while (searchChar < chunkText.length) {
    const startChar = indexOfDashEquiv(chunkText, firstToken, searchChar);
    if (startChar < 0) return null;

    let cursor = startChar + firstToken.length;
    let matchedAll = true;
    for (let i = 1; i < tokens.length; i += 1) {
      let wsCount = 0;
      let newlineCount = 0;
      while (cursor < chunkText.length && WS_FLEX_CHAR_RE.test(chunkText[cursor]!)) {
        if (chunkText[cursor] === '\n') newlineCount += 1;
        wsCount += 1;
        cursor += 1;
        if (newlineCount > 1 || cursor - startChar > maxSpanChars) break;
      }
      if (wsCount === 0 || newlineCount > 1 || cursor - startChar > maxSpanChars) {
        matchedAll = false;
        break;
      }
      const tok = tokens[i]!;
      if (!startsWithDashEquiv(chunkText, tok, cursor)) {
        matchedAll = false;
        break;
      }
      cursor += tok.length;
      if (cursor - startChar > maxSpanChars) {
        matchedAll = false;
        break;
      }
    }

    if (matchedAll) {
      const endChar = cursor;
      const startByte = Buffer.byteLength(chunkText.slice(0, startChar), 'utf8');
      const endByte = startByte + Buffer.byteLength(chunkText.slice(startChar, endChar), 'utf8');
      if (startByte >= minStartByte) {
        try {
          const verified = documentClaimQuoteBytes(chunkText, startByte, endByte);
          if (hasValidQuoteBoundaries(chunkText, startChar, endChar)) {
            return {
              quote: verified.quote,
              quoteStartByte: startByte,
              quoteEndByte: endByte,
              quoteDigest: verified.quoteDigest,
            };
          }
        } catch {
          // 超出长度上限或非法边界时继续扫描下一处出现
        }
      }
    }
    searchChar = startChar + 1;
  }
  return null;
}

/** 在 chunkText UTF-8 字节流中精确定位满足词/数值边界的 verbatim 原句并通过 S1a 字节边界验证。 */
export function locateQuoteByteRange(
  chunkText: string,
  quote: string,
  minStartByte = 0,
): LocatedQuoteRange | null {
  if (!chunkText || !quote || !quote.trim()) return null;
  const chunkBytes = Buffer.from(chunkText, 'utf8');
  if (minStartByte < 0 || minStartByte >= chunkBytes.length) return null;

  const exact = locateExactQuoteByteRange(chunkText, chunkBytes, quote, minStartByte);
  if (exact) return exact;
  return locateWhitespaceFlexibleQuoteByteRange(chunkText, chunkBytes, quote, minStartByte);
}

interface RawSegment {
  readonly text: string;
  readonly byteOffset: number;
}

function hasClosingBracketAhead(text: string, fromIdx: number): boolean {
  for (let i = fromIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === ')' || ch === '）' || ch === ']' || ch === '】') return true;
  }
  return false;
}

/**
 * 按顶层分号/换行拆分多参数条目：括号 `(...)` / `（...）` / `[...]` / `【...】` 内的分号不拆分，
 * 避免将 `Repeatability: ±5 µm (±2 µm optional; dependent on feedback option)` 误拆出 `dependent on feedback option)` 残片；
 * 行边界自动重置括号深度，防止脏数据里单个未闭合左括号吞掉后续行。
 */
export function splitTopLevelAttributeClauses(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      if (depth > 0) depth -= 1;
    } else if (ch === '\n' || (depth === 0 && (ch === ';' || ch === '；'))) {
      const piece = text.slice(start, i).trim();
      if (piece) out.push(piece);
      start = i + 1;
      if (ch === '\n') depth = 0;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitLineVerbatimSentences(lineText: string): Array<{ readonly text: string; readonly start: number }> {
  const spans: Array<{ readonly text: string; readonly start: number }> = [];
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < lineText.length; i += 1) {
    const ch = lineText[i]!;
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      if (depth > 0) depth -= 1;
      continue;
    }
    const isHardEnd = ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?';
    const isTopSemi = (ch === ';' || ch === '；') && (depth === 0 || !hasClosingBracketAhead(lineText, i + 1));
    if (isHardEnd || isTopSemi) {
      spans.push({ text: lineText.slice(segStart, i + 1), start: segStart });
      segStart = i + 1;
      continue;
    }
    if (ch === '.' && depth === 0 && /^\.\s+[A-Z\u4e00-\u9fff]/u.test(lineText.slice(i))) {
      spans.push({ text: lineText.slice(segStart, i), start: segStart });
      segStart = i;
    }
  }
  if (segStart < lineText.length) {
    spans.push({ text: lineText.slice(segStart), start: segStart });
  }
  return spans;
}

/** 将分块拆成保留原字符的子句/行/列表项，返回每个片段在原文本中的精确 UTF-8 起始字节。 */
function splitVerbatimSegments(chunkText: string): RawSegment[] {
  const out: RawSegment[] = [];
  const lineRe = /[^\r\n]+/gu;
  let lineMatch: RegExpExecArray | null;
  while ((lineMatch = lineRe.exec(chunkText)) !== null) {
    const lineText = lineMatch[0];
    const lineStartChar = lineMatch.index;
    // Markdown 表格行保持整行原样，不按单元格内分号/句点拦腰拆断型号与参数
    if (lineText.trimStart().startsWith('|')) {
      const leadingWs = /^\s*/u.exec(lineText)?.[0].length ?? 0;
      const trimmed = lineText.trim();
      if (trimmed.length >= MIN_SEGMENT_CHARS) {
        const clamped =
          Array.from(trimmed).length > MAX_DOCUMENT_CLAIM_QUOTE_CHARS
            ? Array.from(trimmed).slice(0, MAX_DOCUMENT_CLAIM_QUOTE_CHARS).join('').trim()
            : trimmed;
        if (clamped.length >= MIN_SEGMENT_CHARS) {
          const charIndex = lineStartChar + leadingWs;
          const byteOffset = Buffer.byteLength(chunkText.slice(0, charIndex), 'utf8');
          out.push({ text: clamped, byteOffset });
        }
      }
      continue;
    }
    for (const sent of splitLineVerbatimSentences(lineText)) {
      const raw = sent.text;
      const leadingWs = /^\s*/u.exec(raw)?.[0].length ?? 0;
      const trimmed = raw.trim();
      if (trimmed.length < MIN_SEGMENT_CHARS) continue;
      const clamped =
        Array.from(trimmed).length > MAX_DOCUMENT_CLAIM_QUOTE_CHARS
          ? Array.from(trimmed).slice(0, MAX_DOCUMENT_CLAIM_QUOTE_CHARS).join('').trim()
          : trimmed;
      if (clamped.length < MIN_SEGMENT_CHARS) continue;
      const charIndex = lineStartChar + sent.start + leadingWs;
      const byteOffset = Buffer.byteLength(chunkText.slice(0, charIndex), 'utf8');
      out.push({ text: clamped, byteOffset });
    }
  }
  return out;
}

function normalizeStatement(raw: string): string {
  const compact = raw.replace(/\s+/gu, ' ').trim();
  return compact.length > MAX_DOCUMENT_CLAIM_STATEMENT_CHARS
    ? compact.slice(0, MAX_DOCUMENT_CLAIM_STATEMENT_CHARS)
    : compact;
}

function classifySegment(segment: string): PatternRule | null {
  for (const rule of DETERMINISTIC_RULES) {
    if (rule.pattern.test(segment)) return rule;
  }
  if (segment.includes('|') && MARKDOWN_TRAILING_UNIT_CELL_RE.test(segment)) {
    return { type: 'param', pattern: MARKDOWN_TRAILING_UNIT_CELL_RE, confidence: 0.84 };
  }
  return null;
}

const VISION_CONFIDENCE_CAP = 0.75;
const OCR_FORCE_CONFIDENCE_CAP = 0.72;

export interface ChunkProvenanceMeta {
  readonly pageNumber?: number;
  readonly sourceKind?: ChunkSourceKind;
  readonly pageImageSha256?: string;
}

export function readChunkProvenance(meta: unknown): ChunkProvenanceMeta {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const obj = meta as Record<string, unknown>;
  const rawPage = obj.pageNumber ?? obj.page_number;
  const pageNumber =
    typeof rawPage === 'number' && Number.isSafeInteger(rawPage) && rawPage >= 1 ? rawPage : undefined;
  const rawSource = obj.sourceKind ?? obj.source_kind;
  const sourceKind: ChunkSourceKind | undefined =
    rawSource === 'text_layer' || rawSource === 'vision_ocr' || rawSource === 'ocr_force'
      ? rawSource
      : undefined;
  const rawSha = obj.pageImageSha256 ?? obj.page_image_sha256;
  const pageImageSha256 =
    typeof rawSha === 'string' && /^[0-9a-f]{64}$/u.test(rawSha) ? rawSha : undefined;
  return {
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(sourceKind !== undefined ? { sourceKind } : {}),
    ...(pageImageSha256 !== undefined ? { pageImageSha256 } : {}),
  };
}

function resolveExtractionSourceAndConfidence(
  sourceKind: ChunkSourceKind | undefined,
  defaultSource: 'deterministic' | 'model_verified',
  rawConfidence?: number,
): { readonly extractionSource: DocumentClaimExtractionSource; readonly confidence: number } {
  const base = clampConfidence(rawConfidence);
  if (sourceKind === 'vision_ocr') {
    return { extractionSource: 'vision_transcribed', confidence: Math.min(base, VISION_CONFIDENCE_CAP) };
  }
  if (sourceKind === 'ocr_force') {
    return { extractionSource: 'ocr_transcribed', confidence: Math.min(base, OCR_FORCE_CONFIDENCE_CAP) };
  }
  return { extractionSource: defaultSource, confidence: base };
}

/**
 * 识别工业画册中的订货号/零件号（含连字符开头的基础订货号如 `-200-1-0157`、`-6M0-7-2RP`、`-6M0-1-M10X1.0RS`
 * 及带材质/系列前缀的完整订货号如 `SS-6M0-7-2RP`）；保留精确前缀不做截断，防止 `SS-6M0-7-2RP` 误匹配 `-6M0-7-2RP`。
 */
const CATALOG_ORDERING_CODE_RE =
  /(?<![A-Za-z0-9])(?:[A-Za-z]{1,5}-|(?<=^|[\s(|,:;/[\]—–])-)(\d+[A-Za-z0-9.]*(?:-[A-Za-z0-9.]+)+)(?![A-Za-z0-9-])/gu;
const STANDARD_ORDERING_PREFIX_RE =
  /^(?:ISO|IEC|UL|EN|BS|DIN|GB|ASTM|ASME|ANSI|IEEE|IATF|CNS|BIS|KSC|CISPR|CSA|EAC|TS)-/iu;

export function extractCatalogOrderingCodes(text: string): Set<string> {
  const out = new Set<string>();
  if (!text || !text.includes('-')) return out;
  CATALOG_ORDERING_CODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CATALOG_ORDERING_CODE_RE.exec(text)) !== null) {
    const raw = m[0]!;
    const body = m[1]!;
    if (STANDARD_ORDERING_PREFIX_RE.test(raw)) continue;
    const hasAlphaPrefix = /^[A-Za-z]/u.test(raw);
    const innerHyphens = (body.match(/-/gu) ?? []).length;
    const bodyHasLetter = /[A-Za-z]/u.test(body);
    // 排除纯数字范围（如 `-40-85`）：要求至少两段连字符，或带字母前缀/段内含字母
    if (!hasAlphaPrefix && innerHyphens < 2 && !bodyHasLetter) continue;
    // 仅在通用 `extractModelCodes` 未单独提取（如 `-200-1-0157`、`-6M0-7-2RP`、`SS-6M0-7-2RP`）或带明确材质/系列前缀多段号时纳入
    if (hasAlphaPrefix && innerHyphens < 2 && extractModelCodes(raw).size > 0) continue;
    out.add(raw.toUpperCase());
  }
  return out;
}

/** 合并通用型号码与画册订货号（仅用于卖家文档抽取消歧，不影响官网 `claim-evidence-grounding`）。 */
export function extractProductIdentifiers(text: string): Set<string> {
  const out = new Set<string>(extractModelCodes(text));
  for (const code of extractCatalogOrderingCodes(text)) {
    out.add(code);
  }
  return out;
}

interface FlatDimClaimSpec {
  readonly kind: 'before' | 'after';
  readonly colKey: string;
  readonly rawValue: string;
  readonly unit?: string;
  readonly looseSpace?: boolean;
}

interface FlatCellSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const RAW_MERGED_ROW_MARKER = '原始规格表行（含合并列待人工核对）';
const FLAT_DIM_COL_SPLIT_RE = /[ \t]{2,}/gu;
const FOOTNOTE_STRIP_RE = /[➀-➉①-⑩*†‡]+$/gu;
// 通用单字母表头列（支持可选括号/破折号说明，如 `E (minimum nominal opening): 7/16 in.`、`E（最小公称开口）: 7/16 in.`、`A = 1.39 in.`）
const SINGLE_LETTER_DIM_SEP_GLOBAL_RE =
  /(?:^|[:：,;，；、([（]\s*)(?:Dimension\s+)?([A-Z])(?:\s*(?:\([^)]{1,60}\)|（[^）]{1,60}）|[-–—]\s*[A-Za-z\u4e00-\u9fff][^:：=;\n]{1,50}))?\s*[:：=]\s*([-−–+±]?\d+(?:[ -]\d+\/\d+|\/\d+|\.\d+)?)\s*(in\.?|inch(?:es)?|mm|cm|µm|μm|um)?(?=\s|$|[,;，；、.)）])/gu;
// 通用中文表头字母列陈述（如 `的 A 尺寸为 1.13 in.`、`接头 A 尺寸为 1.42 in.`、`，D 为 0.50 in.`、`，E（最小开口）为 0.09 in.`）
const ZH_SINGLE_LETTER_DIM_GLOBAL_RE =
  /(?:(?:^|[:：,;，；、([（]\s*|的\s*)([A-Z])(?:\s*(?:\([^)]{1,60}\)|（[^）]{1,60}）))?\s*(?:尺寸)?\s*(?:为|是)|[\u4e00-\u9fff]\s*([A-Z])(?:\s*(?:\([^)]{1,60}\)|（[^）]{1,60}）))?\s*尺寸\s*(?:为|是))\s*([-−–+±]?\d+(?:[ -]\d+\/\d+|\/\d+|\.\d+)?)\s*(in\.?|inch(?:es)?|mm|cm|µm|μm|um)?(?=\s|$|[,;，；、。.)）])/gu;
// 显式声明中的无冒号空格列绑定（如 `，A 1.08 in.，D 0.60 in.，E 9/16 in.`），要求前接字段分隔符且后接标点或句尾，避免误伤普通英文冠词或原表行
const SPACE_SINGLE_LETTER_DIM_GLOBAL_RE =
  /(?:[:：,;，；、]\s*)(?:Dimension\s+)?([A-Z])(?:\s*(?:\([^)]{1,60}\)|（[^）]{1,60}）))?\s+([-−–+±]?\d+(?:[ -]\d+\/\d+|\/\d+|\.\d+)?)\s*(in\.?|inch(?:es)?|mm|cm|µm|μm|um)?(?=\s*(?:$|[,;，；、。.)）]))/gu;
// 订货号前列的管径/焊口列（支持 `: / = / 为 / 是` 或空格分隔，如 `Tube OD 1/4 in.`、`Tube OD 为 1/8 in.`、`Weld Size 1/8 in.`）
const BEFORE_DIM_CLAIM_GLOBAL_RE =
  /(?:^|(?:[:：,;，；、([（]|的)\s*)(Tube\s*OD|Socket\s*Weld(?:\s*Size)?|Weld\s*Size|OD)(?:\s*(?:\([^)]{1,45}\)|（[^）]{1,45}）))?(?:\s*(?:[:：=]|为|是)\s*|\s+(?=[-−–+±]?\d))([-−–+±]?\d+(?:[ -]\d+\/\d+|\/\d+|\.\d+)?)\s*(in\.?|inch(?:es)?|mm|cm|µm|μm|um)?(?=\s|$|[,;，；、。.)）])/giu;
const FLAT_DIM_ANCHOR_HDR_RE = /^(?:number|ordering\s*number|part\s*number|part\s*no\.?|model|code)$/iu;
const FLAT_DIM_UNIT_BANNER_RE = /\bDimensions\s*,\s*(in\.?|inch(?:es)?|mm|cm|µm|μm|um)\b/iu;
const FLAT_DIM_VALUE_CELL_RE = /^[-−–+±]?\d+(?:\/\d+|\.\d+)?(?:[ -]\d+\/\d+)?$/u;
const FLAT_DIM_CALLOUT_CELL_RE = /^[A-Z]$/u;

function splitFlatDimCells(line: string): FlatCellSpan[] {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
  const cells: FlatCellSpan[] = [];
  const push = (s0: number, e0: number) => {
    let s = s0;
    let e = e0;
    while (s < e && /\s/u.test(clean[s] ?? '')) s += 1;
    while (e > s && /\s/u.test(clean[e - 1] ?? '')) e -= 1;
    if (e > s) cells.push({ text: clean.slice(s, e), start: s, end: e });
  };
  FLAT_DIM_COL_SPLIT_RE.lastIndex = 0;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = FLAT_DIM_COL_SPLIT_RE.exec(clean)) !== null) {
    push(lastEnd, m.index);
    lastEnd = m.index + m[0].length;
  }
  push(lastEnd, clean.length);
  return cells;
}

function normalizeDimUnit(raw?: string): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase().replace(/\.$/u, '');
  if (lower === 'in' || lower === 'inch' || lower === 'inches') return 'in';
  if (lower === 'µm' || lower === 'μm' || lower === 'um') return 'um';
  return lower;
}

function parseDimNumeric(raw: string): number | null {
  const cleaned = raw.trim().replace(/[−–]/gu, '-');
  const mixed = /^(-?\d+)[ -](\d+)\/(\d+)$/u.exec(cleaned);
  if (mixed) {
    const den = Number(mixed[3]);
    if (!den) return null;
    const whole = Number(mixed[1]);
    const frac = Number(mixed[2]) / den;
    return whole < 0 ? whole - frac : whole + frac;
  }
  const frac = /^(-?\d+)\/(\d+)$/u.exec(cleaned);
  if (frac) {
    const den = Number(frac[2]);
    return den ? Number(frac[1]) / den : null;
  }
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function dimValuesMatch(claimedRaw: string, cellRaw: string): boolean {
  if (claimedRaw.trim() === cellRaw.trim()) return true;
  const a = parseDimNumeric(claimedRaw);
  const b = parseDimNumeric(cellRaw);
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-4);
}

/** 提取陈述中全部扁平尺寸表列绑定（支持单字段、多字段复合句、字母列加括号/破折号说明、中文列陈述及空格分隔列绑定）。 */
export function extractFlatDimensionFieldClaims(statement: string): FlatDimClaimSpec[] {
  if (!statement || statement.includes(RAW_MERGED_ROW_MARKER)) return [];
  const specs: FlatDimClaimSpec[] = [];
  const seen = new Set<string>();
  const add = (spec: FlatDimClaimSpec) => {
    const key = `${spec.kind}|${spec.colKey}|${spec.rawValue.trim()}|${spec.unit ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push(spec);
  };

  BEFORE_DIM_CLAIM_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BEFORE_DIM_CLAIM_GLOBAL_RE.exec(statement)) !== null) {
    const rawLabel = m[1]!.toLowerCase().replace(/\s+/gu, ' ');
    const colKey = rawLabel.includes('weld') ? 'size' : 'od';
    add({
      kind: 'before',
      colKey,
      rawValue: m[2]!,
      unit: normalizeDimUnit(m[3]),
    });
  }

  SINGLE_LETTER_DIM_SEP_GLOBAL_RE.lastIndex = 0;
  while ((m = SINGLE_LETTER_DIM_SEP_GLOBAL_RE.exec(statement)) !== null) {
    add({
      kind: 'after',
      colKey: m[1]!.toUpperCase(),
      rawValue: m[2]!,
      unit: normalizeDimUnit(m[3]),
    });
  }

  ZH_SINGLE_LETTER_DIM_GLOBAL_RE.lastIndex = 0;
  while ((m = ZH_SINGLE_LETTER_DIM_GLOBAL_RE.exec(statement)) !== null) {
    const letter = (m[1] ?? m[2])!.toUpperCase();
    add({
      kind: 'after',
      colKey: letter,
      rawValue: m[3]!,
      unit: normalizeDimUnit(m[4]),
    });
  }

  SPACE_SINGLE_LETTER_DIM_GLOBAL_RE.lastIndex = 0;
  while ((m = SPACE_SINGLE_LETTER_DIM_GLOBAL_RE.exec(statement)) !== null) {
    add({
      kind: 'after',
      colKey: m[1]!.toUpperCase(),
      rawValue: m[2]!,
      unit: normalizeDimUnit(m[3]),
      looseSpace: true,
    });
  }

  return specs;
}

function findFlatDimensionHeaderAbove(
  lines: readonly string[],
  quoteLineIdx: number,
): {
  readonly headerLineIdx: number;
  readonly headerCells: readonly FlatCellSpan[];
  readonly anchorIdx: number;
  readonly beforeHeaders: readonly string[];
  readonly afterHeaders: readonly { readonly letter: string; readonly span: FlatCellSpan }[];
  readonly tableUnit?: string;
} | null {
  let blankRun = 0;
  let tableUnit: string | undefined;
  for (let i = quoteLineIdx - 1; i >= Math.max(0, quoteLineIdx - 25); i -= 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      blankRun += 1;
      if (blankRun > 1) break;
      continue;
    }
    blankRun = 0;
    const unitMatch = FLAT_DIM_UNIT_BANNER_RE.exec(trimmed);
    if (unitMatch && !tableUnit) {
      tableUnit = normalizeDimUnit(unitMatch[1]);
      continue;
    }
    const cells = splitFlatDimCells(raw);
    if (cells.length < 4) continue;
    const anchorIdx = cells.findIndex((c) => FLAT_DIM_ANCHOR_HDR_RE.test(c.text.replace(FOOTNOTE_STRIP_RE, '').trim()));
    if (anchorIdx < 0) continue;
    const afterRaw = cells.slice(anchorIdx + 1);
    const afterHeaders: Array<{ readonly letter: string; readonly span: FlatCellSpan }> = [];
    let allAfterDimLetters = afterRaw.length >= 2;
    for (const c of afterRaw) {
      const cleaned = c.text.replace(FOOTNOTE_STRIP_RE, '').trim();
      if (/^[A-Z]$/u.test(cleaned)) {
        afterHeaders.push({ letter: cleaned, span: c });
      } else {
        allAfterDimLetters = false;
        break;
      }
    }
    if (!allAfterDimLetters) continue;
    const beforeHeaders: string[] = [];
    for (const c of cells.slice(0, anchorIdx)) {
      const cleaned = c.text.replace(FOOTNOTE_STRIP_RE, '').trim().toLowerCase();
      if (/^[a-z]$/u.test(cleaned)) continue; // 跳过左侧 CAD 图示单字母标注（如 J）
      if (cleaned === 'od' || cleaned.includes('od')) beforeHeaders.push('od');
      else if (cleaned === 'size' || cleaned.includes('weld')) beforeHeaders.push('size');
      else beforeHeaders.push(cleaned);
    }
    return {
      headerLineIdx: i,
      headerCells: cells,
      anchorIdx,
      beforeHeaders,
      afterHeaders,
      tableUnit,
    };
  }
  return null;
}

/**
 * 扁平尺寸规格表（含单字母列头 A/B/D/E/F/J 及合并单元格）的列位置与单位确定性核验：
 * - 完整行（数据列数 === 列头数）：按列一一核对，错列直接拒；
 * - 缺列/合并行（数据列数 < 列头数）：仅在保留真实水平列间距（如 layout 文本）且能唯一对齐表头列中心时放行；
 *   若上游已折叠多空格导致列归属无法证明，则拒绝不确定的列绑定（由上层保留原表行作为待核对证据）。
 * 返回 `null` 表示非此类扁平尺寸表陈述，交由常规核验链路继续处理。
 */
export function verifyFlatDimensionColumnClaim(input: {
  readonly statement: string;
  readonly quote: string;
  readonly contextText: string;
  readonly quoteStartChar: number;
  readonly quoteEndChar: number;
}): { readonly status: 'verified' | 'rejected' | 'ambiguous_merged_row' | 'not_applicable' } {
  const { statement, quote, contextText, quoteStartChar } = input;
  if (!contextText || quote.includes('|') || statement.includes(RAW_MERGED_ROW_MARKER)) {
    return { status: 'not_applicable' };
  }

  const rawSpecs = extractFlatDimensionFieldClaims(statement);
  if (rawSpecs.length === 0) return { status: 'not_applicable' };

  const lines = contextText.split('\n');
  let offset = 0;
  let quoteLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const lineEnd = offset + lines[i]!.length;
    if (quoteStartChar >= offset && quoteStartChar <= lineEnd) {
      quoteLineIdx = i;
      break;
    }
    offset = lineEnd + 1;
  }
  if (quoteLineIdx < 0) return { status: 'not_applicable' };

  const header = findFlatDimensionHeaderAbove(lines, quoteLineIdx);
  if (!header) return { status: 'not_applicable' };

  const headerAfterLetters = new Set(header.afterHeaders.map((h) => h.letter));
  // 空格分隔的宽松列绑定仅在命中当前表头字母列或带长度单位时纳入核对，防止无关正文词被误拦
  const specs = rawSpecs.filter(
    (s) => !s.looseSpace || s.kind === 'before' || headerAfterLetters.has(s.colKey) || s.unit !== undefined,
  );
  if (specs.length === 0) return { status: 'not_applicable' };

  const rowLine = lines[quoteLineIdx]!;
  const stmtIds = extractProductIdentifiers(statement);
  const rowIds = extractProductIdentifiers(rowLine);
  const quoteIds = extractProductIdentifiers(quote);
  if (stmtIds.size > 0) {
    for (const id of stmtIds) {
      if (!rowIds.has(id) || !quoteIds.has(id)) {
        return { status: 'rejected' };
      }
    }
  }

  const rowCells = splitFlatDimCells(rowLine);
  const rowAnchorIdx = rowCells.findIndex((c) => extractProductIdentifiers(c.text).size > 0);
  if (rowAnchorIdx < 0) {
    // 孤立合并值行（如 `D  0.09`）缺乏本行订货号归属，禁止放行确定字段绑定
    return { status: 'rejected' };
  }

  const valueBefore = rowCells
    .slice(0, rowAnchorIdx)
    .filter((c) => !FLAT_DIM_CALLOUT_CELL_RE.test(c.text) && FLAT_DIM_VALUE_CELL_RE.test(c.text));
  const afterCells = rowCells
    .slice(rowAnchorIdx + 1)
    .filter((c) => FLAT_DIM_VALUE_CELL_RE.test(c.text));

  // 缺列（合并单元格）场景：仅当表头与数据行保留真实水平宽空白（如 pdftotext -layout，最大列间距 ≥ 4 空格）时按水平列坐标精确对齐
  let alignedCollapsedMap: Map<number, FlatCellSpan> | null | undefined;
  const resolveCollapsedMap = (): Map<number, FlatCellSpan> | null => {
    if (alignedCollapsedMap !== undefined) return alignedCollapsedMap;
    let maxHeaderGap = 0;
    for (let i = 1; i < header.afterHeaders.length; i += 1) {
      maxHeaderGap = Math.max(
        maxHeaderGap,
        header.afterHeaders[i]!.span.start - header.afterHeaders[i - 1]!.span.end,
      );
    }
    let maxRowGap = 0;
    for (let i = 1; i < afterCells.length; i += 1) {
      maxRowGap = Math.max(maxRowGap, afterCells[i]!.start - afterCells[i - 1]!.end);
    }
    if (maxHeaderGap < 4 || maxRowGap < 4) {
      alignedCollapsedMap = null;
      return null;
    }
    const mappedByCol = new Map<number, FlatCellSpan>();
    let minHeaderIdx = 0;
    for (const cell of afterCells) {
      const cellCenter = (cell.start + cell.end) / 2;
      let bestH = -1;
      let bestDist = Infinity;
      for (let h = minHeaderIdx; h < header.afterHeaders.length; h += 1) {
        const hSpan = header.afterHeaders[h]!.span;
        const hCenter = (hSpan.start + hSpan.end) / 2;
        const dist = Math.abs(cellCenter - hCenter);
        if (dist < bestDist) {
          bestDist = dist;
          bestH = h;
        }
      }
      if (bestH < 0) {
        alignedCollapsedMap = null;
        return null;
      }
      const prevGap =
        bestH > 0
          ? header.afterHeaders[bestH]!.span.start - header.afterHeaders[bestH - 1]!.span.end
          : 10;
      const nextGap =
        bestH + 1 < header.afterHeaders.length
          ? header.afterHeaders[bestH + 1]!.span.start - header.afterHeaders[bestH]!.span.end
          : 10;
      const tolerance = Math.max(5, Math.min(prevGap, nextGap) * 0.65);
      if (bestDist > tolerance) {
        alignedCollapsedMap = null;
        return null;
      }
      mappedByCol.set(bestH, cell);
      minHeaderIdx = bestH + 1;
    }
    alignedCollapsedMap = mappedByCol;
    return mappedByCol;
  };

  let hasAmbiguous = false;
  for (const spec of specs) {
    // 单位冲突直接拒绝（如 Dimensions, in. 表被写成 mm）
    if (header.tableUnit && spec.unit && header.tableUnit !== spec.unit) {
      return { status: 'rejected' };
    }

    if (spec.kind === 'before') {
      if (header.beforeHeaders.length === 0 || valueBefore.length !== header.beforeHeaders.length) {
        hasAmbiguous = true;
        continue;
      }
      const targetIdx = header.beforeHeaders.indexOf(spec.colKey);
      if (targetIdx < 0 || targetIdx >= valueBefore.length) return { status: 'rejected' };
      if (!dimValuesMatch(spec.rawValue, valueBefore[targetIdx]!.text)) {
        return { status: 'rejected' };
      }
      continue;
    }

    // afterHeaders: A / B / D / E / F / J ...
    const targetColPos = header.afterHeaders.findIndex((h) => h.letter === spec.colKey);
    if (targetColPos < 0) return { status: 'rejected' };

    if (afterCells.length === header.afterHeaders.length) {
      if (!dimValuesMatch(spec.rawValue, afterCells[targetColPos]!.text)) {
        return { status: 'rejected' };
      }
      continue;
    }

    if (afterCells.length > header.afterHeaders.length) {
      return { status: 'rejected' };
    }

    const mapped = resolveCollapsedMap();
    if (!mapped) {
      hasAmbiguous = true;
      continue;
    }
    const matchedCell = mapped.get(targetColPos);
    if (!matchedCell || !dimValuesMatch(spec.rawValue, matchedCell.text)) {
      return { status: 'rejected' };
    }
  }

  if (hasAmbiguous) {
    return { status: 'ambiguous_merged_row' };
  }

  // 防多子句夹带幻觉数值/单位（如合法尺寸后私自拼接 `999 V` 或不存在的英寸值）
  if (!inchValuesMatchQuote(statement, quote)) {
    return { status: 'rejected' };
  }
  const stmtQs = extractQuantities(statement);
  if (stmtQs.length > 0) {
    const quoteQs = extractQuantities(quote, contextText);
    const verifiedLengthQs = specs
      .flatMap((sp) => {
        const u = sp.unit ?? header.tableUnit;
        return u ? extractQuantities(`${sp.rawValue} ${u}`) : [];
      });
    for (const sq of stmtQs) {
      if (quoteQs.some((qq) => quantitiesMatch(sq, qq))) continue;
      if (sq.dimension === 'length' && verifiedLengthQs.some((vq) => quantitiesMatch(sq, vq))) continue;
      return { status: 'rejected' };
    }
  }

  return { status: 'verified' };
}

const INCH_VALUE_IN_STATEMENT_RE =
  /(?<![A-Za-z0-9./-])(\d+(?:-\d+\/\d+|\/\d+|\.\d+)?)\s*(?:in\.?|inch(?:es)?)(?=$|[\s,.;:)\]）】。，；、])/giu;
const NUMERIC_OR_FRAC_TOKEN_RE = /(?<![A-Za-z0-9./-])\d+(?:-\d+\/\d+|\/\d+|\.\d+)?(?![A-Za-z0-9./-])/gu;

/** 核验陈述中显式带英寸单位（`in.` / `inch`）的数值/分数是否在所引原文中逐个存在，补齐通用量纲库不含 `in` 时的缺口。 */
function inchValuesMatchQuote(statement: string, quote: string): boolean {
  INCH_VALUE_IN_STATEMENT_RE.lastIndex = 0;
  const claimed: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = INCH_VALUE_IN_STATEMENT_RE.exec(statement)) !== null) {
    claimed.push(m[1]!);
  }
  if (claimed.length === 0) return true;
  const quoteTokens = quote.match(NUMERIC_OR_FRAC_TOKEN_RE) ?? [];
  if (quoteTokens.length === 0) return false;
  return claimed.every((val) => quoteTokens.some((qt) => dimValuesMatch(val, qt)));
}

function lineIndexAtChar(text: string, charOffset: number): number {
  let lineIdx = 0;
  const limit = Math.min(charOffset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) lineIdx += 1;
  }
  return lineIdx;
}

function recordAmbiguousMergedRowAnchor(
  collector: Map<string, ProductEvidenceAnchor> | undefined,
  anchor: ProductEvidenceAnchor,
): void {
  if (!collector) return;
  const lineIdx = lineIndexAtChar(anchor.chunk.text, anchor.quoteStartChar);
  const key = `${anchor.chunk.seq}:L${lineIdx}`;
  const prev = collector.get(key);
  if (!prev || anchor.located.quote.length > prev.located.quote.length) {
    collector.set(key, anchor);
  }
}

const CONDITION_TOKENS_RE =
  /\b(input|output|operating|storage|ambient|continuous|peak|surge|nominal|typical|min|max|minimum|maximum|primary|secondary|ac|dc|rms|idle|standby|no-?load|full-?load|pitch)\b|输入|输出|工作|存储|储存|连续|峰值|标称|典型|最小|最大/giu;
const EXPLICIT_FIELD_LABEL_RE =
  /^(?:[^:：]{1,80}[:：]\s*)?([A-Za-z][A-Za-z0-9\s/()._-]{0,40}|[\u4e00-\u9fff]{2,20})\s*[:：=]\s*(.+)$/u;
const FILLER_FIELD_WORDS_RE = /^(?:rated|rating|spec|specification|value|param|parameter)$/iu;

function extractConditionTokens(text: string): string[] {
  const hits = text.toLowerCase().match(CONDITION_TOKENS_RE) ?? [];
  const norm = hits.map((h) => {
    if (h === '输入') return 'input';
    if (h === '输出') return 'output';
    if (h === '工作') return 'operating';
    if (h === '存储' || h === '储存') return 'storage';
    if (h === 'minimum') return 'min';
    if (h === 'maximum') return 'max';
    return h.replace(/\s+/gu, '');
  });
  return [...new Set(norm)].sort();
}

function extractExplicitFieldLabelForDedup(statement: string, models: ReadonlySet<string>): string {
  const colonIdx = statement.indexOf(':');
  const cnColonIdx = statement.indexOf('：');
  const firstSep =
    colonIdx >= 0 && cnColonIdx >= 0 ? Math.min(colonIdx, cnColonIdx) : Math.max(colonIdx, cnColonIdx);
  if (firstSep < 0) {
    ZH_SINGLE_LETTER_DIM_GLOBAL_RE.lastIndex = 0;
    const zhDim = ZH_SINGLE_LETTER_DIM_GLOBAL_RE.exec(statement);
    if (zhDim) return `dim:${(zhDim[1] ?? zhDim[2])!.toLowerCase()}`;
    return '';
  }
  const rest = statement.slice(firstSep + 1).trim();
  const secondMatch = EXPLICIT_FIELD_LABEL_RE.exec(rest);
  if (secondMatch) {
    const label = secondMatch[1]!.trim().toLowerCase().replace(/\s+/gu, ' ');
    if (label && !FILLER_FIELD_WORDS_RE.test(label) && !models.has(label.toUpperCase())) {
      return label;
    }
  }
  const prefix = statement.slice(0, firstSep).trim();
  const prefixModels = extractProductIdentifiers(prefix);
  if (prefixModels.size === 0 && !FILLER_FIELD_WORDS_RE.test(prefix)) {
    const cleaned = prefix.toLowerCase().replace(/\s+/gu, ' ');
    if (cleaned.length <= 40) return cleaned;
  }
  return '';
}

/**
 * 候选事实跨分块语义去重键：按 `(sourceKind, type, 型号集合, 显式参数名, 条件词, 规范化数值集合)` 折叠同义重复
 * （如同一页多块或同块内 `ZX100 rated 12 V` 与 `ZX100: 12 V` 折叠为 1 条），同时绝不误折叠不同字段（Tube OD vs Weld Size）
 * 或不同条件（input 12 V vs output 24 V）。
 */
export function computeClaimCandidateSemanticKey(input: {
  readonly type: string;
  readonly statement: string;
  readonly sourceKind?: ChunkSourceKind;
}): string {
  const sourceTag = input.sourceKind ?? 'text_layer';
  const models = [...extractProductIdentifiers(input.statement)].sort();
  const rawRowMarkerIdx = input.statement.indexOf(RAW_MERGED_ROW_MARKER);
  if (rawRowMarkerIdx >= 0) {
    const tail = input.statement
      .slice(rawRowMarkerIdx + RAW_MERGED_ROW_MARKER.length)
      .replace(/^[:：\s]+/u, '')
      .toLowerCase()
      .replace(/[\s\u00A0]+/gu, ' ')
      .trim();
    return `rawrow|${sourceTag}|${models.join(',')}|${tail}`;
  }
  const conds = extractConditionTokens(input.statement);
  const fieldLabel = extractExplicitFieldLabelForDedup(input.statement, new Set(models));
  const qs = extractQuantities(input.statement);
  if (qs.length > 0) {
    const qtySig = qs
      .map((q) => `${q.dimension}:${Number(q.value.toPrecision(6))}`)
      .sort()
      .join(',');
    return `q|${sourceTag}|${input.type}|${models.join(',')}|${fieldLabel}|${conds.join(',')}|${qtySig}`;
  }
  const dimSpecs = extractFlatDimensionFieldClaims(input.statement);
  if (dimSpecs.length === 1) {
    const dimSpec = dimSpecs[0]!;
    const num = parseDimNumeric(dimSpec.rawValue);
    const valSig = num !== null ? String(Number(num.toPrecision(6))) : dimSpec.rawValue;
    return `d|${sourceTag}|${input.type}|${models.join(',')}|${dimSpec.colKey}|${dimSpec.unit ?? ''}|${valSig}`;
  }
  if (dimSpecs.length > 1) {
    const multiSig = dimSpecs
      .map((ds) => {
        const num = parseDimNumeric(ds.rawValue);
        const valSig = num !== null ? String(Number(num.toPrecision(6))) : ds.rawValue;
        return `${ds.colKey}:${ds.unit ?? ''}:${valSig}`;
      })
      .sort()
      .join(';');
    return `dm|${sourceTag}|${input.type}|${models.join(',')}|${multiSig}`;
  }
  const normText = input.statement
    .toLowerCase()
    .replace(/[\s\u00A0]+/gu, ' ')
    .trim();
  return `t|${sourceTag}|${input.type}|${models.join(',')}|${normText}`;
}

function clampMaxCandidates(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) return DEFAULT_MAX_CANDIDATES;
  // Internal automatic ingestion explicitly requests all grounded facts in this bounded chunk.
  return raw === Number.MAX_SAFE_INTEGER ? raw : Math.min(raw, HARD_MAX_CANDIDATES);
}

/** 零幻觉确定性抽取：仅产出可由服务端 UTF-8 字节边界 100% 复核的候选 Claim。 */
export function extractDeterministicDocumentClaims(
  chunkText: string,
  opts?: {
    maxCandidates?: number;
    headingPath?: readonly string[];
    sourceKind?: ChunkSourceKind;
    pageNumber?: number;
    pageImageSha256?: string;
  },
): ExtractedDocumentClaimCandidate[] {
  const limit = clampMaxCandidates(opts?.maxCandidates);
  const segments = splitVerbatimSegments(chunkText);
  const seen = new Set<string>();
  const out: ExtractedDocumentClaimCandidate[] = [];
  const chunkBytes = Buffer.from(chunkText, 'utf8');

  for (const seg of segments) {
    if (out.length >= limit) break;
    const matched = classifySegment(seg.text);
    if (!matched) continue;
    const located = locateQuoteByteRange(chunkText, seg.text, seg.byteOffset);
    if (!located) continue;
    const statement = normalizeStatement(located.quote);
    if (!validDocumentClaimStatement(statement)) continue;
    if (located.quote.includes('|')) {
      const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
      const quoteEndChar = quoteStartChar + located.quote.length;
      const cells = located.quote.split('|').filter((cell) => /\d/u.test(cell));
      if (
        cells.length > 1 &&
        !extractProductIdentifiers(statement).size &&
        isMultiModelMarkdownTableQuote(chunkText, quoteStartChar, quoteEndChar)
      ) {
        continue;
      }
      if (
        !isClaimGroundedInQuote({
          statement,
          quote: located.quote,
          contextText: chunkText,
          quoteStartChar,
          quoteEndChar,
          ...(opts?.headingPath ? { headingPath: opts.headingPath } : {}),
        })
      ) {
        continue;
      }
    }
    const dedupKey = `${matched.type}:${located.quoteDigest}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const { extractionSource, confidence } = resolveExtractionSourceAndConfidence(
      opts?.sourceKind,
      'deterministic',
      matched.confidence,
    );
    out.push({
      type: matched.type,
      statement,
      quote: located.quote,
      quoteStartByte: located.quoteStartByte,
      quoteEndByte: located.quoteEndByte,
      quoteDigest: located.quoteDigest,
      confidence,
      extractionSource,
      ...(opts?.sourceKind ? { sourceKind: opts.sourceKind } : {}),
      ...(opts?.pageNumber !== undefined ? { pageNumber: opts.pageNumber } : {}),
      ...(opts?.pageImageSha256 ? { pageImageSha256: opts.pageImageSha256 } : {}),
    });
  }
  return out;
}

function clampConfidence(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0.8;
  return Math.max(0.1, Math.min(1, raw));
}

/**
 * 合并可选模型建议与确定性抽取候选；
 * 所有模型建议必须通过 type/statement 契约、`locateQuoteByteRange` 服务端原句字节复核、
 * 订货号/扁平尺寸表列归属核验及来源隔离（识图转写标为 `vision_transcribed` 而非 `model_verified`），
 * 未锚定在原文或列归属不确定的建议一律丢弃并计入 `droppedModelSuggestions`。
 */
export function proposeDocumentClaimCandidates(
  chunkText: string,
  modelSuggestions: readonly ModelClaimSuggestion[] = [],
  opts?: {
    maxCandidates?: number;
    headingPath?: readonly string[];
    skipDeterministic?: boolean;
    sourceKind?: ChunkSourceKind;
    pageNumber?: number;
    pageImageSha256?: string;
  },
): ProposalResult {
  const limit = clampMaxCandidates(opts?.maxCandidates);
  const seen = new Set<string>();
  const seenSemantic = new Set<string>();
  const candidates: ExtractedDocumentClaimCandidate[] = [];
  let droppedModelSuggestions = 0;
  const chunkBytes = Buffer.from(chunkText, 'utf8');
  const chunkOrderingCodes = extractCatalogOrderingCodes(chunkText);
  const headingOrderingCodes = opts?.headingPath
    ? extractCatalogOrderingCodes(opts.headingPath.join(' '))
    : new Set<string>();
  const ambiguousMergedRows = new Map<
    string,
    {
      readonly located: LocatedQuoteRange;
      readonly modelLabel: string;
      readonly confidence?: number;
      readonly sourceKind?: ChunkSourceKind;
      readonly pageNumber?: number;
      readonly pageImageSha256?: string;
    }
  >();

  for (const suggestion of modelSuggestions) {
    if (!validDocumentClaimType(suggestion.type) || !validDocumentClaimStatement(suggestion.statement)) {
      droppedModelSuggestions += 1;
      continue;
    }
    // A translated organization name can point at another company even when every
    // number matches. Keep the quoted original when no Han spelling is attested.
    const keepOriginal = suggestion.type === 'company_fact'
      && /\p{Script=Han}/u.test(suggestion.statement)
      && !/\p{Script=Han}/u.test(suggestion.quote)
      && /\b[A-Z][A-Za-z&.-]+(?:\s+[A-Z][A-Za-z&.-]+){0,4}\s+(?:Technology|Technologies|Group|Corporation|Limited|Inc|Ltd|GmbH)\b/u.test(suggestion.quote)
      && validDocumentClaimStatement(suggestion.quote);
    const statement = normalizeStatement(keepOriginal ? suggestion.quote : suggestion.statement);
    const stmtOrderingCodes = extractCatalogOrderingCodes(statement);
    let groundedLocation: LocatedQuoteRange | null = null;
    let ambiguousLocation: { readonly located: LocatedQuoteRange; readonly lineIdx: number } | null = null;
    let searchFrom = 0;
    while (searchFrom < chunkBytes.length) {
      const located = locateQuoteByteRange(chunkText, suggestion.quote, searchFrom);
      if (!located) break;
      const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
      const quoteEndChar = quoteStartChar + located.quote.length;

      // 1) 订货号隔离：声明含特定订货号（如 -200-1-0157 / SS-6M0-7-2RP）时，若分块存在多订货号或前缀未出现，引文必须命中该精确订货号
      let orderingOk = true;
      if (stmtOrderingCodes.size > 0) {
        const quoteOrderingCodes = extractCatalogOrderingCodes(located.quote);
        for (const code of stmtOrderingCodes) {
          if (!chunkOrderingCodes.has(code) && !headingOrderingCodes.has(code)) {
            orderingOk = false;
            break;
          }
          if (chunkOrderingCodes.size >= 2 && !quoteOrderingCodes.has(code) && !headingOrderingCodes.has(code)) {
            orderingOk = false;
            break;
          }
        }
      }

      if (orderingOk) {
        // 2) 扁平尺寸规格表列位置与单位确定性核验（拦截合并单元格错列与孤立无主行）
        const flatDimCheck = verifyFlatDimensionColumnClaim({
          statement,
          quote: located.quote,
          contextText: chunkText,
          quoteStartChar,
          quoteEndChar,
        });
        if (flatDimCheck.status === 'verified') {
          groundedLocation = located;
          break;
        }
        if (flatDimCheck.status === 'ambiguous_merged_row') {
          if (!ambiguousLocation || located.quote.length > ambiguousLocation.located.quote.length) {
            ambiguousLocation = { located, lineIdx: lineIndexAtChar(chunkText, quoteStartChar) };
          }
        } else if (
          flatDimCheck.status === 'not_applicable' &&
          inchValuesMatchQuote(statement, located.quote) &&
          isClaimGroundedInQuote({
            statement,
            quote: located.quote,
            contextText: chunkText,
            quoteStartChar,
            quoteEndChar,
            ...(opts?.headingPath ? { headingPath: opts.headingPath } : {}),
          })
        ) {
          groundedLocation = located;
          break;
        }
      }
      searchFrom = located.quoteStartByte + 1;
    }
    if (!groundedLocation) {
      droppedModelSuggestions += 1;
      if (ambiguousLocation) {
        const rowKey = `L${ambiguousLocation.lineIdx}`;
        const prev = ambiguousMergedRows.get(rowKey);
        if (!prev || ambiguousLocation.located.quote.length > prev.located.quote.length) {
          const anchorCellText = splitFlatDimCells(ambiguousLocation.located.quote).find(
            (c) => extractProductIdentifiers(c.text).size > 0,
          )?.text;
          const orderingIds = [...extractCatalogOrderingCodes(ambiguousLocation.located.quote)];
          const stmtIds = [...extractProductIdentifiers(statement)];
          const modelLabel = anchorCellText ?? orderingIds[0] ?? stmtIds[0] ?? '';
          ambiguousMergedRows.set(rowKey, {
            located: ambiguousLocation.located,
            modelLabel,
            confidence: suggestion.confidence,
            sourceKind: suggestion.sourceKind ?? opts?.sourceKind,
            pageNumber: suggestion.pageNumber ?? opts?.pageNumber,
            pageImageSha256: suggestion.pageImageSha256 ?? opts?.pageImageSha256,
          });
        }
      }
      continue;
    }
    const effectiveSourceKind = suggestion.sourceKind ?? opts?.sourceKind;
    const effectivePageNumber = suggestion.pageNumber ?? opts?.pageNumber;
    const effectiveImageSha = suggestion.pageImageSha256 ?? opts?.pageImageSha256;
    const dedupKey = `${suggestion.type}:${groundedLocation.quoteDigest}:${statement.toLowerCase()}`;
    const semanticKey = computeClaimCandidateSemanticKey({
      type: suggestion.type,
      statement,
      sourceKind: effectiveSourceKind,
    });
    if (seen.has(dedupKey) || seenSemantic.has(semanticKey) || candidates.length >= limit) continue;
    seen.add(dedupKey);
    seenSemantic.add(semanticKey);
    const { extractionSource, confidence } = resolveExtractionSourceAndConfidence(
      effectiveSourceKind,
      'model_verified',
      suggestion.confidence,
    );
    candidates.push({
      type: suggestion.type,
      statement,
      quote: groundedLocation.quote,
      quoteStartByte: groundedLocation.quoteStartByte,
      quoteEndByte: groundedLocation.quoteEndByte,
      quoteDigest: groundedLocation.quoteDigest,
      confidence,
      extractionSource,
      ...(effectiveSourceKind ? { sourceKind: effectiveSourceKind } : {}),
      ...(effectivePageNumber !== undefined ? { pageNumber: effectivePageNumber } : {}),
      ...(effectiveImageSha ? { pageImageSha256: effectiveImageSha } : {}),
    });
  }

  // 显式声明命中折叠合并单元格行时，同样保留去重后的原表行待人工核对（绝不放行不确定的列绑定）
  for (const row of ambiguousMergedRows.values()) {
    if (candidates.length >= limit) break;
    const rawRowStatement = normalizeStatement(
      row.modelLabel
        ? `${row.modelLabel}: ${RAW_MERGED_ROW_MARKER}: ${row.located.quote}`
        : `${RAW_MERGED_ROW_MARKER}: ${row.located.quote}`,
    );
    if (!validDocumentClaimStatement(rawRowStatement)) continue;
    const dedupKey = `param:${row.located.quoteDigest}:${rawRowStatement.toLowerCase()}`;
    const semanticKey = computeClaimCandidateSemanticKey({
      type: 'param',
      statement: rawRowStatement,
      sourceKind: row.sourceKind,
    });
    if (seen.has(dedupKey) || seenSemantic.has(semanticKey)) continue;
    seen.add(dedupKey);
    seenSemantic.add(semanticKey);
    const { extractionSource, confidence } = resolveExtractionSourceAndConfidence(
      row.sourceKind,
      'model_verified',
      row.confidence,
    );
    candidates.push({
      type: 'param',
      statement: rawRowStatement,
      quote: row.located.quote,
      quoteStartByte: row.located.quoteStartByte,
      quoteEndByte: row.located.quoteEndByte,
      quoteDigest: row.located.quoteDigest,
      confidence,
      extractionSource,
      ...(row.sourceKind ? { sourceKind: row.sourceKind } : {}),
      ...(row.pageNumber !== undefined ? { pageNumber: row.pageNumber } : {}),
      ...(row.pageImageSha256 ? { pageImageSha256: row.pageImageSha256 } : {}),
    });
  }

  if (!opts?.skipDeterministic) {
    for (const det of extractDeterministicDocumentClaims(chunkText, {
      maxCandidates: limit,
      ...(opts?.headingPath ? { headingPath: opts.headingPath } : {}),
      ...(opts?.sourceKind ? { sourceKind: opts.sourceKind } : {}),
      ...(opts?.pageNumber !== undefined ? { pageNumber: opts.pageNumber } : {}),
      ...(opts?.pageImageSha256 ? { pageImageSha256: opts.pageImageSha256 } : {}),
    })) {
      if (candidates.length >= limit) break;
      const dedupKey = `${det.type}:${det.quoteDigest}:${det.statement.toLowerCase()}`;
      const semanticKey = computeClaimCandidateSemanticKey({
        type: det.type,
        statement: det.statement,
        sourceKind: det.sourceKind,
      });
      if (seen.has(dedupKey) || seenSemantic.has(semanticKey)) continue;
      seen.add(dedupKey);
      seenSemantic.add(semanticKey);
      candidates.push(det);
    }
  }

  return { candidates, droppedModelSuggestions };
}

interface ProductEvidenceAnchor {
  readonly chunk: GroundedDocumentChunkInput;
  readonly located: LocatedQuoteRange;
  readonly quoteStartChar: number;
  readonly quoteEndChar: number;
  readonly headingPath?: readonly string[];
}

interface IndexedChunkLine {
  readonly text: string;
  readonly startChar: number;
  readonly endChar: number;
  readonly isTableLine: boolean;
  readonly hasDigit: boolean;
  readonly hasMultiSpace: boolean;
  readonly hasSlash: boolean;
  readonly isPureBareNum: boolean;
  readonly hasLetterSpaced: boolean;
  readonly lineModels: ReadonlySet<string>;
  directQuantities?: readonly NormalizedQuantity[];
  directDimensions?: ReadonlySet<string>;
  bareNumbers?: readonly number[];
}

interface ParsedNumericSpecTableRow {
  readonly directQs: readonly NormalizedQuantity[];
  readonly bare: readonly number[];
  readonly synthCols: ReadonlyArray<{
    readonly synthQs: readonly NormalizedQuantity[];
    readonly condQs: readonly NormalizedQuantity[];
    readonly condBare: readonly number[];
  }>;
}

interface ParsedNumericSpecTable {
  readonly rows: readonly ParsedNumericSpecTableRow[];
}

interface IndexedChunk {
  readonly chunk: GroundedDocumentChunkInput;
  readonly headingPath?: readonly string[];
  readonly headingText: string;
  readonly headingKey: string;
  readonly isSeriesHeading: boolean;
  readonly lowerFullText: string;
  readonly headingModels: ReadonlySet<string>;
  readonly chunkModels: ReadonlySet<string>;
  readonly allModels: ReadonlySet<string>;
  readonly lines: readonly IndexedChunkLine[];
  readonly hasPipe: boolean;
  readonly hasLetterSpacedLine: boolean;
  readonly hasPureBareNumLine: boolean;
  readonly euroCommaContext: boolean;
  readonly resolvedDrawingUnit: string | null;
  chunkBytes?: Buffer;
  numericSpecTables?: readonly ParsedNumericSpecTable[];
}

interface IndexedDocument {
  readonly chunks: readonly IndexedChunk[];
  readonly chunksByHeadingKey: ReadonlyMap<string, readonly IndexedChunk[]>;
  readonly verticalSeqChunks: readonly IndexedChunk[];
  readonly letterSpacedChunks: readonly IndexedChunk[];
  readonly pipeChunks: readonly IndexedChunk[];
  readonly drawingUnitChunks: readonly IndexedChunk[];
  readonly multiLineChunks: readonly IndexedChunk[];
  readonly lineQtyCache: Map<string, readonly NormalizedQuantity[]>;
  readonly lineBareCache: Map<string, readonly number[]>;
  readonly lineModelCache: Map<string, ReadonlySet<string>>;
}

interface ProductGroundingContext {
  readonly productName: string;
  readonly pModels: ReadonlySet<string>;
  readonly pModelsArr: readonly string[];
  readonly evidenceAnchors: readonly ProductEvidenceAnchor[];
  readonly primaryEvidenceLocated: boolean;
  readonly locatedEvidences: readonly string[];
  readonly conflictingChunks: ReadonlySet<IndexedChunk>;
  readonly sharedSectionChunks: ReadonlySet<IndexedChunk>;
  readonly ambiguousMergedRowAnchors: Map<string, ProductEvidenceAnchor>;
  readonly clauseCache: Map<
    string,
    { readonly grounded: boolean; readonly anchor: ProductEvidenceAnchor | null; readonly rejectedByFlatDim?: boolean }
  >;
}

const MARKDOWN_SEP_LINE_RE = /^[\s|:-]+$/u;
const SERIES_HEADING_RE = /\bseries\b|系列|共用/iu;
const HAS_DIGIT_RE = /\d/u;
const HAS_MULTI_SPACE_RE = /[ \t]{2,}/u;
const EURO_COMMA_DOC_LANG_RE =
  /[äöüßÄÖÜ]|\b(?:Breite|Länge|Laenge|Höhe|Hoehe|Tiefe|Durchmesser|Gewicht|Genauigkeit|Toleranz|Messbereich|Auflösung|Teilung|Steigung|Leistung|Spannung|Strom|Drehzahl|Temperatur|Druck|Klasse|Bereich|Abmessung|Präzision|Ausführung|largeur|longueur|hauteur|diamètre|précision|poids)\b/iu;
const EURO_COMMA_UNAMBIG_RE = /(?:^|[^\d,])(?:0,\d+|\d+,\d{1,2})(?!\d)/u;
const PRODUCT_NAME_STOP_WORDS = new Set([
  'series', 'family', 'accessories', 'accessory', 'type', 'model', 'models', 'system', 'systems',
  'unit', 'units', 'product', 'products', 'the', 'and', 'for', 'with', 'from', 'ring', 'rings',
  'stage', 'stages', 'drive', 'drives', 'motor', 'motors', 'power', 'supply', 'supplies',
  'switch', 'switching', 'ac', 'dc', 'industrial', 'digital', 'analog', 'linear', 'rotary',
]);

function isEuroCommaChunkText(text: string): boolean {
  if (/\d\.\d/u.test(text)) return false;
  return EURO_COMMA_UNAMBIG_RE.test(text) || EURO_COMMA_DOC_LANG_RE.test(text);
}

function getChunkBytes(ic: IndexedChunk): Buffer {
  if (!ic.chunkBytes) {
    ic.chunkBytes = Buffer.from(ic.chunk.text, 'utf8');
  }
  return ic.chunkBytes;
}

function getLineQuantities(
  doc: IndexedDocument,
  ic: IndexedChunk,
  line: IndexedChunkLine,
): readonly NormalizedQuantity[] {
  if (line.directQuantities !== undefined) return line.directQuantities;
  if (!line.hasDigit) {
    line.directQuantities = [];
    return line.directQuantities;
  }
  const key = `${ic.euroCommaContext ? '1' : '0'}:${line.text}`;
  let cached = doc.lineQtyCache.get(key);
  if (cached === undefined) {
    cached = extractQuantities(line.text, ic.chunk.text);
    doc.lineQtyCache.set(key, cached);
  }
  line.directQuantities = cached;
  return cached;
}

function getLineDimensions(
  doc: IndexedDocument,
  ic: IndexedChunk,
  line: IndexedChunkLine,
): ReadonlySet<string> {
  if (line.directDimensions !== undefined) return line.directDimensions;
  const qs = getLineQuantities(doc, ic, line);
  const dims = new Set<string>();
  for (const q of qs) dims.add(q.dimension);
  line.directDimensions = dims;
  return dims;
}

function getLineBareNumbers(
  doc: IndexedDocument,
  ic: IndexedChunk,
  line: IndexedChunkLine,
): readonly number[] {
  if (line.bareNumbers !== undefined) return line.bareNumbers;
  if (!line.hasDigit) {
    line.bareNumbers = [];
    return line.bareNumbers;
  }
  const key = `${ic.euroCommaContext ? '1' : '0'}:${line.text}`;
  let cached = doc.lineBareCache.get(key);
  if (cached === undefined) {
    cached = extractBareSignedNumbers(line.text, ic.chunk.text);
    doc.lineBareCache.set(key, cached);
  }
  line.bareNumbers = cached;
  return cached;
}

function indexDocumentChunks(chunks: readonly GroundedDocumentChunkInput[]): IndexedDocument {
  const lineModelCache = new Map<string, ReadonlySet<string>>();
  const lineQtyCache = new Map<string, readonly NormalizedQuantity[]>();
  const lineBareCache = new Map<string, readonly number[]>();
  const headingPrefixUnit = new Map<string, string>();
  const rawDrawingUnits: Array<string | null> = [];
  const indexed: IndexedChunk[] = [];

  for (const chunk of chunks) {
    const headingPath = readChunkHeadingPath(chunk.meta);
    const headingText = headingPath?.join(' ') ?? '';
    const headingKey = headingPath ? headingPath.join('\u0000') : '';
    const headingModels = headingText ? extractProductIdentifiers(headingText) : new Set<string>();
    const chunkModels = new Set<string>();
    const lines: IndexedChunkLine[] = [];
    let hasPipe = false;
    let hasLetterSpacedLine = false;
    let hasPureBareNumLine = false;
    let offset = 0;

    for (const rawLine of chunk.text.split('\n')) {
      const lineLen = rawLine.length;
      const lineText = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const trimmed = lineText.trim();
      if (trimmed.length >= 2 && !MARKDOWN_SEP_LINE_RE.test(trimmed)) {
        const leadingWs = lineText.indexOf(trimmed);
        const startChar = offset + (leadingWs >= 0 ? leadingWs : 0);
        const endChar = startChar + trimmed.length;
        const isTableLine = trimmed.includes('|');
        const hasDigit = HAS_DIGIT_RE.test(trimmed);
        const hasMultiSpace = HAS_MULTI_SPACE_RE.test(trimmed);
        const hasSlash = trimmed.includes('/');
        const isPureBareNum = !isTableLine && hasDigit && PURE_BARE_NUM_LINE_RE.test(trimmed);
        const hasLetterSpaced = !isTableLine && LETTER_SPACED_RUN_RE.test(trimmed);
        if (isTableLine) hasPipe = true;
        if (isPureBareNum) hasPureBareNumLine = true;
        if (hasLetterSpaced) hasLetterSpacedLine = true;

        let lineModels: ReadonlySet<string>;
        if (!hasDigit) {
          lineModels = EMPTY_MODEL_SET;
        } else {
          const cached = lineModelCache.get(trimmed);
          if (cached !== undefined) {
            lineModels = cached;
          } else {
            lineModels = extractProductIdentifiers(trimmed);
            lineModelCache.set(trimmed, lineModels);
          }
        }
        for (const m of lineModels) chunkModels.add(m);

        lines.push({
          text: trimmed,
          startChar,
          endChar,
          isTableLine,
          hasDigit,
          hasMultiSpace,
          hasSlash,
          isPureBareNum,
          hasLetterSpaced,
          lineModels,
        });
      }
      offset += lineLen + 1;
    }

    const allModels = headingModels.size === 0 ? chunkModels : new Set<string>([...headingModels, ...chunkModels]);
    const directDrawMatch = DRAWING_MM_UNIT_DECLARATION_RE.exec(chunk.text);
    const directDrawUnit = directDrawMatch ? directDrawMatch[1]! : null;
    rawDrawingUnits.push(directDrawUnit);
    if (directDrawUnit && headingKey) {
      headingPrefixUnit.set(headingKey, directDrawUnit);
    }

    indexed.push({
      chunk,
      ...(headingPath ? { headingPath } : {}),
      headingText,
      headingKey,
      isSeriesHeading: SERIES_HEADING_RE.test(headingText),
      lowerFullText: `${headingText}\n${chunk.text}`.toLowerCase(),
      headingModels,
      chunkModels,
      allModels,
      lines,
      hasPipe: hasPipe || chunk.text.includes('|'),
      hasLetterSpacedLine,
      hasPureBareNumLine,
      euroCommaContext: isEuroCommaChunkText(chunk.text),
      resolvedDrawingUnit: directDrawUnit,
    });
  }

  const chunksByHeadingKey = new Map<string, IndexedChunk[]>();
  const verticalSeqChunks: IndexedChunk[] = [];
  const letterSpacedChunks: IndexedChunk[] = [];
  const pipeChunks: IndexedChunk[] = [];
  const drawingUnitChunks: IndexedChunk[] = [];
  const multiLineChunks: IndexedChunk[] = [];

  for (let i = 0; i < indexed.length; i += 1) {
    const ic = indexed[i]!;
    if (ic.headingKey) {
      const list = chunksByHeadingKey.get(ic.headingKey) ?? [];
      list.push(ic);
      chunksByHeadingKey.set(ic.headingKey, list);
    }
    if (ic.hasPureBareNumLine) verticalSeqChunks.push(ic);
    if (ic.hasLetterSpacedLine) letterSpacedChunks.push(ic);
    if (ic.hasPipe) pipeChunks.push(ic);
    if (ic.lines.length >= 2) multiLineChunks.push(ic);

    let resolvedUnit = rawDrawingUnits[i]!;
    if (!resolvedUnit && headingPrefixUnit.size > 0 && ic.headingPath) {
      for (let len = ic.headingPath.length; len >= 1; len -= 1) {
        const found = headingPrefixUnit.get(ic.headingPath.slice(0, len).join('\u0000'));
        if (found) {
          resolvedUnit = found;
          break;
        }
      }
    }
    if (resolvedUnit) {
      (ic as { resolvedDrawingUnit: string | null }).resolvedDrawingUnit = resolvedUnit;
      drawingUnitChunks.push(ic);
    }
  }

  return {
    chunks: indexed,
    chunksByHeadingKey,
    verticalSeqChunks,
    letterSpacedChunks,
    pipeChunks,
    drawingUnitChunks,
    multiLineChunks,
    lineQtyCache,
    lineBareCache,
    lineModelCache,
  };
}

const EMPTY_MODEL_SET: ReadonlySet<string> = new Set();

function locateProductEvidenceAnchors(
  product: GroundedDocumentProductInput,
  indexedChunks: readonly IndexedChunk[],
): {
  readonly anchors: ProductEvidenceAnchor[];
  readonly primaryEvidenceLocated: boolean;
  readonly locatedEvidences: string[];
} {
  const rawQuotes: string[] = [];
  const seenQuotes = new Set<string>();
  const addQuote = (q?: string) => {
    const trimmed = q?.trim();
    if (!trimmed || seenQuotes.has(trimmed)) return;
    seenQuotes.add(trimmed);
    rawQuotes.push(trimmed);
  };
  addQuote(product.evidence);
  if (Array.isArray(product.evidences)) {
    for (const ev of product.evidences) addQuote(ev);
  }
  if (rawQuotes.length === 0) {
    return { anchors: [], primaryEvidenceLocated: false, locatedEvidences: [] };
  }

  const anchors: ProductEvidenceAnchor[] = [];
  const seenAnchorKeys = new Set<string>();
  const locatedEvidences: string[] = [];
  let primaryEvidenceLocated = false;
  const primaryTrimmed = product.evidence?.trim();

  for (const quote of rawQuotes) {
    const firstToken = quote.split(/\s+/u)[0] ?? '';
    const canPrefilter = firstToken.length > 0 && !DASH_MINUS_CHAR_RE.test(firstToken);
    let matchedThisQuote = false;
    for (const ic of indexedChunks) {
      if (canPrefilter && !ic.chunk.text.includes(firstToken)) continue;
      const chunkBytes = getChunkBytes(ic);
      let searchFrom = 0;
      while (searchFrom < chunkBytes.length) {
        const located = locateQuoteByteRange(ic.chunk.text, quote, searchFrom);
        if (!located) break;
        matchedThisQuote = true;
        const anchorKey = `${ic.chunk.seq}:${located.quoteStartByte}:${located.quoteEndByte}`;
        if (!seenAnchorKeys.has(anchorKey)) {
          seenAnchorKeys.add(anchorKey);
          const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
          const quoteEndChar = quoteStartChar + located.quote.length;
          anchors.push({
            chunk: ic.chunk,
            located,
            quoteStartChar,
            quoteEndChar,
            ...(ic.headingPath ? { headingPath: ic.headingPath } : {}),
          });
        }
        searchFrom = located.quoteStartByte + 1;
        if (anchors.length >= 12) break;
      }
      if (anchors.length >= 12) break;
    }
    if (matchedThisQuote) {
      locatedEvidences.push(quote);
      if (quote === primaryTrimmed) primaryEvidenceLocated = true;
    }
  }
  return { anchors, primaryEvidenceLocated, locatedEvidences };
}

function isStatementGroundedInAnyAnchor(
  statement: string,
  anchors: readonly ProductEvidenceAnchor[],
  ambiguousCollector?: Map<string, ProductEvidenceAnchor>,
): { readonly anchor: ProductEvidenceAnchor | null; readonly rejectedByFlatDim: boolean } {
  let rejectedByFlatDim = false;
  for (const anchor of anchors) {
    const flatDimCheck = verifyFlatDimensionColumnClaim({
      statement,
      quote: anchor.located.quote,
      contextText: anchor.chunk.text,
      quoteStartChar: anchor.quoteStartChar,
      quoteEndChar: anchor.quoteEndChar,
    });
    if (flatDimCheck.status === 'verified') {
      return { anchor, rejectedByFlatDim: false };
    }
    if (flatDimCheck.status === 'ambiguous_merged_row') {
      rejectedByFlatDim = true;
      recordAmbiguousMergedRowAnchor(ambiguousCollector, anchor);
      continue;
    }
    if (flatDimCheck.status === 'rejected') {
      rejectedByFlatDim = true;
      continue;
    }
    if (
      isClaimGroundedInQuote({
        statement,
        quote: anchor.located.quote,
        contextText: anchor.chunk.text,
        quoteStartChar: anchor.quoteStartChar,
        quoteEndChar: anchor.quoteEndChar,
        ...(anchor.headingPath ? { headingPath: anchor.headingPath } : {}),
      })
    ) {
      return { anchor, rejectedByFlatDim: false };
    }
  }
  return { anchor: null, rejectedByFlatDim };
}

function makeLineAnchor(ic: IndexedChunk, line: IndexedChunkLine): ProductEvidenceAnchor | null {
  const chunkBytes = getChunkBytes(ic);
  const startByteHint = Buffer.byteLength(ic.chunk.text.slice(0, line.startChar), 'utf8');
  const located = locateQuoteByteRange(ic.chunk.text, line.text, startByteHint);
  if (!located) return null;
  const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
  return {
    chunk: ic.chunk,
    located,
    quoteStartChar,
    quoteEndChar: quoteStartChar + located.quote.length,
    ...(ic.headingPath ? { headingPath: ic.headingPath } : {}),
  };
}

const PURE_BARE_NUM_LINE_RE = /^[-−–+±]?\d+(?:[.,]\d+)?(?:\s*\(\d+\))?$/u;
const LETTER_SPACED_RUN_RE = /(?:[A-Za-z0-9] ){6,}/u;
const NUM_FOLLOWED_BY_WORD_RE = /(?<![A-Za-z0-9.,])[-−–+±]?\d+(?:[.,]\d+)?\s+([A-Za-z]+(?:\/[A-Za-z]+)?)\b/gu;
const GENERIC_AFTER_NUM_WORDS = new Set([
  'to', 'and', 'or', 'at', 'in', 'on', 'of', 'by', 'for', 'with', 'from', 'per', 'max', 'min', 'typ',
  'only', 'less', 'more', 'up', 'over', 'under', 'below', 'above', 'optional', 'through', 'deep',
  'long', 'wide', 'high', 'holes', 'pins', 'bits', 'wire', 'wires', 'mode', 'modes', 'series',
  'class', 'type', 'grade', 'lead', 'stroke', 'base', 'model', 'models', 'length', 'width', 'height',
  'averages', 'times', 'positions', 'options', 'covers', 'channel', 'channels', 'phase', 'phases',
  'bit', 'way', 'line', 'lines', 'cycle', 'cycles', 'sec', 'hrs', 'yr', 'yrs', 'year', 'years',
]);
const QUALITATIVE_STOP_WORDS = new Set([
  'material', 'materials', 'params', 'param', 'description', 'certifications', 'certification',
  'note', 'notes', 'features', 'feature', 'type', 'option', 'options', 'spec', 'specification',
  'speed', 'size', 'sizes', 'color', 'finish', 'housing', 'package', 'series', 'model', 'models',
  'standard', 'standards', 'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'is', 'all',
  'use', 'using', 'used', 'can', 'not', 'only', 'per', 'see', 'meet', 'meets', 'compliant',
]);

const ALNUM_CODE_TOKEN_RE =
  /\b[A-Za-z]{1,6}(?:[-/]\d[\w.-]*|\d{2,6}(?:[-/][A-Za-z0-9]+)+)\b/gu;
const NON_COMPETING_STANDARD_CODE_RE =
  /^(?:ISO|IEC|UL|EN|BS|DIN|GB|ASTM|ASME|ANSI|IEEE|IATF|CNS|BIS|IS|KSC|K60950|JS|JESD|JEP|CISPR|CSA|EAC|CE|TS35|NEMA|IP|IK)\d*/iu;
const DRAWING_MM_UNIT_DECLARATION_RE =
  /\b(?:all\s+)?dimensions(?:\s+and\s+tolerances)?\s+in\s+(mm|cm|in|inch(?:es)?|µm|μm|um)\b/iu;

function collapsePdfLetterSpacing(line: string): string {
  if (!LETTER_SPACED_RUN_RE.test(line)) return line;
  // 按同类字符（纯数字 / 全大写单位 / 全小写词）合并单空格拉伸，避免把 "9 0 V A C t o 2 6 4 V A C" 粘成 "90VACto264VAC"
  return line
    .replace(/(?<![0-9.])\d(?: \d)+(?![0-9])/gu, (m) => m.replace(/ /gu, ''))
    .replace(/(?<![A-Za-z])[A-Z](?: [A-Z])+(?![A-Za-z])/gu, (m) => m.replace(/ /gu, ''))
    .replace(/(?<![A-Za-z])[a-z](?: [a-z])+(?![A-Za-z])/gu, (m) => m.replace(/ /gu, ''));
}

function stripAlnumCodeTokens(text: string): string {
  return text.replace(ALNUM_CODE_TOKEN_RE, ' ');
}

/** 校验无识别物理量（或含未登记单位/裸数字）的子句在所引原文中存在对应数值与单位词，严禁把 999 / 24 / 24 furlongs 挂到 ZX100 12 V。 */
function bareNumbersAndUnitsMatchQuote(clause: string, quote: string, contextText?: string): boolean {
  const clauseQs = extractQuantities(clause, contextText);
  if (clauseQs.length > 0) return true;
  const strippedClause = stripAlnumCodeTokens(clause);
  const clauseNums = extractBareSignedNumbers(strippedClause, contextText);
  if (clauseNums.length === 0) return true;
  const quoteNums = extractBareSignedNumbers(quote, contextText);
  if (quoteNums.length === 0) return false;
  for (const cn of clauseNums) {
    if (!quoteNums.some((qn) => Math.abs(qn - cn) <= Math.max(1e-6, Math.abs(cn) * 1e-4))) {
      return false;
    }
  }
  const lowerQuote = quote.toLowerCase();
  NUM_FOLLOWED_BY_WORD_RE.lastIndex = 0;
  let wm: RegExpExecArray | null;
  while ((wm = NUM_FOLLOWED_BY_WORD_RE.exec(strippedClause)) !== null) {
    const word = wm[1]!.toLowerCase();
    if (GENERIC_AFTER_NUM_WORDS.has(word)) continue;
    if (!lowerQuote.includes(word)) return false;
  }
  return true;
}

/** 校验定性非数值陈述在原文中有实际词项支撑（排除产品名与通用标签词），防止无关描述（如 Material: titanium）被盖章为 model_verified。 */
function hasLexicalEvidenceInText(clause: string, productName: string, targetText: string): boolean {
  const lowerTarget = targetText.toLowerCase();
  const productTokens = new Set(
    (productName.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? []),
  );
  const rawTokens = clause.toLowerCase().match(/[a-z][a-z0-9-]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? [];
  const contentTokens = rawTokens.filter(
    (t) => !QUALITATIVE_STOP_WORDS.has(t) && !productTokens.has(t),
  );
  if (contentTokens.length === 0) return false;
  return contentTokens.some((t) => lowerTarget.includes(t));
}

function isNonCompetingStandardCode(code: string, docModels: ReadonlySet<string>): boolean {
  return !docModels.has(code) && NON_COMPETING_STANDARD_CODE_RE.test(code);
}

function buildProductGroundingContext(
  product: GroundedDocumentProductInput,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): ProductGroundingContext {
  const pModels = extractProductIdentifiers(product.name);
  const pModelsArr = [...pModels];
  const { anchors: evidenceAnchors, primaryEvidenceLocated, locatedEvidences } =
    locateProductEvidenceAnchors(product, doc.chunks);
  const conflictingChunks = new Set<IndexedChunk>();
  const sharedSectionChunks = new Set<IndexedChunk>();

  if (pModelsArr.length > 0) {
    for (const ic of doc.chunks) {
      const isSeriesPrefix = (code: string) =>
        ic.isSeriesHeading && pModelsArr.some((pm) => pm.startsWith(code) && pm.length > code.length);
      const hasOwnModelInChunk = pModelsArr.some((pm) => ic.allModels.has(pm));
      let conflicting = false;
      for (const cm of ic.chunkModels) {
        if (
          !pModels.has(cm) &&
          !isSeriesPrefix(cm) &&
          (docModels.has(cm) || (!hasOwnModelInChunk && !isNonCompetingStandardCode(cm, docModels)))
        ) {
          conflicting = true;
          break;
        }
      }
      if (!conflicting) {
        const hasOwnFlatLine = ic.lines.some(
          (l) => !l.isTableLine && pModelsArr.some((pm) => l.lineModels.has(pm)),
        );
        if (hasOwnFlatLine) {
          conflicting = ic.lines.some(
            (l) =>
              !l.isTableLine &&
              l.lineModels.size > 0 &&
              [...l.lineModels].some(
                (lm) => !pModels.has(lm) && !isSeriesPrefix(lm) && !isNonCompetingStandardCode(lm, docModels),
              ) &&
              (getLineQuantities(doc, ic, l).length > 0 || l.hasMultiSpace),
          );
        }
      }
      if (conflicting) conflictingChunks.add(ic);

      if (ic.chunkModels.size === 0 && ic.headingPath && ic.headingPath.length >= 2) {
        const siblings = doc.chunksByHeadingKey.get(ic.headingKey);
        if (
          siblings &&
          siblings.some((other) => other !== ic && pModelsArr.every((pm) => other.chunkModels.has(pm)))
        ) {
          sharedSectionChunks.add(ic);
        }
      }
    }
  }

  return {
    productName: product.name,
    pModels,
    pModelsArr,
    evidenceAnchors,
    primaryEvidenceLocated,
    locatedEvidences,
    conflictingChunks,
    sharedSectionChunks,
    ambiguousMergedRowAnchors: new Map(),
    clauseCache: new Map(),
  };
}

function extractRequiredBareWords(strippedClause: string): string[] {
  const words: string[] = [];
  NUM_FOLLOWED_BY_WORD_RE.lastIndex = 0;
  let wm: RegExpExecArray | null;
  while ((wm = NUM_FOLLOWED_BY_WORD_RE.exec(strippedClause)) !== null) {
    const word = wm[1]!.toLowerCase();
    if (!GENERIC_AFTER_NUM_WORDS.has(word)) words.push(word);
  }
  return words;
}

function findSingleLineAnchorInChunks(
  ctx: ProductGroundingContext,
  clause: string,
  clauseQs: readonly NormalizedQuantity[],
  clauseBareNums: readonly number[],
  strippedClause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
  opts?: { readonly requireLexicalForQualitative?: boolean },
): { readonly anchor: ProductEvidenceAnchor | null; readonly rejectedByFlatDim: boolean } {
  const { productName, pModelsArr, conflictingChunks, sharedSectionChunks } = ctx;
  const statement = normalizeStatement(`${productName}: ${clause}`);
  const hasClauseNumsOrQs = clauseQs.length > 0 || clauseBareNums.length > 0;
  const hasClauseComma = clause.includes(',');
  const requiredBareWords = clauseQs.length === 0 && clauseBareNums.length > 0 ? extractRequiredBareWords(strippedClause) : [];
  const checkDims = clauseQs.filter((cq) => cq.dimension !== 'count' && cq.dimension !== 'time_month');
  let rejectedByFlatDim = false;

  for (const ic of doc.chunks) {
    const isSeriesHeading = ic.isSeriesHeading;
    const isSeriesPrefix = (code: string) =>
      isSeriesHeading && pModelsArr.some((pm) => pm.startsWith(code) && pm.length > code.length);
    const conflictingFlat = conflictingChunks.has(ic);
    const sharedSectionCond = sharedSectionChunks.has(ic);

    for (const line of ic.lines) {
      let stmtToCheck = statement;
      if (line.isTableLine) {
        const lineOnlyStandardCodes = [...line.lineModels].every((lm) =>
          isNonCompetingStandardCode(lm, docModels),
        );
        const sharedSeriesTable =
          pModelsArr.length > 0 &&
          isSeriesHeading &&
          ic.headingModels.size > 0 &&
          lineOnlyStandardCodes &&
          [...ic.headingModels].every(isSeriesPrefix) &&
          !isMultiModelMarkdownTableQuote(ic.chunk.text, line.startChar, line.endChar);
        if (sharedSeriesTable) stmtToCheck = normalizeStatement(clause);
      } else {
        if (hasClauseNumsOrQs && !line.hasDigit) continue;
        if (pModelsArr.length > 0) {
          if (line.lineModels.size > 0) {
            const matchesProduct = pModelsArr.every((pm) => line.lineModels.has(pm));
            if (!matchesProduct) {
              // 单品规格页里行内含安装轨/标准编号（如 TS-35/15、JS-001、CNS14336-1）而非竞争型号时，不误当成跨型号行跳过
              const hasCompetingModel =
                conflictingFlat ||
                [...line.lineModels].some(
                  (lm) => !isSeriesPrefix(lm) && !isNonCompetingStandardCode(lm, docModels),
                );
              if (hasCompetingModel) continue;
              stmtToCheck = normalizeStatement(clause);
            }
          } else if (sharedSectionCond) {
            // 同标题下的共享测试条件段（正文无任何型号代码，如 TMP117/TMP117M/TMP117N 共享 6.5 测试条件说明）
            stmtToCheck = normalizeStatement(clause);
          } else if (conflictingFlat) {
            continue;
          }
        }
      }

      if (clauseQs.length === 0) {
        if (clauseBareNums.length > 0) {
          if (ic.euroCommaContext && hasClauseComma) {
            if (!bareNumbersAndUnitsMatchQuote(clause, line.text, ic.chunk.text)) continue;
          } else {
            const quoteNums = getLineBareNumbers(doc, ic, line);
            if (quoteNums.length === 0) continue;
            let allBareOk = true;
            for (const cn of clauseBareNums) {
              if (!quoteNums.some((qn) => Math.abs(qn - cn) <= Math.max(1e-6, Math.abs(cn) * 1e-4))) {
                allBareOk = false;
                break;
              }
            }
            if (!allBareOk) continue;
            if (requiredBareWords.length > 0) {
              const lowerLine = line.text.toLowerCase();
              if (requiredBareWords.some((w) => !lowerLine.includes(w))) continue;
            }
          }
        }
      } else if (!line.isTableLine && !line.hasMultiSpace && checkDims.length > 0) {
        // 无管道且无多空格列分隔的普通正文行：不触发 Markdown 表与扁平分离表头，可复用行级缓存物理量快速剪枝
        const lineDims = getLineDimensions(doc, ic, line);
        let dimOk = true;
        for (const cq of checkDims) {
          if (!lineDims.has(cq.dimension)) {
            dimOk = false;
            break;
          }
        }
        if (!dimOk) continue;
        if (!line.hasSlash && line.lineModels.size < 2) {
          const lineQs = getLineQuantities(doc, ic, line);
          let valOk = true;
          for (const cq of checkDims) {
            if (!lineQs.some((eq) => quantitiesMatch(cq, eq))) {
              valOk = false;
              break;
            }
          }
          if (!valOk) continue;
        }
      }

      if (
        !hasClauseNumsOrQs &&
        opts?.requireLexicalForQualitative &&
        !hasLexicalEvidenceInText(clause, productName, line.text)
      ) {
        continue;
      }

      const flatDimCheck = verifyFlatDimensionColumnClaim({
        statement: stmtToCheck,
        quote: line.text,
        contextText: ic.chunk.text,
        quoteStartChar: line.startChar,
        quoteEndChar: line.endChar,
      });
      if (flatDimCheck.status === 'ambiguous_merged_row') {
        rejectedByFlatDim = true;
        const rawAnchor = makeLineAnchor(ic, line);
        if (rawAnchor) recordAmbiguousMergedRowAnchor(ctx.ambiguousMergedRowAnchors, rawAnchor);
        continue;
      }
      if (flatDimCheck.status === 'rejected') {
        rejectedByFlatDim = true;
        continue;
      }

      if (
        flatDimCheck.status === 'verified' ||
        isClaimGroundedInQuote({
          statement: stmtToCheck,
          quote: line.text,
          contextText: ic.chunk.text,
          quoteStartChar: line.startChar,
          quoteEndChar: line.endChar,
          ...(ic.headingPath ? { headingPath: ic.headingPath } : {}),
        })
      ) {
        const anchor = makeLineAnchor(ic, line);
        if (anchor) return { anchor, rejectedByFlatDim: false };
      }
    }
  }
  return { anchor: null, rejectedByFlatDim };
}

/**
 * 单品分块内的连续纯数字列回溯（解决 PDF 扁平化将同一参数列拆成多行，如 ST 第 11 页 12.5\n26\n...\n6667 Hz）：
 * 仅在无竞争多型号的单品分块内生效，要求全部目标量纲一致且精确命中连续数字列中的裸数值。
 */
function isGroundedInSingleModelVerticalSequence(
  ctx: ProductGroundingContext,
  clauseQuantities: readonly NormalizedQuantity[],
  doc: IndexedDocument,
): boolean {
  if (clauseQuantities.length === 0 || doc.verticalSeqChunks.length === 0) return false;
  const dims = new Set(clauseQuantities.map((q) => q.dimension));
  if (dims.size !== 1) return false;
  const targetDim = clauseQuantities[0]!.dimension;

  for (const ic of doc.verticalSeqChunks) {
    if (ctx.conflictingChunks.has(ic)) continue;
    const lines = ic.lines;
    for (let i = 0; i < lines.length; i += 1) {
      const unitLine = lines[i]!;
      if (unitLine.isTableLine || !unitLine.hasDigit) continue;
      const hasAdjacentBareNum =
        (i > 0 && lines[i - 1]!.isPureBareNum) ||
        (i + 1 < lines.length && lines[i + 1]!.isPureBareNum);
      if (!hasAdjacentBareNum) continue;
      const unitQs = getLineQuantities(doc, ic, unitLine).filter((q) => q.dimension === targetDim);
      if (unitQs.length === 0) continue;
      // 向上/向下收集紧邻的纯数字行（遇到非纯数字行或超过 12 行停止）
      const blockLines: IndexedChunkLine[] = [unitLine];
      for (let up = i - 1; up >= Math.max(0, i - 12); up -= 1) {
        if (!lines[up]!.isPureBareNum) break;
        blockLines.push(lines[up]!);
      }
      for (let dn = i + 1; dn <= Math.min(lines.length - 1, i + 12); dn += 1) {
        if (!lines[dn]!.isPureBareNum) break;
        blockLines.push(lines[dn]!);
      }
      if (blockLines.length < 3) continue;
      // 计算该单位行的基准倍率（由 unitQs 的 raw 提取）
      const unitRaw = unitQs[0]!.raw;
      const unitBare = extractBareSignedNumbers(unitRaw, ic.chunk.text)[0];
      const factor = unitBare && Math.abs(unitBare) > 1e-12 ? unitQs[0]!.value / unitBare : 1;
      const allVals: number[] = [];
      for (const bl of blockLines) {
        for (const n of getLineBareNumbers(doc, ic, bl)) {
          allVals.push(n * factor);
        }
      }
      const allMatched = clauseQuantities.every((cq) =>
        allVals.some((v) => Math.abs(v - cq.value) <= Math.max(1e-6, Math.abs(cq.value) * 1e-4)),
      );
      if (allMatched) return true;
    }
  }
  return false;
}

/** 单品分块内 PDF 字符等距拉伸行（如 `9 0 V A C t o 2 6 4 V A C`）的只读属性核验（不用于生成 verbatim 引文）。 */
function isGroundedInLetterSpacedLine(
  ctx: ProductGroundingContext,
  clause: string,
  doc: IndexedDocument,
): boolean {
  if (doc.letterSpacedChunks.length === 0) return false;
  const statement = normalizeStatement(`${ctx.productName}: ${clause}`);
  for (const ic of doc.letterSpacedChunks) {
    if (ctx.conflictingChunks.has(ic)) continue;
    for (const line of ic.lines) {
      if (!line.hasLetterSpaced) continue;
      const collapsed = collapsePdfLetterSpacing(line.text);
      if (collapsed === line.text) continue;
      if (
        bareNumbersAndUnitsMatchQuote(clause, collapsed, collapsed) &&
        isClaimGroundedInQuote({ statement, quote: collapsed })
      ) {
        return true;
      }
    }
  }
  return false;
}

function getNumericSpecTables(ic: IndexedChunk): readonly ParsedNumericSpecTable[] {
  if (ic.numericSpecTables !== undefined) return ic.numericSpecTables;
  const tables: ParsedNumericSpecTable[] = [];
  const splitCells = (line: string) =>
    line
      .trim()
      .replace(/^\|/u, '')
      .replace(/\|$/u, '')
      .split('|')
      .map((c) => c.trim());

  const rawLines = ic.chunk.text.split('\n');
  for (let i = 0; i + 2 < rawLines.length; i += 1) {
    const hdrLine = rawLines[i]!.trim();
    const sepLine = rawLines[i + 1]!.trim();
    if (!hdrLine.startsWith('|') || !/^\|[\s:|-]+\|?$/u.test(sepLine)) continue;
    const headers = splitCells(hdrLine);
    if (headers.length < 2) continue;
    // 仅针对第 0 列表头自带物理单位（如 "(mm)"）且数据行第 0 列为纯数值的规格表
    const col0HeaderUnitMatch = /\((mm|cm|m|in|kg|g|V|A|W|kW|Hz|kHz|MHz|°C|℃|bar|MPa)\)/iu.exec(
      headers[0] ?? '',
    );
    if (!col0HeaderUnitMatch) continue;
    const dataRows: string[][] = [];
    let endIdx = i + 2;
    while (endIdx < rawLines.length && rawLines[endIdx]!.trimStart().startsWith('|')) {
      const cells = splitCells(rawLines[endIdx]!);
      if (cells.length === headers.length) dataRows.push(cells);
      endIdx += 1;
    }
    if (dataRows.length === 0 || !dataRows.every((r) => /^\d+(?:[.,]\d+)?$/u.test(r[0] ?? ''))) {
      i = endIdx - 1;
      continue;
    }

    const colUnits = headers.map((h) => {
      if (/\bline\s*counts?\b/iu.test(h)) return { unitToken: 'lines', condQs: extractQuantities(h) };
      if (/\bcycle\s*counts?\b/iu.test(h)) return { unitToken: 'cycles', condQs: extractQuantities(h) };
      const um = /\((mm|cm|m|µm|μm|in|kg|g|V|A|W|kW|Hz|kHz|MHz|°C|℃|bar|MPa|°)\)/iu.exec(h);
      return { unitToken: um ? um[1]! : null, condQs: [] as NormalizedQuantity[] };
    });

    const parsedRows: ParsedNumericSpecTableRow[] = [];
    for (const row of dataRows) {
      const directQs: NormalizedQuantity[] = [];
      const bare: number[] = [];
      const synthCols: Array<{
        readonly synthQs: readonly NormalizedQuantity[];
        readonly condQs: readonly NormalizedQuantity[];
        readonly condBare: readonly number[];
      }> = [];
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]!;
        const cellDirectQs = extractQuantities(cell, ic.chunk.text);
        directQs.push(...cellDirectQs);
        const cellBare = extractBareSignedNumbers(cell, ic.chunk.text);
        bare.push(...cellBare);
        const cu = colUnits[c]!;
        if (cu.unitToken && cellBare.length > 0 && cellDirectQs.length === 0) {
          const synthQs = cellBare.flatMap((n) => extractQuantities(`${n} ${cu.unitToken}`));
          const condBare =
            cu.condQs.length > 0
              ? cu.condQs.flatMap((cq) => extractBareSignedNumbers(cq.raw, ic.chunk.text))
              : [];
          synthCols.push({ synthQs, condQs: cu.condQs, condBare });
        }
      }
      parsedRows.push({ directQs, bare, synthCols });
    }
    tables.push({ rows: parsedRows });
    i = endIdx - 1;
  }

  ic.numericSpecTables = tables;
  return tables;
}

/**
 * 单品数值主键 Markdown 规格表逐行核验（如 RESR 外径表 `| Nominal external diameter (mm) | Line count: 20 μm pitch | ... |`）：
 * 仅用于无竞争多型号的单品表，严格要求子句内全部物理量与裸数字来自**同一数据行**，禁止跨行混拼或千倍截断。
 */
function isGroundedInSingleModelNumericSpecTable(
  ctx: ProductGroundingContext,
  clause: string,
  clauseQuantities: readonly NormalizedQuantity[],
  strippedClause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): boolean {
  if (clauseQuantities.length === 0 || doc.pipeChunks.length === 0) return false;
  const clauseBareDefault = extractBareSignedNumbers(strippedClause);
  const hasClauseComma = clause.includes(',');

  for (const ic of doc.pipeChunks) {
    if (ctx.conflictingChunks.has(ic)) continue;
    if (
      ctx.pModelsArr.length === 0 &&
      [...ic.chunkModels].some((cm) => docModels.has(cm))
    ) {
      continue;
    }
    const tables = getNumericSpecTables(ic);
    if (tables.length === 0) continue;
    const clauseBare =
      ic.euroCommaContext && hasClauseComma
        ? extractBareSignedNumbers(strippedClause, ic.chunk.text)
        : clauseBareDefault;

    for (const table of tables) {
      for (const row of table.rows) {
        const rowQs: NormalizedQuantity[] = [...row.directQs];
        const rowBare: number[] = [...row.bare];
        for (const sc of row.synthCols) {
          rowQs.push(...sc.synthQs);
          if (
            sc.condQs.length > 0 &&
            sc.synthQs.some((sq) => clauseQuantities.some((cq) => quantitiesMatch(sq, cq)))
          ) {
            rowQs.push(...sc.condQs);
            rowBare.push(...sc.condBare);
          }
        }
        const allQsOk = clauseQuantities.every((cq) => rowQs.some((rq) => quantitiesMatch(cq, rq)));
        if (!allQsOk) continue;
        const allBareOk = clauseBare.every((n) =>
          rowBare.some((rn) => Math.abs(rn - n) <= Math.max(1e-6, Math.abs(n) * 1e-4)),
        );
        if (allBareOk) return true;
      }
    }
  }
  return false;
}

/**
 * 图纸默认单位宣言核验（如正文或同节首块明确声明 "Dimensions and tolerances in mm"）：
 * 仅在无竞争多型号或目标行专属该型号时生效，要求全部长度物理量严格对应图纸行上的裸数字（按声明单位换算）。
 */
function isGroundedInDrawingUnitChunk(
  ctx: ProductGroundingContext,
  clause: string,
  clauseQuantities: readonly NormalizedQuantity[],
  clauseBare: readonly number[],
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): boolean {
  if (doc.drawingUnitChunks.length === 0) return false;
  if (clauseQuantities.length === 0 && clauseBare.length === 0) return false;
  const { productName, pModels, pModelsArr } = ctx;
  const lowerProductName = productName.toLowerCase();

  for (const ic of doc.drawingUnitChunks) {
    const unitToken = ic.resolvedDrawingUnit;
    if (!unitToken) continue;
    const ownsChunk =
      pModelsArr.length === 0
        ? ic.lowerFullText.includes(lowerProductName)
        : pModelsArr.every((pm) => ic.allModels.has(pm));
    if (!ownsChunk) continue;
    const clauseMentionsUnit = new RegExp(`(?:^|[^A-Za-z])${unitToken.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:$|[^A-Za-z])`, 'iu').test(clause);
    for (const line of ic.lines) {
      if (line.isTableLine || !line.hasDigit) continue;
      // 含其他竞争型号的绘图行：若行内同时写明本产品变体（如 "11.3 (for RGH20 variant F)"）仅对本变体放行
      const lineCompeting = [...line.lineModels].filter(
        (lm) => !pModels.has(lm) && docModels.has(lm) && !isNonCompetingStandardCode(lm, docModels),
      );
      if (lineCompeting.length > 0 && pModelsArr.length > 0 && !pModelsArr.some((pm) => line.lineModels.has(pm))) {
        const ownedByHeading = pModelsArr.every((pm) => ic.headingModels.has(pm));
        const variantSuffix = pModelsArr.some((pm) => {
          const m = /^([A-Z]+\d+)([A-Z])$/u.exec(pm);
          return (
            m &&
            line.lineModels.has(m[1]!) &&
            new RegExp(`\\bvariant\\s+${m[2]!}\\b`, 'iu').test(line.text)
          );
        });
        if (!variantSuffix && !ownedByHeading) continue;
      }
      const lineDirectQs = getLineQuantities(doc, ic, line);
      const lineBare = extractBareSignedNumbers(stripAlnumCodeTokens(line.text), ic.chunk.text);
      if (clauseQuantities.length === 0) {
        if (
          clauseMentionsUnit &&
          clauseBare.every((n) => lineBare.some((ln) => Math.abs(ln - n) <= Math.max(1e-6, Math.abs(n) * 1e-4)))
        ) {
          return true;
        }
        continue;
      }
      const lineDrawingQs = [
        ...lineDirectQs,
        ...lineBare.flatMap((n) => extractQuantities(`${n} ${unitToken}`)),
      ];
      if (clauseQuantities.every((cq) => lineDrawingQs.some((lq) => quantitiesMatch(cq, lq)))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 断行续接核验（只读属性保留，不改变原始字节引文）：
 * 1) 单品分块内紧邻 2–3 行合并（解决 `16-bit ...\n... 13-bit` 与 `VALUE UNIT` 跨行 `±2000\n... V\n±1000`）；
 * 2) 多型号分块内仅对专属目标型号行拼接无型号的紧邻下一行，或拼接带明确续行符（上一行以 `-` 结尾或以 `/` 开头）的上方无型号断行单元格（如 `1.18-\n1.57 Nm`），严格阻止跨型号错绑。
 */
function isGroundedInWrappedLines(
  ctx: ProductGroundingContext,
  clause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): boolean {
  if (doc.multiLineChunks.length === 0) return false;
  const { productName, pModels, pModelsArr, conflictingChunks } = ctx;
  const statement = normalizeStatement(`${productName}: ${clause}`);
  const clauseOnly = normalizeStatement(clause);
  const clauseDigitHints = (clause.match(/\d+(?:\.\d+)?/gu) ?? []).slice(0, 3);
  const pairHasHint = (text: string) =>
    clauseDigitHints.length === 0 || clauseDigitHints.some((d) => text.includes(d));
  const hasCompetingOnLine = (line: IndexedChunkLine, isSeriesPrefix: (c: string) => boolean) =>
    [...line.lineModels].some(
      (lm) => !pModels.has(lm) && !isSeriesPrefix(lm) && !isNonCompetingStandardCode(lm, docModels),
    );
  const hasAnyRealModel = (line: IndexedChunkLine) =>
    [...line.lineModels].some((lm) => !isNonCompetingStandardCode(lm, docModels));

  for (const ic of doc.multiLineChunks) {
    if (clauseDigitHints.length > 0 && !pairHasHint(ic.chunk.text)) continue;
    const isSeriesHeading = ic.isSeriesHeading;
    const isSeriesPrefix = (code: string) =>
      isSeriesHeading && pModelsArr.some((pm) => pm.startsWith(code) && pm.length > code.length);
    const conflictingFlat = conflictingChunks.has(ic);
    const lines = ic.lines;

    if (!conflictingFlat) {
      for (let i = 0; i + 1 < lines.length; i += 1) {
        const l0 = lines[i]!;
        const l1 = lines[i + 1]!;
        if (l0.isTableLine || l1.isTableLine) continue;
        const pair = `${l0.text} ${l1.text}`;
        if (!pairHasHint(pair)) continue;
        if (
          bareNumbersAndUnitsMatchQuote(clause, pair, ic.chunk.text) &&
          isClaimGroundedInQuote({ statement: clauseOnly, quote: pair })
        ) {
          return true;
        }
        // `VALUE  UNIT` 单品跨 3 行（如 HBM ±2000 / V / CDM ±1000）
        if (
          i + 2 < lines.length &&
          !lines[i + 2]!.isTableLine &&
          /\b(?:V|mV|kV|A|mA|µA|μA|Hz|kHz|MHz|mm|°C|℃|Ω|kΩ|MΩ)\s*$/u.test(l1.text)
        ) {
          const unitTok = /\b(V|mV|kV|A|mA|µA|μA|Hz|kHz|MHz|mm|°C|℃|Ω|kΩ|MΩ)\s*$/u.exec(l1.text)?.[1];
          if (unitTok) {
            const withUnit0 = `${l0.text} ${unitTok}`;
            const withUnit2 = `${lines[i + 2]!.text} ${unitTok}`;
            for (const candidate of [withUnit0, withUnit2]) {
              if (!pairHasHint(candidate)) continue;
              if (
                bareNumbersAndUnitsMatchQuote(clause, candidate, ic.chunk.text) &&
                isClaimGroundedInQuote({ statement: clauseOnly, quote: candidate })
              ) {
                return true;
              }
            }
          }
        }
      }
      continue;
    }

    if (pModelsArr.length === 0 || !pModelsArr.every((pm) => ic.chunkModels.has(pm))) continue;
    for (let i = 0; i < lines.length; i += 1) {
      const cur = lines[i]!;
      if (cur.isTableLine) continue;
      if (!pModelsArr.every((pm) => cur.lineModels.has(pm))) continue;
      if (hasCompetingOnLine(cur, isSeriesPrefix)) continue;

      // (a) 紧邻下一行无型号续行（如 PSB24-060-3 下行尺寸、RGI34 下行 FPC 长度）
      if (i + 1 < lines.length && !lines[i + 1]!.isTableLine && !hasAnyRealModel(lines[i + 1]!)) {
        const joinedNext = `${cur.text} ${lines[i + 1]!.text}`;
        if (
          bareNumbersAndUnitsMatchQuote(clause, joinedNext, ic.chunk.text) &&
          isClaimGroundedInQuote({ statement, quote: joinedNext })
        ) {
          return true;
        }
      }

      // (b) 带显式连字符/斜杠续行符的紧邻上方无型号断行单元格（如 `1.18-\nPSB24-060-3 1.57 Nm`、`1.18-\n1.57 Nm\nPSB24-240-3`、`Input - 0.82-2.1mm²\n/ 1.18-1.57 Nm\nPSB24-480-3`）
      if (i >= 1 && !lines[i - 1]!.isTableLine && !hasAnyRealModel(lines[i - 1]!)) {
        const prev1 = lines[i - 1]!;
        if (/[-–]\s*$/u.test(prev1.text)) {
          const curAfterModel = cur.text.replace(/^\S+\s+/u, '');
          const mergedHyphen = `${prev1.text.replace(/\s+$/u, '')}${curAfterModel}`;
          if (
            bareNumbersAndUnitsMatchQuote(clause, mergedHyphen, ic.chunk.text) &&
            isClaimGroundedInQuote({ statement: clauseOnly, quote: mergedHyphen })
          ) {
            return true;
          }
        }
        if (
          i >= 2 &&
          !lines[i - 2]!.isTableLine &&
          !hasAnyRealModel(lines[i - 2]!) &&
          (i < 3 || !hasAnyRealModel(lines[i - 3]!))
        ) {
          const prev2 = lines[i - 2]!;
          if (/[-–]\s*$/u.test(prev2.text)) {
            const merged2 = `${prev2.text.replace(/\s+$/u, '')}${prev1.text.trimStart()}`;
            if (
              bareNumbersAndUnitsMatchQuote(clause, merged2, ic.chunk.text) &&
              isClaimGroundedInQuote({ statement: clauseOnly, quote: merged2 })
            ) {
              return true;
            }
          }
          if (/^\s*\//u.test(prev1.text)) {
            const mergedSlash = `${prev2.text} ${prev1.text}`;
            if (
              bareNumbersAndUnitsMatchQuote(clause, mergedSlash, ic.chunk.text) &&
              isClaimGroundedInQuote({ statement: clauseOnly, quote: mergedSlash })
            ) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

function formatQuantityProbe(q: NormalizedQuantity): string {
  if (q.dimension === 'line_count') return `${q.value} lines`;
  if (q.dimension === 'cycle_count') return `${q.value} cycles`;
  return q.raw;
}

function areAllQuantitiesGroundedAcrossChunks(
  ctx: ProductGroundingContext,
  clauseQuantities: readonly NormalizedQuantity[],
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): boolean {
  if (clauseQuantities.length < 2) return false;
  // 按量纲分组：若同句有单一条件量纲（如 20 µm pitch），探测数值时一并携带以防止跨条件列错配
  const countByDim = new Map<string, number>();
  for (const q of clauseQuantities) {
    countByDim.set(q.dimension, (countByDim.get(q.dimension) ?? 0) + 1);
  }
  const singleDimConds = clauseQuantities.filter((q) => (countByDim.get(q.dimension) ?? 0) === 1);
  for (const q of clauseQuantities) {
    const conds = singleDimConds
      .filter((c) => c.dimension !== q.dimension && c.dimension !== 'line_count' && c.dimension !== 'cycle_count')
      .map(formatQuantityProbe);
    const probeClause = [...conds, formatQuantityProbe(q)].join(' ');
    const probeStmt = normalizeStatement(`${ctx.productName}: ${probeClause}`);
    if (isStatementGroundedInAnyAnchor(probeStmt, ctx.evidenceAnchors).anchor) continue;
    const probeQs = extractQuantities(probeClause);
    const probeStripped = stripAlnumCodeTokens(probeClause);
    const probeBare = extractBareSignedNumbers(probeStripped);
    if (findSingleLineAnchorInChunks(ctx, probeClause, probeQs, probeBare, probeStripped, doc, docModels).anchor) continue;
    // 若同时携带条件失败（如条件与值分属不同子句/行），仅在目标量非 line_count/cycle_count 时退回无条件探测
    if (conds.length > 0 && q.dimension !== 'line_count' && q.dimension !== 'cycle_count') {
      const bareClause = formatQuantityProbe(q);
      const bareStmt = normalizeStatement(`${ctx.productName}: ${bareClause}`);
      if (isStatementGroundedInAnyAnchor(bareStmt, ctx.evidenceAnchors).anchor) continue;
      const bareQs = extractQuantities(bareClause);
      const bareStripped = stripAlnumCodeTokens(bareClause);
      const bareNums = extractBareSignedNumbers(bareStripped);
      if (findSingleLineAnchorInChunks(ctx, bareClause, bareQs, bareNums, bareStripped, doc, docModels).anchor) {
        continue;
      }
    }
    return false;
  }
  return true;
}

function isProductClauseGrounded(
  ctx: ProductGroundingContext,
  clause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): { readonly grounded: boolean; readonly anchor: ProductEvidenceAnchor | null; readonly rejectedByFlatDim?: boolean } {
  const trimmed = clause.trim();
  if (!trimmed) return { grounded: false, anchor: null };
  const cached = ctx.clauseCache.get(trimmed);
  if (cached !== undefined) return cached;

  const store = (res: {
    readonly grounded: boolean;
    readonly anchor: ProductEvidenceAnchor | null;
    readonly rejectedByFlatDim?: boolean;
  }) => {
    ctx.clauseCache.set(trimmed, res);
    return res;
  };

  const { productName, pModelsArr, evidenceAnchors } = ctx;
  const statement = normalizeStatement(`${productName}: ${trimmed}`);
  const clauseQs = extractQuantities(trimmed);
  const strippedClause = stripAlnumCodeTokens(trimmed);
  const clauseBareNums = extractBareSignedNumbers(strippedClause);

  // 1) 纯定性非数值描述（含仅出现标准/部件编号而无独立裸数的中文描述）：英文/拉丁定性词须在原文中出现（防 Material: titanium 幻觉）
  if (clauseQs.length === 0 && clauseBareNums.length === 0) {
    const hasCjk = /[\u4e00-\u9fff]/u.test(trimmed);
    const codeTokens = trimmed.match(ALNUM_CODE_TOKEN_RE) ?? [];
    if (
      codeTokens.length > 0 &&
      !codeTokens.every((tok) => doc.chunks.some((ic) => ic.lowerFullText.includes(tok.toLowerCase())))
    ) {
      return store({ grounded: false, anchor: null });
    }
    const directRes = isStatementGroundedInAnyAnchor(statement, evidenceAnchors, ctx.ambiguousMergedRowAnchors);
    if (directRes.anchor && hasLexicalEvidenceInText(trimmed, productName, directRes.anchor.located.quote)) {
      return store({ grounded: true, anchor: directRes.anchor });
    }
    const lineRes = findSingleLineAnchorInChunks(
      ctx,
      trimmed,
      clauseQs,
      clauseBareNums,
      strippedClause,
      doc,
      docModels,
      { requireLexicalForQualitative: true },
    );
    if (lineRes.anchor) {
      return store({ grounded: true, anchor: lineRes.anchor });
    }
    if (!hasCjk) {
      const hasAnyLexical = doc.chunks.some((ic) => hasLexicalEvidenceInText(trimmed, productName, ic.lowerFullText));
      return store({ grounded: hasAnyLexical, anchor: null });
    }
    return store({ grounded: true, anchor: null });
  }

  // 2) 先核对 product.evidence / evidences 锚点（必须同时通过扁平列位置、物理量与裸数字/未登记单位核验）
  const evRes = isStatementGroundedInAnyAnchor(statement, evidenceAnchors, ctx.ambiguousMergedRowAnchors);
  if (
    evRes.anchor &&
    bareNumbersAndUnitsMatchQuote(trimmed, evRes.anchor.located.quote, evRes.anchor.chunk.text)
  ) {
    return store({ grounded: true, anchor: evRes.anchor });
  }

  // 3) 核对全文分块中的合法单行 / 表行
  const lineRes = findSingleLineAnchorInChunks(
    ctx,
    trimmed,
    clauseQs,
    clauseBareNums,
    strippedClause,
    doc,
    docModels,
  );
  if (lineRes.anchor) {
    return store({ grounded: true, anchor: lineRes.anchor });
  }

  // 若该条已被扁平尺寸表列归属核验明确拒绝（含合并单元格缺列错位），严禁由下方宽松兜底路径绕过
  if (evRes.rejectedByFlatDim || lineRes.rejectedByFlatDim) {
    return store({ grounded: false, anchor: null, rejectedByFlatDim: true });
  }

  // 4) 无物理量但含独立裸数字：仅允许本产品单行/紧邻断行/图纸默认单位/标题编号匹配（严禁任意裸数 999 / 24 / 24 furlongs 通过）
  if (clauseQs.length === 0) {
    if (
      isGroundedInWrappedLines(ctx, trimmed, doc, docModels) ||
      isGroundedInDrawingUnitChunk(ctx, trimmed, clauseQs, clauseBareNums, doc, docModels)
    ) {
      return store({ grounded: true, anchor: null });
    }
    // 仅当中文描述里的独立序号（如“选件 1 / 2 / 4”）命中含本产品编号的章节标题时保留产品描述
    if (/[\u4e00-\u9fff]/u.test(trimmed) && pModelsArr.length > 0) {
      const matchedHeading = doc.chunks.some(
        (ic) =>
          pModelsArr.every((pm) => ic.headingModels.has(pm)) &&
          bareNumbersAndUnitsMatchQuote(trimmed, ic.headingText, ic.headingText),
      );
      if (matchedHeading) return store({ grounded: true, anchor: null });
    }
    return store({ grounded: false, anchor: null });
  }

  // 5) 单品连续纯数字列、字符拉伸行、数值主键规格表、图纸默认单位行、合法断行续接（均仅用于属性保留）
  if (
    isGroundedInSingleModelVerticalSequence(ctx, clauseQs, doc) ||
    isGroundedInLetterSpacedLine(ctx, trimmed, doc) ||
    isGroundedInSingleModelNumericSpecTable(ctx, trimmed, clauseQs, strippedClause, doc, docModels) ||
    isGroundedInDrawingUnitChunk(ctx, trimmed, clauseQs, clauseBareNums, doc, docModels) ||
    isGroundedInWrappedLines(ctx, trimmed, doc, docModels)
  ) {
    return store({ grounded: true, anchor: null });
  }

  // 6) 跨行范围/多参数复合句（如 "52 mm to 550 mm"）：每个物理量都须在原文合法行独立核验通过
  const allOk = areAllQuantitiesGroundedAcrossChunks(ctx, clauseQs, doc, docModels);
  return store({ grounded: allOk, anchor: null });
}

function filterGroundedClauseText(
  ctx: ProductGroundingContext,
  clause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): string | null {
  const trimmed = clause.trim();
  if (!trimmed) return null;
  if (isProductClauseGrounded(ctx, trimmed, doc, docModels).grounded) {
    return trimmed;
  }

  // 1) "Label: v1, v2, v3" 枚举列表（如 "Motor sizes: 50W, 100W, 200W, 400W, 750W"）逐项核验，仅剔除错项
  const labelListMatch = /^([^:：]{1,60}[:：])\s*(.+)$/u.exec(trimmed);
  if (labelListMatch) {
    const prefix = labelListMatch[1]!.trim();
    const body = labelListMatch[2]!.trim();
    const items = body
      .split(/\s*[,、]\s*/u)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length >= 2) {
      const kept = items.filter(
        (item) => isProductClauseGrounded(ctx, `${prefix} ${item}`, doc, docModels).grounded,
      );
      if (kept.length === items.length) return trimmed;
      if (kept.length > 0) return `${prefix} ${kept.join(', ')}`;
    }
  }

  // 2) "A and B" 双子句（如 "line counts from 8 to 86,400 (20 µm pitch) and 4,096 to 43,200 (40 µm pitch)"）
  if (/\s+and\s+/iu.test(trimmed)) {
    const prefixMetric = /^\s*(line\s+counts?|cycle\s+counts?)\b/iu.exec(trimmed)?.[1];
    const subParts = trimmed
      .split(/\s+and\s+/iu)
      .map((s) => s.trim())
      .filter(Boolean);
    if (subParts.length >= 2) {
      const kept: string[] = [];
      for (let i = 0; i < subParts.length; i += 1) {
        const sub = subParts[i]!;
        const probe = i > 0 && prefixMetric && !/line\s+counts?|cycle\s+counts?/iu.test(sub)
          ? `${prefixMetric} ${sub}`
          : sub;
        if (isProductClauseGrounded(ctx, probe, doc, docModels).grounded) {
          kept.push(probe);
        }
      }
      if (kept.length > 0) return kept.join('; ');
    }
  }

  return null;
}

function formatAttributeValues(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return [String(raw)];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim());
      else if (typeof item === 'number' && Number.isFinite(item)) out.push(String(item));
    }
    return out;
  }
  return [];
}

function filterGroundedAttributeValue(
  ctx: ProductGroundingContext,
  raw: unknown,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (isProductClauseGrounded(ctx, trimmed, doc, docModels).grounded) {
      return trimmed;
    }
    const parts = splitTopLevelAttributeClauses(trimmed);
    const kept: string[] = [];
    for (const part of parts) {
      const cleaned = filterGroundedClauseText(ctx, part, doc, docModels);
      if (cleaned) kept.push(cleaned);
    }
    if (kept.length === parts.length && parts.every((p, idx) => kept[idx] === p)) {
      return trimmed;
    }
    return kept.length > 0 ? kept.join('; ') : undefined;
  }
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return isProductClauseGrounded(ctx, String(raw), doc, docModels).grounded ? raw : undefined;
  }
  if (Array.isArray(raw)) {
    const kept: Array<string | number> = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        const cleaned = filterGroundedAttributeValue(ctx, item, doc, docModels);
        if (typeof cleaned === 'string' && cleaned) kept.push(cleaned);
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        if (isProductClauseGrounded(ctx, String(item), doc, docModels).grounded) {
          kept.push(item);
        }
      }
    }
    return kept.length > 0 ? kept : undefined;
  }
  return undefined;
}

function productNameAppearsInChunks(
  productName: string,
  indexedChunks: readonly IndexedChunk[],
): boolean {
  const models = extractProductIdentifiers(productName);
  const lowerName = productName.toLowerCase();
  if (models.size > 0) {
    const allDirect = [...models].every((m) => indexedChunks.some((ic) => ic.allModels.has(m)));
    if (allDirect) return true;
    // 带完整订货号（如 SS-6M0-7-2RP）绝不退化为松散词块重叠，仅允许连字符空白差异的完整边界匹配
    const orderingCodes = extractCatalogOrderingCodes(productName);
    if (orderingCodes.size > 0) {
      return [...orderingCodes].every((code) => {
        const escaped = code.toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const boundedRe = new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, 'u');
        return indexedChunks.some((ic) => boundedRe.test(ic.lowerFullText));
      });
    }
    const compactName = lowerName.replace(/\s*-\s*/gu, '-');
    return indexedChunks.some((ic) => ic.lowerFullText.replace(/\s*-\s*/gu, '-').includes(compactName));
  }
  if (indexedChunks.some((ic) => ic.lowerFullText.includes(lowerName))) return true;
  const tokens = (lowerName.match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? []).filter(
    (t) => !PRODUCT_NAME_STOP_WORDS.has(t),
  );
  if (tokens.length === 0) return false;
  const matched = tokens.filter((t) => indexedChunks.some((ic) => ic.lowerFullText.includes(t)));
  const minRequired = tokens.length <= 2 ? tokens.length : Math.ceil(tokens.length * 0.6);
  return matched.length >= minRequired && matched.some((t) => t.length >= 3);
}

/**
 * 确定性过滤模型抽取的产品与属性：
 * 拦截跨型号参数错绑（如 SDSSA13 挂 200W/400W/750W）、合并单元格错列、擅自补材质前缀、空格千分位截断倍率错及未在原分块出现的虚构型号；
 * 同时基于全文分块与章节标题核验有效规格，避免因 product.evidence 仅摘录表头而误删有效产品与参数。
 */
const PRODUCT_ATTR_TO_CLAIM_TYPE: Readonly<Record<string, AssistedDocumentClaimType>> = Object.freeze({
  params: 'param',
  materials: 'param',
  certifications: 'certification',
  moq: 'moq',
  lead_time: 'lead_time',
});

function findVerifiedSuggestionAnchor(
  ctx: ProductGroundingContext,
  clause: string,
  doc: IndexedDocument,
  docModels: ReadonlySet<string>,
): { readonly anchor: ProductEvidenceAnchor; readonly statement: string } | null {
  const trimmed = clause.trim();
  if (!trimmed) return null;
  const { productName } = ctx;
  const fullStatement = normalizeStatement(`${productName}: ${trimmed}`);
  const clauseQs = extractQuantities(trimmed);
  const strippedClause = stripAlnumCodeTokens(trimmed);
  const clauseBareNums = extractBareSignedNumbers(strippedClause);
  const hasNumsOrQs = clauseQs.length > 0 || clauseBareNums.length > 0;

  let chosenAnchor: ProductEvidenceAnchor | null;
  const cached = ctx.clauseCache.get(trimmed);
  if (cached !== undefined) {
    if (cached.rejectedByFlatDim) return null;
    chosenAnchor = cached.anchor;
  } else {
    const evRes = isStatementGroundedInAnyAnchor(fullStatement, ctx.evidenceAnchors, ctx.ambiguousMergedRowAnchors);
    if (
      evRes.anchor &&
      bareNumbersAndUnitsMatchQuote(trimmed, evRes.anchor.located.quote, evRes.anchor.chunk.text) &&
      (hasNumsOrQs || hasLexicalEvidenceInText(trimmed, productName, evRes.anchor.located.quote))
    ) {
      chosenAnchor = evRes.anchor;
    } else {
      const lineRes = findSingleLineAnchorInChunks(
        ctx,
        trimmed,
        clauseQs,
        clauseBareNums,
        strippedClause,
        doc,
        docModels,
        { requireLexicalForQualitative: true },
      );
      if (evRes.rejectedByFlatDim || lineRes.rejectedByFlatDim) return null;
      chosenAnchor = lineRes.anchor;
    }
  }

  if (!chosenAnchor) return null;
  if (!bareNumbersAndUnitsMatchQuote(trimmed, chosenAnchor.located.quote, chosenAnchor.chunk.text)) {
    return null;
  }
  if (!hasNumsOrQs && !hasLexicalEvidenceInText(trimmed, productName, chosenAnchor.located.quote)) {
    return null;
  }

  // 若产品名为无具体型号的通名（如 Pump），且锚定原文行存在单一具体型号（如 ZX100），必须在建议陈述中显式绑定该型号
  let effectiveProductName = productName;
  if (ctx.pModels.size === 0) {
    const quoteIds = [...extractProductIdentifiers(chosenAnchor.located.quote)].filter(
      (id) => !isNonCompetingStandardCode(id, docModels),
    );
    if (quoteIds.length === 1 && !productName.toUpperCase().includes(quoteIds[0]!)) {
      effectiveProductName = `${productName} (${quoteIds[0]!})`;
    }
  }
  const scopedStatement = normalizeStatement(`${effectiveProductName}: ${trimmed}`);
  const statement = isStatementGroundedInAnyAnchor(scopedStatement, [chosenAnchor]).anchor
    ? scopedStatement
    : isStatementGroundedInAnyAnchor(fullStatement, [chosenAnchor]).anchor
      ? fullStatement
      : normalizeStatement(trimmed);
  if (!isStatementGroundedInAnyAnchor(statement, [chosenAnchor]).anchor) return null;
  return { anchor: chosenAnchor, statement };
}

interface PendingProductSuggestionEntry {
  readonly attrKey: string;
  readonly claimType: AssistedDocumentClaimType;
  readonly rawClause: string;
  statement: string;
  readonly anchor: ProductEvidenceAnchor;
  readonly quantities: readonly NormalizedQuantity[];
  readonly lineConditions: readonly string[];
  readonly stmtConditions: readonly string[];
}

function resolveCrossClauseConditionsAndConflicts(
  productName: string,
  entries: PendingProductSuggestionEntry[],
): { readonly conflicts: string[]; readonly clauseReplacements: Map<string, string> } {
  const conflicts: string[] = [];
  const clauseReplacements = new Map<string, string>();
  const byDim = new Map<string, PendingProductSuggestionEntry[]>();
  for (const entry of entries) {
    if (entry.claimType !== 'param' || entry.quantities.length !== 1) continue;
    const dim = entry.quantities[0]!.dimension;
    const list = byDim.get(dim) ?? [];
    list.push(entry);
    byDim.set(dim, list);
  }

  for (const [dim, list] of byDim.entries()) {
    if (list.length < 2) continue;
    // 检查是否存在明显不同的数值（同型号同量纲多值）
    const distinctValues: number[] = [];
    for (const item of list) {
      const v = item.quantities[0]!.value;
      if (!distinctValues.some((d) => Math.abs(d - v) <= Math.max(1e-6, Math.abs(v) * 1e-4))) {
        distinctValues.push(v);
      }
    }
    if (distinctValues.length < 2) continue;

    // 1) 若各条目所引原文行带不同条件词（如 input vs output）且陈述尚未写明，则自动补回适用条件
    const distinctLineCondSigs = new Set(list.map((it) => it.lineConditions.join(',')));
    const allHaveLineCond = list.every((it) => it.lineConditions.length > 0);
    if (allHaveLineCond && distinctLineCondSigs.size >= 2) {
      for (const item of list) {
        const missingConds = item.lineConditions.filter((c) => !item.stmtConditions.includes(c));
        if (missingConds.length > 0) {
          const suffix = ` (${missingConds.join('/')})`;
          item.statement = normalizeStatement(`${item.statement}${suffix}`);
          clauseReplacements.set(item.rawClause, `${item.rawClause}${suffix}`);
        }
      }
      continue;
    }

    // 2) 若跨不同分块对同型号同量纲给出不同数值、且无显式字段名或条件词区分，则并列保留并标注冲突待核对
    const distinctChunks = new Set(list.map((it) => it.anchor.chunk.seq));
    const distinctFields = new Set(
      list.map((it) => extractExplicitFieldLabelForDedup(it.statement, extractProductIdentifiers(it.statement))),
    );
    const distinctStmtConds = new Set(list.map((it) => it.stmtConditions.join(',')));
    if (distinctChunks.size >= 2 && distinctFields.size <= 1 && distinctStmtConds.size <= 1) {
      const summary = list
        .map((it) => `${it.quantities[0]!.raw} (chunk ${it.anchor.chunk.seq})`)
        .join(' vs ');
      conflicts.push(`${productName} ${dim} 跨块冲突待核对: ${summary}`);
      for (const item of list) {
        item.statement = normalizeStatement(`${item.statement} [跨块冲突待核对]`);
      }
    }
  }
  return { conflicts, clauseReplacements };
}

/**
 * 单次建索引同时完成产品核验过滤与 `ModelClaimSuggestion` 建议生成，避免重复全量扫描分块。
 */
export function groundDocumentProductsWithSuggestions<T extends GroundedDocumentProductInput>(
  products: readonly T[],
  chunks: readonly GroundedDocumentChunkInput[],
  maxPerProduct = 6,
): {
  readonly groundedProducts: T[];
  readonly suggestionsByChunk: Map<number, ModelClaimSuggestion[]>;
} {
  const byChunk = new Map<number, ModelClaimSuggestion[]>();
  if (products.length === 0 || chunks.length === 0) {
    return { groundedProducts: [], suggestionsByChunk: byChunk };
  }
  const doc = indexDocumentChunks(chunks);
  const docModels = new Set<string>();
  for (const product of products) {
    for (const m of extractProductIdentifiers(product.name)) docModels.add(m);
  }

  const seen = new Set<string>();
  const push = (seq: number, item: ModelClaimSuggestion) => {
    const key = `${seq}:${item.type}:${item.statement.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const list = byChunk.get(seq) ?? [];
    list.push(item);
    byChunk.set(seq, list);
  };

  const makeSuggestionFromAnchor = (
    product: T,
    claimType: AssistedDocumentClaimType,
    statement: string,
    anchor: ProductEvidenceAnchor,
  ): ModelClaimSuggestion => {
    const chunkProv = readChunkProvenance(anchor.chunk.meta);
    const sourceKind = chunkProv.sourceKind ?? product.sourceKind;
    const pageNumber = chunkProv.pageNumber ?? product.pageNumber;
    const pageImageSha256 = chunkProv.pageImageSha256 ?? product.pageImageSha256;
    return {
      type: claimType,
      statement,
      quote: anchor.located.quote,
      confidence: product.confidence,
      ...(sourceKind ? { sourceKind } : {}),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      ...(pageImageSha256 ? { pageImageSha256 } : {}),
    };
  };

  const groundedProducts: T[] = [];
  for (const product of products) {
    if (!productNameAppearsInChunks(product.name, doc.chunks)) continue;
    const ctx = buildProductGroundingContext(product, doc, docModels);

    const filteredDescription =
      typeof product.description === 'string' && product.description.trim()
        ? isProductClauseGrounded(ctx, product.description.trim(), doc, docModels).grounded
          ? product.description.trim()
          : undefined
        : undefined;

    let filteredAttributes: Record<string, unknown> | undefined;
    if (product.attributes && typeof product.attributes === 'object' && !Array.isArray(product.attributes)) {
      const nextAttrs: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(product.attributes)) {
        const kept = filterGroundedAttributeValue(ctx, val, doc, docModels);
        if (kept !== undefined) {
          nextAttrs[key] = kept;
        }
      }
      if (Object.keys(nextAttrs).length > 0) {
        filteredAttributes = nextAttrs;
      }
    }

    // 剔除未在原文逐字命中的改写 evidence（防止如 SS-6M0-7-2RP 这类改写引文残留）
    const verifiedEvidence = ctx.primaryEvidenceLocated
      ? product.evidence
      : ctx.locatedEvidences[0];

    const pendingEntries: PendingProductSuggestionEntry[] = [];
    if (filteredAttributes) {
      for (const [attrKey, rawVal] of Object.entries(filteredAttributes)) {
        const claimType = PRODUCT_ATTR_TO_CLAIM_TYPE[attrKey];
        if (!claimType) continue;
        for (const valText of formatAttributeValues(rawVal)) {
          const clauses = splitTopLevelAttributeClauses(valText);
          for (const clause of clauses) {
            const found = findVerifiedSuggestionAnchor(ctx, clause, doc, docModels);
            if (!found) continue;
            pendingEntries.push({
              attrKey,
              claimType,
              rawClause: clause,
              statement: found.statement,
              anchor: found.anchor,
              quantities: extractQuantities(clause, found.anchor.chunk.text),
              lineConditions: extractConditionTokens(found.anchor.located.quote),
              stmtConditions: extractConditionTokens(found.statement),
            });
          }
        }
      }
    }

    const { conflicts, clauseReplacements } = resolveCrossClauseConditionsAndConflicts(
      product.name,
      pendingEntries,
    );

    // 若自动补回了适用条件（如 input/output），同步更新过滤后的产品属性以保留适用范围
    if (filteredAttributes && clauseReplacements.size > 0) {
      for (const [k, v] of Object.entries(filteredAttributes)) {
        if (typeof v === 'string' && clauseReplacements.has(v)) {
          filteredAttributes[k] = clauseReplacements.get(v)!;
        } else if (Array.isArray(v)) {
          filteredAttributes[k] = v.map((item) =>
            typeof item === 'string' && clauseReplacements.has(item)
              ? clauseReplacements.get(item)!
              : item,
          );
        }
      }
    }

    const groundedProduct: T = {
      ...product,
      ...(verifiedEvidence !== undefined ? { evidence: verifiedEvidence } : { evidence: undefined }),
      ...(ctx.locatedEvidences.length > 0 ? { evidences: ctx.locatedEvidences } : {}),
      ...(filteredDescription !== undefined ? { description: filteredDescription } : { description: undefined }),
      ...(filteredAttributes !== undefined ? { attributes: filteredAttributes } : { attributes: undefined }),
      ...(conflicts.length > 0 ? { conflicts } : {}),
    };
    groundedProducts.push(groundedProduct);

    if (maxPerProduct <= 0) continue;

    let added = 0;
    for (const entry of pendingEntries) {
      if (added >= maxPerProduct) break;
      push(
        entry.anchor.chunk.seq,
        makeSuggestionFromAnchor(groundedProduct, entry.claimType, entry.statement, entry.anchor),
      );
      added += 1;
    }

    // 若因合并单元格缺列拒绝了不确定的单列绑定，保留原表行作为待人工核对证据（绝不凭空编造列名）
    for (const rawRowAnchor of ctx.ambiguousMergedRowAnchors.values()) {
      if (added >= maxPerProduct) break;
      const rawRowStatement = normalizeStatement(
        `${groundedProduct.name}: ${RAW_MERGED_ROW_MARKER}: ${rawRowAnchor.located.quote}`,
      );
      push(
        rawRowAnchor.chunk.seq,
        makeSuggestionFromAnchor(groundedProduct, 'param', rawRowStatement, rawRowAnchor),
      );
      added += 1;
    }

    if (added === 0 && typeof groundedProduct.description === 'string' && groundedProduct.description.trim()) {
      const found = findVerifiedSuggestionAnchor(ctx, groundedProduct.description.trim(), doc, docModels);
      if (found) {
        push(
          found.anchor.chunk.seq,
          makeSuggestionFromAnchor(groundedProduct, 'capability', found.statement, found.anchor),
        );
      }
    }
  }

  return { groundedProducts, suggestionsByChunk: byChunk };
}

/**
 * 确定性过滤模型抽取的产品与属性：
 * 拦截跨型号参数错绑（如 SDSSA13 挂 200W/400W/750W）、空格千分位截断倍率错（如 8 192 读成 8）、无根据裸数/定性幻觉及未在原分块出现的虚构型号；
 * 同时基于全文分块与章节标题核验有效规格，避免因 product.evidence 仅摘录表头而误删有效产品与参数。
 */
export function filterGroundedDocumentProducts<T extends GroundedDocumentProductInput>(
  products: readonly T[],
  chunks: readonly GroundedDocumentChunkInput[],
): T[] {
  return groundDocumentProductsWithSuggestions(products, chunks, 0).groundedProducts;
}

/**
 * 将经原文核验的产品与属性转为带精确原文引用的 `ModelClaimSuggestion`（按 chunkSeq 分组），
 * 经既有 `NEEDS_REVIEW` 草稿链路落库，遵守 #1292 权限边界且不直接写正式 offering。
 */
export function buildProductClaimSuggestions(
  products: readonly GroundedDocumentProductInput[],
  chunks: readonly GroundedDocumentChunkInput[],
  maxPerProduct = 6,
): Map<number, ModelClaimSuggestion[]> {
  return groundDocumentProductsWithSuggestions(products, chunks, maxPerProduct).suggestionsByChunk;
}

/** Ground against every source page of the product, including sibling chunks
 * with table headers. Never borrow a matching number from an unrelated page. */
export async function groundSourcePageProducts<T extends GroundedDocumentProductInput>(
  products: readonly T[],
  chunks: readonly GroundedDocumentChunkInput[],
  signal?: AbortSignal,
) {
  const bySeq = new Map(chunks.map(chunk => [chunk.seq, readChunkProvenance(chunk.meta).pageNumber]));
  const groups = new Map<string, { items: T[]; source: readonly GroundedDocumentChunkInput[] }>();
  for (const product of products) {
    const seqs = new Set(product.sourceChunkSeqs);
    const pages = new Set([...seqs].map(seq => bySeq.get(seq)).filter((n): n is number => n !== undefined));
    if (product.pageNumber) pages.add(product.pageNumber);
    const source = pages.size ? chunks.filter(chunk => pages.has(bySeq.get(chunk.seq) ?? -1))
      : seqs.size ? chunks.filter(chunk => seqs.has(chunk.seq)) : chunks;
    const key = source.map(chunk => chunk.seq).join(',');
    const group = groups.get(key) ?? { items: [] as T[], source };
    group.items.push(product);
    groups.set(key, group);
  }
  const groundedProducts: T[] = [];
  const suggestionsByChunk = new Map<number, ModelClaimSuggestion[]>();
  for (const {items, source} of groups.values()) {
    await new Promise<void>(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
    const result = groundDocumentProductsWithSuggestions(items, source, Number.MAX_SAFE_INTEGER);
    groundedProducts.push(...result.groundedProducts);
    for (const [seq, list] of result.suggestionsByChunk)
      suggestionsByChunk.set(seq, [...(suggestionsByChunk.get(seq) ?? []), ...list]);
  }
  return {groundedProducts, suggestionsByChunk};
}
