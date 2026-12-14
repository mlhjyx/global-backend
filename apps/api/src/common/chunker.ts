/**
 * 结构感知切块（02 §12）：按标题分节（headingPath 入 meta）、表格原子块、
 * 长段落按目标大小切分、碎段合并。纯函数，Docling markdown 输出为主要输入。
 */

export type ChunkSourceKind = 'text_layer' | 'vision_ocr' | 'ocr_force';

export interface ChunkMeta {
  headingPath: string[];
  kind: 'text' | 'table';
  pageNumber?: number;
  sourceKind?: ChunkSourceKind;
  pageImageSha256?: string;
}

export interface Chunk {
  seq: number;
  text: string;
  meta: ChunkMeta;
}

export interface DocPageMarkerOptions {
  readonly sourceKind?: ChunkSourceKind;
  readonly pageImageSha256?: string;
}

/** 构造可供 `chunkMarkdown` 识别的显式分页标记（落块时剥离正文并写入 `meta.pageNumber` 及可选来源/页图摘要）。 */
export function formatDocPageMarker(pageNumber: number, opts?: DocPageMarkerOptions): string {
  const parts: string[] = [];
  if (opts?.sourceKind) parts.push(`source=${opts.sourceKind}`);
  if (opts?.pageImageSha256 && /^[0-9a-f]{64}$/u.test(opts.pageImageSha256)) {
    parts.push(`image_sha256=${opts.pageImageSha256}`);
  }
  return parts.length > 0
    ? `<!-- doc-page:${pageNumber} ${parts.join(' ')} -->`
    : `<!-- doc-page:${pageNumber} -->`;
}

/** 构造可供 `chunkMarkdown` 识别的未知页码重置标记（落块时清空 `meta.pageNumber`，避免凭空归属到前页或第 1 页）。 */
export function formatDocPageUnknownMarker(opts?: DocPageMarkerOptions): string {
  const parts: string[] = [];
  if (opts?.sourceKind) parts.push(`source=${opts.sourceKind}`);
  if (opts?.pageImageSha256 && /^[0-9a-f]{64}$/u.test(opts.pageImageSha256)) {
    parts.push(`image_sha256=${opts.pageImageSha256}`);
  }
  return parts.length > 0
    ? `<!-- doc-page:unknown ${parts.join(' ')} -->`
    : '<!-- doc-page:unknown -->';
}

/** 构造页面来源内联标记（用于仅传递纯页正文映射时保留视觉/OCR 来源与页图 SHA-256，落块时自动剥离进 `meta`）。 */
export function formatDocSourceMarker(opts: DocPageMarkerOptions): string {
  const parts: string[] = [];
  if (opts.sourceKind) parts.push(`source=${opts.sourceKind}`);
  if (opts.pageImageSha256 && /^[0-9a-f]{64}$/u.test(opts.pageImageSha256)) {
    parts.push(`image_sha256=${opts.pageImageSha256}`);
  }
  return parts.length > 0 ? `<!-- doc-source:${parts.join(' ')} -->` : '';
}

const TARGET_CHARS = 1200; // 目标块大小（BGE-M3 上限远高于此，取检索友好粒度）
const MAX_CHARS = 1600; // 硬上限（超长段落按句切分的封顶）
const MIN_CHARS = 200; // 低于此与相邻块合并，避免零碎噪声

interface Block {
  text: string;
  headingPath: string[];
  kind: 'text' | 'table';
  pageNumber?: number;
  sourceKind?: ChunkSourceKind;
  pageImageSha256?: string;
}

