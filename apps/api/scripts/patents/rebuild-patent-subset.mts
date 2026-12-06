#!/usr/bin/env node
/**
 * P0 专利本地子集离线一键 Parquet 重建脚本（零 BigQuery 依赖、零云端扫描费用）。
 *
 * 适用场景：
 *  - 宿主机断电、PostgreSQL 进程被强杀触发崩溃恢复导致 7 张 UNLOGGED 表被自动清空（读侧探针报
 *    `TRUNCATED_AFTER_CRASH` 或心跳超时 `PATENT_SUBSET_REBUILD_STALE`）；
 *  - 使用 `pg_dump --no-unlogged-table-data` 备份恢复后重灌专利业务表；
 *  - 多语种名称归一或壳公司穿透规则升级后，基于本地 `kind=full` 全量快照免重扫云端重建 `patent.*`。
 */

import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  DEFAULT_LOAD_BATCH_SIZE,
  DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
  inspectSnapshotOrder,
  loadSnapshotsIntoDatabase,
  resolvePatentImportDatabaseUrl,
  sanitizeExecutedBy,
  type LoadSnapshotsSummary,
} from './lib/patent-db-loader.mts';
import { readSnapshotManifestMeta } from './lib/patent-parquet.mts';

export interface RebuildCliArgs {
  readonly snapshotDir: string;
  readonly benchmarkSnapshotDir: string | null;
  readonly snapshotTag: string;
  readonly executedBy: string;
  readonly batchSize: number;
  readonly dictCacheSize?: number;
  readonly presortDir?: string | null;
  readonly checkOrderOnly?: boolean;
  readonly checkOrderRows?: number;
  readonly databaseUrlFile: string | null;
  readonly allowPooledPort: boolean;
}

