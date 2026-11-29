import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Readable } from 'node:stream';
import type {
  BulkDumpManifestConfig,
  BulkDumpSkipFilter,
  ChannelManifestDocument,
} from '@global/contracts';
import {
  manifestSha256,
  parseChannelManifest,
  resolveManifestDriver,
} from '../connector/channel-manifest';
import {
  openDecompressedStream,
  readNestedField,
  streamDelimitedRecords,
  streamJsonlRecords,
  streamXmlTagRecords,
  type ParsedBulkRecord,
} from './bulk-dump-parsers';
import {
  assertRawEntityEnvelopeClean,
  sanitizeToRawEntityEnvelope,
  type RawEntityEnvelope,
} from './raw-entity-envelope';

export interface BulkDumpCheckpoint {
  readonly manifestSha256: string;
  readonly channelSlug: string;
  readonly sourceName: string;
  readonly lastRowNumber: number;
  readonly processedRows: number;
  readonly emittedRows: number;
  readonly addedRows: number;
  readonly updatedRows: number;
  readonly unchangedRows: number;
  readonly duplicateRows: number;
  readonly skippedRows: number;
  readonly piiStrippedRows: number;
  readonly piiRejectedRows: number;
  readonly invalidRows: number;
  readonly completed: boolean;
  readonly updatedAt: string;
}

export interface BulkDumpCheckpointStore {
  load(key: string): Promise<BulkDumpCheckpoint | null>;
  save(key: string, checkpoint: BulkDumpCheckpoint): Promise<void>;
}

export class InMemoryBulkDumpCheckpointStore implements BulkDumpCheckpointStore {
  private readonly store = new Map<string, BulkDumpCheckpoint>();

  async load(key: string): Promise<BulkDumpCheckpoint | null> {
    return this.store.get(key) ?? null;
  }

  async save(key: string, checkpoint: BulkDumpCheckpoint): Promise<void> {
    this.store.set(key, checkpoint);
  }
}

export class FileBulkDumpCheckpointStore implements BulkDumpCheckpointStore {
  constructor(private readonly filePath: string) {}

  async load(_key: string): Promise<BulkDumpCheckpoint | null> {
    try {
      const text = readFileSync(this.filePath, 'utf8');
      return JSON.parse(text) as BulkDumpCheckpoint;
    } catch {
      return null;
    }
  }

  async save(_key: string, checkpoint: BulkDumpCheckpoint): Promise<void> {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
  }
}

export type BulkDumpChangeKind = 'added' | 'updated' | 'unchanged';

export interface BulkDumpBatchItem {
  readonly rowNumber: number;
  readonly envelope: RawEntityEnvelope;
  readonly change: BulkDumpChangeKind;
}

export interface BulkDumpIngestionSink {
  /** 批量查询既有 contentHash（key = dedupeKey），用于增量 diff。 */
  lookupContentHashes(dedupeKeys: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** 写入一个有界批次（仅含变更或待触达记录）。 */
  writeBatch(items: readonly BulkDumpBatchItem[]): Promise<void>;
}

export class InMemoryBulkDumpSink implements BulkDumpIngestionSink {
  readonly records = new Map<string, RawEntityEnvelope>();
  readonly writtenBatches: number[] = [];

  async lookupContentHashes(dedupeKeys: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const out = new Map<string, string>();
    for (const key of dedupeKeys) {
      const existing = this.records.get(key);
      if (existing) out.set(key, existing.contentHash);
    }
    return out;
  }

