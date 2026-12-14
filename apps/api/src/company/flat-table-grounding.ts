/**
 * 扁平纯文本多值规格行与表头-数值分离表的确定性证据校验（供 claim-evidence-grounding 调用）。
 *
 * 严格边界：
 *  - 单行多值共享单位仅在无 Markdown 管道、无冲突多型号且前导数字为独立列值时启用，排除 Drawing 42 等标号列；
 *  - 分离表头回溯遇非表头章节标题行即终止，按水平字符列对齐单元格并仅采集与引文区间实际相交的单元格；
 *  - 同时执行行型号隔离、列表头型号隔离、同量纲指标词消歧（如 Width vs Height）及条件列消歧（条件列不可脱离数据单元格单独成证）。
 */

export interface FlatNormalizedQuantity {
  readonly dimension: string;
  readonly value: number;
  readonly raw: string;
}

export interface FlatQuantitySpan extends FlatNormalizedQuantity {
  readonly start: number;
  readonly end: number;
  readonly factor: number;
}

export interface FlatBareNumberSpan {
  readonly value: number;
  readonly start: number;
  readonly end: number;
}

export interface FlatUnitSpec {
  readonly dimension: string;
  readonly factor: number;
  readonly requiresUnitInEvidence: boolean;
}

export interface FlatLineOffset {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface FlatCellSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export interface FlatLineQuantityDeps {
  readonly extractQuantitiesWithSpans: (text: string, contextText?: string) => readonly FlatQuantitySpan[];
  readonly extractBareSignedNumbersWithSpans: (text: string, contextText?: string) => readonly FlatBareNumberSpan[];
  readonly extractModelCodes: (text: string) => ReadonlySet<string>;
  readonly isModelNumber: (text: string, start: number) => boolean;
  readonly isPrecededByClassifierForAsciiSpace: (fullText: string, numStart: number, sepChar: string) => boolean;
  readonly parseHeaderUnits?: (label: string) => FlatUnitSpec[];
}

export interface FlatTableVerifyDeps {
  readonly getLineOffsets: (contextText: string) => readonly FlatLineOffset[];
  readonly findOverlappingLineRange: (
    lineOffsets: readonly FlatLineOffset[],
    startChar: number,
    endChar: number,
  ) => readonly [number, number] | null;
  readonly parseHeaderUnits: (label: string) => FlatUnitSpec[];
  readonly mergeUnitSpecs: (a: readonly FlatUnitSpec[], b: readonly FlatUnitSpec[]) => FlatUnitSpec[];
  readonly quantitiesFromCellWithHeaderUnits: (
    cellText: string,
    headerUnits: readonly FlatUnitSpec[],
  ) => FlatNormalizedQuantity[];
  readonly extractQuantities: (text: string, contextText?: string) => FlatNormalizedQuantity[];
  readonly extractBareSignedNumbers: (text: string, contextText?: string) => number[];
  readonly extractModelCodes: (text: string) => ReadonlySet<string>;
  readonly anyModelCompatible: (target: string, pool: ReadonlySet<string>) => boolean;
  readonly quantitiesMatch: (a: FlatNormalizedQuantity, b: FlatNormalizedQuantity) => boolean;
  readonly quantitiesSatisfiedByEvidence: (
    stmtQuantities: readonly FlatNormalizedQuantity[],
    evidenceQuantities: readonly FlatNormalizedQuantity[],
    evidenceBareNumbers: readonly number[],
    quote: string,
  ) => boolean;
  readonly pureNumericCellRe: RegExp;
}

export interface FlatTableQuoteInput {
  readonly statement: string;
  readonly quote: string;
  readonly contextText?: string;
  readonly quoteStartChar?: number;
  readonly quoteEndChar?: number;
}

const MULTI_SPACE_GAP_RE = /^[ \t]{2,}$/u;
const SLASH_LIST_GAP_RE = /^\s*\/\s*$/u;
const FLAT_COL_SPLIT_RE = /[ \t]{2,}/gu;
const FLAT_HEADER_LINE_COUNT_RE = /\bline\s+counts?\b/iu;
const FLAT_HEADER_CYCLE_COUNT_RE = /\bcycle\s+counts?\b/iu;
const STANDALONE_COL_LEFT_RE = /(?:^|[ \t]{2,}|\t|[(（[=:/—–])$/u;
const HEADER_LABEL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'per', 'from', 'max', 'min', 'typ', 'nom', 'value', 'values',
  'unit', 'units', 'rating', 'ratings', 'pitch', 'nominal', 'line', 'count', 'counts', 'model',
  'models', 'part', 'number', 'code', 'spec', 'data',
]);
const METRIC_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  width: ['width', '宽度', '宽'],
  height: ['height', '高度', '高'],
  length: ['length', '长度', '长'],
  depth: ['depth', '深度', '深'],
  diameter: ['diameter', 'dia', '直径', '外径', '内径'],
  thickness: ['thickness', '厚度', '厚'],
  weight: ['weight', 'mass', '重量', '质量'],
  speed: ['speed', '转速', '速度'],
  voltage: ['voltage', '电压'],
  current: ['current', '电流'],
  power: ['power', '功率'],
  input: ['input', '输入'],
  output: ['output', '输出'],
  storage: ['storage', '存储', '储存'],
  operating: ['operating', 'working', '工作'],
};

