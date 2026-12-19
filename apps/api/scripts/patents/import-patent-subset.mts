#!/usr/bin/env node
/**
 * P0 专利本地子集受控抽取与导入运维 CLI（仅限主控在宿主机独立 checkout 内执行，绝不进引擎运行时容器）。
 *
 * 完整控费与安全闭环：
 *  1. 凭据隔离：服务账号仅从宿主机 `GOOGLE_APPLICATION_CREDENTIALS` 或 `--credentials-file` 读取；
 *     管理库连接串优先从 `--database-url-file`（强制校验 0600/0400 权限）读取，严禁把口令写在命令行参数上；
 *  2. 孤儿行清理：启动时自动将心跳超时（>30m）的残留 RUNNING/REBUILDING 行收口为 FAILED；
 *  3. 前置 dryRun 与双层硬顶：每条未命中本地检查点的作业执行前必跑 `dryRun: true` 并写 `DRY_RUN_RECORDED`，
 *     `maximumBytesBilled = MIN(单作业绝对上限, CEIL(dryRunBytes * 1.2))`；
 *  4. 零漏记预占账本与断点续读（修复阻塞 1）：
 *     - 月度已用量按 `America/Los_Angeles` 自然月对全部非 dry-run 行汇总 `COALESCE(bytes_billed, maximum_bytes_billed)`
 *       （注意：仅覆盖本地 `patent.sync_run` 账本，同 GCP 账单账户下的外部查询需在控制台另行核对）；
 *     - 每个计费作业在 `createQueryJob` 之前先写 `sync_run(status='RUNNING', maximum_bytes_billed=<cap>)` 预占额度，
 *       拿到 `jobId`（及临时表 ID）立即回写；成功后回填 `bytes_billed` 并写目标级 SHA-256 检查点；失败保留预占额度；
 *     - 重跑时已写妥检查点与 Parquet 校验通过的目标自动跳过；BigQuery 作业已创建但流式拉取中断的目标通过记录的
 *       `jobId` 走免费 `getQueryResultsStream` 重读，绝不重新发起计费查询；
 *     - 抽取阶段完成即独立提交全部计费账目，不依赖后续入库成败；
 *  5. >10 GB 结果集零 GCS 安全处理（修复必修 7）：
 *     - 若指定 `--destination-dataset`，执行前强制校验该 dataset 的 `defaultTableExpirationMs <= 7200000`（2h），
 *       执行前预先创建带 2h 过期时间的临时目标表，表 ID 打日志并写入 `sync_run.notes`；
 *     - `setMetadata` 或 `finally` 删表失败时显式报错并打印 `bq rm -f -t` 手工清理命令，绝不静默吞错；
 *  6. 增量护栏（修复必修 1/2）：本 PR 中 `--mode incremental` 直接以 `PATENT_INCREMENTAL_DISABLED` 拒绝执行。
 */

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BigQuery, type Table } from '@google-cloud/bigquery';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  DEFAULT_LOAD_BATCH_SIZE,
  DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
  closeStaleRunningSyncRuns,
  exportStratifiedAssigneeSample,
  resolvePatentImportDatabaseUrl,
  runAsPatentImportWriter,
  sanitizeExecutedBy,
  withPatentImportLock,
  type LoadSnapshotsSummary,
  type PatentImportRun,
} from './lib/patent-db-loader.mts';
import {
  ParquetFileWriter,
  sha256File,
  writeSnapshotManifest,
  type ParquetRow,
} from './lib/patent-parquet.mts';
import {
  BENCHMARK_ANCHOR_PARQUET_SCHEMA,
  BQ_SQL_BENCHMARK_ANCHOR,
  BQ_SQL_CITATION_EDGE,
  BQ_SQL_PUBLICATION,
  CITATION_EDGE_PARQUET_SCHEMA,
  MONTHLY_HARD_STOP_BYTES,
  MONTHLY_SOFT_WARN_BYTES,
  PUBLICATION_PARQUET_SCHEMA,
  TIB_BYTES,
  computeJobMaxBytesBilled,
  currentBillingMonth,
  type PatentExtractionTarget,
} from './lib/patent-sql-queries.mts';

const MAX_DEST_DATASET_EXPIRATION_MS = 7_200_000; // 2 hours

export interface ImportCliArgs {
  readonly mode: 'initial' | 'incremental';
  readonly dryRunOnly: boolean;
  readonly extractOnly: boolean;
  readonly snapshotsRoot: string;
  readonly snapshotTag: string;
  readonly fromDate: number | null;
  readonly toDate: number;
  readonly includeBenchmarkAnchor: boolean;
  readonly credentialsFile: string | null;
  readonly projectId: string | null;
  readonly destinationDataset: string | null;
  readonly databaseUrlFile: string | null;
  readonly executedBy: string;
  readonly exportSamplePath: string | null;
  readonly allowPooledPort: boolean;
  readonly batchSize?: number;
  readonly dictCacheSize?: number;
  readonly presortDir?: string | null;
}

function todayYyyymmddUtc(now: Date = new Date()): number {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return Number(`${y}${m}${d}`);
}

