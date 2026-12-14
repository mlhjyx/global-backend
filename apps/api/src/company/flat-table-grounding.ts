/**
 * 扁平纯文本多值规格行与表头-数值分离表的确定性证据校验（供 claim-evidence-grounding 调用）。
 *
 * 严格边界：
 *  - 单行多值共享单位仅在无 Markdown 管道且无冲突多型号时启用；
 *  - 分离表头回溯仅匹配上方连续列结构，多型号行严格按型号隔离，多条件列（如 20 µm / 40 µm pitch）严防跨列与无条件歧义。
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
  readonly extractQuantitiesWithSpans: (text: string) => readonly FlatQuantitySpan[];
  readonly extractBareSignedNumbersWithSpans: (text: string) => readonly FlatBareNumberSpan[];
  readonly extractModelCodes: (text: string) => ReadonlySet<string>;
  readonly isModelNumber: (text: string, start: number) => boolean;
  readonly isPrecededByClassifierForAsciiSpace: (fullText: string, numStart: number, sepChar: string) => boolean;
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
  readonly extractQuantities: (text: string) => FlatNormalizedQuantity[];
  readonly extractBareSignedNumbers: (text: string) => number[];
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
  readonly quote: string;
  readonly contextText?: string;
  readonly quoteStartChar?: number;
  readonly quoteEndChar?: number;
}

const TABULAR_SIBLING_GAP_RE = /^(?:[ \t]{2,}|\s*\/\s*)$/u;
const FLAT_COL_SPLIT_RE = /[ \t]{2,}/gu;
const FLAT_HEADER_LINE_COUNT_RE = /\bline\s+counts?\b/iu;
const FLAT_HEADER_CYCLE_COUNT_RE = /\bcycle\s+counts?\b/iu;

/** 单型号扁平规格行末尾共享单位（如 `1.71  1.8  3.6  V` 或 `3 / 5 / 7 / 10 meter`）。 */
export function extractFlatTabularLineQuantities(
  quote: string,
  deps: FlatLineQuantityDeps,
): FlatNormalizedQuantity[] {
  const out: FlatNormalizedQuantity[] = [];
  for (const rawLine of quote.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const qtySpans = deps.extractQuantitiesWithSpans(line);
    for (const qm of qtySpans) {
      out.push({ dimension: qm.dimension, value: qm.value, raw: qm.raw });
    }
    if (qtySpans.length === 0 || line.includes('|') || deps.extractModelCodes(line).size >= 2) {
      continue;
    }
    const bareSpans = deps
      .extractBareSignedNumbersWithSpans(line)
      .filter((bm) => !qtySpans.some((qm) => bm.start < qm.end && bm.end > qm.start));
    if (bareSpans.length === 0) continue;

    for (const qm of qtySpans) {
      if (qm.dimension === 'count') continue;
      let cursor = qm.start;
      for (let i = bareSpans.length - 1; i >= 0; i--) {
        const bm = bareSpans[i]!;
        if (bm.end > cursor) continue;
        const gap = line.slice(bm.end, cursor);
        if (!TABULAR_SIBLING_GAP_RE.test(gap)) break;
        if (
          deps.isModelNumber(line, bm.start) ||
          deps.isPrecededByClassifierForAsciiSpace(line, bm.start, ' ')
        ) {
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
  for (const cell of cells) {
    if (deps.pureNumericCellRe.test(cell.text)) bareNumericCount++;
    else if (deps.parseHeaderUnits(cell.text).length > 0 && deps.extractQuantities(cell.text).length === 0) {
      headerUnitCount++;
    }
  }
  return bareNumericCount >= 2 && headerUnitCount === 0;
}

/** 校验无管道符的多空格对齐扁平表（数据行与上方列标题/分组总表头分离）。 */
export function verifyFlatSeparatedHeaderTable(
  input: FlatTableQuoteInput,
  stmtModels: ReadonlySet<string>,
  stmtQuantities: readonly FlatNormalizedQuantity[],
  deps: FlatTableVerifyDeps,
): boolean | null {
  const { quote, contextText, quoteStartChar, quoteEndChar } = input;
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

  const quotedDataRows: Array<{ readonly lineIdx: number; readonly text: string; readonly cells: readonly FlatCellSpan[] }> = [];
  for (let i = firstLineIdx; i <= lastLineIdx; i++) {
    const text = lineOffsets[i]!.text;
    const cells = splitFlatColumnsWithSpans(text);
    if (isFlatNumericDataRow(cells, deps)) {
      quotedDataRows.push({ lineIdx: i, text, cells });
    }
  }
  if (quotedDataRows.length === 0) return null;

  const maxDataCols = Math.max(...quotedDataRows.map((r) => r.cells.length));
  let headerLineIdx = -1;
  let headerCells: FlatCellSpan[] = [];
  let blankRun = 0;
  for (let i = quotedDataRows[0]!.lineIdx - 1; i >= Math.max(0, quotedDataRows[0]!.lineIdx - 40); i--) {
    const trimmed = lineOffsets[i]!.text.trim();
    if (!trimmed) {
      blankRun++;
      if (blankRun > 1) break;
      continue;
    }
    if (/^(?:#{1,6}\s|---+$)/u.test(trimmed)) break;
    const cols = splitFlatColumnsWithSpans(lineOffsets[i]!.text);
    if (isFlatNumericDataRow(cols, deps)) {
      blankRun = 0;
      continue;
    }
    const hasHeaderSignal =
      cols.length >= maxDataCols &&
      cols.some(
        (c) => extractFlatHeaderMetricUnits(c.text, deps).length > 0 || deps.extractQuantities(c.text).length > 0,
      );
    if (hasHeaderSignal) {
      headerLineIdx = i;
      headerCells = cols;
      break;
    }
    if (cols.length >= maxDataCols) break;
    blankRun = 0;
  }
  if (headerLineIdx < 0) return null;

  const colUnits: FlatUnitSpec[][] = headerCells.map((c) => extractFlatHeaderMetricUnits(c.text, deps));
  const colCondQs: FlatNormalizedQuantity[][] = headerCells.map((c) => deps.extractQuantities(c.text));

  // 回溯紧邻列标题上方最多 3 行分组总表头（如 "Line count" 覆盖 "20 µm pitch" / "40 µm pitch"）
  for (let i = headerLineIdx - 1; i >= Math.max(0, headerLineIdx - 3); i--) {
    const raw = lineOffsets[i]!.text;
    if (!raw.trim() || /^(?:#{1,6}\s|---+$)/u.test(raw.trim())) break;
    const cols = splitFlatColumnsWithSpans(raw);
    if (isFlatNumericDataRow(cols, deps)) break;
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

  for (const row of targetRows) {
    const colEntries = row.cells.map((cell, c) => ({
      colIdx: c,
      qs: deps.quantitiesFromCellWithHeaderUnits(cell.text, colUnits[c] ?? []),
      condQs: colCondQs[c] ?? [],
      bare: deps.extractBareSignedNumbers(cell.text),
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
      const conditioned = dimCols.filter((e) => e.condQs.length > 0);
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

    const evidenceQs: FlatNormalizedQuantity[] = [];
    const bareNums: number[] = [];
    for (const entry of colEntries) {
      if (excludedCols.has(entry.colIdx)) continue;
      evidenceQs.push(...entry.qs, ...entry.condQs);
      bareNums.push(...entry.bare);
    }
    if (deps.quantitiesSatisfiedByEvidence(stmtQuantities, evidenceQs, bareNums, quote)) {
      return true;
    }
  }

  return false;
}
