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
import {
  documentClaimQuoteBytes,
  MAX_DOCUMENT_CLAIM_QUOTE_CHARS,
  MAX_DOCUMENT_CLAIM_STATEMENT_CHARS,
  validDocumentClaimStatement,
  validDocumentClaimType,
} from '../claim/document-claim-basis';
import {
  extractModelCodes,
  extractQuantities,
  hasValidQuoteBoundaries,
  isClaimGroundedInQuote,
  isMultiModelMarkdownTableQuote,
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
}

export interface ExtractedDocumentClaimCandidate {
  readonly type: string;
  readonly statement: string;
  readonly quote: string;
  readonly quoteStartByte: number;
  readonly quoteEndByte: number;
  readonly quoteDigest: string;
  readonly confidence: number;
  readonly extractionSource: 'deterministic' | 'model_verified';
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
  readonly confidence: number;
}

export interface GroundedDocumentChunkInput {
  readonly seq: number;
  readonly text: string;
  readonly meta?: unknown;
}

const DEFAULT_MAX_CANDIDATES = 12;
const HARD_MAX_CANDIDATES = 40;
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
    const sentenceRe = /[^。！？!?;；]+(?:[。！？!?;；]|(?=\.\s+[A-Z\u4e00-\u9fff])|$)/gu;
    let sentMatch: RegExpExecArray | null;
    while ((sentMatch = sentenceRe.exec(lineText)) !== null) {
      const raw = sentMatch[0];
      const leadingWs = /^\s*/u.exec(raw)?.[0].length ?? 0;
      const trimmed = raw.trim();
      if (trimmed.length < MIN_SEGMENT_CHARS) continue;
      const clamped =
        Array.from(trimmed).length > MAX_DOCUMENT_CLAIM_QUOTE_CHARS
          ? Array.from(trimmed).slice(0, MAX_DOCUMENT_CLAIM_QUOTE_CHARS).join('').trim()
          : trimmed;
      if (clamped.length < MIN_SEGMENT_CHARS) continue;
      const charIndex = lineStartChar + sentMatch.index + leadingWs;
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

function clampMaxCandidates(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) return DEFAULT_MAX_CANDIDATES;
  return Math.min(raw, HARD_MAX_CANDIDATES);
}