function defaultSnapshotTag(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function assertValidYyyymmdd(raw: string | number, flagName: string): number {
  const str = String(raw).trim();
  if (!/^[0-9]{8}$/u.test(str)) {
    throw new Error(
      `PATENT_IMPORT_INVALID_DATE: ${flagName} must be an 8-digit YYYYMMDD calendar date, got "${raw}"`,
    );
  }
  const num = Number(str);
  const y = Math.floor(num / 10000);
  const m = Math.floor((num % 10000) / 100);
  const d = num % 100;
  if (y < 1800 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
    throw new Error(
      `PATENT_IMPORT_INVALID_DATE: ${flagName}="${str}" is out of valid calendar range`,
    );
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    throw new Error(
      `PATENT_IMPORT_INVALID_DATE: ${flagName}="${str}" is not a real calendar date`,
    );
  }
  return num;
}

export function parseImportArgs(argv: ReadonlyArray<string>): ImportCliArgs {
  let mode: 'initial' | 'incremental' = 'initial';
  let dryRunOnly = false;
  let extractOnly = false;
  let snapshotsRoot = '/data/global/patents/snapshots';
  let snapshotTag = defaultSnapshotTag();
  let fromDate: number | null = null;
  let toDate = todayYyyymmddUtc();
  let includeBenchmarkAnchor: boolean | null = null;
  let credentialsFile: string | null =
    process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() || null;
  let projectId: string | null = process.env.GOOGLE_CLOUD_PROJECT?.trim() || null;
  let destinationDataset: string | null = null;
  let databaseUrlFile: string | null =
    process.env.PATENT_IMPORT_DATABASE_URL_FILE?.trim() || null;
  let executedBy = 'coordinator-root-cli';
  let exportSamplePath: string | null = null;
  let allowPooledPort = false;
  let batchSize = DEFAULT_LOAD_BATCH_SIZE;
  let dictCacheSize = DEFAULT_MAX_BOUNDED_DICT_ID_CACHE;
  let presortDir: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--mode') {
      const val = (argv[++i] ?? '').trim();
      if (val !== 'initial' && val !== 'incremental') {
        throw new Error(
          `PATENT_IMPORT_INVALID_MODE: --mode must be "initial" or "incremental", got "${val}"`,
        );
      }
      if (val === 'incremental') {
        throw new Error(
          'PATENT_INCREMENTAL_DISABLED: --mode incremental is disabled in PR-3a until full incremental snapshot replay lands prior to the first monthly sync',
        );
      }
      mode = val;
    } else if (arg === '--dry-run-only') dryRunOnly = true;
    else if (arg === '--extract-only') extractOnly = true;
    else if (arg === '--snapshots-root') snapshotsRoot = resolve(argv[++i]!);
    else if (arg === '--snapshot-tag') snapshotTag = argv[++i]!.trim();
    else if (arg === '--from-date') {
      fromDate = assertValidYyyymmdd(argv[++i] ?? '', '--from-date');
    } else if (arg === '--to-date') {
      toDate = assertValidYyyymmdd(argv[++i] ?? '', '--to-date');
    } else if (arg === '--with-benchmark-anchor') includeBenchmarkAnchor = true;
    else if (arg === '--skip-benchmark-anchor') includeBenchmarkAnchor = false;
    else if (arg === '--credentials-file') credentialsFile = resolve(argv[++i]!);
    else if (arg === '--project-id') projectId = argv[++i]!.trim();
    else if (arg === '--destination-dataset') destinationDataset = argv[++i]!.trim();
    else if (arg === '--database-url-file') databaseUrlFile = resolve(argv[++i]!);
    else if (arg === '--database-url' || arg.startsWith('--database-url=')) {
      throw new Error(
        'PATENT_DATABASE_URL_CLI_ARG_FORBIDDEN: pass --database-url-file <0600-path> instead of exposing credentials on CLI argv',
      );
    } else if (arg === '--executed-by') executedBy = argv[++i]!.trim();
    else if (arg === '--export-assignee-sample') exportSamplePath = resolve(argv[++i]!);
    else if (arg === '--batch-size') {
      const raw = argv[++i] ?? '';
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 50 || parsed > 10_000) {
        throw new Error(
          `PATENT_IMPORT_INVALID_BATCH_SIZE: --batch-size must be an integer between 50 and 10000, got "${raw}"`,
        );
      }
      batchSize = parsed;
    } else if (arg === '--dict-cache-size') {
      const raw = argv[++i] ?? '';
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000_000) {
        throw new Error(
          `PATENT_IMPORT_INVALID_DICT_CACHE_SIZE: --dict-cache-size must be an integer between 1 and 10000000, got "${raw}"`,
        );
      }
      dictCacheSize = parsed;
    } else if (arg === '--presort-dir') {
      const raw = (argv[++i] ?? '').trim();
      if (!raw) {
        throw new Error('PATENT_IMPORT_INVALID_PRESORT_DIR: --presort-dir requires a directory path');
      }
      presortDir = resolve(raw);
    } else if (arg === '--allow-pooled-port') allowPooledPort = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: <node22.23.4+> --import tsx apps/api/scripts/patents/import-patent-subset.mts [options]
  (Run inside an isolated checkout at the verified commit with frozen dependencies installed)
  --database-url-file <path>          Path to 0600-permission file containing direct PG 5432 admin URL
  --credentials-file <path>           Service account JSON path (default: $GOOGLE_APPLICATION_CREDENTIALS)
  --mode initial                      Extraction mode (default: initial; incremental is disabled in PR-3a)
  --dry-run-only                      Run BigQuery dry-run & record patent.sync_run without executing billable jobs
  --extract-only                      Extract Parquet snapshots & SHA256SUMS (booking billed bytes) without loading PostgreSQL
  --snapshots-root <dir>              Snapshot root directory (default: /data/global/patents/snapshots)
  --snapshot-tag <YYYY-MM-DD>         Snapshot folder tag (default: today UTC)
  --from-date <YYYYMMDD>              Start publication_date (default: 20220101 for initial)
  --to-date <YYYYMMDD>                End publication_date (default: today UTC)
  --with-benchmark-anchor             Include 2017-2021 benchmark_anchor job (default: true on initial if snapshot absent)
  --skip-benchmark-anchor             Skip 2017-2021 benchmark_anchor job
  --project-id <id>                   Google Cloud project ID override
  --destination-dataset <dataset>     Optional BigQuery dataset (must have defaultTableExpirationMs <= 7200000) for >10 GB results
  --batch-size <n>                    Rows per DB batch (default: ${DEFAULT_LOAD_BATCH_SIZE}, range: 50..10000)
  --dict-cache-size <n>               Max assignee_dict IDs kept in Node memory (default: ${DEFAULT_MAX_BOUNDED_DICT_ID_CACHE}, range: 1..10000000)
  --presort-dir <dir>                 Optional temp directory to external-sort publication/citation_edge Parquet by PK before DB load
  --executed-by <id>                  Machine/operator identifier matching ^[a-z0-9_.:-]{1,64}$
  --export-assignee-sample <path>     Export 200 stratified real assignees JSONL after DB load`);
      process.exit(0);
    } else {
      throw new Error(`PATENT_IMPORT_UNKNOWN_ARG: ${arg}`);
    }
  }

  if (fromDate !== null && fromDate > toDate) {
    throw new Error(
      `PATENT_IMPORT_INVALID_DATE_RANGE: --from-date (${fromDate}) must be <= --to-date (${toDate})`,
    );
  }

  const benchmarkDir = join(snapshotsRoot, 'benchmark-anchor-2017-2021');
  const resolvedIncludeBenchmark =
    includeBenchmarkAnchor !== null
      ? includeBenchmarkAnchor
      : mode === 'initial' && !existsSync(join(benchmarkDir, 'SHA256SUMS'));

  return {
    mode,
    dryRunOnly,
    extractOnly,
    snapshotsRoot,
    snapshotTag,
    fromDate,
    toDate,
    includeBenchmarkAnchor: resolvedIncludeBenchmark,
    credentialsFile,
    projectId,
    destinationDataset,
    databaseUrlFile,
    executedBy: sanitizeExecutedBy(executedBy),
    exportSamplePath,
    allowPooledPort,
    batchSize,
    dictCacheSize,
    presortDir,
  };
}

export interface TempTableCreatedInfo {
  readonly fullTableSpec: string;
  readonly datasetId: string;
  readonly tableId: string;
}

export interface BigQueryAdapterLike {
  validateDestinationDataset?(datasetId: string): Promise<void>;
  dryRunQuery(
    sql: string,
    params: Record<string, number>,
  ): Promise<{ totalBytesProcessed: bigint }>;
  streamQueryRows(opts: {
    target: PatentExtractionTarget;
    sql: string;
    params: Record<string, number>;
    maximumBytesBilled: bigint;
    destinationDataset?: string | null;
    onTempTableCreated?: (info: TempTableCreatedInfo) => Promise<void> | void;
    onJobCreated?: (jobId: string, tempTable?: TempTableCreatedInfo | null) => Promise<void> | void;
    onRow: (row: Record<string, unknown>) => void;
  }): Promise<{ jobId: string; totalBytesBilled: bigint; rowCount: number }>;
  resumeJobRead?(opts: {
    target: PatentExtractionTarget;
    jobId: string;
    destinationDataset?: string | null;
    tempTableId?: string | null;
    onRow: (row: Record<string, unknown>) => void;
  }): Promise<{ jobId: string; totalBytesBilled: bigint; rowCount: number }>;
}

function isBigQueryNotFoundError(err: unknown): boolean {
  const code = (err as { code?: number | string })?.code;
  const msg = String((err as { message?: string })?.message ?? err);
  return code === 404 || code === '404' || /Not found:\s+Table/iu.test(msg);
}

function createGoogleBigQueryAdapter(
  credentialsFile: string,
  projectId?: string | null,
): BigQueryAdapterLike {
  if (!existsSync(credentialsFile)) {
    throw new Error('PATENT_BQ_CREDENTIALS_FILE_NOT_FOUND: specified credentials file does not exist');
  }
  const bq = new BigQuery({
    keyFilename: credentialsFile,
    ...(projectId ? { projectId } : {}),
  });

  return {
    async validateDestinationDataset(datasetId: string) {
      const dataset = bq.dataset(datasetId);
      const [meta] = await dataset.getMetadata();
      const rawExp = meta?.defaultTableExpirationMs;
      const expMs = Number(rawExp ?? NaN);
      if (!Number.isFinite(expMs) || expMs <= 0 || expMs > MAX_DEST_DATASET_EXPIRATION_MS) {
        throw new Error(
          `PATENT_BQ_DEST_DATASET_EXPIRATION_INVALID: dataset "${datasetId}" must set defaultTableExpirationMs <= ${MAX_DEST_DATASET_EXPIRATION_MS} (2h), got ${String(rawExp ?? 'unset')}`,
        );
      }
    },

    async dryRunQuery(sql, params) {
      const [job] = await bq.createQueryJob({
        query: sql,
        params,
        useLegacySql: false,
        dryRun: true,
      });
      const rawBytes =
        job.metadata?.statistics?.totalBytesProcessed ??
        job.metadata?.statistics?.query?.totalBytesProcessed ??
        '0';
      return { totalBytesProcessed: BigInt(String(rawBytes)) };
    },

    async streamQueryRows({
      target,
      sql,
      params,
      maximumBytesBilled,
      destinationDataset,
      onTempTableCreated,
      onJobCreated,
      onRow,
    }) {
      let tempTable: Table | null = null;
      let tempInfo: TempTableCreatedInfo | null = null;
      let primaryError: unknown = null;

      try {
        const jobOptions: Record<string, unknown> = {
          query: sql,
          params,
          useLegacySql: false,
          maximumBytesBilled: maximumBytesBilled.toString(),
        };

        if (destinationDataset) {
          const dataset = bq.dataset(destinationDataset);
          const tableId = `tmp_patent_${target}_${Date.now()}_${process.pid}`;
          const expirationMs = Date.now() + MAX_DEST_DATASET_EXPIRATION_MS;
          const [createdTable] = await dataset.createTable(tableId, {
            expirationTime: String(expirationMs),
          });
          tempTable = createdTable;
          const resolvedProj =
            createdTable.projectId || projectId || bq.projectId || '<project>';
          const fullTableSpec = `${resolvedProj}:${destinationDataset}.${tableId}`;
          tempInfo = {
            fullTableSpec,
            datasetId: destinationDataset,
            tableId,
          };
          console.log(
            JSON.stringify({
              event: 'PATENT_BQ_TEMP_TABLE_CREATED',
              target,
              fullTableSpec,
              expirationIso: new Date(expirationMs).toISOString(),
            }),
          );
          if (onTempTableCreated) {
            await onTempTableCreated(tempInfo);
          }
          jobOptions.destination = createdTable;
          jobOptions.writeDisposition = 'WRITE_TRUNCATE';
        }

        const [job] = await bq.createQueryJob(jobOptions);
        const jobId = job.id ?? `bq-${target}-${Date.now()}`;
        if (onJobCreated) {
          await onJobCreated(jobId, tempInfo);
        }

        let rowCount = 0;
        if (tempTable && tempInfo) {
          await job.getQueryResults({ maxResults: 1 });
          try {
            await tempTable.setMetadata({
              expirationTime: String(Date.now() + MAX_DEST_DATASET_EXPIRATION_MS),
            });
          } catch (metaErr) {
            const cleanupCmd = `bq rm -f -t ${tempInfo.fullTableSpec}`;
            console.error(
              JSON.stringify({
                event: 'PATENT_BQ_TEMP_TABLE_EXPIRATION_SET_FAILED',
                target,
                fullTableSpec: tempInfo.fullTableSpec,
                manualCleanupCommand: cleanupCmd,
                error: metaErr instanceof Error ? metaErr.message : String(metaErr),
              }),
            );
            throw new Error(
              `PATENT_BQ_TEMP_TABLE_EXPIRATION_SET_FAILED: failed to refresh 2h expiration on ${tempInfo.fullTableSpec}; run manual cleanup: ${cleanupCmd}`,
            );
          }

          await new Promise<void>((resolveStream, rejectStream) => {
            tempTable!
              .createReadStream()
              .on('data', (row: Record<string, unknown>) => {
                rowCount += 1;
                onRow(row);
              })
              .on('error', rejectStream)
              .on('end', resolveStream);
          });
        } else {
          await new Promise<void>((resolveStream, rejectStream) => {
            job
              .getQueryResultsStream()
              .on('data', (row: Record<string, unknown>) => {
                rowCount += 1;
                onRow(row);
              })
              .on('error', (err: Error) => {
                if (/Response too large to return|responseTooLarge/iu.test(err.message)) {
                  rejectStream(
                    new Error(
                      `PATENT_BQ_RESPONSE_TOO_LARGE: ${target} result exceeded BigQuery 10 GB anonymous response cap. Re-run with --destination-dataset <dataset> (2h auto-expiring temp table, 0 GCS needed); original=${err.message}`,
                    ),
                  );
                  return;
                }
                rejectStream(err);
              })
              .on('end', resolveStream);
          });
        }

        const [meta] = await job.getMetadata();
        const billedRaw =
          meta?.statistics?.query?.totalBytesBilled ??
          meta?.statistics?.totalBytesProcessed ??
          '0';

        return {
          jobId,
          totalBytesBilled: BigInt(String(billedRaw)),
          rowCount,
        };
      } catch (err) {
        primaryError = err;
        throw err;
      } finally {
        if (tempTable && tempInfo) {
          try {
            await tempTable.delete();
          } catch (delErr) {
            if (!isBigQueryNotFoundError(delErr)) {
              const cleanupCmd = `bq rm -f -t ${tempInfo.fullTableSpec}`;
              console.error(
                JSON.stringify({
                  event: 'PATENT_BQ_TEMP_TABLE_DELETE_FAILED',
                  target,
                  fullTableSpec: tempInfo.fullTableSpec,
                  manualCleanupCommand: cleanupCmd,
                  error: delErr instanceof Error ? delErr.message : String(delErr),
                }),
              );
              if (!primaryError) {
                throw new Error(
                  `PATENT_BQ_TEMP_TABLE_DELETE_FAILED: failed to delete ${tempInfo.fullTableSpec}; run manual cleanup: ${cleanupCmd}`,
                );
              }
            }
          }
        }
      }
    },

    async resumeJobRead({ target, jobId, destinationDataset, tempTableId, onRow }) {
      const job = bq.job(jobId);
      const [meta] = await job.getMetadata();
      const errResult = meta?.status?.errorResult;
      if (errResult) {
        throw new Error(
          `PATENT_BQ_RESUME_JOB_FAILED: job=${jobId} failed on BigQuery: ${JSON.stringify(errResult)}`,
        );
      }

      let rowCount = 0;
      if (destinationDataset && tempTableId) {
        const table = bq.dataset(destinationDataset).table(tempTableId);
        await job.getQueryResults({ maxResults: 1 });
        const fullSpec = `${table.projectId || projectId || bq.projectId || '<project>'}:${destinationDataset}.${tempTableId}`;
        try {
          await new Promise<void>((resolveStream, rejectStream) => {
            table
              .createReadStream()
              .on('data', (row: Record<string, unknown>) => {
                rowCount += 1;
                onRow(row);
              })
              .on('error', rejectStream)
              .on('end', resolveStream);
          });
        } finally {
          try {
            await table.delete();
          } catch (delErr) {
            if (!isBigQueryNotFoundError(delErr)) {
              const cleanupCmd = `bq rm -f -t ${fullSpec}`;
              console.error(
                JSON.stringify({
                  event: 'PATENT_BQ_TEMP_TABLE_DELETE_FAILED',
                  target,
                  fullTableSpec: fullSpec,
                  manualCleanupCommand: cleanupCmd,
                  error: delErr instanceof Error ? delErr.message : String(delErr),
                }),
              );
              throw new Error(
                `PATENT_BQ_TEMP_TABLE_DELETE_FAILED: failed to delete ${fullSpec}; run manual cleanup: ${cleanupCmd}`,
              );
            }
          }
        }
      } else {
        await new Promise<void>((resolveStream, rejectStream) => {
          job
            .getQueryResultsStream()
            .on('data', (row: Record<string, unknown>) => {
              rowCount += 1;
              onRow(row);
            })
            .on('error', rejectStream)
            .on('end', resolveStream);
        });
      }

      const [finalMeta] = await job.getMetadata();
      const billedRaw =
        finalMeta?.statistics?.query?.totalBytesBilled ??
        finalMeta?.statistics?.totalBytesProcessed ??
        '0';

      return {
        jobId,
        totalBytesBilled: BigInt(String(billedRaw)),
        rowCount,
      };
    },
  };
}

function mapBqPublicationRowToParquet(raw: Record<string, unknown>): ParquetRow {
  const titlePrimary = (raw.title_en_or_first ?? null) as {
    text?: string;
    lang?: string;
  } | null;
  const titleOrig = (raw.title_original_non_en ?? null) as {
    text?: string;
    lang?: string;
  } | null;
  const abstractPrimary = (raw.abstract_primary ?? null) as {
    snippet?: string;
    lang?: string;
  } | null;

  return {
    publication_number: String(raw.publication_number ?? ''),
    application_number:
      raw.application_number != null ? String(raw.application_number) : null,
    pub_country: String(raw.pub_country ?? ''),
    kind_code: raw.kind_code != null ? String(raw.kind_code) : null,
    application_kind:
      raw.application_kind != null ? String(raw.application_kind) : null,
    family_id: raw.family_id != null ? String(raw.family_id) : null,
    publication_date:
      raw.publication_date != null ? Number(raw.publication_date) : null,
    filing_date: raw.filing_date != null ? Number(raw.filing_date) : null,
    priority_date: raw.priority_date != null ? Number(raw.priority_date) : null,
    grant_date: raw.grant_date != null ? Number(raw.grant_date) : null,
    title_text: titlePrimary?.text ?? null,
    title_lang: titlePrimary?.lang ?? null,
    title_original_text: titleOrig?.text ?? null,
    title_original_lang: titleOrig?.lang ?? null,
    abstract_snippet: abstractPrimary?.snippet
      ? String(abstractPrimary.snippet).slice(0, 500)
      : null,
    abstract_lang: abstractPrimary?.lang ?? null,
    assignees_raw_json: JSON.stringify(
      Array.isArray(raw.assignees_raw) ? raw.assignees_raw : [],
    ),
    assignees_harmonized_json: JSON.stringify(
      Array.isArray(raw.assignees_harmonized) ? raw.assignees_harmonized : [],
    ),
    inventors_json: JSON.stringify(
      Array.isArray(raw.inventors) ? raw.inventors : [],
    ),
    is_self_assigned: Boolean(raw.is_self_assigned),
    cpc_list_json: JSON.stringify(Array.isArray(raw.cpc_list) ? raw.cpc_list : []),
    ipc_list_json: JSON.stringify(Array.isArray(raw.ipc_list) ? raw.ipc_list : []),
  };
}

function mapBqTargetRowToParquet(
  target: PatentExtractionTarget,
  r: Record<string, unknown>,
): ParquetRow {
  if (target === 'publication') {
    return mapBqPublicationRowToParquet(r);
  }
  if (target === 'citation_edge') {
    return {
      citing_publication_number: String(r.citing_publication_number ?? ''),
      cited_publication_number: String(r.cited_publication_number ?? ''),
      citing_publication_date:
        r.citing_publication_date != null ? Number(r.citing_publication_date) : null,
      citing_filing_date:
        r.citing_filing_date != null ? Number(r.citing_filing_date) : null,
      cited_filing_date:
        r.cited_filing_date != null ? Number(r.cited_filing_date) : null,
      citation_origin: String(r.citation_origin ?? 'unknown'),
      raw_category: String(r.raw_category ?? ''),
      raw_type: String(r.raw_type ?? ''),
    };
  }
  return {
    publication_number: String(r.publication_number ?? ''),
    family_id: r.family_id != null ? String(r.family_id) : null,
    publication_date:
      r.publication_date != null ? Number(r.publication_date) : null,
    primary_cpc: r.primary_cpc != null ? String(r.primary_cpc) : null,
    assignees_harmonized_json: JSON.stringify(
      Array.isArray(r.assignees_harmonized) ? r.assignees_harmonized : [],
    ),
  };
}

function parquetSchemaForTarget(target: PatentExtractionTarget) {
  if (target === 'publication') return PUBLICATION_PARQUET_SCHEMA;
  if (target === 'citation_edge') return CITATION_EDGE_PARQUET_SCHEMA;
  return BENCHMARK_ANCHOR_PARQUET_SCHEMA;
}

function rowGroupSizeForTarget(target: PatentExtractionTarget): number {
  if (target === 'publication') return 5_000;
  if (target === 'citation_edge') return 20_000;
  return 10_000;
}

interface TargetCheckpointFile {
  readonly version: 1;
  readonly target: PatentExtractionTarget;
  readonly fileName: string;
  readonly sha256: string;
  readonly rowCount: number;
  readonly bytesBilled: string;
  readonly jobId: string;
  readonly syncRunId: string;
  readonly fromDate: number;
  readonly toDate: number;
}

interface TargetInflightFile {
  readonly version: 1;
  readonly target: PatentExtractionTarget;
  readonly syncRunId: string;
  readonly jobId: string;
  readonly maxCap: string;
  readonly fromDate: number;
  readonly toDate: number;
  readonly destinationDataset: string | null;
  readonly tempTableId: string | null;
  readonly fullTableSpec: string | null;
}

function readTargetCheckpoint(
  targetDir: string,
  target: PatentExtractionTarget,
  params: Record<string, number>,
): TargetCheckpointFile | null {
  const cpPath = join(targetDir, `.checkpoint-${target}.json`);
  if (!existsSync(cpPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cpPath, 'utf8')) as TargetCheckpointFile;
    if (parsed.version !== 1 || parsed.target !== target) return null;
    if (target !== 'benchmark_anchor') {
      if (parsed.fromDate !== params.fromDate || parsed.toDate !== params.toDate) {
        return null;
      }
    }
    const parquetPath = join(targetDir, parsed.fileName);
    if (!existsSync(parquetPath)) return null;
    if (sha256File(parquetPath) !== parsed.sha256) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeTargetCheckpoint(targetDir: string, cp: TargetCheckpointFile): void {
  const cpPath = join(targetDir, `.checkpoint-${cp.target}.json`);
  const tmpPath = `${cpPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(cp, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, cpPath);
}

