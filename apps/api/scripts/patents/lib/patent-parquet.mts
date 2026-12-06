/**
 * 标准 Apache Parquet 1.0（PAR1 + Thrift Compact Protocol FileMetaData + Node 22 内置 ZSTD 页压缩）
 * 零外部依赖流式读写器与快照 SHA256SUMS 校验工具。
 *
 * 设计目的：
 *  - 不向生产镜像引入原生 C++ Parquet / DuckDB 依赖、不改动 package.json / pnpm-lock.yaml；
 *  - 按 RowGroup（默认每组 10,000 行）流式落盘与流式回读，处理数千万行引证边时常驻内存稳定在几十 MB；
 *  - 字节布局严格遵循官方 parquet.thrift 规范（PAR1 魔数、DataPage v1 PLAIN 编码、1-bit RLE/Bit-Packed
 *    definition levels、CompressionCodec.ZSTD = 6、Thrift Compact Protocol 页头与页尾元数据），
 *    可与标准 Parquet 工具互通。
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export type ParquetColumnKind = 'utf8' | 'int32' | 'int64' | 'boolean';

export interface ParquetColumnSpec {
  readonly name: string;
  readonly kind: ParquetColumnKind;
  readonly optional?: boolean;
}

export type ParquetRow = Record<string, string | number | bigint | boolean | null | undefined>;

const PARQUET_MAGIC = Buffer.from('PAR1', 'ascii');

// parquet.thrift enum constants
const PARQUET_TYPE = {
  BOOLEAN: 0,
  INT32: 1,
  INT64: 2,
  BYTE_ARRAY: 6,
} as const;

const PARQUET_REPETITION = {
  REQUIRED: 0,
  OPTIONAL: 1,
} as const;

const PARQUET_CONVERTED_TYPE_UTF8 = 0;
const PARQUET_ENCODING_PLAIN = 0;
const PARQUET_ENCODING_RLE = 3;
const PARQUET_PAGE_TYPE_DATA_PAGE = 0;
const PARQUET_CODEC_UNCOMPRESSED = 0;
const PARQUET_CODEC_ZSTD = 6;

// Thrift Compact Protocol wire type nibbles
const THRIFT_CT = {
  STOP: 0,
  BOOLEAN_TRUE: 1,
  BOOLEAN_FALSE: 2,
  BYTE: 3,
  I16: 4,
  I32: 5,
  I64: 6,
  DOUBLE: 7,
  BINARY: 8,
  LIST: 9,
  SET: 10,
  MAP: 11,
  STRUCT: 12,
} as const;

class ThriftCompactWriter {
  private readonly chunks: Buffer[] = [];
  private readonly fieldIdStack: number[] = [];
  private lastFieldId = 0;

  writeUleb128(value: bigint | number): void {
    let v = typeof value === 'bigint' ? value : BigInt(value >>> 0);
    const bytes: number[] = [];
    while (v >= 0x80n) {
      bytes.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    bytes.push(Number(v));
    this.chunks.push(Buffer.from(bytes));
  }

  private writeZigZag32(n: number): void {
    const v = ((n << 1) ^ (n >> 31)) >>> 0;
    this.writeUleb128(v);
  }

  private writeZigZag64(n: bigint): void {
    const zz = (n << 1n) ^ (n >> 63n);
    const unsigned = BigInt.asUintN(64, zz);
    this.writeUleb128(unsigned);
  }

  private writeFieldBegin(fieldId: number, compactType: number): void {
    const delta = fieldId - this.lastFieldId;
    if (delta > 0 && delta <= 15) {
      this.chunks.push(Buffer.from([(delta << 4) | compactType]));
    } else {
      this.chunks.push(Buffer.from([compactType]));
      this.writeZigZag32(fieldId);
    }
    this.lastFieldId = fieldId;
  }

  beginStructField(fieldId: number): void {
    this.writeFieldBegin(fieldId, THRIFT_CT.STRUCT);
    this.fieldIdStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  beginInlineStruct(): void {
    this.fieldIdStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  endStruct(): void {
    this.chunks.push(Buffer.from([THRIFT_CT.STOP]));
    this.lastFieldId = this.fieldIdStack.pop() ?? 0;
  }

  writeI32Field(fieldId: number, val: number): void {
    this.writeFieldBegin(fieldId, THRIFT_CT.I32);
    this.writeZigZag32(val);
  }

  writeI64Field(fieldId: number, val: bigint | number): void {
    this.writeFieldBegin(fieldId, THRIFT_CT.I64);
    this.writeZigZag64(typeof val === 'bigint' ? val : BigInt(Math.trunc(val)));
  }

  writeBinaryField(fieldId: number, data: Buffer | string): void {
    this.writeFieldBegin(fieldId, THRIFT_CT.BINARY);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.writeUleb128(buf.length);
    this.chunks.push(buf);
  }

  writeListFieldBegin(fieldId: number, elemCompactType: number, length: number): void {
    this.writeFieldBegin(fieldId, THRIFT_CT.LIST);
    if (length < 15) {
      this.chunks.push(Buffer.from([(length << 4) | elemCompactType]));
    } else {
      this.chunks.push(Buffer.from([0xf0 | elemCompactType]));
      this.writeUleb128(length);
    }
  }

  writeInlineI32(val: number): void {
    this.writeZigZag32(val);
  }

  writeInlineBinary(data: string | Buffer): void {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.writeUleb128(buf.length);
    this.chunks.push(buf);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

class ThriftCompactReader {
  private offset = 0;
  private readonly fieldIdStack: number[] = [];
  private lastFieldId = 0;

  constructor(
    private readonly buf: Buffer,
    startOffset = 0,
  ) {
    this.offset = startOffset;
  }

  get position(): number {
    return this.offset;
  }

  readUleb128(): bigint {
    let result = 0n;
    let shift = 0n;
    while (true) {
      if (this.offset >= this.buf.length) {
        throw new Error('PARQUET_CORRUPT_THRIFT_VARINT');
      }
      const byte = BigInt(this.buf[this.offset++]!);
      result |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) break;
      shift += 7n;
    }
    return result;
  }

  readZigZag32(): number {
    const n = Number(this.readUleb128() & 0xffffffffn);
    return (n >>> 1) ^ -(n & 1);
  }

  readZigZag64(): bigint {
    const n = this.readUleb128();
    return (n >> 1n) ^ -(n & 1n);
  }

  beginStruct(): void {
    this.fieldIdStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  endStruct(): void {
    this.lastFieldId = this.fieldIdStack.pop() ?? 0;
  }

  readFieldHeader(): { fieldId: number; type: number } | null {
    const header = this.buf[this.offset++]!;
    if (header === THRIFT_CT.STOP) {
      return null;
    }
    const delta = (header & 0xf0) >>> 4;
    const type = header & 0x0f;
    const fieldId = delta === 0 ? this.readZigZag32() : this.lastFieldId + delta;
    this.lastFieldId = fieldId;
    return { fieldId, type };
  }

  readBinary(): Buffer {
    const len = Number(this.readUleb128());
    if (this.offset + len > this.buf.length) {
      throw new Error('PARQUET_CORRUPT_THRIFT_BINARY');
    }
    const slice = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  readString(): string {
    return this.readBinary().toString('utf8');
  }

  readListHeader(): { elemType: number; length: number } {
    const b = this.buf[this.offset++]!;
    const sizeNibble = (b & 0xf0) >>> 4;
    const elemType = b & 0x0f;
    const length = sizeNibble === 15 ? Number(this.readUleb128()) : sizeNibble;
    return { elemType, length };
  }

  skipValue(type: number): void {
    switch (type) {
      case THRIFT_CT.BOOLEAN_TRUE:
      case THRIFT_CT.BOOLEAN_FALSE:
        break;
      case THRIFT_CT.BYTE:
        this.offset += 1;
        break;
      case THRIFT_CT.I16:
      case THRIFT_CT.I32:
      case THRIFT_CT.I64:
        this.readUleb128();
        break;
      case THRIFT_CT.DOUBLE:
        this.offset += 8;
        break;
      case THRIFT_CT.BINARY:
        this.readBinary();
        break;
      case THRIFT_CT.LIST:
      case THRIFT_CT.SET: {
        const { elemType, length } = this.readListHeader();
        for (let i = 0; i < length; i += 1) this.skipValue(elemType);
        break;
      }
      case THRIFT_CT.MAP: {
        const count = Number(this.readUleb128());
        if (count > 0) {
          const kvTypes = this.buf[this.offset++]!;
          const kType = (kvTypes & 0xf0) >>> 4;
          const vType = kvTypes & 0x0f;
          for (let i = 0; i < count; i += 1) {
            this.skipValue(kType);
            this.skipValue(vType);
          }
        }
        break;
      }
      case THRIFT_CT.STRUCT: {
        this.beginStruct();
        while (true) {
          const f = this.readFieldHeader();
          if (!f) break;
          this.skipValue(f.type);
        }
        this.endStruct();
        break;
      }
      default:
        throw new Error(`PARQUET_UNSUPPORTED_THRIFT_TYPE: ${type}`);
    }
  }
}

function parquetPhysicalType(kind: ParquetColumnKind): number {
  switch (kind) {
    case 'boolean':
      return PARQUET_TYPE.BOOLEAN;
    case 'int32':
      return PARQUET_TYPE.INT32;
    case 'int64':
      return PARQUET_TYPE.INT64;
    case 'utf8':
      return PARQUET_TYPE.BYTE_ARRAY;
  }
}

function encodeUleb128Buffer(val: number): Buffer {
  let v = val >>> 0;
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

/** 1-bit RLE/Bit-Packed Hybrid 编码（Parquet DataPage v1 optional 列的 definition_levels） */
function encodeDefLevelsBitPacked1Bit(presentFlags: ReadonlyArray<boolean>): Buffer {
  const numGroups = Math.ceil(presentFlags.length / 8);
  const headerBuf = encodeUleb128Buffer((numGroups << 1) | 1);
  const packed = Buffer.alloc(numGroups, 0);
  for (let i = 0; i < presentFlags.length; i += 1) {
    if (presentFlags[i]) {
      packed[i >> 3]! |= 1 << (i & 7);
    }
  }
  const streamLen = headerBuf.length + packed.length;
  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeUInt32LE(streamLen, 0);
  return Buffer.concat([lenPrefix, headerBuf, packed]);
}

