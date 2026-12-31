import { PassThrough, pipeline, Readable, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createInflateRaw } from 'node:zlib';
import type { BulkDumpCompression } from '@global/contracts';
import { decodeHtmlEntities } from '../html-select';

export interface ParsedBulkRecord {
  readonly rowNumber: number;
  readonly record: Record<string, unknown>;
}

const DEFAULT_MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const MAX_XML_TAG_LENGTH = 64;
const SAFE_XML_RECORD_TAG_RE = /^[A-Za-z_][A-Za-z0-9_:-]*$/u;
const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

function chainReadableStages(input: Readable, ...transforms: Transform[]): Readable {
  const out = new PassThrough();
  pipeline([input, ...transforms, out], (err) => {
    if (err && !out.destroyed) {
      out.destroy(err);
    }
  });
  return out;
}

function createByteCapTransform(maxBytes: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(new Error(`BULK_DUMP_MAX_BYTES_EXCEEDED:${maxBytes}`));
        return;
      }
      callback(null, chunk);
    },
  });
}

async function collectBufferBounded(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error(`BULK_DUMP_ZIP_INPUT_TOO_LARGE:${maxBytes}`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

interface ZipEntryHeader {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly localHeaderOffset: number;
}

function parseZipCentralDirectory(buf: Buffer): ZipEntryHeader[] {
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('BULK_DUMP_ZIP_INVALID_ARCHIVE');
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntryHeader[] = [];
  let pos = cdOffset;
  const end = Math.min(buf.length, cdOffset + cdSize);
  while (pos + 46 <= end && buf.readUInt32LE(pos) === ZIP_CENTRAL_DIR_SIG) {
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function selectZipEntry(entries: readonly ZipEntryHeader[], pattern?: string): ZipEntryHeader {
  const regex = pattern ? new RegExp(pattern, 'iu') : null;
  const matched = entries.find((entry) => !entry.name.endsWith('/') && (!regex || regex.test(entry.name)));
  if (!matched) throw new Error(`BULK_DUMP_ZIP_ENTRY_NOT_FOUND:${pattern ?? '*'}`);
  return matched;
}

function extractZipEntryStream(buf: Buffer, entry: ZipEntryHeader, maxBytes: number): Readable {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== ZIP_LOCAL_HEADER_SIG) {
    throw new Error('BULK_DUMP_ZIP_INVALID_LOCAL_HEADER');
  }
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
  const rawStream = Readable.from([compressed]);
  if (entry.method === 0) return chainReadableStages(rawStream, createByteCapTransform(maxBytes));
  if (entry.method === 8) return chainReadableStages(rawStream, createInflateRaw(), createByteCapTransform(maxBytes));
  throw new Error(`BULK_DUMP_ZIP_UNSUPPORTED_METHOD:${entry.method}`);
}

/** 按压缩类型返回流式解压后的 Readable，并施加最大解压字节防炸弹保护与上游错误透传。 */
export async function openDecompressedStream(
  input: Readable,
  compression: BulkDumpCompression,
  options: { zipEntryPattern?: string; maxDecompressedBytes?: number } = {},
): Promise<Readable> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  if (compression === 'none') return chainReadableStages(input, createByteCapTransform(maxBytes));
  if (compression === 'gzip') return chainReadableStages(input, createGunzip(), createByteCapTransform(maxBytes));
  const archive = await collectBufferBounded(input, maxBytes);
  const entries = parseZipCentralDirectory(archive);
  const target = selectZipEntry(entries, options.zipEntryPattern);
  return extractZipEntryStream(archive, target, maxBytes);
}

// Decode once per stream. The final bytes must pass through the same parser and size checks.
async function* decodeChunks(input: Readable, encoding: 'utf-8' | 'latin1'): AsyncGenerator<string> {
  const decoder = new StringDecoder(encoding);
  for await (const chunk of input) {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (text) yield text;
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

interface CsvScanState {
  inQuotes: boolean;
  pendingQuote: boolean;
  field: string;
  row: string[];
  header: string[] | null;
  rowNumber: number;
}

function flushCsvRow(state: CsvScanState): ParsedBulkRecord | null {
  state.row.push(state.field);
  state.field = '';
  const cells = state.row;
  state.row = [];
  if (cells.length === 1 && cells[0]!.trim() === '') return null;
  if (state.header === null) {
    state.header = cells.map((h, idx) => (idx === 0 ? h.replace(/^\uFEFF/u, '') : h).trim());
    return null;
  }
  state.rowNumber += 1;
  const record: Record<string, string> = {};
  for (let i = 0; i < state.header.length; i += 1) {
    const key = state.header[i];
    if (key) record[key] = cells[i] ?? '';
  }
  return { rowNumber: state.rowNumber, record };
}

function feedCsvChar(
  ch: string,
  delimiter: string,
  state: CsvScanState,
  emitted: ParsedBulkRecord[],
): void {
  if (state.pendingQuote) {
    state.pendingQuote = false;
    if (ch === '"') {
      state.field += '"';
      return;
    }
    state.inQuotes = false;
  }
  if (state.inQuotes) {
    if (ch === '"') state.pendingQuote = true;
    else state.field += ch;
    return;
  }
  if (ch === '"' && state.field.length === 0) {
    state.inQuotes = true;
    return;
  }
  if (ch === delimiter) {
    state.row.push(state.field);
    state.field = '';
    return;
  }
  if (ch === '\r') return;
  if (ch === '\n') {
    const parsed = flushCsvRow(state);
    if (parsed) emitted.push(parsed);
    return;
  }
  state.field += ch;
}

/** 真正的分块流式 RFC-4180 CSV/TSV 解析器（内存 O(单行)）。 */
export async function* streamDelimitedRecords(
  input: Readable,
  options: { delimiter?: string; encoding?: 'utf-8' | 'latin1' } = {},
): AsyncGenerator<ParsedBulkRecord> {
  const delimiter = options.delimiter ?? ',';
  const encoding = options.encoding ?? 'utf-8';
  const state: CsvScanState = {
    inQuotes: false,
    pendingQuote: false,
    field: '',
    row: [],
    header: null,
    rowNumber: 0,
  };
  for await (const text of decodeChunks(input, encoding)) {
    const emitted: ParsedBulkRecord[] = [];
    for (let i = 0; i < text.length; i += 1) {
      feedCsvChar(text[i]!, delimiter, state, emitted);
      if (state.field.length > MAX_LINE_CHARS) {
        throw new Error('BULK_DUMP_CSV_FIELD_TOO_LARGE');
      }
    }
    for (const item of emitted) yield item;
  }
  if (state.pendingQuote) {
    state.pendingQuote = false;
    state.inQuotes = false;
  }
  if (state.field.length > 0 || state.row.length > 0) {
    const finalRow = flushCsvRow(state);
    if (finalRow) yield finalRow;
  }
}

export function readNestedField(record: Record<string, unknown>, pointer: string): string | null {
  if (pointer in record) {
    const direct = record[pointer];
    return scalarToString(direct);
  }
  const parts = pointer.split('.');
  let current: unknown = record;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return null;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return scalarToString(current);
}

function scalarToString(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const joined = value.map(scalarToString).filter((v): v is string => Boolean(v)).join(', ');
    return joined || null;
  }
  return null;
}

function extractJsonArrayByPath(root: unknown, recordsPath?: string): unknown[] | null {
  if (Array.isArray(root)) return root;
  if (!recordsPath || !root || typeof root !== 'object') return null;
  let current: unknown = root;
  for (const part of recordsPath.split('.').filter(Boolean)) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[part];
  }
  return Array.isArray(current) ? current : null;
}

function expandParsedJsonObjects(
  parsed: unknown,
  recordsPath: string | undefined,
): Record<string, unknown>[] {
  const arr = extractJsonArrayByPath(parsed, recordsPath);
  if (arr) {
    return arr.filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    );
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return [parsed as Record<string, unknown>];
  }
  return [];
}

/** 流式 JSONL/NDJSON 解析器（同时兼容标准数组/对象路径包装的 JSON 快照）。 */
export async function* streamJsonlRecords(
  input: Readable,
  options: { encoding?: 'utf-8' | 'latin1'; recordsPath?: string } = {},
): AsyncGenerator<ParsedBulkRecord> {
  const encoding = options.encoding ?? 'utf-8';
  let buffer = '';
  let rowNumber = 0;
  let jsonFallbackMode = false;

  for await (const text of decodeChunks(input, encoding)) {
    buffer += text;
    if (buffer.length > MAX_LINE_CHARS && !buffer.includes('\n')) {
      throw new Error('BULK_DUMP_JSONL_LINE_TOO_LARGE');
    }
    if (jsonFallbackMode) continue;
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = buffer.slice(0, newlineIdx).replace(/^\uFEFF/u, '').trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        if (rowNumber === 0 && (line === '[' || (line === '{' && Boolean(options.recordsPath)))) {
          buffer = `${line}\n${buffer}`;
          jsonFallbackMode = true;
          break;
        }
        for (const rec of expandParsedJsonObjects(JSON.parse(line), options.recordsPath)) {
          rowNumber += 1;
          yield { rowNumber, record: rec };
        }
      }
      newlineIdx = buffer.indexOf('\n');
    }
  }

  const tail = buffer.replace(/^\uFEFF/u, '').trim();
  if (!tail) return;
  for (const rec of expandParsedJsonObjects(JSON.parse(tail), options.recordsPath)) {
    rowNumber += 1;
    yield { rowNumber, record: rec };
  }
}