function readTargetInflight(
  targetDir: string,
  target: PatentExtractionTarget,
  params: Record<string, number>,
): TargetInflightFile | null {
  const p = join(targetDir, `.inflight-${target}.json`);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as TargetInflightFile;
    if (parsed.version !== 1 || parsed.target !== target || !parsed.jobId) return null;
    if (target !== 'benchmark_anchor') {
      if (parsed.fromDate !== params.fromDate || parsed.toDate !== params.toDate) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeTargetInflight(targetDir: string, info: TargetInflightFile): void {
  const p = join(targetDir, `.inflight-${info.target}.json`);
  const tmpPath = `${p}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, p);
}

function removeTargetInflight(targetDir: string, target: PatentExtractionTarget): void {
  const p = join(targetDir, `.inflight-${target}.json`);
  try {
    if (existsSync(p)) unlinkSync(p);
  } catch {
    // ignore
  }
}

async function finalizeTargetParquet(
  importRun: PatentImportRun,
  writer: ParquetFileWriter,
  target: PatentExtractionTarget,
  targetDir: string,
): Promise<{ fileSha: string; benchmarkManifest: string | null }> {
  writer.close();
  const fileSha = sha256File(writer.filePath);
  const fileName = basename(writer.filePath);
  const benchmarkManifest = target === 'benchmark_anchor'
    ? writeSnapshotManifest(dirname(writer.filePath), [fileName], {
        kind: 'benchmark_anchor',
        watermarkFromDate: 20170101,
        watermarkToDate: 20211231,
      })
    : null;
  await importRun.runFenced(() => renameSync(writer.filePath, join(targetDir, fileName)));
  return { fileSha, benchmarkManifest };
}

export async function executeControlledPatentImport(
  args: ImportCliArgs,
  deps?: { bqAdapter?: BigQueryAdapterLike; db?: PrismaClient },
): Promise<{
  readonly haltedByBudget: boolean;
  readonly softWarningTriggered: boolean;
  readonly skippedCheckpointedTargets: PatentExtractionTarget[];
  readonly resumedJobTargets: PatentExtractionTarget[];
  readonly dryRunBytesByTarget: Record<string, string>;
  readonly billedBytesByTarget: Record<string, string>;
  readonly loadSummary: LoadSnapshotsSummary | null;
}> {
  if (args.mode === 'incremental') {
    throw new Error(
      'PATENT_INCREMENTAL_DISABLED: --mode incremental is disabled in PR-3a until full incremental snapshot replay lands prior to the first monthly sync',
    );
  }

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
  const stagingDirs = new Map<string, string>();

  try {
    return await withPatentImportLock(db, resolvedDbUrl, runImport);
  } finally {
    for (const stagingDir of stagingDirs.values()) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(JSON.stringify({
          event: 'PATENT_IMPORT_STAGING_CLEANUP_FAILED',
          stagingDir,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
    if (ownDb) {
      await db.$disconnect();
    }
  }

  async function getStagingDir(importRun: PatentImportRun, targetDir: string): Promise<string> {
    const existing = stagingDirs.get(targetDir);
    if (existing) return existing;
    await importRun.runFenced(() => mkdirSync(targetDir, { recursive: true }));
    // 文件放在对应快照目录内以保证重命名前后在同一文件系统。校验器只检查
    // 快照顶层的 Parquet，失锁或异常退出留下的私有子目录不会阻挡接管。
    const stagingDir = mkdtempSync(join(targetDir, '.patent-import-'));
    stagingDirs.set(targetDir, stagingDir);
    return stagingDir;
  }

  async function runImport(importRun: PatentImportRun) {
    const bq =
      deps?.bqAdapter ??
      (() => {
        if (!args.credentialsFile) {
          throw new Error(
            'PATENT_BQ_CREDENTIALS_REQUIRED: set GOOGLE_APPLICATION_CREDENTIALS or pass --credentials-file <path>',
          );
        }
        return createGoogleBigQueryAdapter(args.credentialsFile, args.projectId);
      })();

    const billingMonth = currentBillingMonth();
    const fromDate = args.fromDate ?? 20220101;
    if (fromDate > args.toDate) {
      throw new Error(
        `PATENT_IMPORT_INVALID_DATE_RANGE: fromDate (${fromDate}) > toDate (${args.toDate})`,
      );
    }

    // 1. 先收口超时（>30m）的旧 RUNNING/REBUILDING 孤儿行
    await closeStaleRunningSyncRuns(db, args.executedBy);

    // 2. 若指定 --destination-dataset，执行前先校验其默认表过期时间 <= 7200000 ms（2h）
    if (args.destinationDataset && bq.validateDestinationDataset) {
      await importRun.runFenced();
      await bq.validateDestinationDataset(args.destinationDataset);
    }

    const mainDir = join(args.snapshotsRoot, args.snapshotTag);
    const benchPermanentDir = join(args.snapshotsRoot, 'benchmark-anchor-2017-2021');

    // 3. 汇总当月已入账或预占额度：非 dry-run 行一律按最坏情况取 COALESCE(bytes_billed, maximum_bytes_billed)
    const monthRow = await db.$queryRaw<Array<{ used_bytes: bigint }>>(Prisma.sql`
      SELECT COALESCE(SUM(COALESCE(bytes_billed, maximum_bytes_billed)), 0)::bigint AS used_bytes
      FROM patent.sync_run
      WHERE billing_month = ${billingMonth}
        AND job_kind <> 'DRY_RUN_PROBE'
        AND status NOT IN ('DRY_RUN_RECORDED', 'HALTED_BUDGET_GUARD')
    `);
    const monthUsedBefore = BigInt(monthRow[0]?.used_bytes ?? 0n);

    // 4. 组装计划任务并识别：已完成检查点的目标（直接跳过）、已有 BigQuery jobId 可免费续读的目标、需新发查询的目标
    const allCandidateJobs: Array<{
      target: PatentExtractionTarget;
      sql: string;
      params: Record<string, number>;
      targetDir: string;
      fileName: string;
    }> = [
      {
        target: 'publication',
        sql: BQ_SQL_PUBLICATION,
        params: { fromDate, toDate: args.toDate },
        targetDir: mainDir,
        fileName: 'publication-00000.parquet',
      },
      {
        target: 'citation_edge',
        sql: BQ_SQL_CITATION_EDGE,
        params: { fromDate, toDate: args.toDate },
        targetDir: mainDir,
        fileName: 'citation_edge-00000.parquet',
      },
    ];
    if (args.includeBenchmarkAnchor) {
      allCandidateJobs.push({
        target: 'benchmark_anchor',
        sql: BQ_SQL_BENCHMARK_ANCHOR,
        params: { fromDate: 20170101, toDate: 20211231 },
        targetDir: benchPermanentDir,
        fileName: 'benchmark_anchor-00000.parquet',
      });
    }

    const skippedCheckpointedTargets: PatentExtractionTarget[] = [];
    const resumableInflightByTarget = new Map<
      PatentExtractionTarget,
      TargetInflightFile
    >();
    const jobsNeedingNewQuery: typeof allCandidateJobs = [];
    const mainManifestFiles: string[] = [];
    const billedMap = new Map<PatentExtractionTarget, bigint>();
    const bqJobIds: string[] = [];

    for (const job of allCandidateJobs) {
      if (!args.dryRunOnly) {
        const cp = readTargetCheckpoint(job.targetDir, job.target, job.params);
        if (cp) {
          skippedCheckpointedTargets.push(job.target);
          billedMap.set(job.target, BigInt(cp.bytesBilled));
          bqJobIds.push(cp.jobId);
          if (job.target !== 'benchmark_anchor') {
            mainManifestFiles.push(cp.fileName);
          }
          continue;
        }

        const inflight = readTargetInflight(job.targetDir, job.target, job.params);
        if (inflight && bq.resumeJobRead) {
          resumableInflightByTarget.set(job.target, inflight);
          continue;
        }
      }
      jobsNeedingNewQuery.push(job);
    }

    // 5. 对所有需要新发起计费查询的目标逐个跑 dryRun 并记录审计行
    const dryRunMap = new Map<PatentExtractionTarget, bigint>();
    let totalPlannedDryRun = 0n;

    for (const job of jobsNeedingNewQuery) {
      await importRun.runFenced();
      const { totalBytesProcessed } = await bq.dryRunQuery(job.sql, job.params);
      dryRunMap.set(job.target, totalBytesProcessed);
      totalPlannedDryRun += totalBytesProcessed;

      let jobCap: bigint;
      try {
        jobCap = computeJobMaxBytesBilled(job.target, totalBytesProcessed);
      } catch (capErr) {
        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO patent.sync_run (
              job_kind, target_scope, billing_month, status, snapshot_tag,
              watermark_from_date, watermark_to_date, dry_run_bytes,
              project_month_bytes_before, executed_by, finished_at, error_detail
            )
            VALUES (
              'DRY_RUN_PROBE', ${job.target}, ${billingMonth}, 'HALTED_BUDGET_GUARD',
              ${args.snapshotTag}, ${job.params.fromDate}, ${job.params.toDate},
              ${totalBytesProcessed}, ${monthUsedBefore}, ${args.executedBy},
              clock_timestamp(), ${String((capErr as Error).message)}
            )
          `);
        });
        throw capErr;
      }

      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.sync_run (
            job_kind, target_scope, billing_month, status, snapshot_tag,
            watermark_from_date, watermark_to_date, dry_run_bytes, maximum_bytes_billed,
            project_month_bytes_before, executed_by, finished_at
          )
          VALUES (
            'DRY_RUN_PROBE', ${job.target}, ${billingMonth}, 'DRY_RUN_RECORDED',
            ${args.snapshotTag}, ${job.params.fromDate}, ${job.params.toDate},
            ${totalBytesProcessed}, ${jobCap}, ${monthUsedBefore},
            ${args.executedBy}, clock_timestamp()
          )
        `);
      });
    }

    const projectedMonthBytes = monthUsedBefore + totalPlannedDryRun;
    const softWarningTriggered = projectedMonthBytes > MONTHLY_SOFT_WARN_BYTES;

    if (jobsNeedingNewQuery.length > 0 && projectedMonthBytes > MONTHLY_HARD_STOP_BYTES) {
      const overFreeTierBytes =
        projectedMonthBytes > TIB_BYTES ? projectedMonthBytes - TIB_BYTES : 0n;
      const estimatedUsd =
        (Number(overFreeTierBytes) / Number(TIB_BYTES)) * 6.25;
      const reason = `PATENT_MONTHLY_HARD_BUDGET_EXCEEDED: billingMonth=${billingMonth} usedOrReservedBefore=${monthUsedBefore} plannedDryRun=${totalPlannedDryRun} projected=${projectedMonthBytes} > hardStop=${MONTHLY_HARD_STOP_BYTES} (0.80 TiB); estOverFreeUsd=$${estimatedUsd.toFixed(4)}`;

      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.sync_run (
            job_kind, target_scope, billing_month, status, snapshot_tag,
            watermark_from_date, watermark_to_date, dry_run_bytes,
            project_month_bytes_before, executed_by, finished_at, error_detail
          )
          VALUES (
            'DRY_RUN_PROBE',
            'all', ${billingMonth}, 'HALTED_BUDGET_GUARD', ${args.snapshotTag},
            ${fromDate}, ${args.toDate}, ${totalPlannedDryRun},
            ${monthUsedBefore}, ${args.executedBy}, clock_timestamp(), ${reason}
          )
        `);
      });
      console.error(reason);
      return {
        haltedByBudget: true,
        softWarningTriggered,
        skippedCheckpointedTargets,
        resumedJobTargets: [],
        dryRunBytesByTarget: Object.fromEntries(
          [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        billedBytesByTarget: {},
        loadSummary: null,
      };
    }

    if (softWarningTriggered) {
      console.warn(
        JSON.stringify({
          event: 'PATENT_MONTHLY_BUDGET_SOFT_WARNING',
          billingMonth,
          monthUsedOrReservedBefore: monthUsedBefore.toString(),
          plannedDryRun: totalPlannedDryRun.toString(),
          projectedMonthBytes: projectedMonthBytes.toString(),
          softWarnThreshold: MONTHLY_SOFT_WARN_BYTES.toString(),
        }),
      );
    }

    if (args.dryRunOnly) {
      return {
        haltedByBudget: false,
        softWarningTriggered,
        skippedCheckpointedTargets,
        resumedJobTargets: [],
        dryRunBytesByTarget: Object.fromEntries(
          [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        billedBytesByTarget: {},
        loadSummary: null,
      };
    }

    const resumedJobTargets: PatentExtractionTarget[] = [];

    // 6a. 先免费续读已有 jobId 但上次流式拉取中断的目标（不发起新查询，零新增扫描计费）
    for (const job of allCandidateJobs) {
      const inflight = resumableInflightByTarget.get(job.target);
      if (!inflight || !bq.resumeJobRead) continue;

      const stagingDir = await getStagingDir(importRun, job.targetDir);
      await importRun.runFenced();
      const writer = new ParquetFileWriter(
        join(stagingDir, job.fileName),
        parquetSchemaForTarget(job.target),
        rowGroupSizeForTarget(job.target),
      );
      try {
        const res = await bq.resumeJobRead({
          target: job.target,
          jobId: inflight.jobId,
          destinationDataset: inflight.destinationDataset,
          tempTableId: inflight.tempTableId,
          onRow: (r) => writer.appendRow(mapBqTargetRowToParquet(job.target, r)),
        });
        const { fileSha, benchmarkManifest } = await finalizeTargetParquet(
          importRun, writer, job.target, job.targetDir,
        );

        const maxCap = BigInt(inflight.maxCap);
        const cappedBilled =
          res.totalBytesBilled > maxCap ? maxCap : res.totalBytesBilled;

        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.sync_run
            SET
              status = 'SUCCEEDED',
              bq_job_id = ${res.jobId},
              bytes_billed = ${cappedBilled},
              imported_row_count = ${BigInt(res.rowCount)},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp(),
              error_detail = NULL,
              notes = COALESCE(notes || '; ', '') || 'resumed free read via saved jobId'
            WHERE id = ${inflight.syncRunId}::uuid
          `);
        });

        await importRun.runFenced(() => {
          if (benchmarkManifest) {
            renameSync(benchmarkManifest, join(benchPermanentDir, 'SHA256SUMS'));
          }
          writeTargetCheckpoint(job.targetDir, {
            version: 1,
            target: job.target,
            fileName: job.fileName,
            sha256: fileSha,
            rowCount: res.rowCount,
            bytesBilled: cappedBilled.toString(),
            jobId: res.jobId,
            syncRunId: inflight.syncRunId,
            fromDate: job.params.fromDate!,
            toDate: job.params.toDate!,
          });
          removeTargetInflight(job.targetDir, job.target);
        });
        if (job.target !== 'benchmark_anchor') {
          mainManifestFiles.push(job.fileName);
        }

        resumedJobTargets.push(job.target);
        billedMap.set(job.target, cappedBilled);
        bqJobIds.push(res.jobId);
      } catch (resumeErr) {
        writer.abort();
        throw resumeErr;
      }
    }

    // 6b. 逐目标先预占 sync_run 额度 -> createQueryJob 立即写回 jobId/临时表 -> 落盘原子重命名 -> 立即提交实际 bytes_billed
    let runningMonthUsed = monthUsedBefore;
    for (const job of jobsNeedingNewQuery) {
      const stagingDir = await getStagingDir(importRun, job.targetDir);
      const dryBytes = dryRunMap.get(job.target)!;
      const maxCap = computeJobMaxBytesBilled(job.target, dryBytes);

      const targetJobKind =
        job.target === 'benchmark_anchor'
          ? 'BENCHMARK_ANCHOR_INIT'
          : args.mode === 'initial'
            ? 'INITIAL_FULL'
            : 'MONTHLY_INCREMENTAL';
      const targetClearsUnlogged = targetJobKind === 'INITIAL_FULL';

      // 在调用 BigQuery createQueryJob 之前先持久化预占额度行！
      const prebooked = await runAsPatentImportWriter(db, async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          INSERT INTO patent.sync_run (
            job_kind, target_scope, billing_month, status, clears_unlogged_data,
            snapshot_tag, watermark_from_date, watermark_to_date,
            dry_run_bytes, maximum_bytes_billed, project_month_bytes_before,
            executed_by, notes, started_at, heartbeat_at
          )
          VALUES (
            ${targetJobKind},
            ${job.target},
            ${billingMonth},
            'RUNNING',
            ${targetClearsUnlogged},
            ${args.snapshotTag},
            ${job.params.fromDate},
            ${job.params.toDate},
            ${dryBytes},
            ${maxCap},
            ${runningMonthUsed},
            ${args.executedBy},
            'quota pre-booked before BigQuery createQueryJob',
            clock_timestamp(),
            clock_timestamp()
          )
          RETURNING id::text AS id
        `);
        return rows[0]!.id;
      });

      let knownJobId: string | null = null;
      let settled = false;
      let writer: ParquetFileWriter | undefined;
      try {
        await importRun.runFenced();
        const stagedWriter = new ParquetFileWriter(
          join(stagingDir, job.fileName),
          parquetSchemaForTarget(job.target),
          rowGroupSizeForTarget(job.target),
        );
        writer = stagedWriter;
        const res = await bq.streamQueryRows({
          target: job.target,
          sql: job.sql,
          params: job.params,
          maximumBytesBilled: maxCap,
          destinationDataset: args.destinationDataset,
          onTempTableCreated: async (tempInfo) => {
            await runAsPatentImportWriter(db, async (tx) => {
              await tx.$executeRaw(Prisma.sql`
                UPDATE patent.sync_run
                SET
                  heartbeat_at = clock_timestamp(),
                  notes = ${`quota pre-booked; temp_table=${tempInfo.fullTableSpec}`}
                WHERE id = ${prebooked}::uuid
              `);
            });
          },
          onJobCreated: async (jobId, tempInfo) => {
            knownJobId = jobId;
            await runAsPatentImportWriter(db, async (tx) => {
              writeTargetInflight(job.targetDir, {
                version: 1,
                target: job.target,
                syncRunId: prebooked,
                jobId,
                maxCap: maxCap.toString(),
                fromDate: job.params.fromDate!,
                toDate: job.params.toDate!,
                destinationDataset: tempInfo?.datasetId ?? null,
                tempTableId: tempInfo?.tableId ?? null,
                fullTableSpec: tempInfo?.fullTableSpec ?? null,
              });
              await tx.$executeRaw(Prisma.sql`
                UPDATE patent.sync_run
                SET
                  bq_job_id = ${jobId},
                  heartbeat_at = clock_timestamp()
                WHERE id = ${prebooked}::uuid
              `);
            });
          },
          onRow: (r) => stagedWriter.appendRow(mapBqTargetRowToParquet(job.target, r)),
        });

        const { fileSha, benchmarkManifest } = await finalizeTargetParquet(
          importRun, stagedWriter, job.target, job.targetDir,
        );
        const cappedBilled =
          res.totalBytesBilled > maxCap ? maxCap : res.totalBytesBilled;

        // 抽取单目标一完成即独立提交 bytes_billed，绝不依赖后续目标或 PG 入库成败
        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.sync_run
            SET
              status = 'SUCCEEDED',
              bq_job_id = COALESCE(${res.jobId}, bq_job_id),
              bytes_billed = ${cappedBilled},
              imported_row_count = ${BigInt(res.rowCount)},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
            WHERE id = ${prebooked}::uuid
          `);
        });
        settled = true;

        await importRun.runFenced(() => {
          if (benchmarkManifest) {
            renameSync(benchmarkManifest, join(benchPermanentDir, 'SHA256SUMS'));
          }
          writeTargetCheckpoint(job.targetDir, {
            version: 1,
            target: job.target,
            fileName: job.fileName,
            sha256: fileSha,
            rowCount: res.rowCount,
            bytesBilled: cappedBilled.toString(),
            jobId: res.jobId,
            syncRunId: prebooked,
            fromDate: job.params.fromDate!,
            toDate: job.params.toDate!,
          });
          removeTargetInflight(job.targetDir, job.target);
        });

        runningMonthUsed += cappedBilled;
        billedMap.set(job.target, cappedBilled);
        bqJobIds.push(res.jobId);

        if (job.target !== 'benchmark_anchor') {
          mainManifestFiles.push(job.fileName);
        }
      } catch (execErr) {
        writer?.abort();
        const errMsg = (
          execErr instanceof Error ? execErr.message : String(execErr)
        ).slice(0, 1_500);
        // 未结算时保留预占及已知 jobId。失锁只允许结束仍在运行的本次记录。
        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.sync_run
            SET
              status = 'FAILED',
              bq_job_id = COALESCE(bq_job_id, ${knownJobId}),
              error_detail = ${errMsg},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
            WHERE id = ${prebooked}::uuid AND (${settled} OR status = 'RUNNING')
          `);
        }, { ownRowOnly: !settled }).catch(() => {});
        throw execErr;
      }
    }

    // 7. 抽取阶段全部落盘后原子生成带 kind=full 与水位线的 SHA256SUMS
    const mainStagingDir = await getStagingDir(importRun, mainDir);
    for (const fileName of new Set(mainManifestFiles.map((file) => basename(file)))) {
      symlinkSync(resolve(mainDir, fileName), join(mainStagingDir, fileName));
    }
    const mainManifest = writeSnapshotManifest(mainStagingDir, mainManifestFiles, {
      kind: 'full',
      watermarkFromDate: fromDate,
      watermarkToDate: args.toDate,
    });
    await importRun.runFenced(() => renameSync(mainManifest, join(mainDir, 'SHA256SUMS')));

    if (args.extractOnly) {
      return {
        haltedByBudget: false,
        softWarningTriggered,
        skippedCheckpointedTargets,
        resumedJobTargets,
        dryRunBytesByTarget: Object.fromEntries(
          [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        billedBytesByTarget: Object.fromEntries(
          [...billedMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        loadSummary: null,
      };
    }

    // 8. 本地 Parquet 快照分批入库（计费字节已在上方单目标 sync_run 行全部独立入账，此处设 0 防重复累计）
    const loadSummary = await importRun.loadSnapshots({
      mainSnapshotDir: mainDir,
      benchmarkSnapshotDir: existsSync(join(benchPermanentDir, 'SHA256SUMS'))
        ? benchPermanentDir
        : mainDir,
      snapshotTag: args.snapshotTag,
      jobKind: args.mode === 'initial' ? 'INITIAL_FULL' : 'MONTHLY_INCREMENTAL',
      clearsUnloggedData: args.mode === 'initial',
      requireKindFull: args.mode === 'initial',
      executedBy: args.executedBy,
      dryRunBytes: 0n,
      maximumBytesBilled: 0n,
      bytesBilled: 0n,
      projectMonthBytesBefore: runningMonthUsed,
      bqJobId: bqJobIds.join(','),
      notes: `loaded from verified local Parquet snapshot; BigQuery bytes booked on per-target sync_run rows`,
      watermarkFromDate: fromDate,
      watermarkToDate: args.toDate,
      batchSize: args.batchSize ?? DEFAULT_LOAD_BATCH_SIZE,
      maxDictIdCacheSize: args.dictCacheSize ?? DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
      presortTempDir: args.presortDir ?? null,
    });

    if (args.exportSamplePath) {
      await exportStratifiedAssigneeSample(db, args.exportSamplePath);
    }

    return {
      haltedByBudget: false,
      softWarningTriggered,
      skippedCheckpointedTargets,
      resumedJobTargets,
      dryRunBytesByTarget: Object.fromEntries(
        [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
      ),
      billedBytesByTarget: Object.fromEntries(
        [...billedMap.entries()].map(([k, v]) => [k, v.toString()]),
      ),
      loadSummary,
    };
  }
}

const isMainModule =
  process.argv[1] && resolve(process.argv[1]).endsWith('import-patent-subset.mts');

if (isMainModule) {
  const cliArgs = parseImportArgs(process.argv.slice(2));
  executeControlledPatentImport(cliArgs)
    .then((result) => {
      console.log(JSON.stringify({ event: 'patent_subset_import_finished', ...result }));
      if (result.haltedByBudget) {
        process.exit(2);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