function decodeDefLevels1Bit(
  buf: Buffer,
  startOffset: number,
  numValues: number,
): { presentFlags: boolean[]; nextOffset: number } {
  const byteLen = buf.readUInt32LE(startOffset);
  const streamEnd = startOffset + 4 + byteLen;
  let pos = startOffset + 4;
  const flags: boolean[] = [];

  while (flags.length < numValues && pos < streamEnd) {
    // 读 RLE/Bit-Packed header uleb128
    let header = 0;
    let shift = 0;
    while (true) {
      const b = buf[pos++]!;
      header |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if ((header & 1) === 1) {
      // Bit-packed run: (header >> 1) groups of 8 1-bit values
      const numGroups = header >>> 1;
      for (let g = 0; g < numGroups; g += 1) {
        const byteVal = buf[pos++] ?? 0;
        for (let bit = 0; bit < 8 && flags.length < numValues; bit += 1) {
          flags.push(((byteVal >>> bit) & 1) === 1);
        }
      }
    } else {
      // RLE run: (header >> 1) repeated 1-bit value (1 byte in little-endian)
      const runLen = header >>> 1;
      const repeatedBit = (buf[pos++] ?? 0) === 1;
      for (let i = 0; i < runLen && flags.length < numValues; i += 1) {
        flags.push(repeatedBit);
      }
    }
  }

  return { presentFlags: flags, nextOffset: streamEnd };
}

function encodePlainValues(
  kind: ParquetColumnKind,
  nonNullValues: ReadonlyArray<string | number | bigint | boolean>,
): Buffer {
  switch (kind) {
    case 'boolean': {
      const out = Buffer.alloc(Math.ceil(nonNullValues.length / 8), 0);
      for (let i = 0; i < nonNullValues.length; i += 1) {
        if (nonNullValues[i]) {
          out[i >> 3]! |= 1 << (i & 7);
        }
      }
      return out;
    }
    case 'int32': {
      const out = Buffer.alloc(nonNullValues.length * 4);
      for (let i = 0; i < nonNullValues.length; i += 1) {
        out.writeInt32LE(Math.trunc(Number(nonNullValues[i])), i * 4);
      }
      return out;
    }
    case 'int64': {
      const out = Buffer.alloc(nonNullValues.length * 8);
      for (let i = 0; i < nonNullValues.length; i += 1) {
        const v = nonNullValues[i]!;
        out.writeBigInt64LE(typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v))), i * 8);
      }
      return out;
    }
    case 'utf8': {
      const parts: Buffer[] = [];
      for (let i = 0; i < nonNullValues.length; i += 1) {
        const strBuf = Buffer.from(String(nonNullValues[i]), 'utf8');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32LE(strBuf.length, 0);
        parts.push(lenBuf, strBuf);
      }
      return Buffer.concat(parts);
    }
  }
}