const LEADING_ROW_LABEL_UNIT_RE =
  /^([^\n|]{2,64}?(?:\([^)\n]{1,24}\)|\[[^\]\n]{1,24}\]|（[^）\n]{1,24}）))\s+(.+)$/u;
const PURE_SIGNED_NUM_TOKEN_RE = /^[-−–+±]?\d+(?:[.,]\d+)?$/u;

/** 单型号扁平规格行末尾共享单位（如 `1.71  1.8  3.6  V` 或 `3 / 5 / 7 / 10 meter`）与单行前缀括号单位（如 `Maximum Power(Pmax/W)  730  735`）；排除 `Drawing 42  8 mm` 等标号列。 */
export function extractFlatTabularLineQuantities(
  quote: string,
  deps: FlatLineQuantityDeps,
  contextText?: string,
): FlatNormalizedQuantity[] {
  const out: FlatNormalizedQuantity[] = [];
  for (const rawLine of quote.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const qtySpans = deps.extractQuantitiesWithSpans(line, contextText);
    for (const qm of qtySpans) {
      out.push({ dimension: qm.dimension, value: qm.value, raw: qm.raw });
    }
    if (line.includes('|') || deps.extractModelCodes(line).size >= 2) {
      continue;
    }
    // 单参数横排值行（如 `Maximum Power(Pmax/W)  730  735  740`、`kVS value (m3/h)  4.0  6.3`）：仅当左侧标签带显式括号单位且右侧全为独立纯数值时绑定该单位
    if (qtySpans.length === 0 && deps.parseHeaderUnits) {
      const m = LEADING_ROW_LABEL_UNIT_RE.exec(line.trim());
      if (m) {
        const labelPart = m[1]!.trim();
        const tailPart = m[2]!.trim();
        const labelUnits = deps.parseHeaderUnits(labelPart);
        const dims = new Set(labelUnits.map((u) => u.dimension));
        if (labelUnits.length > 0 && dims.size === 1) {
          const tailTokens = tailPart.split(/\s+/u).filter(Boolean);
          if (tailTokens.length >= 1 && tailTokens.every((t) => PURE_SIGNED_NUM_TOKEN_RE.test(t))) {
            const unitSpec = labelUnits[0]!;
            const tailStart = line.indexOf(tailPart);
            const bareSpans = deps.extractBareSignedNumbersWithSpans(tailPart, contextText);
            for (const bm of bareSpans) {
              const absStart = tailStart >= 0 ? tailStart + bm.start : bm.start;
              if (deps.isModelNumber(line, absStart)) continue;
              out.push({
                dimension: unitSpec.dimension,
                value: bm.value * unitSpec.factor,
                raw: `${tailPart.slice(bm.start, bm.end)} (${unitSpec.dimension})`,
              });
            }
            continue;
          }
        }
      }
    }
    if (qtySpans.length === 0) {
      continue;
    }
    const bareSpans = deps
      .extractBareSignedNumbersWithSpans(line, contextText)
      .filter((bm) => !qtySpans.some((qm) => bm.start < qm.end && bm.end > qm.start));
    if (bareSpans.length === 0) continue;

    for (const qm of qtySpans) {
      if (qm.dimension === 'count') continue;
      let cursor = qm.start;
      for (let i = bareSpans.length - 1; i >= 0; i--) {
        const bm = bareSpans[i]!;
        if (bm.end > cursor) continue;
        const gap = line.slice(bm.end, cursor);
        const isMultiSpace = MULTI_SPACE_GAP_RE.test(gap);
        const isSlashList = SLASH_LIST_GAP_RE.test(gap);
        if (!isMultiSpace && !isSlashList) break;
        if (
          deps.isModelNumber(line, bm.start) ||
          deps.isPrecededByClassifierForAsciiSpace(line, bm.start, ' ')
        ) {
          break;
        }
        // 多空格列间共享单位时，左侧数字必须是独立列值，不能粘在前一个单词后（如 "Drawing 42  8 mm"）
        if (isMultiSpace && !STANDALONE_COL_LEFT_RE.test(line.slice(0, bm.start))) {
          break;
        }
        out.push({
          dimension: qm.dimension,
          value: bm.value * qm.factor,
          raw: `${line.slice(bm.start, bm.end)} (${qm.dimension})`,
        });
        cursor = bm.start;
      }
    }
  }
  return out;
}