  async writeBatch(items: readonly BulkDumpBatchItem[]): Promise<void> {
    this.writtenBatches.push(items.length);
    for (const item of items) {
      assertRawEntityEnvelopeClean(item.envelope);
      if (item.change !== 'unchanged') {
        this.records.set(item.envelope.dedupeKey, item.envelope);
      }
    }
  }
}

export interface BulkDumpStreamOptions {
  readonly channelSlug: string;
  readonly sourceName: string;
  readonly sourceUrl?: string;
  readonly sink?: BulkDumpIngestionSink;
  readonly checkpointStore?: BulkDumpCheckpointStore;
  readonly checkpointKey?: string;
  readonly resume?: boolean;
  readonly dryRun?: boolean;
  readonly batchSize?: number;
  readonly maxDedupeCacheSize?: number;
  readonly maxDecompressedBytes?: number;
  readonly maxRows?: number;
  readonly sampleLimit?: number;
  readonly now?: () => Date;
}

export interface BulkDumpStreamResult {
  readonly channelSlug: string;
  readonly manifestSha256: string;
  readonly dryRun: boolean;
  readonly resumedFromRow: number;
  readonly stats: {
    readonly processedRows: number;
    readonly emittedRows: number;
    readonly addedRows: number;
    readonly updatedRows: number;
    readonly unchangedRows: number;
    readonly duplicateRows: number;
    readonly skippedRows: number;
    readonly piiStrippedRows: number;
    readonly piiRejectedRows: number;
    readonly invalidRows: number;
  };
  readonly peakBatchSize: number;
  readonly batchesFlushed: number;
  readonly checkpoint: BulkDumpCheckpoint;
  readonly sampleEnvelopes: readonly RawEntityEnvelope[];
}

class BoundedDedupeSet {
  private readonly seen = new Set<string>();

  constructor(private readonly maxSize: number) {}