function decodePlainValues(
  kind: ParquetColumnKind,
  buf: Buffer,
  startOffset: number,
  nonNullCount: number,
): Array<string | number | bigint | boolean> {
  const out: Array<string | number | bigint | boolean> = new Array(nonNullCount);
  let pos = startOffset;
  switch (kind) {
    case 'boolean': {
      for (let i = 0; i < nonNullCount; i += 1) {
        out[i] = (((buf[pos + (i >> 3)] ?? 0) >>> (i & 7)) & 1) === 1;
      }
      return out;
    }
    case 'int32': {
      for (let i = 0; i < nonNullCount; i += 1) {
        out[i] = buf.readInt32LE(pos);
        pos += 4;
      }
      return out;
    }
    case 'int64': {
      for (let i = 0; i < nonNullCount; i += 1) {
        out[i] = buf.readBigInt64LE(pos);
        pos += 8;
      }
      return out;
    }
    case 'utf8': {
      for (let i = 0; i < nonNullCount; i += 1) {
        const len = buf.readUInt32LE(pos);
        pos += 4;
        out[i] = buf.subarray(pos, pos + len).toString('utf8');
        pos += len;
      }
      return out;
    }
  }
}

function encodeDataPageHeaderBuffer(
  uncompressedSize: number,
  compressedSize: number,
  numValues: number,
): Buffer {
  const w = new ThriftCompactWriter();
  w.writeI32Field(1, PARQUET_PAGE_TYPE_DATA_PAGE);
  w.writeI32Field(2, uncompressedSize);
  w.writeI32Field(3, compressedSize);
  w.beginStructField(5); // data_page_header
  w.writeI32Field(1, numValues);
  w.writeI32Field(2, PARQUET_ENCODING_PLAIN);
  w.writeI32Field(3, PARQUET_ENCODING_RLE);
  w.writeI32Field(4, PARQUET_ENCODING_RLE);
  w.endStruct();
  w.endStruct();
  return w.toBuffer();
}