function splitFlatColumnsWithSpans(line: string): FlatCellSpan[] {
  const trimmedEnd = line.endsWith('\r') ? line.slice(0, -1) : line;
  const cells: FlatCellSpan[] = [];
  const pushSlice = (rawStart: number, rawEnd: number) => {
    let s = rawStart;
    let e = rawEnd;
    while (s < e && /\s/u.test(trimmedEnd[s] ?? '')) s++;
    while (e > s && /\s/u.test(trimmedEnd[e - 1] ?? '')) e--;
    if (e > s) cells.push({ text: trimmedEnd.slice(s, e), start: s, end: e });
  };
  FLAT_COL_SPLIT_RE.lastIndex = 0;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = FLAT_COL_SPLIT_RE.exec(trimmedEnd)) !== null) {
    pushSlice(lastEnd, m.index);
    lastEnd = m.index + m[0].length;
  }
  pushSlice(lastEnd, trimmedEnd.length);
  return cells;
}

function extractFlatHeaderMetricUnits(label: string, deps: FlatTableVerifyDeps): FlatUnitSpec[] {
  const units = deps.parseHeaderUnits(label);
  const extra: FlatUnitSpec[] = [];
  if (FLAT_HEADER_LINE_COUNT_RE.test(label)) {
    extra.push({ dimension: 'line_count', factor: 1, requiresUnitInEvidence: true });
  }
  if (FLAT_HEADER_CYCLE_COUNT_RE.test(label)) {
    extra.push({ dimension: 'cycle_count', factor: 1, requiresUnitInEvidence: true });
  }
  return extra.length > 0 ? deps.mergeUnitSpecs(units, extra) : units;
}

function isFlatNumericDataRow(cells: readonly FlatCellSpan[], deps: FlatTableVerifyDeps): boolean {
  if (cells.length < 2) return false;
  let bareNumericCount = 0;
  let headerUnitCount = 0;
  let hasCodeCell = false;
  for (const cell of cells) {
    if (deps.pureNumericCellRe.test(cell.text)) bareNumericCount++;
    else if (deps.parseHeaderUnits(cell.text).length > 0 && deps.extractQuantities(cell.text).length === 0) {
      headerUnitCount++;
    }
    if (
      deps.extractModelCodes(cell.text).size > 0 ||
      /^(?=.*\d)(?=.*[A-Za-z-])[A-Za-z0-9][A-Za-z0-9._/-]{3,}$/u.test(cell.text)
    ) {
      hasCodeCell = true;
    }
  }
  return headerUnitCount === 0 && (bareNumericCount >= 2 || (bareNumericCount >= 1 && cells.length >= 3 && hasCodeCell));
}