function parseXmlFragmentToRecord(xmlBlock: string): Record<string, string> {
  const record: Record<string, string> = {};
  const attrRe = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  const openTagMatch = /^<[A-Za-z0-9_:-]+([^>]*)>/u.exec(xmlBlock);
  if (openTagMatch?.[1]) {
    for (const m of openTagMatch[1].matchAll(attrRe)) {
      record[`@${m[1]!}`] = decodeHtmlEntities(m[2] ?? m[3] ?? '').trim();
    }
  }
  const leafRe = /<([A-Za-z0-9_:-]+)(?:\s+[^>]*)?>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/gu;
  for (const m of xmlBlock.matchAll(leafRe)) {
    const tag = m[1]!;
    const rawVal = m[2] ?? m[3] ?? '';
    const cleaned = decodeHtmlEntities(rawVal).replace(/\s+/gu, ' ').trim();
    if (cleaned && !(tag in record)) record[tag] = cleaned;
  }
  return record;
}

/** 分块流式 XML 记录标签解析器（增量切分 `<recordTag>...</recordTag>`，有界缓存）。 */
export async function* streamXmlTagRecords(
  input: Readable,
  options: { recordTag: string; encoding?: 'utf-8' | 'latin1' },
): AsyncGenerator<ParsedBulkRecord> {
  const encoding = options.encoding ?? 'utf-8';
  const tag = options.recordTag.trim();
  if (!tag || tag.length > MAX_XML_TAG_LENGTH || !SAFE_XML_RECORD_TAG_RE.test(tag)) {
    throw new Error('BULK_DUMP_INVALID_XML_RECORD_TAG');
  }
  const openPattern = new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'iu');
  const closeToken = `</${tag}>`;
  let buffer = '';
  let rowNumber = 0;

  for await (const text of decodeChunks(input, encoding)) {
    buffer += text;
    while (true) {
      const openMatch = openPattern.exec(buffer);
      if (!openMatch) {
        if (buffer.length > tag.length + 32) {
          buffer = buffer.slice(-(tag.length + 32));
        }
        break;
      }
      const startIdx = openMatch.index;
      const closeIdx = buffer.toLowerCase().indexOf(closeToken.toLowerCase(), startIdx + openMatch[0].length);
      if (closeIdx < 0) {
        buffer = buffer.slice(startIdx);
        if (buffer.length > MAX_LINE_CHARS) throw new Error('BULK_DUMP_XML_RECORD_TOO_LARGE');
        break;
      }
      const block = buffer.slice(startIdx, closeIdx + closeToken.length);
      buffer = buffer.slice(closeIdx + closeToken.length);
      rowNumber += 1;
      yield { rowNumber, record: parseXmlFragmentToRecord(block) };
    }
  }
}