interface WrittenColumnChunkMeta {
  readonly spec: ParquetColumnSpec;
  readonly numValues: number;
  readonly totalUncompressedSize: number;
  readonly totalCompressedSize: number;
  readonly dataPageOffset: bigint;
}

interface WrittenRowGroupMeta {
  readonly numRows: number;
  readonly totalByteSize: number;
  readonly columns: WrittenColumnChunkMeta[];
}

export class ParquetFileWriter {
  public readonly tempFilePath: string;
  private readonly fd: number;
  private fileOffset = 0n;
  private totalRows = 0n;
  private bufferRows: ParquetRow[] = [];
  private readonly rowGroups: WrittenRowGroupMeta[] = [];
  private closed = false;
  private aborted = false;

  constructor(
    public readonly filePath: string,
    private readonly schema: ReadonlyArray<ParquetColumnSpec>,
    private readonly rowGroupSize = 10_000,
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.tempFilePath = `${filePath}.tmp.${process.pid}`;
    this.fd = openSync(this.tempFilePath, 'w');
    this.writeRaw(PARQUET_MAGIC);
  }

  private writeRaw(buf: Buffer): void {
    writeSync(this.fd, buf, 0, buf.length, Number(this.fileOffset));
    this.fileOffset += BigInt(buf.length);
  }

  appendRow(row: ParquetRow): void {
    if (this.closed || this.aborted) throw new Error('PARQUET_WRITER_ALREADY_CLOSED');
    this.bufferRows.push(row);
    if (this.bufferRows.length >= this.rowGroupSize) {
      this.flushRowGroup();
    }
  }

  abort(): void {
    if (this.closed || this.aborted) return;
    this.aborted = true;
    this.bufferRows = [];
    try {
      closeSync(this.fd);
    } catch {
      // ignore close error on abort
    }
    try {
      if (existsSync(this.tempFilePath)) {
        unlinkSync(this.tempFilePath);
      }
    } catch {
      // ignore unlink error on abort
    }
  }

  flushRowGroup(): void {
    if (this.bufferRows.length === 0) return;
    const rows = this.bufferRows;
    this.bufferRows = [];
    const numRows = rows.length;
    const colMetas: WrittenColumnChunkMeta[] = [];
    let rgUncompressedBytes = 0;

    for (const col of this.schema) {
      const nonNullValues: Array<string | number | bigint | boolean> = [];
      const presentFlags: boolean[] = col.optional ? new Array(numRows) : [];

      for (let i = 0; i < numRows; i += 1) {
        const v = rows[i]![col.name];
        if (v === null || v === undefined) {
          if (!col.optional) {
            throw new Error(`PARQUET_REQUIRED_COLUMN_NULL: ${col.name}`);
          }
          presentFlags[i] = false;
        } else {
          if (col.optional) presentFlags[i] = true;
          nonNullValues.push(v);
        }
      }

      const plainBuf = encodePlainValues(col.kind, nonNullValues);
      const uncompressedPage = col.optional
        ? Buffer.concat([encodeDefLevelsBitPacked1Bit(presentFlags), plainBuf])
        : plainBuf;
      const compressedPage = zstdCompressSync(uncompressedPage);

      const pageOffset = this.fileOffset;
      const pageHeaderBuf = encodeDataPageHeaderBuffer(
        uncompressedPage.length,
        compressedPage.length,
        numRows,
      );
      this.writeRaw(pageHeaderBuf);
      this.writeRaw(compressedPage);

      const totalUncompressed = pageHeaderBuf.length + uncompressedPage.length;
      const totalCompressed = pageHeaderBuf.length + compressedPage.length;
      rgUncompressedBytes += totalUncompressed;

      colMetas.push({
        spec: col,
        numValues: numRows,
        totalUncompressedSize: totalUncompressed,
        totalCompressedSize: totalCompressed,
        dataPageOffset: pageOffset,
      });
    }

    this.rowGroups.push({
      numRows,
      totalByteSize: rgUncompressedBytes,
      columns: colMetas,
    });
    this.totalRows += BigInt(numRows);
  }