/** 识别非表头/非数据的普通小节标题行（如 "Mechanical dimensions"），阻止向上跨表继承旧表头。 */
function isSectionHeadingBarrierLine(trimmed: string, cols: readonly FlatCellSpan[], deps: FlatTableVerifyDeps): boolean {
  if (/^(?:#{1,6}\s|---+$)/u.test(trimmed)) return true;
  if (cols.length !== 1) return false;
  if (/\d/u.test(trimmed)) return false;
  if (/^notes?[:：]/iu.test(trimmed)) return false;
  if (extractFlatHeaderMetricUnits(trimmed, deps).length > 0) return false;
  const words = trimmed.match(/[A-Za-z]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? [];
  return words.length >= 2;
}

/** 将数据行单元格单调对齐到表头列；遇到宽空白跳列时按水平跨度匹配，防止空列导致右侧数值左移串列。 */
function alignRowCellsToHeaders(
  rowCells: readonly FlatCellSpan[],
  headerCells: readonly FlatCellSpan[],
): Array<{ readonly cell: FlatCellSpan; readonly colIdx: number }> | null {
  if (rowCells.length > headerCells.length) return null;
  const aligned: Array<{ readonly cell: FlatCellSpan; readonly colIdx: number }> = [];
  let nextCol = 0;
  for (let i = 0; i < rowCells.length; i += 1) {
    const cell = rowCells[i]!;
    const remainingCells = rowCells.length - i;
    if (nextCol + remainingCells > headerCells.length) return null;
    let targetCol = nextCol;
    const maxCol = headerCells.length - remainingCells;
    if (cell.start >= headerCells[nextCol]!.end && nextCol < maxCol) {
      let overlapCol = -1;
      for (let c = nextCol; c <= maxCol; c += 1) {
        const hc = headerCells[c]!;
        if (cell.start < hc.end && cell.end > hc.start) {
          overlapCol = c;
          break;
        }
      }
      if (overlapCol >= 0) {
        targetCol = overlapCol;
      } else {
        // 未直接重叠时仅在距离目标列头很近且唯一合理时对齐，否则拒绝对齐
        let bestCol = -1;
        let bestDist = Infinity;
        for (let c = nextCol; c <= maxCol; c += 1) {
          const dist = Math.abs(cell.start - headerCells[c]!.start);
          if (dist < bestDist) {
            bestDist = dist;
            bestCol = c;
          }
        }
        if (bestCol < 0 || bestDist > 8) return null;
        targetCol = bestCol;
      }
    }
    aligned.push({ cell, colIdx: targetCol });
    nextCol = targetCol + 1;
  }
  return aligned;
}

function extractHeaderLabelKeywords(label: string): string[] {
  const stripped = label.replace(/\([^)]*\)|\[[^\]]*\]/gu, ' ').toLowerCase();
  const words = stripped.match(/[a-z]{3,}|[\u4e00-\u9fff]{2,}/gu) ?? [];
  return [...new Set(words.filter((w) => !HEADER_LABEL_STOP_WORDS.has(w)))];
}

function statementMentionsKeyword(lowerStmt: string, keyword: string): boolean {
  const syns = METRIC_SYNONYMS[keyword] ?? [keyword];
  return syns.some((s) => {
    if (/^[a-z]+$/u.test(s)) {
      return new RegExp(`\\b${s}\\b`, 'iu').test(lowerStmt);
    }
    return lowerStmt.includes(s);
  });
}

/** 校验无管道符的多空格对齐扁平表（数据行与上方列标题/分组总表头分离）。 */
export function verifyFlatSeparatedHeaderTable(
  input: FlatTableQuoteInput,
  stmtModels: ReadonlySet<string>,
  stmtQuantities: readonly FlatNormalizedQuantity[],
  deps: FlatTableVerifyDeps,
): boolean | null {
  const { statement, quote, contextText, quoteStartChar, quoteEndChar } = input;
  if (
    contextText === undefined ||
    quoteStartChar === undefined ||
    quoteEndChar === undefined ||
    quote.includes('|') ||
    stmtQuantities.length === 0
  ) {
    return null;
  }
  const lineOffsets = deps.getLineOffsets(contextText);
  const range = deps.findOverlappingLineRange(lineOffsets, quoteStartChar, quoteEndChar);
  if (!range) return null;
  const [firstLineIdx, lastLineIdx] = range;

  const quotedDataRows: Array<{
    readonly lineIdx: number;
    readonly lineStart: number;
    readonly text: string;
    readonly cells: readonly FlatCellSpan[];
  }> = [];
  for (let i = firstLineIdx; i <= lastLineIdx; i++) {
    const lo = lineOffsets[i]!;
    const cells = splitFlatColumnsWithSpans(lo.text);
    if (isFlatNumericDataRow(cells, deps)) {
      quotedDataRows.push({ lineIdx: i, lineStart: lo.start, text: lo.text, cells });
    }
  }
  if (quotedDataRows.length === 0) return null;

  const maxDataCols = Math.max(...quotedDataRows.map((r) => r.cells.length));
  let headerLineIdx = -1;
  let headerCells: FlatCellSpan[] = [];
  let blankRun = 0;
  const subHeaderLinesBelow: FlatCellSpan[][] = [];
  for (let i = quotedDataRows[0]!.lineIdx - 1; i >= Math.max(0, quotedDataRows[0]!.lineIdx - 65); i--) {
    const raw = lineOffsets[i]!.text;
    const trimmed = raw.trim();
    if (!trimmed) {
      blankRun++;
      if (blankRun > 1) break;
      continue;
    }
    const cols = splitFlatColumnsWithSpans(raw);
    if (isSectionHeadingBarrierLine(trimmed, cols, deps)) break;
    if (isFlatNumericDataRow(cols, deps) || (cols.length >= maxDataCols && cols.some((c) => /^(?=.*\d)(?=.*[A-Za-z-])[A-Za-z0-9][A-Za-z0-9._/-]{4,}$/u.test(c.text)))) {
      blankRun = 0;
      subHeaderLinesBelow.length = 0;
      continue;
    }
    const hasOwnHeaderSignal =
      cols.length >= maxDataCols &&
      cols.some(
        (c) =>
          extractFlatHeaderMetricUnits(c.text, deps).length > 0 ||
          deps.extractQuantities(c.text, contextText).length > 0 ||
          deps.extractModelCodes(c.text).size > 0,
      );
    const hasSubHeaderUnitSignal =
      cols.length >= maxDataCols &&
      subHeaderLinesBelow.length > 0 &&
      subHeaderLinesBelow.some((subCols) =>
        subCols.some(
          (sc) =>
            extractFlatHeaderMetricUnits(sc.text, deps).length > 0 &&
            cols.some((hc) => sc.start < hc.end && sc.end > hc.start),
        ),
      );
    if (hasOwnHeaderSignal || hasSubHeaderUnitSignal) {
      headerLineIdx = i;
      headerCells = cols;
      break;
    }
    if (cols.length >= maxDataCols) break;
    if (subHeaderLinesBelow.length < 4) {
      subHeaderLinesBelow.push(cols);
    }
    blankRun = 0;
  }
  if (headerLineIdx < 0) return null;

  const colUnits: FlatUnitSpec[][] = headerCells.map((c) => extractFlatHeaderMetricUnits(c.text, deps));
  const colCondQs: FlatNormalizedQuantity[][] = headerCells.map((c) => deps.extractQuantities(c.text, contextText));
  const colModels: Array<ReadonlySet<string>> = headerCells.map((c) => deps.extractModelCodes(c.text));
  const colKeywords: string[][] = headerCells.map((c) => extractHeaderLabelKeywords(c.text));

  // 合并紧跟在表头下方、首数据行之前的换行子表头单位（严格按水平字符列区间相交，如 Danfoss 3 行表头 `[°C]`/`[mm]`）
  for (const subCols of subHeaderLinesBelow) {
    for (const span of subCols) {
      const units = extractFlatHeaderMetricUnits(span.text, deps);
      if (units.length === 0) continue;
      for (let c = 0; c < headerCells.length; c++) {
        const hc = headerCells[c]!;
        if (span.start < hc.end && span.end > hc.start) {
          colUnits[c] = deps.mergeUnitSpecs(colUnits[c]!, units);
        }
      }
    }
  }

  // 回溯紧邻列标题上方最多 3 行分组总表头（如 "Line count" 覆盖 "20 µm pitch" / "40 µm pitch"，允许表头内换行片段如 "through c/bore"）
  for (let i = headerLineIdx - 1; i >= Math.max(0, headerLineIdx - 3); i--) {
    const raw = lineOffsets[i]!.text;
    const trimmed = raw.trim();
    if (!trimmed) break;
    const cols = splitFlatColumnsWithSpans(raw);
    if (/^(?:#{1,6}\s|---+$)/u.test(trimmed) || isFlatNumericDataRow(cols, deps)) break;
    cols.forEach((span, idx) => {
      const units = extractFlatHeaderMetricUnits(span.text, deps);
      if (units.length === 0) return;
      const directTargets: number[] = [];
      for (let c = 0; c < headerCells.length; c++) {
        if (colUnits[c]!.length > 0) continue;
        const hc = headerCells[c]!;
        if ((span.start < hc.end && span.end > hc.start) || c === idx) {
          directTargets.push(c);
        }
      }
      const assigned = new Set<number>(directTargets);
      for (const c of directTargets) {
        const condDims = new Set(colCondQs[c]!.map((q) => q.dimension));
        if (condDims.size === 0) continue;
        for (let next = c + 1; next < headerCells.length; next++) {
          if (colUnits[next]!.length > 0) break;
          if (colCondQs[next]!.some((q) => condDims.has(q.dimension))) assigned.add(next);
          else break;
        }
      }
      for (const c of assigned) {
        colUnits[c] = deps.mergeUnitSpecs(colUnits[c]!, units);
      }
    });
  }

  // 转置扁平表列表头型号隔离（如 "Model  ZX100 (V)  ZX200 (V)"）：statement 仅能核对匹配型号的列
  const headerModelCols = colModels.map((ms, c) => ({ c, ms })).filter((x) => x.ms.size > 0);
  const modelExcludedCols = new Set<number>();
  if (headerModelCols.length > 0) {
    if (stmtModels.size === 0) {
      if (headerModelCols.length >= 2) return false;
    } else {
      let matchedAnyCol = false;
      for (const { c, ms } of headerModelCols) {
        const compat = [...stmtModels].some((sm) => deps.anyModelCompatible(sm, ms));
        if (compat) matchedAnyCol = true;
        else modelExcludedCols.add(c);
      }
      if (!matchedAnyCol) return false;
    }
  }

  // 多型号扁平表行级隔离：若数据行含型号编码，statement 仅能核对匹配全部声明型号的对应行
  const rowsWithModels = quotedDataRows.filter((r) => deps.extractModelCodes(r.text).size > 0);
  let targetRows = quotedDataRows;
  if (stmtModels.size > 0 && rowsWithModels.length > 0) {
    targetRows = quotedDataRows.filter((r) => {
      const rowModels = deps.extractModelCodes(r.text);
      return [...stmtModels].every((sm) => deps.anyModelCompatible(sm, rowModels));
    });
    if (targetRows.length === 0) return false;
  }

  const lowerStmt = statement.toLowerCase();

  for (const row of targetRows) {
    const aligned = alignRowCellsToHeaders(row.cells, headerCells);
    if (!aligned) continue;

    // 仅采集实际与 [quoteStartChar, quoteEndChar] 相交的单元格（如仅引 "12" 不得放行同行另一列的 "3 A"）
    const overlapping = aligned.filter(({ cell }) => {
      const absStart = row.lineStart + cell.start;
      const absEnd = row.lineStart + cell.end;
      return absStart < quoteEndChar && absEnd > quoteStartChar;
    });
    if (overlapping.length === 0) continue;

    const colEntries = overlapping
      .filter(({ colIdx }) => !modelExcludedCols.has(colIdx))
      .map(({ cell, colIdx }) => ({
        colIdx,
        qs: deps.quantitiesFromCellWithHeaderUnits(cell.text, colUnits[colIdx] ?? []),
        condQs: colCondQs[colIdx] ?? [],
        keywords: colKeywords[colIdx] ?? [],
        bare: deps.extractBareSignedNumbers(cell.text, contextText),
      }));

    const colsByDim = new Map<string, typeof colEntries>();
    for (const entry of colEntries) {
      for (const dim of new Set(entry.qs.map((q) => q.dimension))) {
        const list = colsByDim.get(dim) ?? [];
        list.push(entry);
        colsByDim.set(dim, list);
      }
    }

    const excludedCols = new Set<number>();
    let ambiguousUnconditioned = false;
    for (const [dim, dimCols] of colsByDim.entries()) {
      // 1) 同量纲多列按指标词消歧（如 Width (mm) vs Height (mm)）
      if (dimCols.length >= 2) {
        const labelMatches = dimCols.filter((e) => e.keywords.some((kw) => statementMentionsKeyword(lowerStmt, kw)));
        const labelConflicts = dimCols.filter(
          (e) => e.keywords.length > 0 && !e.keywords.some((kw) => statementMentionsKeyword(lowerStmt, kw)),
        );
        if (labelMatches.length > 0 && labelConflicts.length > 0) {
          for (const col of labelConflicts) excludedCols.add(col.colIdx);
        }
      }

      // 2) 同量纲多条件列按条件量消歧（如 20 µm pitch vs 40 µm pitch、at 12 V vs at 24 V）
      const activeDimCols = dimCols.filter((e) => !excludedCols.has(e.colIdx));
      const conditioned = activeDimCols.filter((e) => e.condQs.length > 0);
      if (conditioned.length < 2) continue;

      const matching = conditioned.filter((e) =>
        e.condQs.some((cq) => stmtQuantities.some((sq) => deps.quantitiesMatch(sq, cq))),
      );
      const conflicting = conditioned.filter((e) =>
        e.condQs.some(
          (cq) =>
            stmtQuantities.some((sq) => sq.dimension === cq.dimension) &&
            !stmtQuantities.some((sq) => deps.quantitiesMatch(sq, cq)),
        ),
      );
      if (matching.length > 0 && conflicting.length > 0) {
        for (const col of conflicting) excludedCols.add(col.colIdx);
      } else if (matching.length === 0) {
        const stmtDimQs = stmtQuantities.filter((sq) => sq.dimension === dim);
        if (stmtDimQs.length > 0) {
          const allVals = conditioned.flatMap((e) => e.qs.filter((q) => q.dimension === dim).map((q) => q.value));
          if (allVals.length >= 2) {
            const minV = Math.min(...allVals);
            const maxV = Math.max(...allVals);
            const allAgree = Math.abs(maxV - minV) <= Math.max(1e-9, Math.abs(maxV) * 1e-4);
            const coversMin = stmtDimQs.some((sq) => deps.quantitiesMatch(sq, { dimension: dim, value: minV, raw: '' }));
            const coversMax = stmtDimQs.some((sq) => deps.quantitiesMatch(sq, { dimension: dim, value: maxV, raw: '' }));
            if (!allAgree && !(coversMin && coversMax)) {
              ambiguousUnconditioned = true;
              break;
            }
          }
        }
      }
    }
    if (ambiguousUnconditioned) continue;

    const dataCellQs: FlatNormalizedQuantity[] = [];
    const activeCondQs: FlatNormalizedQuantity[] = [];
    const bareNums: number[] = [];
    for (const entry of colEntries) {
      if (excludedCols.has(entry.colIdx)) continue;
      dataCellQs.push(...entry.qs);
      bareNums.push(...entry.bare);
      // 列头条件量（如 at 12 V）仅在同列数据值命中 statement 时作为辅助条件，禁止脱离数据单元格单独成证
      if (
        entry.condQs.length > 0 &&
        entry.qs.some((dq) => stmtQuantities.some((sq) => deps.quantitiesMatch(sq, dq)))
      ) {
        activeCondQs.push(...entry.condQs);
      }
    }
    if (dataCellQs.length === 0) continue;
    const evidenceQs = [...dataCellQs, ...activeCondQs];
    if (deps.quantitiesSatisfiedByEvidence(stmtQuantities, evidenceQs, bareNums, quote)) {
      return true;
    }
  }

  return false;
}