function isTableLine(line: string): boolean {
  return line.trimStart().startsWith('|');
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const DOC_PAGE_MARKER_RE =
  /^<!--\s*doc-page:(\d+|unknown)(?:\s+source=(text_layer|vision_ocr|ocr_force))?(?:\s+image_sha256=([0-9a-f]{64}))?\s*-->$/u;
const DOC_SOURCE_MARKER_RE =
  /^<!--\s*doc-source:(?:source=)?(text_layer|vision_ocr|ocr_force)(?:\s+image_sha256=([0-9a-f]{64}))?\s*-->$/u;

/** 第一遍：按标题/分页标记/表格/空行切出结构块（跨页保留 headingPath 以支持跨页归属）。 */
function toBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const headingStack: { level: number; title: string }[] = [];
  let paragraph: string[] = [];
  let table: string[] = [];
  let currentPage: number | undefined;
  let currentSourceKind: ChunkSourceKind | undefined;
  let currentPageImageSha256: string | undefined;

  const path = () => headingStack.map((h) => h.title);
  const pageField = () => ({
    ...(currentPage !== undefined ? { pageNumber: currentPage } : {}),
    ...(currentSourceKind !== undefined ? { sourceKind: currentSourceKind } : {}),
    ...(currentPageImageSha256 !== undefined ? { pageImageSha256: currentPageImageSha256 } : {}),
  });
  const flushParagraph = () => {
    const text = paragraph.join(' ').trim();
    paragraph = [];
    if (text) blocks.push({ text, headingPath: path(), kind: 'text', ...pageField() });
  };
  const flushTable = () => {
    const text = table.join('\n').trim();
    table = [];
    if (text) blocks.push({ text, headingPath: path(), kind: 'table', ...pageField() });
  };

  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trimEnd();
    const pageMarker = DOC_PAGE_MARKER_RE.exec(line.trim());
    if (pageMarker) {
      flushParagraph();
      flushTable();
      if (pageMarker[1] === 'unknown') {
        currentPage = undefined;
      } else {
        const parsedPage = Number(pageMarker[1]);
        if (Number.isSafeInteger(parsedPage) && parsedPage >= 1) {
          currentPage = parsedPage;
        }
      }
      currentSourceKind = pageMarker[2] as ChunkSourceKind | undefined;
      currentPageImageSha256 = pageMarker[3] || undefined;
      continue;
    }
    const sourceMarker = DOC_SOURCE_MARKER_RE.exec(line.trim());
    if (sourceMarker) {
      flushParagraph();
      flushTable();
      currentSourceKind = sourceMarker[1] as ChunkSourceKind;
      currentPageImageSha256 = sourceMarker[2] || undefined;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushParagraph();
      flushTable();
      const level = heading[1].length;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, title: heading[2].trim() });
      continue;
    }
    if (isTableLine(line)) {
      flushParagraph();
      table.push(line);
      continue;
    }
    if (table.length > 0) flushTable();
    if (line.trim() === '') {
      flushParagraph();
    } else {
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  flushTable();
  return blocks;
}

/** 超长文本按句边界切到 MAX_CHARS 内。 */
function splitLongText(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const sentences = text.split(/(?<=[.!?。！？])\s+/);
  const parts: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (current.length > 0 && current.length + sentence.length + 1 > TARGET_CHARS) {
      parts.push(current);
      current = sentence;
    } else {
      current = current.length > 0 ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) parts.push(current);
  // 单句仍超硬上限的极端情况：按硬上限截段
  return parts.flatMap((p) => {
    if (p.length <= MAX_CHARS) return [p];
    const out: string[] = [];
    for (let i = 0; i < p.length; i += MAX_CHARS) out.push(p.slice(i, i + MAX_CHARS));
    return out;
  });
}

const TABLE_SEPARATOR_RE = /^\|[\s:|-]+\|?$/;
const SUBHEADER_MODEL_LABEL_RE =
  /^(?:model|models|type|types|parameter|parameters|item|spec|specification|unit|units|型号|产品型号|机型|参数|技术参数|单位)$/iu;
const UNIT_SUBHEADER_LABEL_RE = /^(?:unit|units|uom|单位|einheit|unit[ée])$/iu;
const PURE_NUMERIC_TABLE_CELL_RE =
  /^[-−+±]?(?:\d{1,3}(?:[,\s\u00A0\u2007\u2009\u202F]\d{3})+|\d+)(?:[.,]\d+)?(?:\s*(?:[~–—\-/×x*]|to|至|到)\s*[-−+±]?(?:\d{1,3}(?:[,\s\u00A0\u2007\u2009\u202F]\d{3})+|\d+)(?:[.,]\d+)?)*$/iu;