  close(): { totalRows: bigint; totalBytes: bigint; rowGroupCount: number } {
    if (this.closed) {
      return {
        totalRows: this.totalRows,
        totalBytes: this.fileOffset,
        rowGroupCount: this.rowGroups.length,
      };
    }
    this.flushRowGroup();

    const w = new ThriftCompactWriter();
    // FileMetaData
    w.writeI32Field(1, 1); // version = 1

    // schema: [root, ...leafs]
    w.writeListFieldBegin(2, THRIFT_CT.STRUCT, this.schema.length + 1);
    // Root SchemaElement
    w.beginInlineStruct();
    w.writeBinaryField(4, 'schema');
    w.writeI32Field(5, this.schema.length);
    w.endStruct();

    for (const col of this.schema) {
      w.beginInlineStruct();
      w.writeI32Field(1, parquetPhysicalType(col.kind));
      w.writeI32Field(
        3,
        col.optional ? PARQUET_REPETITION.OPTIONAL : PARQUET_REPETITION.REQUIRED,
      );
      w.writeBinaryField(4, col.name);
      if (col.kind === 'utf8') {
        w.writeI32Field(6, PARQUET_CONVERTED_TYPE_UTF8);
      }
      w.endStruct();
    }

    w.writeI64Field(3, this.totalRows); // num_rows

    // row_groups
    w.writeListFieldBegin(4, THRIFT_CT.STRUCT, this.rowGroups.length);
    for (const rg of this.rowGroups) {
      w.beginInlineStruct();
      w.writeListFieldBegin(1, THRIFT_CT.STRUCT, rg.columns.length);
      for (const colChunk of rg.columns) {
        w.beginInlineStruct();
        w.writeI64Field(2, colChunk.dataPageOffset); // file_offset
        w.beginStructField(3); // meta_data: ColumnMetaData
        w.writeI32Field(1, parquetPhysicalType(colChunk.spec.kind));
        const encodings = colChunk.spec.optional
          ? [PARQUET_ENCODING_PLAIN, PARQUET_ENCODING_RLE]
          : [PARQUET_ENCODING_PLAIN];
        w.writeListFieldBegin(2, THRIFT_CT.I32, encodings.length);
        for (const enc of encodings) w.writeInlineI32(enc);
        w.writeListFieldBegin(3, THRIFT_CT.BINARY, 1);
        w.writeInlineBinary(colChunk.spec.name);
        w.writeI32Field(4, PARQUET_CODEC_ZSTD);
        w.writeI64Field(5, colChunk.numValues);
        w.writeI64Field(6, colChunk.totalUncompressedSize);
        w.writeI64Field(7, colChunk.totalCompressedSize);
        w.writeI64Field(9, colChunk.dataPageOffset);
        w.endStruct(); // end ColumnMetaData
        w.endStruct(); // end ColumnChunk
      }
      w.writeI64Field(2, rg.totalByteSize);
      w.writeI64Field(3, rg.numRows);
      w.endStruct();
    }

    w.writeBinaryField(6, 'global-backend-patent-parquet version 1.0.0');
    w.endStruct(); // end FileMetaData

    const footerBuf = w.toBuffer();
    const footerLenBuf = Buffer.alloc(4);
    footerLenBuf.writeUInt32LE(footerBuf.length, 0);

    this.writeRaw(footerBuf);
    this.writeRaw(footerLenBuf);
    this.writeRaw(PARQUET_MAGIC);

    fsyncSync(this.fd);
    closeSync(this.fd);
    renameSync(this.tempFilePath, this.filePath);
    this.closed = true;
    return {
      totalRows: this.totalRows,
      totalBytes: this.fileOffset,
      rowGroupCount: this.rowGroups.length,
    };
  }
}

interface ParsedColumnMeta {
  name: string;
  physType: number;
  codec: number;
  numValues: number;
  totalCompressedSize: number;
  dataPageOffset: number;
}

interface ParsedRowGroup {
  numRows: number;
  columns: ParsedColumnMeta[];
}

