#!/usr/bin/env node
/**
 * P0 专利本地子集离线一键 Parquet 重建脚本（零 BigQuery 依赖、零云端扫描费用）。
 *
 * 适用场景：
 *  - 宿主机断电、PostgreSQL 进程被强杀触发崩溃恢复导致 7 张 UNLOGGED 表被自动清空（读侧探针报
 *    `TRUNCATED_AFTER_CRASH` 或心跳超时 `PATENT_SUBSET_REBUILD_STALE`）；
 *  - 使用 `pg_dump --no-unlogged-table-data` 备份恢复后重灌专利业务表；
 *  - 多语种名称归一或壳公司穿透规则升级后，基于本地原件免重扫云端重建 `patent.*`。
 */

import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  assertPatentImportDatabaseUrl,
  loadSnapshotsIntoDatabase,
  sanitizeExecutedBy,
  type LoadSnapshotsSummary,
} from './lib/patent-db-loader.mts';

export interface RebuildCliArgs {
  readonly snapshotDir: string;
  readonly benchmarkSnapshotDir: string | null;
  readonly snapshotTag: string;
  readonly executedBy: string;
  readonly batchSize: number;
  readonly allowPooledPort: boolean;
}

function findLatestSnapshotDir(snapshotsRoot: string): string {
  if (!existsSync(snapshotsRoot)) {
    throw new Error(`PATENT_SNAPSHOTS_ROOT_NOT_FOUND: ${snapshotsRoot}`);
  }
  const candidates = readdirSync(snapshotsRoot, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        /^[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?$/u.test(d.name) &&
        existsSync(join(snapshotsRoot, d.name, 'SHA256SUMS')),
    )
    .map((d) => d.name)
    .sort();
  if (candidates.length === 0) {
    throw new Error(
      `PATENT_NO_VALID_SNAPSHOT_FOUND: no dated directory with SHA256SUMS under ${snapshotsRoot}`,
    );
  }
  return join(snapshotsRoot, candidates[candidates.length - 1]!);
}

export function parseRebuildArgs(argv: ReadonlyArray<string>): RebuildCliArgs {
  let snapshotDir: string | null = null;
  let snapshotsRoot = '/data/global/patents/snapshots';
  let benchmarkSnapshotDir: string | null = null;
  let useLatest = false;
  let executedBy = 'parquet-rebuild-cli';
  let batchSize = 1_000;
  let allowPooledPort = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--snapshot-dir') snapshotDir = resolve(argv[++i]!);
    else if (arg === '--snapshots-root') snapshotsRoot = resolve(argv[++i]!);
    else if (arg === '--benchmark-dir') benchmarkSnapshotDir = resolve(argv[++i]!);
    else if (arg === '--latest') useLatest = true;
    else if (arg === '--executed-by') executedBy = argv[++i]!.trim();
    else if (arg === '--batch-size') batchSize = Number(argv[++i]);
    else if (arg === '--allow-pooled-port') allowPooledPort = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: pnpm --dir /global/backend exec tsx apps/api/scripts/patents/rebuild-patent-subset.mts [options]
  --latest                         Pick newest dated snapshot directory under --snapshots-root
  --snapshot-dir <dir>             Explicit snapshot directory containing publication/citation_edge Parquet & SHA256SUMS
  --snapshots-root <dir>           Root snapshots directory (default: /data/global/patents/snapshots)
  --benchmark-dir <dir>            Permanent 2017-2021 benchmark_anchor snapshot directory override
  --batch-size <n>                 Rows per DB batch (default: 1000)
  --executed-by <id>               Operator/script identifier (default: parquet-rebuild-cli)`);
      process.exit(0);
    } else {
      throw new Error(`PATENT_REBUILD_UNKNOWN_ARG: ${arg}`);
    }
  }

  const resolvedMainDir =
    snapshotDir ?? (useLatest ? findLatestSnapshotDir(snapshotsRoot) : null);
  if (!resolvedMainDir) {
    throw new Error(
      'PATENT_REBUILD_TARGET_REQUIRED: specify --latest or --snapshot-dir /data/global/patents/snapshots/<tag>',
    );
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
    allowPooledPort,
  };
}

export async function executeParquetRebuild(
  args: RebuildCliArgs,
  deps?: { db?: PrismaClient },
): Promise<LoadSnapshotsSummary> {
  const databaseUrl = assertPatentImportDatabaseUrl(
    process.env.PATENT_IMPORT_DATABASE_URL || process.env.DATABASE_URL,
    { allowPooledPort: args.allowPooledPort },
  );
  const ownDb = !deps?.db;
  const db = deps?.db ?? new PrismaClient({ datasourceUrl: databaseUrl });

  try {
    return await loadSnapshotsIntoDatabase({
      db,
      mainSnapshotDir: args.snapshotDir,
      benchmarkSnapshotDir: args.benchmarkSnapshotDir,
      snapshotTag: args.snapshotTag,
      jobKind: 'PARQUET_REBUILD',
      clearsUnloggedData: true,
      executedBy: args.executedBy,
      dryRunBytes: 0n,
      maximumBytesBilled: 0n,
      bytesBilled: 0n,
      batchSize: args.batchSize,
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