const QTY_TABLE_CELL_RE =
  /\d\s*(?:W|kW|MW|GW|Wp|kWp|V|VAC|VDC|kV|mV|A|mA|kA|Hz|kHz|MHz|mm|cm|m|km|kg|g|mg|ton(?:ne)?s?|RPM|rpm|r\/min|bar|mbar|Pa|kPa|MPa|psi|°C|℃|°F|℉|%|％|dB(?:\(A\))?|dBA|L\/min|L\/h|m³\/h|m3\/h|kVA|VA|HP|hp|kWh|MWh|Wh|N[·.-]?m|Nm|hours?|hrs?|mins?|sec|days?|weeks?|months?|years?)\b/iu;

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isUnitSubHeaderRow(expectedColCount: number, line: string): boolean {
  const bodyCells = splitTableCells(line);
  if (expectedColCount < 2 || bodyCells.length !== expectedColCount) return false;
  const firstBodyCell = bodyCells[0] ?? '';
  if (firstBodyCell !== '' && !UNIT_SUBHEADER_LABEL_RE.test(firstBodyCell)) return false;
  const tailCells = bodyCells.slice(1).filter((c) => c !== '' && !/^[-—–/]+$/u.test(c));
  if (tailCells.length === 0) return false;
  return tailCells.every(
    (c) =>
      c.length <= 24 &&
      !PURE_NUMERIC_TABLE_CELL_RE.test(c) &&
      !QTY_TABLE_CELL_RE.test(c) &&
      !/\d{2,}/u.test(c) &&
      !/[A-Za-z]-\d/u.test(c) &&
      /[A-Za-z°℃℉%％µμΩ\u4e00-\u9fff]/u.test(c) &&
      /^[A-Za-z°℃℉%％µμΩ/·²³⁻¹⁰\-\s()（）[\]\u4e00-\u9fff0-9.]+$/u.test(c),
  );
}

function isRepeatableSubHeaderRow(headerLine: string, firstBodyLine: string): boolean {
  const headerCells = splitTableCells(headerLine);
  const bodyCells = splitTableCells(firstBodyLine);
  if (headerCells.length < 2 || bodyCells.length !== headerCells.length) return false;
  if (isUnitSubHeaderRow(headerCells.length, firstBodyLine)) return true;

  const nonEmptyHeader = headerCells.filter(Boolean);
  const isBanner =
    nonEmptyHeader.length === 0 ||
    headerCells.slice(1).every((c) => !c) ||
    (nonEmptyHeader.length === headerCells.length &&
      nonEmptyHeader.every((c) => c.toLowerCase() === nonEmptyHeader[0]!.toLowerCase()));
  const firstBodyCell = bodyCells[0] ?? '';
  const tailCells = bodyCells.slice(1);
  const distinctBodyTail = new Set(tailCells.map((c) => c.toLowerCase()).filter(Boolean));
  if (isBanner && distinctBodyTail.size >= 2) {
    const isExplicitLabel =
      SUBHEADER_MODEL_LABEL_RE.test(firstBodyCell) && !UNIT_SUBHEADER_LABEL_RE.test(firstBodyCell);
    const hasNumericOrQtyData = tailCells.some(
      (c) => PURE_NUMERIC_TABLE_CELL_RE.test(c) || QTY_TABLE_CELL_RE.test(c),
    );
    if (isExplicitLabel || !hasNumericOrQtyData) return true;
    return false;
  }
  if (
    (firstBodyCell === '' || SUBHEADER_MODEL_LABEL_RE.test(firstBodyCell)) &&
    distinctBodyTail.size >= 1 &&
    tailCells.every((c) => c === '' || !QTY_TABLE_CELL_RE.test(c))
  ) {
    // 双行表头中的型号子行（| Model | M1 | M2 |）
    const looksLikeModelHeader =
      /^(?:model|models|type|types|型号|产品型号|机型)$/iu.test(firstBodyCell) && distinctBodyTail.size >= 2;
    return looksLikeModelHeader;
  }
  return false;
}