function parseParquetFooter(footerBuf: Buffer): {
  schema: ParquetColumnSpec[];
  totalRows: bigint;
  rowGroups: ParsedRowGroup[];
} {
  const r = new ThriftCompactReader(footerBuf, 0);
  r.beginStruct();
  const schemaElements: Array<{
    type?: number;
    repetition?: number;
    name: string;
    numChildren?: number;
    convertedType?: number;
  }> = [];
  let totalRows = 0n;
  const rowGroups: ParsedRowGroup[] = [];

  while (true) {
    const f = r.readFieldHeader();
    if (!f) break;
    if (f.fieldId === 2 && f.type === THRIFT_CT.LIST) {
      const { length } = r.readListHeader();
      for (let i = 0; i < length; i += 1) {
        r.beginStruct();
        const elem: {
          type?: number;
          repetition?: number;
          name: string;
          numChildren?: number;
          convertedType?: number;
        } = { name: '' };
        while (true) {
          const sf = r.readFieldHeader();
          if (!sf) break;
          if (sf.fieldId === 1 && sf.type === THRIFT_CT.I32) elem.type = r.readZigZag32();
          else if (sf.fieldId === 3 && sf.type === THRIFT_CT.I32)
            elem.repetition = r.readZigZag32();
          else if (sf.fieldId === 4 && sf.type === THRIFT_CT.BINARY) elem.name = r.readString();
          else if (sf.fieldId === 5 && sf.type === THRIFT_CT.I32)
            elem.numChildren = r.readZigZag32();
          else if (sf.fieldId === 6 && sf.type === THRIFT_CT.I32)
            elem.convertedType = r.readZigZag32();
          else r.skipValue(sf.type);
        }
        r.endStruct();
        schemaElements.push(elem);
      }
    } else if (f.fieldId === 3 && f.type === THRIFT_CT.I64) {
      totalRows = r.readZigZag64();
    } else if (f.fieldId === 4 && f.type === THRIFT_CT.LIST) {
      const { length: rgCount } = r.readListHeader();
      for (let i = 0; i < rgCount; i += 1) {
        r.beginStruct();
        let numRows = 0;
        const cols: ParsedColumnMeta[] = [];
        while (true) {
          const rgf = r.readFieldHeader();
          if (!rgf) break;
          if (rgf.fieldId === 1 && rgf.type === THRIFT_CT.LIST) {
            const { length: colCount } = r.readListHeader();
            for (let c = 0; c < colCount; c += 1) {
              r.beginStruct(); // ColumnChunk
              let colMeta: ParsedColumnMeta = {
                name: '',
                physType: 0,
                codec: 0,
                numValues: 0,
                totalCompressedSize: 0,
                dataPageOffset: 0,
              };
              while (true) {
                const ccf = r.readFieldHeader();
                if (!ccf) break;
                if (ccf.fieldId === 3 && ccf.type === THRIFT_CT.STRUCT) {
                  r.beginStruct(); // ColumnMetaData
                  while (true) {
                    const cmf = r.readFieldHeader();
                    if (!cmf) break;
                    if (cmf.fieldId === 1 && cmf.type === THRIFT_CT.I32) {
                      colMeta.physType = r.readZigZag32();
                    } else if (cmf.fieldId === 3 && cmf.type === THRIFT_CT.LIST) {
                      const { length: pathLen } = r.readListHeader();
                      const parts: string[] = [];
                      for (let p = 0; p < pathLen; p += 1) parts.push(r.readString());
                      colMeta.name = parts[parts.length - 1] ?? '';
                    } else if (cmf.fieldId === 4 && cmf.type === THRIFT_CT.I32) {
                      colMeta.codec = r.readZigZag32();
                    } else if (cmf.fieldId === 5 && cmf.type === THRIFT_CT.I64) {
                      colMeta.numValues = Number(r.readZigZag64());
                    } else if (cmf.fieldId === 7 && cmf.type === THRIFT_CT.I64) {
                      colMeta.totalCompressedSize = Number(r.readZigZag64());
                    } else if (cmf.fieldId === 9 && cmf.type === THRIFT_CT.I64) {
                      colMeta.dataPageOffset = Number(r.readZigZag64());
                    } else {
                      r.skipValue(cmf.type);
                    }
                  }
                  r.endStruct();
                } else {
                  r.skipValue(ccf.type);
                }
              }
              r.endStruct();
              cols.push(colMeta);
            }
          } else if (rgf.fieldId === 3 && rgf.type === THRIFT_CT.I64) {
            numRows = Number(r.readZigZag64());
          } else {
            r.skipValue(rgf.type);
          }
        }
        r.endStruct();
        rowGroups.push({ numRows, columns: cols });
      }
    } else {
      r.skipValue(f.type);
    }
  }
  r.endStruct();

  const leafSpecs: ParquetColumnSpec[] = schemaElements.slice(1).map((el) => {
    let kind: ParquetColumnKind = 'utf8';
    if (el.type === PARQUET_TYPE.BOOLEAN) kind = 'boolean';
    else if (el.type === PARQUET_TYPE.INT32) kind = 'int32';
    else if (el.type === PARQUET_TYPE.INT64) kind = 'int64';
    else kind = 'utf8';
    return {
      name: el.name,
      kind,
      optional: el.repetition === PARQUET_REPETITION.OPTIONAL,
    };
  });

  return { schema: leafSpecs, totalRows, rowGroups };
}

function parseDataPageHeader(chunkBuf: Buffer): {
  headerByteLength: number;
  uncompressedSize: number;
  compressedSize: number;
  numValues: number;
} {
  const r = new ThriftCompactReader(chunkBuf, 0);
  r.beginStruct();
  let uncompressedSize = 0;
  let compressedSize = 0;
  let numValues = 0;

  while (true) {
    const f = r.readFieldHeader();
    if (!f) break;
    if (f.fieldId === 2 && f.type === THRIFT_CT.I32) {
      uncompressedSize = r.readZigZag32();
    } else if (f.fieldId === 3 && f.type === THRIFT_CT.I32) {
      compressedSize = r.readZigZag32();
    } else if (f.fieldId === 5 && f.type === THRIFT_CT.STRUCT) {
      r.beginStruct();
      while (true) {
        const df = r.readFieldHeader();
        if (!df) break;
        if (df.fieldId === 1 && df.type === THRIFT_CT.I32) {
          numValues = r.readZigZag32();
        } else {
          r.skipValue(df.type);
        }
      }
      r.endStruct();
    } else {
      r.skipValue(f.type);
    }
  }
  r.endStruct();

  return {
    headerByteLength: r.position,
    uncompressedSize,
    compressedSize,
    numValues,
  };
}

