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
  opts?: { maxCandidates?: number; headingPath?: readonly string[]; skipDeterministic?: boolean },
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

  if (!opts?.skipDeterministic) {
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
  readonly conflictingChunks: ReadonlySet<IndexedChunk>;
  readonly sharedSectionChunks: ReadonlySet<IndexedChunk>;
  readonly clauseCache: Map<string, { readonly grounded: boolean; readonly anchor: ProductEvidenceAnchor | null }>;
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
    const headingModels = headingText ? extractModelCodes(headingText) : new Set<string>();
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
            lineModels = extractModelCodes(trimmed);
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
): ProductEvidenceAnchor[] {
  const quote = product.evidence?.trim();
  if (!quote) return [];
  const firstToken = quote.split(/\s+/u)[0] ?? '';
  const canPrefilter = firstToken.length > 0 && !DASH_MINUS_CHAR_RE.test(firstToken);
  const anchors: ProductEvidenceAnchor[] = [];
  for (const ic of indexedChunks) {
    if (canPrefilter && !ic.chunk.text.includes(firstToken)) continue;
    const chunkBytes = getChunkBytes(ic);
    let searchFrom = 0;
    while (searchFrom < chunkBytes.length) {
      const located = locateQuoteByteRange(ic.chunk.text, quote, searchFrom);
      if (!located) break;
      const quoteStartChar = chunkBytes.subarray(0, located.quoteStartByte).toString('utf8').length;
      const quoteEndChar = quoteStartChar + located.quote.length;
      anchors.push({
        chunk: ic.chunk,
        located,
        quoteStartChar,
        quoteEndChar,
        ...(ic.headingPath ? { headingPath: ic.headingPath } : {}),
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
  const pModels = extractModelCodes(product.name);
  const pModelsArr = [...pModels];
  const evidenceAnchors = locateProductEvidenceAnchors(product, doc.chunks);
  const conflictingChunks = new Set<IndexedChunk>();
  const sharedSectionChunks = new Set<IndexedChunk>();

  if (pModelsArr.length > 0) {
    for (const ic of doc.chunks) {
      const isSeriesPrefix = (code: string) =>
        ic.isSeriesHeading && pModelsArr.some((pm) => pm.startsWith(code) && pm.length > code.length);
      let conflicting = false;
      for (const cm of ic.chunkModels) {
        if (!pModels.has(cm) && docModels.has(cm) && !isSeriesPrefix(cm)) {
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
              getLineQuantities(doc, ic, l).length > 0,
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
    conflictingChunks,
    sharedSectionChunks,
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
): ProductEvidenceAnchor | null {
  const { productName, pModelsArr, conflictingChunks, sharedSectionChunks } = ctx;
  const statement = normalizeStatement(`${productName}: ${clause}`);
  const hasClauseNumsOrQs = clauseQs.length > 0 || clauseBareNums.length > 0;
  const hasClauseComma = clause.includes(',');
  const requiredBareWords = clauseQs.length === 0 && clauseBareNums.length > 0 ? extractRequiredBareWords(strippedClause) : [];
  const checkDims = clauseQs.filter((cq) => cq.dimension !== 'count' && cq.dimension !== 'time_month');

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
    if (isStatementGroundedInAnyAnchor(probeStmt, ctx.evidenceAnchors)) continue;
    const probeQs = extractQuantities(probeClause);
    const probeStripped = stripAlnumCodeTokens(probeClause);
    const probeBare = extractBareSignedNumbers(probeStripped);
    if (findSingleLineAnchorInChunks(ctx, probeClause, probeQs, probeBare, probeStripped, doc, docModels)) continue;
    // 若同时携带条件失败（如条件与值分属不同子句/行），仅在目标量非 line_count/cycle_count 时退回无条件探测
    if (conds.length > 0 && q.dimension !== 'line_count' && q.dimension !== 'cycle_count') {
      const bareClause = formatQuantityProbe(q);
      const bareStmt = normalizeStatement(`${ctx.productName}: ${bareClause}`);
      if (isStatementGroundedInAnyAnchor(bareStmt, ctx.evidenceAnchors)) continue;
      const bareQs = extractQuantities(bareClause);
      const bareStripped = stripAlnumCodeTokens(bareClause);
      const bareNums = extractBareSignedNumbers(bareStripped);
      if (findSingleLineAnchorInChunks(ctx, bareClause, bareQs, bareNums, bareStripped, doc, docModels)) {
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
): { readonly grounded: boolean; readonly anchor: ProductEvidenceAnchor | null } {
  const trimmed = clause.trim();
  if (!trimmed) return { grounded: false, anchor: null };
  const cached = ctx.clauseCache.get(trimmed);
  if (cached !== undefined) return cached;

  const store = (res: { readonly grounded: boolean; readonly anchor: ProductEvidenceAnchor | null }) => {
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
    const directAnchor = isStatementGroundedInAnyAnchor(statement, evidenceAnchors);
    if (directAnchor && hasLexicalEvidenceInText(trimmed, productName, directAnchor.located.quote)) {
      return store({ grounded: true, anchor: directAnchor });
    }
    const lineAnchor = findSingleLineAnchorInChunks(
      ctx,
      trimmed,
      clauseQs,
      clauseBareNums,
      strippedClause,
      doc,
      docModels,
      { requireLexicalForQualitative: true },
    );
    if (lineAnchor) {
      return store({ grounded: true, anchor: lineAnchor });
    }
    if (!hasCjk) {
      const hasAnyLexical = doc.chunks.some((ic) => hasLexicalEvidenceInText(trimmed, productName, ic.lowerFullText));
      return store({ grounded: hasAnyLexical, anchor: null });
    }
    return store({ grounded: true, anchor: null });
  }

  // 2) 先核对 product.evidence 锚点（必须同时通过物理量与裸数字/未登记单位核验）
  const anchorFromEvidence = isStatementGroundedInAnyAnchor(statement, evidenceAnchors);
  if (
    anchorFromEvidence &&
    bareNumbersAndUnitsMatchQuote(trimmed, anchorFromEvidence.located.quote, anchorFromEvidence.chunk.text)
  ) {
    return store({ grounded: true, anchor: anchorFromEvidence });
  }

  // 3) 核对全文分块中的合法单行 / 表行
  const lineAnchor = findSingleLineAnchorInChunks(
    ctx,
    trimmed,
    clauseQs,
    clauseBareNums,
    strippedClause,
    doc,
    docModels,
  );
  if (lineAnchor) {
    return store({ grounded: true, anchor: lineAnchor });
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
    const parts = trimmed
      .split(/[;；\n]+/u)
      .map((p) => p.trim())
      .filter(Boolean);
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
    chosenAnchor = cached.anchor;
  } else {
    const evAnchor = isStatementGroundedInAnyAnchor(fullStatement, ctx.evidenceAnchors);
    if (
      evAnchor &&
      bareNumbersAndUnitsMatchQuote(trimmed, evAnchor.located.quote, evAnchor.chunk.text) &&
      (hasNumsOrQs || hasLexicalEvidenceInText(trimmed, productName, evAnchor.located.quote))
    ) {
      return { anchor: evAnchor, statement: fullStatement };
    }
    chosenAnchor = findSingleLineAnchorInChunks(
      ctx,
      trimmed,
      clauseQs,
      clauseBareNums,
      strippedClause,
      doc,
      docModels,
      { requireLexicalForQualitative: true },
    );
  }

  if (!chosenAnchor) return null;
  if (!bareNumbersAndUnitsMatchQuote(trimmed, chosenAnchor.located.quote, chosenAnchor.chunk.text)) {
    return null;
  }
  if (!hasNumsOrQs && !hasLexicalEvidenceInText(trimmed, productName, chosenAnchor.located.quote)) {
    return null;
  }
  const statement = isStatementGroundedInAnyAnchor(fullStatement, [chosenAnchor])
    ? fullStatement
    : normalizeStatement(trimmed);
  if (!isStatementGroundedInAnyAnchor(statement, [chosenAnchor])) return null;
  return { anchor: chosenAnchor, statement };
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
    for (const m of extractModelCodes(product.name)) docModels.add(m);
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

    const groundedProduct: T = {
      ...product,
      ...(filteredDescription !== undefined ? { description: filteredDescription } : { description: undefined }),
      ...(filteredAttributes !== undefined ? { attributes: filteredAttributes } : { attributes: undefined }),
    };
    groundedProducts.push(groundedProduct);

    if (maxPerProduct <= 0) continue;

    let added = 0;
    if (groundedProduct.attributes) {
      for (const [attrKey, rawVal] of Object.entries(groundedProduct.attributes)) {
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
            const found = findVerifiedSuggestionAnchor(ctx, clause, doc, docModels);
            if (!found) continue;
            push(found.anchor.chunk.seq, {
              type: claimType,
              statement: found.statement,
              quote: found.anchor.located.quote,
              confidence: groundedProduct.confidence,
            });
            added += 1;
          }
        }
      }
    }

    if (added === 0 && typeof groundedProduct.description === 'string' && groundedProduct.description.trim()) {
      const found = findVerifiedSuggestionAnchor(ctx, groundedProduct.description.trim(), doc, docModels);
      if (found) {
        push(found.anchor.chunk.seq, {
          type: 'capability',
          statement: found.statement,
          quote: found.anchor.located.quote,
          confidence: groundedProduct.confidence,
        });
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