/** 零幻觉确定性抽取：仅产出可由服务端 UTF-8 字节边界 100% 复核的候选 Claim。 */
export function extractDeterministicDocumentClaims(
  chunkText: string,
  opts?: { maxCandidates?: number; headingPath?: readonly string[] },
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
        !extractModelCodes(statement).size &&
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
    out.push({
      type: matched.type,
      statement,
      quote: located.quote,
      quoteStartByte: located.quoteStartByte,
      quoteEndByte: located.quoteEndByte,
      quoteDigest: located.quoteDigest,
      confidence: matched.confidence,
      extractionSource: 'deterministic',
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
 * 所有模型建议必须通过 type/statement 契约与 `locateQuoteByteRange` 服务端原句字节复核，
 * 未锚定在原文中的建议一律丢弃并计入 `droppedModelSuggestions`。
 */
export function proposeDocumentClaimCandidates(
  chunkText: string,
  modelSuggestions: readonly ModelClaimSuggestion[] = [],
  opts?: { maxCandidates?: number; headingPath?: readonly string[] },
): ProposalResult {
  const limit = clampMaxCandidates(opts?.maxCandidates);
  const seen = new Set<string>();
  const candidates: ExtractedDocumentClaimCandidate[] = [];
  let droppedModelSuggestions = 0;
  const chunkBytes = Buffer.from(chunkText, 'utf8');

  for (const suggestion of modelSuggestions) {
    if (!validDocumentClaimType(suggestion.type) || !validDocumentClaimStatement(suggestion.statement)) {
      droppedModelSuggestions += 1;
      continue;
    }
    const statement = normalizeStatement(suggestion.statement);
    let groundedLocation: LocatedQuoteRange | null = null;
    let searchFrom = 0;
    while (searchFrom < chunkBytes.length) {
      const located = locateQuoteByteRange(chunkText, suggestion.quote, searchFrom);
      if (!located) break;
      const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
      const quoteEndChar = quoteStartChar + located.quote.length;
      if (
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
      searchFrom = located.quoteStartByte + 1;
    }
    if (!groundedLocation) {
      droppedModelSuggestions += 1;
      continue;
    }
    const dedupKey = `${suggestion.type}:${groundedLocation.quoteDigest}:${statement.toLowerCase()}`;
    if (seen.has(dedupKey) || candidates.length >= limit) continue;
    seen.add(dedupKey);
    candidates.push({
      type: suggestion.type,
      statement,
      quote: groundedLocation.quote,
      quoteStartByte: groundedLocation.quoteStartByte,
      quoteEndByte: groundedLocation.quoteEndByte,
      quoteDigest: groundedLocation.quoteDigest,
      confidence: clampConfidence(suggestion.confidence),
      extractionSource: 'model_verified',
    });
  }

  for (const det of extractDeterministicDocumentClaims(chunkText, {
    maxCandidates: limit,
    ...(opts?.headingPath ? { headingPath: opts.headingPath } : {}),
  })) {
    if (candidates.length >= limit) break;
    const dedupKey = `${det.type}:${det.quoteDigest}:${det.statement.toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    candidates.push(det);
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
  readonly lineModels: ReadonlySet<string>;
}

interface IndexedChunk {
  readonly chunk: GroundedDocumentChunkInput;
  readonly headingPath?: readonly string[];
  readonly headingText: string;
  readonly lowerFullText: string;
  readonly headingModels: ReadonlySet<string>;
  readonly chunkModels: ReadonlySet<string>;
  readonly allModels: ReadonlySet<string>;
  readonly lines: readonly IndexedChunkLine[];
}

const MARKDOWN_SEP_LINE_RE = /^[\s|:-]+$/u;
const SERIES_HEADING_RE = /\bseries\b|系列|共用/iu;
const PRODUCT_NAME_STOP_WORDS = new Set([
  'series', 'family', 'accessories', 'accessory', 'type', 'model', 'models', 'system', 'systems',
  'unit', 'units', 'product', 'products', 'the', 'and', 'for', 'with', 'from', 'ring', 'rings',
  'stage', 'stages', 'drive', 'drives', 'motor', 'motors', 'power', 'supply', 'supplies',
  'switch', 'switching', 'ac', 'dc', 'industrial', 'digital', 'analog', 'linear', 'rotary',
]);

function indexDocumentChunks(chunks: readonly GroundedDocumentChunkInput[]): IndexedChunk[] {
  return chunks.map((chunk) => {
    const headingPath = readChunkHeadingPath(chunk.meta);
    const headingText = headingPath?.join(' ') ?? '';
    const headingModels = extractModelCodes(headingText);
    const chunkModels = extractModelCodes(chunk.text);
    const allModels = new Set<string>([...headingModels, ...chunkModels]);
    const lines: IndexedChunkLine[] = [];
    let offset = 0;
    for (const rawLine of chunk.text.split('\n')) {
      const lineLen = rawLine.length;
      const lineText = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const trimmed = lineText.trim();
      if (trimmed.length >= 2 && !MARKDOWN_SEP_LINE_RE.test(trimmed)) {
        const leadingWs = lineText.indexOf(trimmed);
        const startChar = offset + (leadingWs >= 0 ? leadingWs : 0);
        const endChar = startChar + trimmed.length;
        lines.push({
          text: trimmed,
          startChar,
          endChar,
          isTableLine: trimmed.includes('|'),
          lineModels: extractModelCodes(trimmed),
        });
      }
      offset += lineLen + 1;
    }
    return {
      chunk,
      ...(headingPath ? { headingPath } : {}),
      headingText,
      lowerFullText: `${headingText}\n${chunk.text}`.toLowerCase(),
      headingModels,
      chunkModels,
      allModels,
      lines,
    };
  });
}

function locateProductEvidenceAnchors(
  product: GroundedDocumentProductInput,
  chunks: readonly GroundedDocumentChunkInput[],
): ProductEvidenceAnchor[] {
  const quote = product.evidence?.trim();
  if (!quote) return [];
  const anchors: ProductEvidenceAnchor[] = [];
  for (const chunk of chunks) {
    const chunkBytes = Buffer.from(chunk.text, 'utf8');
    let searchFrom = 0;
    while (searchFrom < chunkBytes.length) {
      const located = locateQuoteByteRange(chunk.text, quote, searchFrom);
      if (!located) break;
      const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
      const quoteEndChar = quoteStartChar + located.quote.length;
      const headingPath = readChunkHeadingPath(chunk.meta);
      anchors.push({
        chunk,
        located,
        quoteStartChar,
        quoteEndChar,
        ...(headingPath ? { headingPath } : {}),
      });
      searchFrom = located.quoteStartByte + 1;
      if (anchors.length >= 6) return anchors;
    }
  }
  return anchors;
}

function isStatementGroundedInAnyAnchor(
  statement: string,
  anchors: readonly ProductEvidenceAnchor[],
): ProductEvidenceAnchor | null {
  for (const anchor of anchors) {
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
      return anchor;
    }
  }
  return null;
}

function makeLineAnchor(ic: IndexedChunk, line: IndexedChunkLine): ProductEvidenceAnchor | null {
  const startByteHint = Buffer.byteLength(ic.chunk.text.slice(0, line.startChar), 'utf8');
  const located = locateQuoteByteRange(ic.chunk.text, line.text, startByteHint);
  if (!located) return null;
  const quoteStartChar = Buffer.from(ic.chunk.text, 'utf8').subarray(0, located.quoteStartByte).toString('utf8').length;
  return {
    chunk: ic.chunk,
    located,
    quoteStartChar,
    quoteEndChar: quoteStartChar + located.quote.length,
    ...(ic.headingPath ? { headingPath: ic.headingPath } : {}),
  };
}

function chunkHasConflictingSiblingModels(
  ic: IndexedChunk,
  pModels: ReadonlySet<string>,
  docModels: ReadonlySet<string>,
): boolean {
  if (pModels.size === 0) return false;
  const isSeriesHeading = SERIES_HEADING_RE.test(ic.headingText);
  const isSeriesPrefix = (code: string) =>
    isSeriesHeading && [...pModels].some((pm) => pm.startsWith(code) && pm.length > code.length);
  const conflictingDocSibling = [...ic.chunkModels].some(
    (cm) => !pModels.has(cm) && docModels.has(cm) && !isSeriesPrefix(cm),
  );
  if (conflictingDocSibling) return true;
  const hasOwnFlatLine = ic.lines.some(
    (l) => !l.isTableLine && [...pModels].some((pm) => l.lineModels.has(pm)),
  );
  if (!hasOwnFlatLine) return false;
  return ic.lines.some(
    (l) =>
      !l.isTableLine &&
      extractQuantities(l.text).length > 0 &&
      [...l.lineModels].some((lm) => !pModels.has(lm) && !isSeriesPrefix(lm)),
  );
}

function findSingleLineAnchorInChunks(
  productName: string,
  pModels: ReadonlySet<string>,
  clause: string,
  indexedChunks: readonly IndexedChunk[],
  docModels: ReadonlySet<string>,
): ProductEvidenceAnchor | null {
  const statement = normalizeStatement(`${productName}: ${clause}`);
  for (const ic of indexedChunks) {
    const isSeriesHeading = SERIES_HEADING_RE.test(ic.headingText);
    const isSeriesPrefix = (code: string) =>
      isSeriesHeading && [...pModels].some((pm) => pm.startsWith(code) && pm.length > code.length);
    const conflictingFlat = chunkHasConflictingSiblingModels(ic, pModels, docModels);

    for (const line of ic.lines) {
      let stmtToCheck = statement;
      if (line.isTableLine) {
        const sharedSeriesTable =
          pModels.size > 0 &&
          isSeriesHeading &&
          ic.headingModels.size > 0 &&
          line.lineModels.size === 0 &&
          [...ic.headingModels].every(isSeriesPrefix) &&
          !isMultiModelMarkdownTableQuote(ic.chunk.text, line.startChar, line.endChar);
        if (sharedSeriesTable) stmtToCheck = normalizeStatement(clause);
      } else if (pModels.size > 0) {
        if (line.lineModels.size > 0) {
          if (![...pModels].every((pm) => line.lineModels.has(pm))) continue;
        } else if (conflictingFlat) {
          continue;
        }
      }

      if (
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
        if (anchor) return anchor;
      }
    }
  }
  return null;
}

function formatQuantityProbe(q: NormalizedQuantity): string {
  if (q.dimension === 'line_count') return `${q.value} lines`;
  if (q.dimension === 'cycle_count') return `${q.value} cycles`;
  return q.raw;
}

function areAllQuantitiesGroundedAcrossChunks(
  productName: string,
  pModels: ReadonlySet<string>,
  clauseQuantities: readonly NormalizedQuantity[],
  evidenceAnchors: readonly ProductEvidenceAnchor[],
  indexedChunks: readonly IndexedChunk[],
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
    const probeStmt = normalizeStatement(`${productName}: ${probeClause}`);
    if (isStatementGroundedInAnyAnchor(probeStmt, evidenceAnchors)) continue;
    if (findSingleLineAnchorInChunks(productName, pModels, probeClause, indexedChunks, docModels)) continue;
    // 若同时携带条件失败（如条件与值分属不同子句/行），仅在目标量非 line_count/cycle_count 时退回无条件探测
    if (conds.length > 0 && q.dimension !== 'line_count' && q.dimension !== 'cycle_count') {
      const bareClause = formatQuantityProbe(q);
      const bareStmt = normalizeStatement(`${productName}: ${bareClause}`);
      if (
        isStatementGroundedInAnyAnchor(bareStmt, evidenceAnchors) ||
        findSingleLineAnchorInChunks(productName, pModels, bareClause, indexedChunks, docModels)
      ) {
        continue;
      }
    }
    return false;
  }
  return true;
}

function isProductClauseGrounded(
  productName: string,
  pModels: ReadonlySet<string>,
  clause: string,
  evidenceAnchors: readonly ProductEvidenceAnchor[],
  indexedChunks: readonly IndexedChunk[],
  docModels: ReadonlySet<string>,
): { grounded: boolean; anchor: ProductEvidenceAnchor | null } {
  const trimmed = clause.trim();
  if (!trimmed) return { grounded: false, anchor: null };
  const statement = normalizeStatement(`${productName}: ${trimmed}`);
  const clauseQs = extractQuantities(trimmed);

  // 无物理量且无数字的纯定性描述（产品本身已通过原文存在性核验）
  if (clauseQs.length === 0 && !/\d/u.test(trimmed)) {
    const directAnchor = isStatementGroundedInAnyAnchor(statement, evidenceAnchors);
    return { grounded: true, anchor: directAnchor };
  }

  const anchorFromEvidence = isStatementGroundedInAnyAnchor(statement, evidenceAnchors);
  if (anchorFromEvidence) {
    return { grounded: true, anchor: anchorFromEvidence };
  }

  const lineAnchor = findSingleLineAnchorInChunks(productName, pModels, trimmed, indexedChunks, docModels);
  if (lineAnchor) {
    return { grounded: true, anchor: lineAnchor };
  }

  // 无物理量但含数字（如认证编号 UL508 / IEC62368-1 / 行程数字）：若无冲突型号且数字或标准词出现在原文则保留
  if (clauseQs.length === 0) {
    const nums = trimmed.match(/\d+(?:\.\d+)?/gu) ?? [];
    if (nums.length > 0 && nums.every((n) => indexedChunks.some((ic) => ic.lowerFullText.includes(n.toLowerCase())))) {
      return { grounded: true, anchor: null };
    }
    return { grounded: false, anchor: null };
  }

  // 跨行范围/多参数复合句（如 "52 mm to 550 mm"）：每个物理量都须在原文合法行独立核验通过
  const allOk = areAllQuantitiesGroundedAcrossChunks(
    productName,
    pModels,
    clauseQs,
    evidenceAnchors,
    indexedChunks,
    docModels,
  );
  return { grounded: allOk, anchor: null };
}

function filterGroundedClauseText(
  productName: string,
  pModels: ReadonlySet<string>,
  clause: string,
  evidenceAnchors: readonly ProductEvidenceAnchor[],
  indexedChunks: readonly IndexedChunk[],
  docModels: ReadonlySet<string>,
): string | null {
  const trimmed = clause.trim();
  if (!trimmed) return null;
  if (isProductClauseGrounded(productName, pModels, trimmed, evidenceAnchors, indexedChunks, docModels).grounded) {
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
        (item) =>
          isProductClauseGrounded(productName, pModels, `${prefix} ${item}`, evidenceAnchors, indexedChunks, docModels)
            .grounded,
      );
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
        if (isProductClauseGrounded(productName, pModels, probe, evidenceAnchors, indexedChunks, docModels).grounded) {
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
  productName: string,
  pModels: ReadonlySet<string>,
  raw: unknown,
  evidenceAnchors: readonly ProductEvidenceAnchor[],
  indexedChunks: readonly IndexedChunk[],
  docModels: ReadonlySet<string>,
): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (isProductClauseGrounded(productName, pModels, trimmed, evidenceAnchors, indexedChunks, docModels).grounded) {
      return trimmed;
    }
    const parts = trimmed
      .split(/[;；\n]+/u)
      .map((p) => p.trim())
      .filter(Boolean);
    const kept: string[] = [];
    for (const part of parts) {
      const cleaned = filterGroundedClauseText(
        productName,
        pModels,
        part,
        evidenceAnchors,
        indexedChunks,
        docModels,
      );
      if (cleaned) kept.push(cleaned);
    }
    return kept.length > 0 ? kept.join('; ') : undefined;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return isProductClauseGrounded(productName, pModels, String(raw), evidenceAnchors, indexedChunks, docModels)
      .grounded
      ? raw
      : undefined;
  }
  if (Array.isArray(raw)) {
    const kept: Array<string | number> = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        const cleaned = filterGroundedAttributeValue(
          productName,
          pModels,
          item,
          evidenceAnchors,
          indexedChunks,
          docModels,
        );
        if (typeof cleaned === 'string' && cleaned) kept.push(cleaned);
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        if (
          isProductClauseGrounded(productName, pModels, String(item), evidenceAnchors, indexedChunks, docModels)
            .grounded
        ) {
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
  const models = extractModelCodes(productName);
  const lowerName = productName.toLowerCase();
  if (models.size > 0) {
    const allDirect = [...models].every((m) => indexedChunks.some((ic) => ic.allModels.has(m)));
    if (allDirect) return true;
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
 * 拦截跨型号参数错绑（如 SDSSA13 挂 200W/400W/750W）、空格千分位截断倍率错（如 8 192 读成 8）及未在原分块出现的虚构型号；
 * 同时基于全文分块与章节标题核验有效规格，避免因 product.evidence 仅摘录表头而误删有效产品与参数。
 */
export function filterGroundedDocumentProducts<T extends GroundedDocumentProductInput>(
  products: readonly T[],
  chunks: readonly GroundedDocumentChunkInput[],
): T[] {
  if (products.length === 0 || chunks.length === 0) return [];
  const indexedChunks = indexDocumentChunks(chunks);
  const docModels = new Set<string>();
  for (const product of products) {
    for (const m of extractModelCodes(product.name)) docModels.add(m);
  }

  const out: T[] = [];
  for (const product of products) {
    if (!productNameAppearsInChunks(product.name, indexedChunks)) continue;
    const pModels = extractModelCodes(product.name);
    const evidenceAnchors = locateProductEvidenceAnchors(product, chunks);

    const filteredDescription =
      typeof product.description === 'string' && product.description.trim()
        ? isProductClauseGrounded(
            product.name,
            pModels,
            product.description.trim(),
            evidenceAnchors,
            indexedChunks,
            docModels,
          ).grounded
          ? product.description.trim()
          : undefined
        : undefined;

    let filteredAttributes: Record<string, unknown> | undefined;
    if (product.attributes && typeof product.attributes === 'object' && !Array.isArray(product.attributes)) {
      const nextAttrs: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(product.attributes)) {
        const kept = filterGroundedAttributeValue(
          product.name,
          pModels,
          val,
          evidenceAnchors,
          indexedChunks,
          docModels,
        );
        if (kept !== undefined) {
          nextAttrs[key] = kept;
        }
      }
      if (Object.keys(nextAttrs).length > 0) {
        filteredAttributes = nextAttrs;
      }
    }

    out.push({
      ...product,
      ...(filteredDescription !== undefined ? { description: filteredDescription } : { description: undefined }),
      ...(filteredAttributes !== undefined ? { attributes: filteredAttributes } : { attributes: undefined }),
    });
  }
  return out;
}

const PRODUCT_ATTR_TO_CLAIM_TYPE: Readonly<Record<string, AssistedDocumentClaimType>> = Object.freeze({
  params: 'param',
  materials: 'param',
  certifications: 'certification',
  moq: 'moq',
  lead_time: 'lead_time',
});

/**
 * 将经原文核验的产品与属性转为带精确原文引用的 `ModelClaimSuggestion`（按 chunkSeq 分组），
 * 经既有 `NEEDS_REVIEW` 草稿链路落库，遵守 #1292 权限边界且不直接写正式 offering。
 */
export function buildProductClaimSuggestions(
  products: readonly GroundedDocumentProductInput[],
  chunks: readonly GroundedDocumentChunkInput[],
  maxPerProduct = 6,
): Map<number, ModelClaimSuggestion[]> {
  const byChunk = new Map<number, ModelClaimSuggestion[]>();
  const seen = new Set<string>();
  const indexedChunks = indexDocumentChunks(chunks);
  const groundedProducts = filterGroundedDocumentProducts(products, chunks);
  const docModels = new Set<string>();
  for (const product of groundedProducts) {
    for (const m of extractModelCodes(product.name)) docModels.add(m);
  }

  const push = (seq: number, item: ModelClaimSuggestion) => {
    const key = `${seq}:${item.type}:${item.statement.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const list = byChunk.get(seq) ?? [];
    list.push(item);
    byChunk.set(seq, list);
  };

  for (const product of groundedProducts) {
    const pModels = extractModelCodes(product.name);
    const evidenceAnchors = locateProductEvidenceAnchors(product, chunks);
    let added = 0;

    if (product.attributes) {
      for (const [attrKey, rawVal] of Object.entries(product.attributes)) {
        if (added >= maxPerProduct) break;
        const claimType = PRODUCT_ATTR_TO_CLAIM_TYPE[attrKey];
        if (!claimType) continue;
        for (const valText of formatAttributeValues(rawVal)) {
          if (added >= maxPerProduct) break;
          const clauses = valText
            .split(/[;；\n]+/u)
            .map((s) => s.trim())
            .filter(Boolean);
          for (const clause of clauses) {
            if (added >= maxPerProduct) break;
            const fullStatement = normalizeStatement(`${product.name}: ${clause}`);
            const anchor =
              isStatementGroundedInAnyAnchor(fullStatement, evidenceAnchors) ??
              findSingleLineAnchorInChunks(product.name, pModels, clause, indexedChunks, docModels);
            if (!anchor) continue;
            const statement = isStatementGroundedInAnyAnchor(fullStatement, [anchor])
              ? fullStatement
              : normalizeStatement(clause);
            if (!isStatementGroundedInAnyAnchor(statement, [anchor])) continue;
            push(anchor.chunk.seq, {
              type: claimType,
              statement,
              quote: anchor.located.quote,
              confidence: product.confidence,
            });
            added += 1;
          }
        }
      }
    }

    if (added === 0 && typeof product.description === 'string' && product.description.trim()) {
      const desc = product.description.trim();
      const statement = normalizeStatement(`${product.name}: ${desc}`);
      const anchor =
        isStatementGroundedInAnyAnchor(statement, evidenceAnchors) ??
        findSingleLineAnchorInChunks(product.name, pModels, desc, indexedChunks, docModels);
      if (anchor) {
        push(anchor.chunk.seq, {
          type: 'capability',
          statement,
          quote: anchor.located.quote,
          confidence: product.confidence,
        });
      }
    }
  }
  return byChunk;
}