/** 按 RowGroup 流式回读 Parquet 文件，常驻内存仅保留单个 RowGroup */
export function* readParquetRowGroups(filePath: string): Generator<ParquetRow[], void, void> {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 12) {
      throw new Error(`PARQUET_FILE_TOO_SMALL: ${filePath}`);
    }
    const magicHead = Buffer.alloc(4);
    const tail = Buffer.alloc(8);
    readSync(fd, magicHead, 0, 4, 0);
    readSync(fd, tail, 0, 8, size - 8);

    if (!magicHead.equals(PARQUET_MAGIC) || !tail.subarray(4, 8).equals(PARQUET_MAGIC)) {
      throw new Error(`PARQUET_INVALID_MAGIC: ${filePath}`);
    }

    const footerLen = tail.readUInt32LE(0);
    const footerOffset = size - 8 - footerLen;
    if (footerOffset < 4) {
      throw new Error(`PARQUET_INVALID_FOOTER_OFFSET: ${filePath}`);
    }

    const footerBuf = Buffer.alloc(footerLen);
    readSync(fd, footerBuf, 0, footerLen, footerOffset);
    const { schema, rowGroups } = parseParquetFooter(footerBuf);
    const specByName = new Map(schema.map((s) => [s.name, s]));

    for (const rg of rowGroups) {
      if (rg.numRows === 0) continue;
      const rows: ParquetRow[] = Array.from({ length: rg.numRows }, () => ({}));

      for (const colChunk of rg.columns) {
        const spec = specByName.get(colChunk.name);
        if (!spec) continue;

        const chunkBuf = Buffer.alloc(colChunk.totalCompressedSize);
        readSync(fd, chunkBuf, 0, colChunk.totalCompressedSize, colChunk.dataPageOffset);

        const pageHdr = parseDataPageHeader(chunkBuf);
        const compressedPayload = chunkBuf.subarray(
          pageHdr.headerByteLength,
          pageHdr.headerByteLength + pageHdr.compressedSize,
        );

        let uncompressedPayload: Buffer;
        if (colChunk.codec === PARQUET_CODEC_ZSTD) {
          uncompressedPayload = zstdDecompressSync(compressedPayload);
        } else if (colChunk.codec === PARQUET_CODEC_UNCOMPRESSED) {
          uncompressedPayload = compressedPayload;
        } else {
          throw new Error(`PARQUET_UNSUPPORTED_CODEC: ${colChunk.codec}`);
        }

        if (uncompressedPayload.length !== pageHdr.uncompressedSize) {
          throw new Error(`PARQUET_PAGE_SIZE_MISMATCH: ${colChunk.name}`);
        }

        if (spec.optional) {
          const { presentFlags, nextOffset } = decodeDefLevels1Bit(
            uncompressedPayload,
            0,
            rg.numRows,
          );
          let nonNullCount = 0;
          for (const f of presentFlags) if (f) nonNullCount += 1;
          const nonNullVals = decodePlainValues(
            spec.kind,
            uncompressedPayload,
            nextOffset,
            nonNullCount,
          );
          let valIdx = 0;
          for (let rIdx = 0; rIdx < rg.numRows; rIdx += 1) {
            rows[rIdx]![spec.name] = presentFlags[rIdx] ? nonNullVals[valIdx++]! : null;
          }
        } else {
          const vals = decodePlainValues(spec.kind, uncompressedPayload, 0, rg.numRows);
          for (let rIdx = 0; rIdx < rg.numRows; rIdx += 1) {
            rows[rIdx]![spec.name] = vals[rIdx]!;
          }
        }
      }

      yield rows;
    }
  } finally {
    closeSync(fd);
  }
}

export function sha256File(filePath: string): string {
  const fd = openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

export type SnapshotManifestKind = 'full' | 'incremental' | 'benchmark_anchor';

export interface SnapshotManifestMeta {
  readonly kind?: SnapshotManifestKind;
  readonly watermarkFromDate?: number | null;
  readonly watermarkToDate?: number | null;
}

export interface ParsedSnapshotManifestMeta {
  readonly kind: SnapshotManifestKind | null;
  readonly watermarkFromDate: number | null;
  readonly watermarkToDate: number | null;
}

export interface VerifySnapshotManifestOptions {
  readonly requireMainTables?: boolean;
  readonly requireKindFull?: boolean;
}

export function writeSnapshotManifest(
  snapshotDir: string,
  relativeFileNames: ReadonlyArray<string>,
  meta?: SnapshotManifestMeta,
): string {
  const kind: SnapshotManifestKind = meta?.kind ?? 'full';
  const headerParts = [`kind=${kind}`];
  if (meta?.watermarkFromDate != null) {
    headerParts.push(`from=${meta.watermarkFromDate}`);
  }
  if (meta?.watermarkToDate != null) {
    headerParts.push(`to=${meta.watermarkToDate}`);
  }
  const headerLine = `# patent-manifest: ${headerParts.join(' ')}`;
  const uniqueNames = [...new Set(relativeFileNames.map((rel) => basename(rel)))].sort();
  if (uniqueNames.length === 0) {
    throw new Error(`PATENT_SNAPSHOT_MANIFEST_EMPTY_INPUT: ${snapshotDir}`);
  }
  const lines = uniqueNames.map(
    (fileName) => `${sha256File(join(snapshotDir, fileName))}  ${fileName}`,
  );
  const manifestPath = join(snapshotDir, 'SHA256SUMS');
  const tmpManifestPath = `${manifestPath}.tmp.${process.pid}`;
  writeFileSync(tmpManifestPath, `${headerLine}\n${lines.join('\n')}\n`, 'utf8');
  renameSync(tmpManifestPath, manifestPath);
  return manifestPath;
}

export function readSnapshotManifestMeta(snapshotDir: string): ParsedSnapshotManifestMeta {
  const manifestPath = join(snapshotDir, 'SHA256SUMS');
  if (!existsSync(manifestPath)) {
    throw new Error(`PATENT_SNAPSHOT_MANIFEST_MISSING: ${manifestPath}`);
  }
  const content = readFileSync(manifestPath, 'utf8');
  let kind: SnapshotManifestKind | null = null;
  let watermarkFromDate: number | null = null;
  let watermarkToDate: number | null = null;

  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('# patent-manifest:')) continue;
    const kvText = trimmed.slice('# patent-manifest:'.length).trim();
    for (const token of kvText.split(/\s+/u)) {
      const [k, v] = token.split('=');
      if (k === 'kind' && (v === 'full' || v === 'incremental' || v === 'benchmark_anchor')) {
        kind = v;
      } else if (k === 'from' && v && /^[0-9]{8}$/u.test(v)) {
        watermarkFromDate = Number(v);
      } else if (k === 'to' && v && /^[0-9]{8}$/u.test(v)) {
        watermarkToDate = Number(v);
      }
    }
  }

  return { kind, watermarkFromDate, watermarkToDate };
}