export function findLatestFullSnapshotDir(snapshotsRoot: string): string {
  if (!existsSync(snapshotsRoot)) {
    throw new Error(`PATENT_SNAPSHOTS_ROOT_NOT_FOUND: ${snapshotsRoot}`);
  }
  const datedDirs = readdirSync(snapshotsRoot, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        /^[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?$/u.test(d.name) &&
        existsSync(join(snapshotsRoot, d.name, 'SHA256SUMS')),
    )
    .map((d) => d.name)
    .sort();

  if (datedDirs.length === 0) {
    throw new Error(
      `PATENT_NO_VALID_SNAPSHOT_FOUND: no dated directory with SHA256SUMS under ${snapshotsRoot}`,
    );
  }

  // 检查最新日期目录及全部候选目录，严禁静默选中或跨过非 full 目录导致丢增量数据
  const newestName = datedDirs[datedDirs.length - 1]!;
  const newestDir = join(snapshotsRoot, newestName);
  const newestMeta = readSnapshotManifestMeta(newestDir);
  if (newestMeta.kind !== 'full') {
    throw new Error(
      `PATENT_REBUILD_NON_FULL_SNAPSHOT_REFUSED: newest snapshot "${newestName}" has kind=${newestMeta.kind ?? 'missing'}; rebuild --latest only accepts kind=full snapshots`,
    );
  }

  return newestDir;
}

export function parseRebuildArgs(argv: ReadonlyArray<string>): RebuildCliArgs {
  let snapshotDir: string | null = null;
  let snapshotsRoot = '/data/global/patents/snapshots';
  let benchmarkSnapshotDir: string | null = null;
  let useLatest = false;
  let executedBy = 'parquet-rebuild-cli';
  let batchSize = DEFAULT_LOAD_BATCH_SIZE;
  let dictCacheSize = DEFAULT_MAX_BOUNDED_DICT_ID_CACHE;
  let presortDir: string | null = null;
  let checkOrderOnly = false;
  let checkOrderRows = 500_000;
  let databaseUrlFile: string | null =
    process.env.PATENT_IMPORT_DATABASE_URL_FILE?.trim() || null;
  let allowPooledPort = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--snapshot-dir') snapshotDir = resolve(argv[++i]!);
    else if (arg === '--snapshots-root') snapshotsRoot = resolve(argv[++i]!);
    else if (arg === '--benchmark-dir') benchmarkSnapshotDir = resolve(argv[++i]!);
    else if (arg === '--latest') useLatest = true;
    else if (arg === '--executed-by') executedBy = argv[++i]!.trim();
    else if (arg === '--batch-size') {
      const raw = argv[++i] ?? '';
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 50 || parsed > 10_000) {
        throw new Error(
          `PATENT_REBUILD_INVALID_BATCH_SIZE: --batch-size must be an integer between 50 and 10000, got "${raw}"`,
        );
      }
      batchSize = parsed;
    } else if (arg === '--dict-cache-size') {
      const raw = argv[++i] ?? '';
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000_000) {
        throw new Error(
          `PATENT_REBUILD_INVALID_DICT_CACHE_SIZE: --dict-cache-size must be an integer between 1 and 10000000, got "${raw}"`,
        );
      }
      dictCacheSize = parsed;
    } else if (arg === '--presort-dir') {
      const raw = (argv[++i] ?? '').trim();
      if (!raw) {
        throw new Error('PATENT_REBUILD_INVALID_PRESORT_DIR: --presort-dir requires a directory path');
      }
      presortDir = resolve(raw);
    } else if (arg === '--check-order') {
      checkOrderOnly = true;
    } else if (arg === '--check-order-rows') {
      const raw = argv[++i] ?? '';
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 100 || parsed > 20_000_000) {
        throw new Error(
          `PATENT_REBUILD_INVALID_CHECK_ORDER_ROWS: --check-order-rows must be an integer between 100 and 20000000, got "${raw}"`,
        );
      }
      checkOrderRows = parsed;
    } else if (arg === '--database-url-file') databaseUrlFile = resolve(argv[++i]!);
    else if (arg === '--database-url' || arg.startsWith('--database-url=')) {
      throw new Error(
        'PATENT_DATABASE_URL_CLI_ARG_FORBIDDEN: pass --database-url-file <0600-path> instead of exposing credentials on CLI argv',
      );
    } else if (arg === '--allow-pooled-port') allowPooledPort = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: <node22.23.4+> --import tsx apps/api/scripts/patents/rebuild-patent-subset.mts [options]
  (Run inside an isolated checkout at the verified commit with frozen dependencies installed)
  --database-url-file <path>       Path to 0600-permission file containing direct PG 5432 admin URL
  --latest                         Pick newest dated kind=full snapshot under --snapshots-root (refuses non-full)
  --snapshot-dir <dir>             Explicit kind=full snapshot directory containing publication/citation_edge Parquet & SHA256SUMS
  --snapshots-root <dir>           Root snapshots directory (default: /data/global/patents/snapshots)
  --benchmark-dir <dir>            Permanent 2017-2021 benchmark_anchor snapshot directory override
  --batch-size <n>                 Rows per DB batch (default: ${DEFAULT_LOAD_BATCH_SIZE}, range: 50..10000)
  --dict-cache-size <n>            Max assignee_dict IDs kept in Node memory (default: ${DEFAULT_MAX_BOUNDED_DICT_ID_CACHE}, range: 1..10000000)
  --presort-dir <dir>              Optional temp directory to external-sort publication/citation_edge Parquet by PK before DB load
  --check-order                    Read-only sample of Parquet PK ordering (no DB connection), then exit
  --check-order-rows <n>           Max rows per table to sample for --check-order (default: 500000)
  --executed-by <id>               Operator/script identifier (default: parquet-rebuild-cli)`);
      process.exit(0);
    } else {
      throw new Error(`PATENT_REBUILD_UNKNOWN_ARG: ${arg}`);
    }
  }

  const resolvedMainDir =
    snapshotDir ?? (useLatest ? findLatestFullSnapshotDir(snapshotsRoot) : null);
  if (!resolvedMainDir) {
    throw new Error(
      'PATENT_REBUILD_TARGET_REQUIRED: specify --latest or --snapshot-dir /data/global/patents/snapshots/<tag>',
    );
  }

  if (!checkOrderOnly) {
    const mainMeta = readSnapshotManifestMeta(resolvedMainDir);
    if (mainMeta.kind !== 'full') {
      throw new Error(
        `PATENT_REBUILD_NON_FULL_SNAPSHOT_REFUSED: snapshot "${resolvedMainDir}" has kind=${mainMeta.kind ?? 'missing'}; rebuild requires kind=full`,
      );
    }
  }

  const inferredBenchDir =
    benchmarkSnapshotDir ??
    (() => {
      const sibling = join(dirname(resolvedMainDir), 'benchmark-anchor-2017-2021');
      return existsSync(join(sibling, 'SHA256SUMS')) ? sibling : resolvedMainDir;
    })();

  return {
    snapshotDir: resolvedMainDir,
    benchmarkSnapshotDir: inferredBenchDir,
    snapshotTag: basename(resolvedMainDir),
    executedBy: sanitizeExecutedBy(executedBy),
    batchSize,
    dictCacheSize,
    presortDir,
    checkOrderOnly,
    checkOrderRows,
    databaseUrlFile,
    allowPooledPort,
  };
}

export async function executeParquetRebuild(
  args: RebuildCliArgs,
  deps?: { db?: PrismaClient },
): Promise<LoadSnapshotsSummary> {
  const ownDb = !deps?.db;
  const resolvedDbUrl = ownDb
    ? resolvePatentImportDatabaseUrl({
        databaseUrlFile: args.databaseUrlFile,
        allowPooledPort: args.allowPooledPort,
      })
    : null;
  const db =
    deps?.db ??
    new PrismaClient({
      datasourceUrl: resolvedDbUrl!,
    });

  try {
    const mainMeta = readSnapshotManifestMeta(args.snapshotDir);
    if (mainMeta.kind !== 'full') {
      throw new Error(
        `PATENT_REBUILD_NON_FULL_SNAPSHOT_REFUSED: snapshot "${args.snapshotDir}" has kind=${mainMeta.kind ?? 'missing'}; rebuild requires kind=full`,
      );
    }

    return await loadSnapshotsIntoDatabase({
      db,
      lockDatabaseUrl: resolvedDbUrl,
      mainSnapshotDir: args.snapshotDir,
      benchmarkSnapshotDir: args.benchmarkSnapshotDir,
      snapshotTag: args.snapshotTag,
      jobKind: 'PARQUET_REBUILD',
      clearsUnloggedData: true,
      requireKindFull: true,
      executedBy: args.executedBy,
      watermarkFromDate: mainMeta.watermarkFromDate,
      watermarkToDate: mainMeta.watermarkToDate,
      dryRunBytes: 0n,
      maximumBytesBilled: 0n,
      bytesBilled: 0n,
      batchSize: args.batchSize,
      maxDictIdCacheSize: args.dictCacheSize ?? DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
      presortTempDir: args.presortDir ?? null,
    });
  } finally {
    if (ownDb) {
      await db.$disconnect();
    }
  }
}

const isMainModule =
  process.argv[1] && resolve(process.argv[1]).endsWith('rebuild-patent-subset.mts');

if (isMainModule) {
  const cliArgs = parseRebuildArgs(process.argv.slice(2));
  if (cliArgs.checkOrderOnly) {
    const report = inspectSnapshotOrder(cliArgs.snapshotDir, cliArgs.checkOrderRows ?? 500_000);
    console.log(JSON.stringify({ event: 'patent_snapshot_order_check', ...report }, null, 2));
    process.exit(0);
  }
  executeParquetRebuild(cliArgs)
    .then((summary) => {
      console.log(
        JSON.stringify({
          event: 'patent_subset_parquet_rebuild_succeeded',
          ...summary,
        }),
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