  hasOrAdd(key: string): boolean {
    if (this.seen.has(key)) return true;
    if (this.seen.size >= this.maxSize) {
      const first = this.seen.values().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
    this.seen.add(key);
    return false;
  }
}

function matchesSkipFilter(record: Record<string, unknown>, filter: BulkDumpSkipFilter): boolean {
  const raw = readNestedField(record, filter.field);
  const norm = (raw ?? '').trim().toLowerCase();
  if (filter.equals && filter.equals.some((v) => v.trim().toLowerCase() === norm)) return true;
  if (filter.notEquals && !filter.notEquals.some((v) => v.trim().toLowerCase() === norm)) return true;
  if (filter.prefix && norm.startsWith(filter.prefix.trim().toLowerCase())) return true;
  return false;
}

export function shouldSkipBulkRecord(
  record: Record<string, unknown>,
  filters: readonly BulkDumpSkipFilter[] | undefined,
): boolean {
  if (!filters || filters.length === 0) return false;
  return filters.some((filter) => matchesSkipFilter(record, filter));
}

function mapLookup(table: Readonly<Record<string, string>> | undefined, raw: string | null): string | null {
  if (!raw) return null;
  if (!table) return raw;
  return table[raw.trim().toLowerCase()] ?? null;
}

function splitListField(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(/[;|,]/u).map((part) => part.trim()).filter(Boolean).slice(0, 20);
}

function extractBulkAttributes(
  record: Record<string, unknown>,
  attrFields: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!attrFields) return {};
  const attrs: Record<string, string> = {};
  for (const [key, ptr] of Object.entries(attrFields)) {
    const val = readNestedField(record, ptr);
    if (val) attrs[key] = val;
  }
  return attrs;
}

function openRecordStream(stream: Readable, bulk: BulkDumpManifestConfig): AsyncGenerator<ParsedBulkRecord> {
  const encoding = bulk.encoding ?? 'utf-8';
  if (bulk.format === 'csv' || bulk.format === 'tsv') {
    const delimiter = bulk.delimiter ?? (bulk.format === 'tsv' ? '\t' : ',');
    return streamDelimitedRecords(stream, { delimiter, encoding });
  }
  if (bulk.format === 'xml') {
    return streamXmlTagRecords(stream, { recordTag: bulk.xmlRecordTag!, encoding });
  }
  return streamJsonlRecords(stream, { encoding, recordsPath: bulk.jsonRecordsPath });
}

interface MutableStats {
  lastRowNumber: number;
  processedRows: number;
  emittedRows: number;
  addedRows: number;
  updatedRows: number;
  unchangedRows: number;
  duplicateRows: number;
  skippedRows: number;
  piiStrippedRows: number;
  piiRejectedRows: number;
  invalidRows: number;
  peakBatchSize: number;
  batchesFlushed: number;
}

function buildCheckpointSnapshot(
  sha: string,
  slug: string,
  sourceName: string,
  stats: MutableStats,
  completed: boolean,
  now: Date,
): BulkDumpCheckpoint {
  return {
    manifestSha256: sha,
    channelSlug: slug,
    sourceName,
    lastRowNumber: stats.lastRowNumber,
    processedRows: stats.processedRows,
    emittedRows: stats.emittedRows,
    addedRows: stats.addedRows,
    updatedRows: stats.updatedRows,
    unchangedRows: stats.unchangedRows,
    duplicateRows: stats.duplicateRows,
    skippedRows: stats.skippedRows,
    piiStrippedRows: stats.piiStrippedRows,
    piiRejectedRows: stats.piiRejectedRows,
    invalidRows: stats.invalidRows,
    completed,
    updatedAt: now.toISOString(),
  };
}

function readOptField(record: Record<string, unknown>, pointer: string | undefined): string | null {
  return pointer ? readNestedField(record, pointer) : null;
}

function mapRecordToSanitizedEnvelope(
  bulk: BulkDumpManifestConfig,
  parsed: ParsedBulkRecord,
  channelSlug: string,
  sourceUrl: string,
  now: Date,
) {
  const f = bulk.fields;
  const r = parsed.record;
  const regNumber = readOptField(r, f.regNumber);
  const rawEmail = readOptField(r, f.roleEmail);
  const rawPhone = readOptField(r, f.phone);
  const rawForm = readOptField(r, f.legalForm);
  return sanitizeToRawEntityEnvelope({
    driver: 'bulk_dump_stream',
    channelSlug,
    sourceKind: bulk.sourceKind ?? 'public_registry',
    sourceUrl,
    externalRef: regNumber ? `${bulk.scheme}:${regNumber}` : `${channelSlug}:row:${parsed.rowNumber}`,
    legalName: readNestedField(r, f.name),
    country: readOptField(r, f.country) ?? bulk.defaultCountry ?? null,
    operatingStatus: mapLookup(bulk.statusMap, readOptField(r, f.status)) ?? 'unknown',
    registryId: regNumber ? { scheme: bulk.scheme, regNumber } : null,
    legalForm: mapLookup(bulk.legalFormMap, rawForm) ?? rawForm,
    city: readOptField(r, f.city),
    region: readOptField(r, f.region),
    postalCode: readOptField(r, f.postalCode),
    nace: readOptField(r, f.nace),
    naceVersion: bulk.naceVersion ?? null,
    vatId: readOptField(r, f.vatId),
    lei: readOptField(r, f.lei),
    website: readOptField(r, f.website),
    industry: readOptField(r, f.industry),
    products: splitListField(readOptField(r, f.products)),
    keywords: splitListField(readOptField(r, f.keywords)),
    emails: rawEmail ? [rawEmail] : [],
    phones: rawPhone ? [rawPhone] : [],
    attributes: extractBulkAttributes(r, f.attributes),
    rejectOnPii: bulk.piiPolicy === 'reject_record',
    observedAt: now,
  });
}

async function flushPendingBatch(
  pending: Array<{ rowNumber: number; envelope: RawEntityEnvelope }>,
  sink: BulkDumpIngestionSink | undefined,
  dryRun: boolean,
  stats: MutableStats,
): Promise<void> {
  if (pending.length === 0) return;
  stats.peakBatchSize = Math.max(stats.peakBatchSize, pending.length);
  const keys = pending.map((item) => item.envelope.dedupeKey);
  const existingHashes = sink ? await sink.lookupContentHashes(keys) : new Map<string, string>();
  const batchItems: BulkDumpBatchItem[] = pending.map((item) => {
    const prevHash = existingHashes.get(item.envelope.dedupeKey);
    const change: BulkDumpChangeKind =
      prevHash === undefined ? 'added' : prevHash === item.envelope.contentHash ? 'unchanged' : 'updated';
    if (change === 'added') stats.addedRows += 1;
    else if (change === 'updated') stats.updatedRows += 1;
    else stats.unchangedRows += 1;
    return { rowNumber: item.rowNumber, envelope: item.envelope, change };
  });
  if (sink && !dryRun) {
    await sink.writeBatch(batchItems);
  }
  stats.batchesFlushed += 1;
  pending.length = 0;
}

function initMutableStats(prior: BulkDumpCheckpoint | null, resumeRow: number): MutableStats {
  if (resumeRow > 0 && prior) {
    return {
      lastRowNumber: resumeRow,
      processedRows: prior.processedRows,
      emittedRows: prior.emittedRows,
      addedRows: prior.addedRows,
      updatedRows: prior.updatedRows,
      unchangedRows: prior.unchangedRows,
      duplicateRows: prior.duplicateRows,
      skippedRows: prior.skippedRows,
      piiStrippedRows: prior.piiStrippedRows,
      piiRejectedRows: prior.piiRejectedRows,
      invalidRows: prior.invalidRows,
      peakBatchSize: 0,
      batchesFlushed: 0,
    };
  }
  return {
    lastRowNumber: 0,
    processedRows: 0,
    emittedRows: 0,
    addedRows: 0,
    updatedRows: 0,
    unchangedRows: 0,
    duplicateRows: 0,
    skippedRows: 0,
    piiStrippedRows: 0,
    piiRejectedRows: 0,
    invalidRows: 0,
    peakBatchSize: 0,
    batchesFlushed: 0,
  };
}

function handleParsedBulkRow(ctx: {
  readonly bulk: BulkDumpManifestConfig;
  readonly parsed: ParsedBulkRecord;
  readonly channelSlug: string;
  readonly sourceUrl: string;
  readonly now: Date;
  readonly dedupe: BoundedDedupeSet;
  readonly sampleLimit: number;
  readonly sampleEnvelopes: RawEntityEnvelope[];
  readonly pending: Array<{ rowNumber: number; envelope: RawEntityEnvelope }>;
  readonly stats: MutableStats;
}): void {
  const { bulk, parsed, stats } = ctx;
  if (shouldSkipBulkRecord(parsed.record, bulk.skipFilters)) {
    stats.skippedRows += 1;
    return;
  }
  const res = mapRecordToSanitizedEnvelope(bulk, parsed, ctx.channelSlug, ctx.sourceUrl, ctx.now);
  if (!res.accepted) {
    if (res.reason === 'PII_POLICY_REJECTED') stats.piiRejectedRows += 1;
    else stats.invalidRows += 1;
    return;
  }
  if (res.piiStrippedCount > 0) stats.piiStrippedRows += 1;
  if (ctx.dedupe.hasOrAdd(res.envelope.dedupeKey)) {
    stats.duplicateRows += 1;
    return;
  }
  stats.emittedRows += 1;
  if (ctx.sampleEnvelopes.length < ctx.sampleLimit) ctx.sampleEnvelopes.push(res.envelope);
  ctx.pending.push({ rowNumber: parsed.rowNumber, envelope: res.envelope });
}

function toResultStats(stats: MutableStats): BulkDumpStreamResult['stats'] {
  return {
    processedRows: stats.processedRows,
    emittedRows: stats.emittedRows,
    addedRows: stats.addedRows,
    updatedRows: stats.updatedRows,
    unchangedRows: stats.unchangedRows,
    duplicateRows: stats.duplicateRows,
    skippedRows: stats.skippedRows,
    piiStrippedRows: stats.piiStrippedRows,
    piiRejectedRows: stats.piiRejectedRows,
    invalidRows: stats.invalidRows,
  };
}

interface ResolvedIngestParams {
  readonly manifest: ChannelManifestDocument;
  readonly bulk: BulkDumpManifestConfig;
  readonly sha: string;
  readonly nowFn: () => Date;
  readonly checkpointKey: string;
  readonly batchSize: number;
  readonly checkpointInterval: number;
  readonly dedupe: BoundedDedupeSet;
  readonly sampleLimit: number;
  readonly sourceUrl: string;
  readonly dryRun: boolean;
}

function resolveIngestParams(
  rawManifest: ChannelManifestDocument,
  options: BulkDumpStreamOptions,
): ResolvedIngestParams {
  const manifest = parseChannelManifest(rawManifest);
  if (resolveManifestDriver(manifest) !== 'bulk_dump_stream' || !manifest.bulkDump) {
    throw new Error('CHANNEL_DRIVER_MISMATCH: expected bulk_dump_stream manifest');
  }
  const bulk = manifest.bulkDump;
  return {
    manifest,
    bulk,
    sha: manifestSha256(manifest),
    nowFn: options.now ?? (() => new Date()),
    checkpointKey: options.checkpointKey ?? `${options.channelSlug}:${options.sourceName}`,
    batchSize: Math.max(1, Math.min(options.batchSize ?? bulk.maxMemoryRows ?? 500, 10_000)),
    checkpointInterval: Math.max(1, bulk.checkpointIntervalRows ?? 1000),
    dedupe: new BoundedDedupeSet(Math.max(100, options.maxDedupeCacheSize ?? 200_000)),
    sampleLimit: Math.max(0, options.sampleLimit ?? 10),
    sourceUrl: options.sourceUrl ?? manifest.transport.baseUrl,
    dryRun: options.dryRun === true,
  };
}

/**
 * 声明式 `bulk_dump_stream` 流式导入驱动：
 *  - 有界内存分批（CSV / TSV / JSONL / NDJSON / XML + gzip / zip）
 *  - 断点续传检查点（checkpoint / resume）
 *  - 去重 + 自然人过滤 + ADR-003 PII 清洗/拒收
 *  - 基于 contentHash 的增量 diff（added / updated / unchanged）
 */
export class BulkDumpStreamDriver {
  async ingest(
    rawManifest: ChannelManifestDocument,
    inputStream: Readable,
    options: BulkDumpStreamOptions,
  ): Promise<BulkDumpStreamResult> {
    const params = resolveIngestParams(rawManifest, options);
    const prior =
      options.resume && options.checkpointStore
        ? await options.checkpointStore.load(params.checkpointKey)
        : null;
    const resumeRow = prior?.manifestSha256 === params.sha ? prior.lastRowNumber : 0;
    const stats = initMutableStats(prior, resumeRow);
    const sampleEnvelopes: RawEntityEnvelope[] = [];
    const pending: Array<{ rowNumber: number; envelope: RawEntityEnvelope }> = [];

    const decompressed = await openDecompressedStream(inputStream, params.bulk.compression ?? 'none', {
      zipEntryPattern: params.bulk.zipEntryPattern,
      maxDecompressedBytes: options.maxDecompressedBytes,
    });
    let rowsSinceCheckpoint = 0;

    for await (const parsed of openRecordStream(decompressed, params.bulk)) {
      if (parsed.rowNumber <= resumeRow) continue;
      if (options.maxRows !== undefined && stats.processedRows >= options.maxRows) break;
      stats.lastRowNumber = parsed.rowNumber;
      stats.processedRows += 1;
      rowsSinceCheckpoint += 1;

      handleParsedBulkRow({
        bulk: params.bulk,
        parsed,
        channelSlug: options.channelSlug,
        sourceUrl: params.sourceUrl,
        now: params.nowFn(),
        dedupe: params.dedupe,
        sampleLimit: params.sampleLimit,
        sampleEnvelopes,
        pending,
        stats,
      });

      if (pending.length >= params.batchSize) {
        await flushPendingBatch(pending, options.sink, params.dryRun, stats);
      }
      if (options.checkpointStore && rowsSinceCheckpoint >= params.checkpointInterval) {
        await flushPendingBatch(pending, options.sink, params.dryRun, stats);
        const snap = buildCheckpointSnapshot(
          params.sha,
          options.channelSlug,
          options.sourceName,
          stats,
          false,
          params.nowFn(),
        );
        await options.checkpointStore.save(params.checkpointKey, snap);
        rowsSinceCheckpoint = 0;
      }
    }

    await flushPendingBatch(pending, options.sink, params.dryRun, stats);
    const finalCheckpoint = buildCheckpointSnapshot(
      params.sha,
      options.channelSlug,
      options.sourceName,
      stats,
      true,
      params.nowFn(),
    );
    if (options.checkpointStore) {
      await options.checkpointStore.save(params.checkpointKey, finalCheckpoint);
    }

    return {
      channelSlug: options.channelSlug,
      manifestSha256: params.sha,
      dryRun: params.dryRun,
      resumedFromRow: resumeRow,
      stats: toResultStats(stats),
      peakBatchSize: stats.peakBatchSize,
      batchesFlushed: stats.batchesFlushed,
      checkpoint: finalCheckpoint,
      sampleEnvelopes,
    };
  }
}
