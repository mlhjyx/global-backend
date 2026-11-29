#!/usr/bin/env tsx
/**
 * 声明式开放工商库 / 行业协会批量数据流导入 CLI（Wave 3 支柱 4）。
 *
 * 默认安全模式 `--dry-run`（不写库、不出网，仅流式解析 + PII 剔除 + 去重 + 计划统计）；
 * 显式传入 `--execute` 才写入 `registry_entity`（可选 `--sync-entity-graph` 同步域名企业至 `platform_shared.company_fact`）。
 *
 * 用法示例：
 *   pnpm exec tsx scripts/import-bulk-registry-dump.mts --list-manifests
 *   pnpm exec tsx scripts/import-bulk-registry-dump.mts --manifest=gb_companies_house --file=scripts/frames/fixtures/gb-companies-house.sample.csv
 *   pnpm exec tsx scripts/import-bulk-registry-dump.mts --manifest=jp_nta_corporate --file=scripts/fixtures/bulk-registry/jp-nta-corporate.sample.csv --checkpoint=/tmp/jp.ckpt.json --resume
 *   pnpm exec tsx scripts/import-bulk-registry-dump.mts --manifest=gb_companies_house --file=/data/BasicCompanyData.csv.gz --execute --sync-entity-graph
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { BulkDumpCompression, ChannelManifestDocument } from '@global/contracts';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  findRegistryBulkManifest,
  REGISTRY_BULK_MANIFESTS,
} from '../apps/api/src/channels/catalogs/registry-bulk-manifests';
import { parseChannelManifest } from '../apps/api/src/channels/connector/channel-manifest';
import {
  BulkDumpStreamDriver,
  FileBulkDumpCheckpointStore,
  type BulkDumpBatchItem,
  type BulkDumpCheckpointStore,
  type BulkDumpIngestionSink,
  type BulkDumpStreamResult,
} from '../apps/api/src/channels/drivers/bulk-dump-stream.driver';
import {
  assertRawEntityEnvelopeClean,
  envelopeToEntityGraphInput,
  envelopeToRegistryEntityRecord,
} from '../apps/api/src/channels/drivers/raw-entity-envelope';
import { createRegistryFramePrismaClient } from '../apps/api/src/registry/frame-store.prisma';
import {
  PostgresEntityGraphRepository,
  sanitizeEntityGraphFact,
} from '../apps/api/src/shared-facts/index';

const HERE = dirname(fileURLToPath(import.meta.url));
const PARSER_VERSION = 'bulk-dump-stream/v1';

export interface BulkImportCliOptions {
  readonly manifestRef: string;
  readonly filePath: string;
  readonly dryRun: boolean;
  readonly resume: boolean;
  readonly syncEntityGraph: boolean;
  readonly checkpointPath?: string;
  readonly batchSize?: number;
  readonly maxRows?: number;
  readonly databaseUrl?: string;
  readonly sink?: BulkDumpIngestionSink;
  readonly checkpointStore?: BulkDumpCheckpointStore;
}

export function detectFileCompression(
  filePath: string,
  fallback: BulkDumpCompression = 'none',
): BulkDumpCompression {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith('.gz') || lower.endsWith('.gzip')) return 'gzip';
  if (lower.endsWith('.zip')) return 'zip';
  return fallback;
}

export function resolveManifestForCli(manifestRef: string): {
  readonly id: string;
  readonly manifest: ChannelManifestDocument;
} {
  const builtin = findRegistryBulkManifest(manifestRef);
  if (builtin) return { id: builtin.id, manifest: builtin.manifest };
  const resolvedPath = resolve(manifestRef);
  if (existsSync(resolvedPath)) {
    const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as unknown;
    const manifest = parseChannelManifest(raw);
    const id = basename(resolvedPath, '.json').toLowerCase().replace(/[^a-z0-9_]+/gu, '_');
    return { id, manifest };
  }
  const available = REGISTRY_BULK_MANIFESTS.map((m) => m.id).join(', ');
  throw new Error(`unknown manifest "${manifestRef}" (available: ${available})`);
}

function databaseUrlFromEnvFile(): string | null {
  const candidates = [
    join(HERE, '../packages/db/.env'),
    join(HERE, '../apps/api/.env'),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    for (const line of text.split('\n')) {
      const match = /^\s*DATABASE_URL\s*=\s*"?([^"\n]+)"?\s*$/u.exec(line);
      if (match) return match[1]!.trim();
    }
  }
  return null;
}

async function computeStreamSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

class PrismaBulkRegistrySink implements BulkDumpIngestionSink {
  private frameId: string | null = null;
  private snapshotId: string | null = null;
  private readonly entityGraphRepo: PostgresEntityGraphRepository;
  entityGraphSynced = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly manifest: ChannelManifestDocument,
    private readonly manifestId: string,
    private readonly fileName: string,
    private readonly fileSha256: string,
    private readonly fileBytes: bigint,
    private readonly syncEntityGraph: boolean,
  ) {
    this.entityGraphRepo = new PostgresEntityGraphRepository(prisma, prisma);
  }

  async prepare(): Promise<void> {
    const bulk = this.manifest.bulkDump!;
    const frameKey = bulk.frameKey ?? this.manifestId;
    const existingFrame = await this.prisma.registryFrame.findUnique({ where: { frameKey } });
    const frame =
      existingFrame ??
      (await this.prisma.registryFrame.create({
        data: {
          id: randomUUID(),
          frameKey,
          country: (bulk.defaultCountry ?? 'XX').slice(0, 2),
          scheme: bulk.scheme,
          label: this.manifest.meta.name.slice(0, 200),
          providerKey: `bulk_${this.manifestId}`.slice(0, 40),
          sourceUrl: this.manifest.transport.baseUrl,
          licence: (this.manifest.governance?.license ?? 'open-data').slice(0, 120),
          licenceUrl: this.manifest.governance?.tosUrl ?? null,
          fetchMode: 'bulk_file',
          config: { manifestId: this.manifestId, driver: 'bulk_dump_stream' } as Prisma.InputJsonValue,
        },
      }));
    if (frame.status !== 'ACTIVE') {
      throw new Error(`FRAME_NOT_ACTIVE:${frame.frameKey}:${frame.status}`);
    }
    this.frameId = frame.id;
    const existingSnap = await this.prisma.registrySnapshot.findUnique({
      where: { frameId_sha256: { frameId: frame.id, sha256: this.fileSha256 } },
    });
    const snap =
      existingSnap ??
      (await this.prisma.registrySnapshot.create({
        data: {
          id: randomUUID(),
          frameId: frame.id,
          objectKey: this.fileName.slice(0, 1024),
          sha256: this.fileSha256,
          bytes: this.fileBytes,
          rowCount: 0n,
          parserVersion: PARSER_VERSION,
          fetchedAt: new Date(),
        },
      }));
    this.snapshotId = snap.id;
  }

  async finish(totalRows: number): Promise<void> {
    if (!this.snapshotId || !this.frameId) return;
    const now = new Date();
    await this.prisma.registrySnapshot.update({
      where: { id: this.snapshotId },
      data: { status: 'PARSED', rowCount: BigInt(totalRows), publishedAt: now },
    });
    await this.prisma.registrySnapshot.updateMany({
      where: { frameId: this.frameId, status: 'PARSED', id: { not: this.snapshotId } },
      data: { status: 'SUPERSEDED' },
    });
  }

  async lookupContentHashes(dedupeKeys: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const out = new Map<string, string>();
    const regPairs = dedupeKeys
      .filter((k) => k.startsWith('reg:'))
      .map((k) => {
        const [, scheme, ...rest] = k.split(':');
        return { key: k, scheme: scheme ?? '', regNumber: rest.join(':') };
      })
      .filter((p) => p.scheme && p.regNumber);
    if (regPairs.length === 0) return out;
    const scheme = regPairs[0]!.scheme;
    const rows = await this.prisma.registryEntity.findMany({
      where: { scheme, regNumber: { in: regPairs.map((p) => p.regNumber) } },
      select: { scheme: true, regNumber: true, contentHash: true },
    });
    for (const row of rows) {
      out.set(`reg:${row.scheme}:${row.regNumber}`, row.contentHash);
    }
    return out;
  }

  async writeBatch(items: readonly BulkDumpBatchItem[]): Promise<void> {
    if (!this.frameId || !this.snapshotId) throw new Error('BULK_SINK_NOT_PREPARED');
    const frameId = this.frameId;
    const snapshotId = this.snapshotId;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      for (const item of items) {
        assertRawEntityEnvelopeClean(item.envelope);
        const reg = envelopeToRegistryEntityRecord(item.envelope);
        if (!reg) continue;
        if (item.change === 'unchanged') {
          await tx.registryEntity.updateMany({
            where: { scheme: reg.scheme, regNumber: reg.regNumber },
            data: { lastSeenAt: now, lastSnapshotId: snapshotId, missCount: 0 },
          });
          continue;
        }
        await tx.registryEntity.upsert({
          where: { scheme_regNumber: { scheme: reg.scheme, regNumber: reg.regNumber } },
          create: {
            id: randomUUID(),
            scheme: reg.scheme,
            regNumber: reg.regNumber,
            country: reg.country,
            name: reg.name,
            nameNorm: reg.nameNorm,
            legalForm: reg.legalForm,
            status: reg.status,
            city: reg.city,
            region: reg.region,
            postalCode: reg.postalCode,
            nace: reg.nace,
            naceVersion: reg.naceVersion,
            vatId: reg.vatId,
            lei: reg.lei,
            website: reg.website,
            contentHash: reg.contentHash,
            attributes: (reg.attributes ?? undefined) as Prisma.InputJsonValue | undefined,
            sourceFrameId: frameId,
            lastSnapshotId: snapshotId,
            firstSeenAt: now,
            lastSeenAt: now,
          },
          update: {
            name: reg.name,
            nameNorm: reg.nameNorm,
            legalForm: reg.legalForm,
            status: reg.status,
            city: reg.city,
            region: reg.region,
            postalCode: reg.postalCode,
            nace: reg.nace,
            naceVersion: reg.naceVersion,
            vatId: reg.vatId,
            lei: reg.lei,
            website: reg.website,
            contentHash: reg.contentHash,
            attributes: (reg.attributes ?? undefined) as Prisma.InputJsonValue | undefined,
            lastSnapshotId: snapshotId,
            lastSeenAt: now,
            missCount: 0,
            withdrawnAt: null,
          },
        });
      }
    });

    if (this.syncEntityGraph) {
      for (const item of items) {
        const graphInput = envelopeToEntityGraphInput(item.envelope);
        if (!graphInput) continue;
        const sanitized = sanitizeEntityGraphFact(graphInput, { now });
        if (!sanitized.accepted) continue;
        const res = await this.entityGraphRepo.upsertEntityGraphFact(sanitized.fact, { nowMs: now.getTime() });
        if (res.written) this.entityGraphSynced += 1;
      }
    }
  }
}

export function redactCredentialsFromText(text: string): string {
  return text
    .split(/(\s+)/u)
    .map((segment) => {
      const schemeIdx = segment.indexOf('://');
      if (schemeIdx <= 0) return segment;
      const authorityStart = schemeIdx + 3;
      const slashIdx = segment.indexOf('/', authorityStart);
      const authorityEnd = slashIdx >= 0 ? slashIdx : segment.length;
      const atIdx = segment.lastIndexOf('@', authorityEnd - 1);
      if (atIdx < authorityStart) return segment;
      return `${segment.slice(0, authorityStart)}[REDACTED]${segment.slice(atIdx)}`;
    })
    .join('');
}

export function assertExecuteDatabaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new Error('DATABASE_URL (non-app_user platform writer) is required for --execute mode');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('DATABASE_URL must use postgresql:// or postgres:// scheme for --execute mode');
  }
  const user = decodeURIComponent(parsed.username).trim().toLowerCase();
  if (user === 'app_user') {
    throw new Error(
      '--execute mode rejects read-only app_user DATABASE_URL; provide a platform writer principal (e.g. PLATFORM_WRITER_DATABASE_URL or owner DATABASE_URL)',
    );
  }
  return trimmed;
}

export async function runBulkRegistryImport(
  options: BulkImportCliOptions,
): Promise<BulkDumpStreamResult & { readonly entityGraphSynced: number }> {
  const { id, manifest: baseManifest } = resolveManifestForCli(options.manifestRef);
  if (!baseManifest.bulkDump) {
    throw new Error(`manifest "${id}" is not a bulk_dump_stream manifest`);
  }
  const resolvedFile = resolve(options.filePath);
  const compression = detectFileCompression(resolvedFile, baseManifest.bulkDump.compression ?? 'none');
  const effectiveManifest: ChannelManifestDocument = {
    ...baseManifest,
    bulkDump: { ...baseManifest.bulkDump, compression },
  };
  const checkpointStore =
    options.checkpointStore ??
    (options.checkpointPath ? new FileBulkDumpCheckpointStore(resolve(options.checkpointPath)) : undefined);
  const driver = new BulkDumpStreamDriver();

  if (options.dryRun || options.sink) {
    const res = await driver.ingest(effectiveManifest, createReadStream(resolvedFile), {
      channelSlug: id,
      sourceName: basename(resolvedFile),
      sink: options.sink,
      checkpointStore,
      resume: options.resume,
      dryRun: options.dryRun,
      batchSize: options.batchSize,
      maxRows: options.maxRows,
    });
    return { ...res, entityGraphSynced: 0 };
  }

  const dbUrl = assertExecuteDatabaseUrl(
    options.databaseUrl ??
      process.env.PLATFORM_WRITER_DATABASE_URL ??
      process.env.EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL ??
      process.env.DATABASE_URL ??
      databaseUrlFromEnvFile(),
  );
  const fileStat = statSync(resolvedFile);
  const sha = await computeStreamSha256(resolvedFile);
  const prisma = createRegistryFramePrismaClient(dbUrl);
  try {
    const sink = new PrismaBulkRegistrySink(
      prisma,
      effectiveManifest,
      id,
      basename(resolvedFile),
      sha,
      BigInt(fileStat.size),
      options.syncEntityGraph,
    );
    await sink.prepare();
    const res = await driver.ingest(effectiveManifest, createReadStream(resolvedFile), {
      channelSlug: id,
      sourceName: basename(resolvedFile),
      sink,
      checkpointStore,
      resume: options.resume,
      dryRun: false,
      batchSize: options.batchSize,
      maxRows: options.maxRows,
    });
    await sink.finish(res.stats.emittedRows);
    return { ...res, entityGraphSynced: sink.entityGraphSynced };
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      manifest: { type: 'string' },
      file: { type: 'string' },
      'dry-run': { type: 'boolean', default: true },
      execute: { type: 'boolean', default: false },
      checkpoint: { type: 'string' },
      resume: { type: 'boolean', default: false },
      'batch-size': { type: 'string' },
      'max-rows': { type: 'string' },
      'sync-entity-graph': { type: 'boolean', default: false },
      'database-url': { type: 'string' },
      'list-manifests': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(
      'usage: pnpm exec tsx scripts/import-bulk-registry-dump.mts --manifest=<id|path> --file=<dump> [--dry-run|--execute] [--checkpoint=<path>] [--resume] [--batch-size=500] [--sync-entity-graph] [--list-manifests]\n',
    );
    return;
  }
  if (values['list-manifests']) {
    const list = REGISTRY_BULK_MANIFESTS.map((m) => ({
      id: m.id,
      country: m.country,
      region: m.region,
      scheme: m.scheme,
      format: m.manifest.bulkDump?.format,
      label: m.label,
    }));
    process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
    return;
  }
  if (!values.manifest || !values.file) {
    process.stderr.write('import-bulk-registry-dump: --manifest and --file are required (use --help)\n');
    process.exitCode = 1;
    return;
  }
  const dryRun = values.execute ? false : values['dry-run'];
  const batchSize = values['batch-size'] ? Number.parseInt(values['batch-size'], 10) : undefined;
  const maxRows = values['max-rows'] ? Number.parseInt(values['max-rows'], 10) : undefined;
  const result = await runBulkRegistryImport({
    manifestRef: values.manifest,
    filePath: values.file,
    dryRun,
    resume: values.resume,
    syncEntityGraph: values['sync-entity-graph'],
    checkpointPath: values.checkpoint,
    batchSize: Number.isFinite(batchSize) ? batchSize : undefined,
    maxRows: Number.isFinite(maxRows) ? maxRows : undefined,
    databaseUrl: values['database-url'],
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const rawMsg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`import-bulk-registry-dump: ${redactCredentialsFromText(rawMsg)}\n`);
    process.exitCode = 1;
  });
}