/** 超长表格按行切到 MAX_CHARS 内，每段重复表头（含通栏下的型号/列名子行及紧随其后的单位子行）以保持语义自洽；短表格保持原子。 */
function splitLongTable(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const lines = text.split('\n');
  const hasHeader = lines.length >= 2 && TABLE_SEPARATOR_RE.test(lines[1].trim());
  const headerColCount = hasHeader ? splitTableCells(lines[0]).length : 0;
  let header = hasHeader ? `${lines[0]}\n${lines[1]}` : '';
  let bodyLines = hasHeader ? lines.slice(2) : lines;
  if (hasHeader && bodyLines.length >= 2 && isRepeatableSubHeaderRow(lines[0], bodyLines[0])) {
    const firstWasUnitRow = isUnitSubHeaderRow(headerColCount, bodyLines[0]);
    const extendedHeader = `${header}\n${bodyLines[0]}`;
    if (extendedHeader.length < MAX_CHARS - 80) {
      header = extendedHeader;
      bodyLines = bodyLines.slice(1);
      // 通栏三行表头：型号/列名子行后紧跟单位子行（如 | Unit | kW | RPM | kg |）时一并重复
      if (!firstWasUnitRow && bodyLines.length >= 2 && isUnitSubHeaderRow(headerColCount, bodyLines[0])) {
        const withUnitHeader = `${header}\n${bodyLines[0]}`;
        if (withUnitHeader.length < MAX_CHARS - 80) {
          header = withUnitHeader;
          bodyLines = bodyLines.slice(1);
        }
      }
    }
  }
  if (bodyLines.length === 0) return splitLongText(text);

  const pieces: string[] = [];
  let current = header;
  for (const row of bodyLines) {
    const candidate = current ? `${current}\n${row}` : row;
    if (candidate.length <= MAX_CHARS) {
      current = candidate;
      continue;
    }
    if (current && current !== header) {
      pieces.push(current);
    }
    const withHeader = header ? `${header}\n${row}` : row;
    if (withHeader.length <= MAX_CHARS) {
      current = withHeader;
    } else {
      // 单行本身超过 MAX_CHARS 的极端情况：保留行前缀并按硬上限切段，确保绝不撑爆嵌入窗口
      for (let i = 0; i < row.length; i += MAX_CHARS) {
        pieces.push(row.slice(i, i + MAX_CHARS));
      }
      current = header;
    }
  }
  if (current && current !== header) pieces.push(current);
  return pieces.length > 0 ? pieces : [text.slice(0, MAX_CHARS)];
}

/** 相邻同节同页碎块合并到 MIN_CHARS 以上（表格与跨页块不参与合并）。 */
function mergeSmall(blocks: Block[]): Block[] {
  const merged: Block[] = [];
  for (const block of blocks) {
    const prev = merged[merged.length - 1];
    const samePath = prev && prev.headingPath.join(' ') === block.headingPath.join(' ');
    const samePage = prev && prev.pageNumber === block.pageNumber;
    const sameProvenance =
      prev &&
      prev.sourceKind === block.sourceKind &&
      prev.pageImageSha256 === block.pageImageSha256;
    const bothText = prev && prev.kind === 'text' && block.kind === 'text';
    const fits = prev && prev.text.length + block.text.length + 1 <= TARGET_CHARS;
    if (
      prev &&
      samePath &&
      samePage &&
      sameProvenance &&
      bothText &&
      fits &&
      (prev.text.length < MIN_CHARS || block.text.length < MIN_CHARS)
    ) {
      merged[merged.length - 1] = { ...prev, text: `${prev.text}\n${block.text}` };
    } else {
      merged.push(block);
    }
  }
  return merged;
}

export function chunkMarkdown(markdown: string): Chunk[] {
  if (!markdown || markdown.trim() === '') return [];
  const blocks = mergeSmall(toBlocks(markdown));
  const chunks: Chunk[] = [];
  for (const block of blocks) {
    const pieces = block.kind === 'table' ? splitLongTable(block.text) : splitLongText(block.text);
    for (const text of pieces) {
      chunks.push({
        seq: chunks.length,
        text,
        meta: {
          headingPath: block.headingPath,
          kind: block.kind,
          ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
          ...(block.sourceKind !== undefined ? { sourceKind: block.sourceKind } : {}),
          ...(block.pageImageSha256 !== undefined ? { pageImageSha256: block.pageImageSha256 } : {}),
        },
      });
    }
  }
  return chunks;
}