export function verifySnapshotManifest(
  snapshotDir: string,
  options: VerifySnapshotManifestOptions = {},
): string[] {
  const manifestPath = join(snapshotDir, 'SHA256SUMS');
  if (!existsSync(manifestPath)) {
    throw new Error(`PATENT_SNAPSHOT_MANIFEST_MISSING: ${manifestPath}`);
  }
  const content = readFileSync(manifestPath, 'utf8').trim();
  if (!content) {
    throw new Error(`PATENT_SNAPSHOT_MANIFEST_EMPTY: ${manifestPath}`);
  }

  const meta = readSnapshotManifestMeta(snapshotDir);
  if (options.requireKindFull && meta.kind !== 'full') {
    throw new Error(
      `PATENT_SNAPSHOT_NOT_FULL_KIND: directory=${snapshotDir} expected kind=full, got ${meta.kind ?? 'missing'}`,
    );
  }

  const verifiedFiles: string[] = [];
  const listedSet = new Set<string>();

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-f]{64})\s{2}(.+)$/u);
    if (!match) {
      throw new Error(`PATENT_SNAPSHOT_MANIFEST_LINE_INVALID: ${line}`);
    }
    const [, expectedHex, fileName] = match;
    if (fileName!.includes('/') || fileName!.includes('..')) {
      throw new Error(`PATENT_SNAPSHOT_MANIFEST_UNSAFE_PATH: ${fileName}`);
    }
    if (!fileName!.endsWith('.parquet')) {
      throw new Error(`PATENT_SNAPSHOT_MANIFEST_NON_PARQUET_ENTRY: ${fileName}`);
    }
    if (listedSet.has(fileName!)) {
      throw new Error(`PATENT_SNAPSHOT_MANIFEST_DUPLICATE_ENTRY: ${fileName}`);
    }
    const targetPath = join(snapshotDir, fileName!);
    if (!existsSync(targetPath)) {
      throw new Error(`PATENT_SNAPSHOT_FILE_MISSING: ${targetPath}`);
    }
    const actualHex = sha256File(targetPath);
    if (actualHex !== expectedHex) {
      throw new Error(
        `PATENT_SNAPSHOT_SHA256_MISMATCH: file=${fileName} expected=${expectedHex} actual=${actualHex}`,
      );
    }
    listedSet.add(fileName!);
    verifiedFiles.push(fileName!);
  }

  if (verifiedFiles.length === 0) {
    throw new Error(`PATENT_SNAPSHOT_MANIFEST_NO_FILES: ${manifestPath}`);
  }

  // 严禁目录中存在任何未列入 SHA256SUMS 的 *.parquet 或残留临时文件
  for (const entry of readdirSync(snapshotDir, { withFileTypes: true })) {
    const name = entry.name;
    const isParquetOrTmp =
      name.endsWith('.parquet') ||
      name.endsWith('.parquet.tmp') ||
      /\.parquet\.tmp\.\d+$/u.test(name);
    if (isParquetOrTmp && !listedSet.has(name)) {
      throw new Error(
        `PATENT_SNAPSHOT_UNLISTED_PARQUET_FILE: ${join(snapshotDir, name)} is not listed in SHA256SUMS`,
      );
    }
  }

  if (options.requireMainTables) {
    const hasPub = verifiedFiles.some((f) => f.startsWith('publication') && f.endsWith('.parquet'));
    const hasCit = verifiedFiles.some(
      (f) => f.startsWith('citation_edge') && f.endsWith('.parquet'),
    );
    if (!hasPub || !hasCit) {
      throw new Error(
        `PATENT_SNAPSHOT_MISSING_REQUIRED_TABLE_PARQUET: ${snapshotDir} must contain both publication*.parquet and citation_edge*.parquet in SHA256SUMS`,
      );
    }
  }

  return verifiedFiles.sort();
}
