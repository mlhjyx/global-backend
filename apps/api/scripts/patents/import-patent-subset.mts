#!/usr/bin/env node
/**
 * P0 专利本地子集受控抽取与导入运维 CLI（仅限主控以 root 在宿主机执行，绝不进引擎运行时容器）。
 *
 * 完整控费与安全闭环：
 *  1. 凭据读取：仅通过宿主机环境变量 `GOOGLE_APPLICATION_CREDENTIALS`（或 `--credentials-file`）指向
 *     主控保管的服务账号文件；
 *  2. 前置 dryRun：每条抽取作业执行前强制跑 `dryRun: true`，写入 `patent.sync_run(DRY_RUN_RECORDED)`；
 *  3. 月度预算闸门：按 `America/Los_Angeles` 自然月汇总 `patent.sync_run` 已用字节 + 本次计划字节：
 *     - 超过 `0.80 TiB` 硬阈值或单作业超绝对安全上限：写入 `HALTED_BUDGET_GUARD`，立即拒绝执行（零计费）；
 *     - 超过 `0.50 TiB` 软阈值：打印结构化软告警，允许继续；
 *  4. 单作业硬顶：`maximumBytesBilled = MIN(单作业绝对上限, CEIL(dryRunBytes * 1.2))`；
 *  5. >10 GB 大结果集零 GCS 处理：默认直接走匿名结果表分页流（`tabledata.list` 免费、0 扫描字节）；
 *     若结果集压缩后超 BigQuery 10 GB 匿名返回上限，支持传入 `--destination-dataset <dataset>` 写入 2 小时
 *     自动过期的临时目标表并在流式落盘后立即删除（无上限、无需 GCS；10 GiB 活跃存储免费额度内 USD 0.00，
 *     即使 15 GiB 存满 2 小时仅约 USD 0.0008）；未指定时遇 `responseTooLarge` 立即停手报错，绝不私自建 GCS 桶；
 *  6. 落盘与入库：流式写入 `/data/global/patents/snapshots/<tag>/*.parquet`（ZSTD 压缩）与 `SHA256SUMS`，
 *     再以 `SET LOCAL ROLE patent_import_writer` 分批装入 `patent.*` 并同事务发布 `patent.data_generation` 哨兵。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BigQuery, type Table } from '@google-cloud/bigquery';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  assertPatentImportDatabaseUrl,
  exportStratifiedAssigneeSample,
  loadSnapshotsIntoDatabase,
  runAsPatentImportWriter,
  sanitizeExecutedBy,
} from './lib/patent-db-loader.mts';
import {
  ParquetFileWriter,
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
  readonly executedBy: string;
  readonly exportSamplePath: string | null;
  readonly allowPooledPort: boolean;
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

function shiftYyyymmddByDays(yyyymmdd: number, deltaDays: number): number {
  const y = Math.floor(yyyymmdd / 10000);
  const m = Math.floor((yyyymmdd % 10000) / 100) - 1;
  const d = yyyymmdd % 100;
  const dt = new Date(Date.UTC(y, m, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return todayYyyymmddUtc(dt);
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
  let executedBy = 'coordinator-root-cli';
  let exportSamplePath: string | null = null;
  let allowPooledPort = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--mode') mode = argv[++i] === 'incremental' ? 'incremental' : 'initial';
    else if (arg === '--dry-run-only') dryRunOnly = true;
    else if (arg === '--extract-only') extractOnly = true;
    else if (arg === '--snapshots-root') snapshotsRoot = resolve(argv[++i]!);
    else if (arg === '--snapshot-tag') snapshotTag = argv[++i]!.trim();
    else if (arg === '--from-date') fromDate = Number(argv[++i]);
    else if (arg === '--to-date') toDate = Number(argv[++i]);
    else if (arg === '--with-benchmark-anchor') includeBenchmarkAnchor = true;
    else if (arg === '--skip-benchmark-anchor') includeBenchmarkAnchor = false;
    else if (arg === '--credentials-file') credentialsFile = resolve(argv[++i]!);
    else if (arg === '--project-id') projectId = argv[++i]!.trim();
    else if (arg === '--destination-dataset') destinationDataset = argv[++i]!.trim();
    else if (arg === '--executed-by') executedBy = argv[++i]!.trim();
    else if (arg === '--export-assignee-sample') exportSamplePath = resolve(argv[++i]!);
    else if (arg === '--allow-pooled-port') allowPooledPort = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: pnpm --dir /global/backend exec tsx apps/api/scripts/patents/import-patent-subset.mts [options]
  --mode initial|incremental          Extraction mode (default: initial)
  --dry-run-only                      Run BigQuery dry-run & record patent.sync_run without executing billable jobs
  --extract-only                      Extract Parquet snapshots & SHA256SUMS without loading PostgreSQL
  --snapshots-root <dir>              Snapshot root directory (default: /data/global/patents/snapshots)
  --snapshot-tag <YYYY-MM-DD>         Snapshot folder tag (default: today UTC)
  --from-date <YYYYMMDD>              Override start publication_date (default: 20220101 for initial, watermark-14d for incremental)
  --to-date <YYYYMMDD>                Override end publication_date (default: today UTC)
  --with-benchmark-anchor             Include 2017-2021 benchmark_anchor job (default: true on initial if snapshot absent)
  --skip-benchmark-anchor             Skip 2017-2021 benchmark_anchor job
  --credentials-file <path>           Service account JSON path (default: $GOOGLE_APPLICATION_CREDENTIALS)
  --project-id <id>                   Google Cloud project ID override
  --destination-dataset <dataset>     Optional BigQuery dataset for 2h-TTL temp destination table if result >10 GB (no GCS)
  --executed-by <id>                  Machine/operator identifier matching ^[a-z0-9_.:-]{1,64}$
  --export-assignee-sample <path>     Export 200 stratified real assignees JSONL after DB load`);
      process.exit(0);
    } else {
      throw new Error(`PATENT_IMPORT_UNKNOWN_ARG: ${arg}`);
    }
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
    executedBy: sanitizeExecutedBy(executedBy),
    exportSamplePath,
    allowPooledPort,
  };
}

export interface BigQueryAdapterLike {
  dryRunQuery(sql: string, params: Record<string, number>): Promise<{ totalBytesProcessed: bigint }>;
  streamQueryRows(opts: {
    target: PatentExtractionTarget;
    sql: string;
    params: Record<string, number>;
    maximumBytesBilled: bigint;
    destinationDataset?: string | null;
    onRow: (row: Record<string, unknown>) => void;
  }): Promise<{ jobId: string; totalBytesBilled: bigint; rowCount: number }>;
}

function createGoogleBigQueryAdapter(
  credentialsFile: string,
  projectId?: string | null,
): BigQueryAdapterLike {
  if (!existsSync(credentialsFile)) {
    throw new Error(`PATENT_BQ_CREDENTIALS_FILE_NOT_FOUND: ${credentialsFile}`);
  }
  const bq = new BigQuery({
    keyFilename: credentialsFile,
    ...(projectId ? { projectId } : {}),
  });

  return {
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
      onRow,
    }) {
      let tempTable: Table | null = null;
      try {
        const jobOptions: Record<string, unknown> = {
          query: sql,
          params,
          useLegacySql: false,
          maximumBytesBilled: maximumBytesBilled.toString(),
        };

        if (destinationDataset) {
          const dataset = bq.dataset(destinationDataset);
          const tableId = `tmp_patent_${target}_${Date.now()}`;
          tempTable = dataset.table(tableId);
          jobOptions.destination = tempTable;
          jobOptions.writeDisposition = 'WRITE_TRUNCATE';
        }

        const [job] = await bq.createQueryJob(jobOptions);
        const jobId = job.id ?? `bq-${target}-${Date.now()}`;

        // 若使用临时目标表，先等待查询完成并设 2 小时过期兜底，再用免费 tabledata.list 流式拉取
        let rowCount = 0;
        if (tempTable) {
          await job.getQueryResults({ maxResults: 1 });
          await tempTable
            .setMetadata({
              expirationTime: String(Date.now() + 2 * 3600 * 1000),
            })
            .catch(() => {});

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
                      `PATENT_BQ_RESPONSE_TOO_LARGE: ${target} result exceeded BigQuery 10 GB anonymous response cap. Re-run with --destination-dataset <dataset> (2h auto-expiring temp table, 0 GCS needed, ~$0.00 cost);original=${err.message}`,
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
      } finally {
        if (tempTable) {
          await tempTable.delete({ ignoreNotFound: true }).catch(() => {});
        }
      }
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

export async function executeControlledPatentImport(
  args: ImportCliArgs,
  deps?: { bqAdapter?: BigQueryAdapterLike; db?: PrismaClient },
): Promise<{
  readonly haltedByBudget: boolean;
  readonly softWarningTriggered: boolean;
  readonly dryRunBytesByTarget: Record<string, string>;
  readonly billedBytesByTarget: Record<string, string>;
  readonly loadSummary: Awaited<ReturnType<typeof loadSnapshotsIntoDatabase>> | null;
}> {
  const databaseUrl = assertPatentImportDatabaseUrl(
    process.env.PATENT_IMPORT_DATABASE_URL || process.env.DATABASE_URL,
    { allowPooledPort: args.allowPooledPort },
  );
  const ownDb = !deps?.db;
  const db = deps?.db ?? new PrismaClient({ datasourceUrl: databaseUrl });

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

  try {
    const billingMonth = currentBillingMonth();

    // 确定水位线窗口
    let fromDate = args.fromDate;
    if (!fromDate) {
      if (args.mode === 'incremental') {
        const prev = await db.$queryRaw<Array<{ max_to: number | null }>>(Prisma.sql`
          SELECT max(watermark_to_date) AS max_to
          FROM patent.sync_run
          WHERE status = 'SUCCEEDED' AND data_ready = true
        `);
        const prevTo = prev[0]?.max_to;
        fromDate = prevTo ? shiftYyyymmddByDays(prevTo, -14) : 20220101;
      } else {
        fromDate = 20220101;
      }
    }

    // 查询本月已记账字节
    const usedRow = await db.$queryRaw<Array<{ used_bytes: bigint | null }>>(Prisma.sql`
      SELECT COALESCE(SUM(bytes_billed), 0)::bigint AS used_bytes
      FROM patent.sync_run
      WHERE billing_month = ${billingMonth}
        AND bytes_billed IS NOT NULL
    `);
    const monthUsedBefore = usedRow[0]?.used_bytes ?? 0n;

    const plannedJobs: Array<{
      target: PatentExtractionTarget;
      sql: string;
      params: Record<string, number>;
    }> = [
      {
        target: 'publication',
        sql: BQ_SQL_PUBLICATION,
        params: { fromDate, toDate: args.toDate },
      },
      {
        target: 'citation_edge',
        sql: BQ_SQL_CITATION_EDGE,
        params: { fromDate, toDate: args.toDate },
      },
    ];
    if (args.includeBenchmarkAnchor) {
      plannedJobs.push({
        target: 'benchmark_anchor',
        sql: BQ_SQL_BENCHMARK_ANCHOR,
        params: { fromDate: 20170101, toDate: 20211231 },
      });
    }

    const dryRunMap = new Map<PatentExtractionTarget, bigint>();
    let totalPlannedDryRun = 0n;

    for (const job of plannedJobs) {
      const { totalBytesProcessed } = await bq.dryRunQuery(job.sql, job.params);
      dryRunMap.set(job.target, totalBytesProcessed);
      totalPlannedDryRun += totalBytesProcessed;

      let jobCap: bigint | null = null;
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

    if (projectedMonthBytes > MONTHLY_HARD_STOP_BYTES) {
      const overFreeTierBytes =
        projectedMonthBytes > TIB_BYTES ? projectedMonthBytes - TIB_BYTES : 0n;
      const estimatedUsd =
        (Number(overFreeTierBytes) / Number(TIB_BYTES)) * 6.25;
      const reason = `PATENT_MONTHLY_HARD_BUDGET_EXCEEDED: billingMonth=${billingMonth} usedBefore=${monthUsedBefore} plannedDryRun=${totalPlannedDryRun} projected=${projectedMonthBytes} > hardStop=${MONTHLY_HARD_STOP_BYTES} (0.80 TiB); estOverFreeUsd=$${estimatedUsd.toFixed(4)}`;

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
          monthUsedBefore: monthUsedBefore.toString(),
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
        dryRunBytesByTarget: Object.fromEntries(
          [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        billedBytesByTarget: {},
        loadSummary: null,
      };
    }

    // 正式抽取并流式落盘压缩 Parquet 快照与 SHA256SUMS
    const mainDir = join(args.snapshotsRoot, args.snapshotTag);
    const benchPermanentDir = join(args.snapshotsRoot, 'benchmark-anchor-2017-2021');
    mkdirSync(mainDir, { recursive: true });

    const billedMap = new Map<PatentExtractionTarget, bigint>();
    const bqJobIds: string[] = [];
    const mainManifestFiles: string[] = [];

    for (const job of plannedJobs) {
      const dryBytes = dryRunMap.get(job.target)!;
      const maxCap = computeJobMaxBytesBilled(job.target, dryBytes);

      if (job.target === 'publication') {
        const fileName = 'publication-00000.parquet';
        const writer = new ParquetFileWriter(
          join(mainDir, fileName),
          PUBLICATION_PARQUET_SCHEMA,
          5_000,
        );
        const res = await bq.streamQueryRows({
          target: 'publication',
          sql: job.sql,
          params: job.params,
          maximumBytesBilled: maxCap,
          destinationDataset: args.destinationDataset,
          onRow: (r) => writer.appendRow(mapBqPublicationRowToParquet(r)),
        });
        writer.close();
        mainManifestFiles.push(fileName);
        billedMap.set('publication', res.totalBytesBilled);
        bqJobIds.push(res.jobId);
      } else if (job.target === 'citation_edge') {
        const fileName = 'citation_edge-00000.parquet';
        const writer = new ParquetFileWriter(
          join(mainDir, fileName),
          CITATION_EDGE_PARQUET_SCHEMA,
          20_000,
        );
        const res = await bq.streamQueryRows({
          target: 'citation_edge',
          sql: job.sql,
          params: job.params,
          maximumBytesBilled: maxCap,
          destinationDataset: args.destinationDataset,
          onRow: (r) =>
            writer.appendRow({
              citing_publication_number: String(r.citing_publication_number ?? ''),
              cited_publication_number: String(r.cited_publication_number ?? ''),
              citing_publication_date:
                r.citing_publication_date != null
                  ? Number(r.citing_publication_date)
                  : null,
              citing_filing_date:
                r.citing_filing_date != null ? Number(r.citing_filing_date) : null,
              cited_filing_date:
                r.cited_filing_date != null ? Number(r.cited_filing_date) : null,
              citation_origin: String(r.citation_origin ?? 'unknown'),
              raw_category: String(r.raw_category ?? ''),
              raw_type: String(r.raw_type ?? ''),
            }),
        });
        writer.close();
        mainManifestFiles.push(fileName);
        billedMap.set('citation_edge', res.totalBytesBilled);
        bqJobIds.push(res.jobId);
      } else if (job.target === 'benchmark_anchor') {
        mkdirSync(benchPermanentDir, { recursive: true });
        const fileName = 'benchmark_anchor-00000.parquet';
        const writer = new ParquetFileWriter(
          join(benchPermanentDir, fileName),
          BENCHMARK_ANCHOR_PARQUET_SCHEMA,
          10_000,
        );
        const res = await bq.streamQueryRows({
          target: 'benchmark_anchor',
          sql: job.sql,
          params: job.params,
          maximumBytesBilled: maxCap,
          destinationDataset: args.destinationDataset,
          onRow: (r) =>
            writer.appendRow({
              publication_number: String(r.publication_number ?? ''),
              family_id: r.family_id != null ? String(r.family_id) : null,
              publication_date:
                r.publication_date != null ? Number(r.publication_date) : null,
              primary_cpc: r.primary_cpc != null ? String(r.primary_cpc) : null,
              assignees_harmonized_json: JSON.stringify(
                Array.isArray(r.assignees_harmonized) ? r.assignees_harmonized : [],
              ),
            }),
        });
        writer.close();
        writeSnapshotManifest(benchPermanentDir, [fileName]);
        billedMap.set('benchmark_anchor', res.totalBytesBilled);
        bqJobIds.push(res.jobId);
      }
    }

    writeSnapshotManifest(mainDir, mainManifestFiles);

    let totalBilled = 0n;
    let totalMaxCap = 0n;
    for (const [target, b] of billedMap.entries()) {
      totalBilled += b;
      totalMaxCap += computeJobMaxBytesBilled(target, dryRunMap.get(target)!);
    }

    if (args.extractOnly) {
      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.sync_run (
            job_kind, target_scope, billing_month, status, clears_unlogged_data,
            snapshot_tag, watermark_from_date, watermark_to_date,
            dry_run_bytes, maximum_bytes_billed, bytes_billed, project_month_bytes_before,
            bq_job_id, executed_by, finished_at, notes
          )
          VALUES (
            'MONTHLY_INCREMENTAL',
            'all', ${billingMonth}, 'SUCCEEDED', false,
            ${args.snapshotTag}, ${fromDate}, ${args.toDate},
            ${totalPlannedDryRun}, ${totalMaxCap}, ${totalBilled}, ${monthUsedBefore},
            ${bqJobIds.join(',')}, ${args.executedBy}, clock_timestamp(),
            ${`extract-only (${args.mode}) snapshot materialized; DB load deferred`}
          )
        `);
      });
      return {
        haltedByBudget: false,
        softWarningTriggered,
        dryRunBytesByTarget: Object.fromEntries(
          [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        billedBytesByTarget: Object.fromEntries(
          [...billedMap.entries()].map(([k, v]) => [k, v.toString()]),
        ),
        loadSummary: null,
      };
    }

    const loadSummary = await loadSnapshotsIntoDatabase({
      db,
      mainSnapshotDir: mainDir,
      benchmarkSnapshotDir: existsSync(join(benchPermanentDir, 'SHA256SUMS'))
        ? benchPermanentDir
        : mainDir,
      snapshotTag: args.snapshotTag,
      jobKind: args.mode === 'initial' ? 'INITIAL_FULL' : 'MONTHLY_INCREMENTAL',
      clearsUnloggedData: args.mode === 'initial',
      executedBy: args.executedBy,
      dryRunBytes: totalPlannedDryRun,
      maximumBytesBilled: totalMaxCap,
      bytesBilled: totalBilled,
      projectMonthBytesBefore: monthUsedBefore,
      bqJobId: bqJobIds.join(','),
      watermarkFromDate: fromDate,
      watermarkToDate: args.toDate,
    });

    if (args.exportSamplePath) {
      await exportStratifiedAssigneeSample(db, args.exportSamplePath);
    }

    return {
      haltedByBudget: false,
      softWarningTriggered,
      dryRunBytesByTarget: Object.fromEntries(
        [...dryRunMap.entries()].map(([k, v]) => [k, v.toString()]),
      ),
      billedBytesByTarget: Object.fromEntries(
        [...billedMap.entries()].map(([k, v]) => [k, v.toString()]),
      ),
      loadSummary,
    };
  } finally {
    if (ownDb) {
      await db.$disconnect();
    }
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
