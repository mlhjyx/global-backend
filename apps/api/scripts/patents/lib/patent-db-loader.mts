/**
 * P0 专利快照离线分批入库器（供受控导入器与一键 Parquet 重建脚本共用，零 BigQuery 依赖）。
 *
 * 严格遵守《P0 专利本地子集与名称归一技术规格》§3.4、§4.2、§4.3、§6.3 及 #1308 审查结论：
 *  1. 强制校验管理连接（拒绝 app_user 与在线服务登录名；默认拒绝 6432 连接池端口；支持从 0600 权限文件读取 URL）；
 *  2. 启动时自动将心跳超时（>30m）的残留 RUNNING/REBUILDING 孤儿行收口为 FAILED；
 *  3. 仅装载经 SHA256SUMS 校验通过的文件列表（严禁全目录前缀盲扫）；
 *  4. 装载期间仅维护有界字典 ID 缓存（常驻内存恒定），装载完成后通过 SQL 全表 GROUP BY 重算
 *     `assignee_dict` 全部统计指标、跨同族发明人无序词集合自然人标记与三步控股壳穿透，每步刷新 `heartbeat_at`；
 *  5. 仅当 6 张 UNLOGGED 业务数据表全部非空就绪后，才在同一事务内写入 `patent.data_generation` 哨兵与
 *     `sync_run(status='SUCCEEDED', data_ready=true)`（附完整水位线）。
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  extractClassificationPrefixes,
  normalizeClassificationCode,
} from '../../../src/patents/cpc-prefix-utils';
import {
  SHELL_JURISDICTIONS_HOLDING,
  SHELL_JURISDICTIONS_STRICT,
  harmonizePersonPatentName,
  matchesAnyInventorWordSet,
  normalizePatentAssignee,
  resolveShellPenetrations,
  type InventorCountryCount,
  type PatentEntityKind,
  type RegistryEntityCandidate,
  type ShellPenetrationAssigneeInput,
} from '../../../src/patents/patent-name-normalizer';
import {
  readParquetRowGroups,
  readSnapshotManifestMeta,
  verifySnapshotManifest,
} from './patent-parquet.mts';
import { currentBillingMonth } from './patent-sql-queries.mts';

const FORBIDDEN_IMPORT_ROLES = new Set<string>([
  'app_user',
  'outbox_relay_worker',
  'memory_outbox_reader',
  'customer_worker_ops',
  'execution_budget_platform_writer_svc',
  'execution_budget_platform_writer',
  'runtime_api',
  'runtime_worker',
  'runtime_outbox_relay',
  'runtime_outbox_relay_worker',
  'runtime_memory_outbox_reader',
  'runtime_customer_worker_ops',
]);

const DEFAULT_MAX_BOUNDED_DICT_ID_CACHE = 200_000;
const DEFERRED_INDEX_MANIFEST_TAG = '[deferred-index-manifest-v1] ';
const STEP7_CANDIDATE_PAGE_SIZE = 500;

const MANAGED_PATENT_DATA_TABLES = new Set<string>([
  'assignee_dict',
  'benchmark_anchor',
  'citation_edge',
  'publication',
  'publication_assignee',
  'publication_inventor',
]);

/** Stage A 索引名：若存在于捕获清单中，则在 Step 6 后优先恢复以加速 Step 7 / Step 8 关联查询 */
const STAGE_A_PRIORITY_INDEX_NAMES = new Set<string>([
  'publication_family_id_idx',
  'publication_assignee_dict_filing_idx',
]);

interface CapturedSecondaryIndex {
  readonly tablename: string;
  readonly indexname: string;
  readonly indexdef: string;
  readonly requiresPctNumberColumn?: boolean;
}

interface DeferredIndexManifest {
  readonly version: 1;
  readonly capturedFrom: 'live_catalog' | 'recovered_manifest' | 'fallback_baseline';
  readonly restored: boolean;
  readonly indexes: ReadonlyArray<CapturedSecondaryIndex>;
  readonly unrestoredIndexes?: ReadonlyArray<string>;
}

/**
 * 兜底基线（仅当旧版无清单进程被强杀导致库内二级索引已被删空且 sync_run 无可恢复清单时启用；
 * 正常运行时一律以 pg_get_indexdef 实时抓取的现有二级索引定义为准，绝不覆盖后续迁移变更）。
 */
const FALLBACK_BASELINE_INDEXES: ReadonlyArray<CapturedSecondaryIndex> = [
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_ascii_fold_country_idx',
    indexdef:
      'CREATE INDEX assignee_dict_ascii_fold_country_idx ON patent.assignee_dict USING btree (name_norm_ascii_fold, resolved_country) WHERE (name_norm_ascii_fold IS NOT NULL)',
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_blocking_key_idx',
    indexdef:
      'CREATE INDEX assignee_dict_blocking_key_idx ON patent.assignee_dict USING btree (blocking_key)',
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_effective_country_kind_idx',
    indexdef:
      "CREATE INDEX assignee_dict_effective_country_kind_idx ON patent.assignee_dict USING btree (COALESCE(inferred_operating_country, (NULLIF((resolved_country)::text, ''::text))::character varying), entity_kind)",
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_group_brand_country_idx',
    indexdef:
      'CREATE INDEX assignee_dict_group_brand_country_idx ON patent.assignee_dict USING btree (group_brand_stem, resolved_country)',
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_name_norm_trgm_idx',
    indexdef:
      'CREATE INDEX assignee_dict_name_norm_trgm_idx ON patent.assignee_dict USING gin (name_norm gin_trgm_ops)',
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_natural_person_idx',
    indexdef:
      'CREATE INDEX assignee_dict_natural_person_idx ON patent.assignee_dict USING btree (name_norm, resolved_country) WHERE (is_natural_person = true)',
  },
  {
    tablename: 'assignee_dict',
    indexname: 'assignee_dict_operating_link_idx',
    indexdef:
      'CREATE INDEX assignee_dict_operating_link_idx ON patent.assignee_dict USING btree (operating_assignee_dict_id) WHERE (operating_assignee_dict_id IS NOT NULL)',
  },
  {
    tablename: 'benchmark_anchor',
    indexname: 'benchmark_anchor_assignee_dict_ids_gin_idx',
    indexdef:
      'CREATE INDEX benchmark_anchor_assignee_dict_ids_gin_idx ON patent.benchmark_anchor USING gin (assignee_dict_ids)',
  },
  {
    tablename: 'benchmark_anchor',
    indexname: 'benchmark_anchor_assignee_norms_gin_idx',
    indexdef:
      'CREATE INDEX benchmark_anchor_assignee_norms_gin_idx ON patent.benchmark_anchor USING gin (assignee_norms)',
  },
  {
    tablename: 'benchmark_anchor',
    indexname: 'benchmark_anchor_cpc_prefixes_gin_idx',
    indexdef:
      'CREATE INDEX benchmark_anchor_cpc_prefixes_gin_idx ON patent.benchmark_anchor USING gin (cpc_prefixes)',
  },
  {
    tablename: 'benchmark_anchor',
    indexname: 'benchmark_anchor_family_id_idx',
    indexdef:
      'CREATE INDEX benchmark_anchor_family_id_idx ON patent.benchmark_anchor USING btree (family_id) WHERE (family_id IS NOT NULL)',
  },
  {
    tablename: 'benchmark_anchor',
    indexname: 'benchmark_anchor_natural_person_assignee_idx',
    indexdef:
      'CREATE INDEX benchmark_anchor_natural_person_assignee_idx ON patent.benchmark_anchor USING btree (publication_number) WHERE (has_natural_person_assignee = true)',
  },
  {
    tablename: 'citation_edge',
    indexname: 'citation_edge_forward_cover_idx',
    indexdef:
      'CREATE INDEX citation_edge_forward_cover_idx ON patent.citation_edge USING btree (cited_publication_number, citing_publication_date DESC NULLS LAST) INCLUDE (citing_publication_number, citation_origin)',
  },
  {
    tablename: 'publication_assignee',
    indexname: 'publication_assignee_dict_filing_idx',
    indexdef:
      'CREATE INDEX publication_assignee_dict_filing_idx ON patent.publication_assignee USING btree (assignee_dict_id, filing_date DESC NULLS LAST, publication_date DESC NULLS LAST) INCLUDE (publication_number)',
  },
  {
    tablename: 'publication_assignee',
    indexname: 'publication_assignee_natural_person_idx',
    indexdef:
      'CREATE INDEX publication_assignee_natural_person_idx ON patent.publication_assignee USING btree (assignee_dict_id, publication_number) WHERE (is_natural_person = true)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_cpc_codes_gin_idx',
    indexdef:
      'CREATE INDEX publication_cpc_codes_gin_idx ON patent.publication USING gin (cpc_codes)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_cpc_prefixes_gin_idx',
    indexdef:
      'CREATE INDEX publication_cpc_prefixes_gin_idx ON patent.publication USING gin (cpc_prefixes)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_family_id_idx',
    indexdef:
      'CREATE INDEX publication_family_id_idx ON patent.publication USING btree (family_id) WHERE (family_id IS NOT NULL)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_filing_date_idx',
    indexdef:
      'CREATE INDEX publication_filing_date_idx ON patent.publication USING btree (filing_date DESC NULLS LAST)',
  },
  {
    tablename: 'publication_inventor',
    indexname: 'publication_inventor_country_pub_idx',
    indexdef:
      'CREATE INDEX publication_inventor_country_pub_idx ON patent.publication_inventor USING btree (country_code, publication_number)',
  },
  {
    tablename: 'publication_inventor',
    indexname: 'publication_inventor_harm_name_country_idx',
    indexdef:
      'CREATE INDEX publication_inventor_harm_name_country_idx ON patent.publication_inventor USING btree (lower(name_harmonized), country_code) WHERE (name_harmonized IS NOT NULL)',
  },
  {
    tablename: 'publication_inventor',
    indexname: 'publication_inventor_name_trgm_idx',
    indexdef:
      "CREATE INDEX publication_inventor_name_trgm_idx ON patent.publication_inventor USING gin ((((COALESCE(name_harmonized, ''::text) || ' '::text) || COALESCE(name_raw, ''::text))) gin_trgm_ops)",
  },
  {
    tablename: 'publication_inventor',
    indexname: 'publication_inventor_raw_name_country_idx',
    indexdef:
      'CREATE INDEX publication_inventor_raw_name_country_idx ON patent.publication_inventor USING btree (lower(name_raw), country_code) WHERE (name_raw IS NOT NULL)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_ipc_codes_gin_idx',
    indexdef:
      'CREATE INDEX publication_ipc_codes_gin_idx ON patent.publication USING gin (ipc_codes)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_ipc_prefixes_gin_idx',
    indexdef:
      'CREATE INDEX publication_ipc_prefixes_gin_idx ON patent.publication USING gin (ipc_prefixes)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_natural_person_assignee_idx',
    indexdef:
      'CREATE INDEX publication_natural_person_assignee_idx ON patent.publication USING btree (publication_number) WHERE (has_natural_person_assignee = true)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_pct_number_idx',
    requiresPctNumberColumn: true,
    indexdef:
      'CREATE INDEX publication_pct_number_idx ON patent.publication USING btree (pct_number) WHERE (pct_number IS NOT NULL)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_pub_date_idx',
    indexdef:
      'CREATE INDEX publication_pub_date_idx ON patent.publication USING btree (publication_date DESC NULLS LAST)',
  },
  {
    tablename: 'publication',
    indexname: 'publication_title_abstract_fts_gin_idx',
    indexdef:
      "CREATE INDEX publication_title_abstract_fts_gin_idx ON patent.publication USING gin (to_tsvector('simple'::regconfig, ((((COALESCE(title_text, ''::text) || ' '::text) || COALESCE(title_original_text, ''::text)) || ' '::text) || (COALESCE(abstract_snippet, ''::character varying))::text)))",
  },
];

export interface ValidateAdminUrlOptions {
  readonly allowPooledPort?: boolean;
}

export interface ResolveAdminUrlOptions extends ValidateAdminUrlOptions {
  readonly databaseUrlFile?: string | null;
}

export function assertPatentImportDatabaseUrl(
  rawUrl: string | undefined,
  options: ValidateAdminUrlOptions = {},
): string {
  if (!rawUrl?.trim()) {
    throw new Error(
      'PATENT_IMPORT_DATABASE_URL_REQUIRED: pass --database-url-file <0600-path> (or set PATENT_IMPORT_DATABASE_URL) to direct PG 5432 admin URL',
    );
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('PATENT_IMPORT_DATABASE_URL_INVALID: malformed database URL');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('PATENT_IMPORT_DATABASE_URL_INVALID: must use postgresql:// or postgres://');
  }
  const username = decodeURIComponent(parsed.username);
  if (!username || FORBIDDEN_IMPORT_ROLES.has(username)) {
    throw new Error(
      `PATENT_IMPORT_ROLE_FORBIDDEN: connected user "${username || '(empty)'}" is an online runtime role`,
    );
  }
  if (!options.allowPooledPort && parsed.port === '6432') {
    throw new Error(
      'PATENT_IMPORT_POOLED_PORT_REFUSED: port 6432 looks like pgbouncer transaction pool; connect directly to PostgreSQL 5432 so SET LOCAL ROLE and session memory caps work reliably',
    );
  }
  return trimmed;
}

/**
 * 优先从 0600/0400 权限文件读取数据库连接串，杜绝命令行泄露口令；不回退读取通用 DATABASE_URL。
 */
export function resolvePatentImportDatabaseUrl(
  options: ResolveAdminUrlOptions = {},
): string {
  const filePathRaw =
    options.databaseUrlFile?.trim() ||
    process.env.PATENT_IMPORT_DATABASE_URL_FILE?.trim() ||
    null;

  if (filePathRaw) {
    const absPath = resolve(filePathRaw);
    if (!existsSync(absPath)) {
      throw new Error('PATENT_DATABASE_URL_FILE_NOT_FOUND: specified --database-url-file does not exist');
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new Error('PATENT_DATABASE_URL_FILE_INVALID: --database-url-file must be a regular file');
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(
        `PATENT_DATABASE_URL_FILE_PERMISSIONS_TOO_OPEN: --database-url-file must have 0600 or 0400 permissions (got mode 0${(st.mode & 0o777).toString(8)})`,
      );
    }
    const lines = readFileSync(absPath, 'utf8')
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    if (lines.length === 0) {
      throw new Error('PATENT_DATABASE_URL_FILE_EMPTY: --database-url-file contains no URL');
    }
    let extracted = lines[0]!;
    const kvMatch = extracted.match(/^(?:export\s+)?PATENT_IMPORT_DATABASE_URL\s*=\s*(.+)$/u);
    if (kvMatch) {
      extracted = kvMatch[1]!.trim();
    }
    if (
      (extracted.startsWith('"') && extracted.endsWith('"')) ||
      (extracted.startsWith("'") && extracted.endsWith("'"))
    ) {
      extracted = extracted.slice(1, -1).trim();
    }
    return assertPatentImportDatabaseUrl(extracted, options);
  }

  return assertPatentImportDatabaseUrl(process.env.PATENT_IMPORT_DATABASE_URL, options);
}

export function sanitizeExecutedBy(raw?: string | null): string {
  const cleaned = (raw ?? 'host-patent-maintenance')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  return cleaned || 'host-patent-maintenance';
}

type PrismaTx = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

export interface WriterTransactionOptions {
  readonly timeoutMs?: number;
  readonly singleWorker?: boolean;
}

async function applyImportWriterSessionSettings(
  tx: PrismaTx,
  options: WriterTransactionOptions = {},
): Promise<void> {
  const timeoutMs = Math.max(Math.floor(options.timeoutMs ?? 600_000), 10_000);
  await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '10s'`);
  await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${timeoutMs}ms`}, true)`);
  await tx.$executeRaw(Prisma.sql`SET LOCAL maintenance_work_mem = '256MB'`);
  // 生产 global-postgres 容器 mem_limit=2g（shared_buffers=512MB），work_mem 按算子节点分配；
  // 收紧至 32MB 并在大表聚合时关掉并行 worker，防止多节点叠加触发容器 OOM。
  await tx.$executeRaw(Prisma.sql`SET LOCAL work_mem = '32MB'`);
  if (options.singleWorker) {
    await tx.$executeRaw(Prisma.sql`SET LOCAL max_parallel_workers_per_gather = 0`);
  }
  await tx.$executeRaw(Prisma.sql`SET LOCAL ROLE patent_import_writer`);
}

export async function runAsPatentImportWriter<T>(
  db: PrismaClient,
  fn: (tx: PrismaTx) => Promise<T>,
  options: WriterTransactionOptions = {},
): Promise<T> {
  const timeoutMs = Math.max(Math.floor(options.timeoutMs ?? 600_000), 10_000);
  return db.$transaction(
    async (tx) => {
      await applyImportWriterSessionSettings(tx, options);
      return fn(tx);
    },
    { maxWait: 15_000, timeout: timeoutMs },
  );
}

/**
 * 必修 8（导入侧）：启动导入或重建前，把心跳已超时（> 30 分钟）的残留 RUNNING / REBUILDING 孤儿行标为 FAILED，
 * 防止恢复后在线读侧持续报 STALE。
 */
export async function closeStaleRunningSyncRuns(
  db: PrismaClient,
  closedBy: string,
): Promise<number> {
  const reason = `PATENT_SYNC_RUN_STALE_CLOSED: closed by ${sanitizeExecutedBy(closedBy)} after heartbeat exceeded 30m threshold`;
  return runAsPatentImportWriter(db, async (tx) => {
    const affected = await tx.$executeRaw(Prisma.sql`
      UPDATE patent.sync_run
      SET
        status = 'FAILED',
        heartbeat_at = clock_timestamp(),
        finished_at = COALESCE(finished_at, clock_timestamp()),
        error_detail = CASE
          WHEN error_detail IS NULL OR btrim(error_detail) = '' THEN ${reason}
          ELSE left(error_detail || '; ' || ${reason}, 1500)
        END
      WHERE status IN ('RUNNING', 'REBUILDING')
        AND heartbeat_at < clock_timestamp() - interval '30 minutes'
    `);
    return Number(affected);
  });
}

export interface LoadSnapshotsOptions {
  readonly db: PrismaClient;
  readonly mainSnapshotDir: string;
  readonly benchmarkSnapshotDir?: string | null;
  readonly snapshotTag: string;
  readonly jobKind: 'INITIAL_FULL' | 'MONTHLY_INCREMENTAL' | 'PARQUET_REBUILD';
  readonly clearsUnloggedData: boolean;
  readonly requireKindFull?: boolean;
  readonly executedBy: string;
  readonly existingSyncRunId?: string | null;
  readonly dryRunBytes?: bigint | null;
  readonly maximumBytesBilled?: bigint | null;
  readonly bytesBilled?: bigint | null;
  readonly projectMonthBytesBefore?: bigint | null;
  readonly bqJobId?: string | null;
  readonly notes?: string | null;
  readonly watermarkFromDate?: number | null;
  readonly watermarkToDate?: number | null;
  readonly batchSize?: number;
  readonly recentMinDate?: number;
  readonly maxDictIdCacheSize?: number;
}

export interface LoadSnapshotsSummary {
  readonly syncRunId: string;
  readonly snapshotTag: string;
  readonly publicationsLoaded: number;
  readonly publicationAssigneesLoaded: number;
  readonly publicationInventorsLoaded: number;
  readonly assigneeDictCount: number;
  readonly benchmarkAnchorsLoaded: number;
  readonly citationEdgesLoaded: number;
  readonly shellsPenetrated: number;
  readonly shellsUnresolved: number;
  readonly staleRunsClosed: number;
}

function safeJsonParseArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function setBoundedCache(
  map: Map<string, number>,
  key: string,
  val: number,
  maxSize: number = DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, val);
}

async function refreshSyncRunHeartbeat(db: PrismaClient, syncRunId: string): Promise<void> {
  await runAsPatentImportWriter(db, async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      UPDATE patent.sync_run
      SET heartbeat_at = clock_timestamp()
      WHERE id = ${syncRunId}::uuid
    `);
  });
}

function validateCapturedIndexSpec(spec: CapturedSecondaryIndex): string {
  if (!MANAGED_PATENT_DATA_TABLES.has(spec.tablename)) {
    throw new Error(`PATENT_INDEX_TABLE_FORBIDDEN: ${spec.tablename}`);
  }
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(spec.indexname)) {
    throw new Error(`PATENT_INDEX_NAME_INVALID: ${spec.indexname}`);
  }
  const trimmed = spec.indexdef.trim();
  if (
    /[;\r\n\0]/u.test(trimmed) ||
    trimmed.includes('--') ||
    trimmed.includes('/*') ||
    trimmed.includes('*/')
  ) {
    throw new Error(`PATENT_INDEX_DEF_UNSAFE_TOKENS: ${spec.indexname}`);
  }
  const expectedPrefix = `CREATE INDEX ${spec.indexname} ON patent.${spec.tablename} USING `;
  if (!trimmed.startsWith(expectedPrefix)) {
    throw new Error(
      `PATENT_INDEX_DEF_PREFIX_MISMATCH: index=${spec.indexname} def=${trimmed.slice(0, 120)}`,
    );
  }
  const remainder = trimmed.slice(expectedPrefix.length);
  if (!/^(?:btree|gin|gist|brin|hash)\s+\([\s\S]+$/u.test(remainder)) {
    throw new Error(`PATENT_INDEX_DEF_BODY_INVALID: ${spec.indexname}`);
  }
  return `CREATE INDEX IF NOT EXISTS ${spec.indexname} ON patent.${spec.tablename} USING ${remainder}`;
}

interface LiveSecondaryIndexRow extends CapturedSecondaryIndex {
  readonly indisvalid: boolean;
}

async function fetchLiveSecondaryIndexes(
  db: PrismaClient,
): Promise<LiveSecondaryIndexRow[]> {
  const managedList = [...MANAGED_PATENT_DATA_TABLES];
  const rows = await db.$queryRaw<
    Array<{
      tablename: string;
      indexname: string;
      indexdef: string;
      indisvalid: boolean;
    }>
  >(Prisma.sql`
    SELECT
      t.relname AS tablename,
      i.relname AS indexname,
      pg_get_indexdef(i.oid) AS indexdef,
      ix.indisvalid AS indisvalid
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'patent'
      AND t.relname = ANY(${managedList}::text[])
      AND NOT ix.indisprimary
      AND NOT ix.indisunique
      AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint con
        WHERE con.conindid = i.oid
      )
    ORDER BY i.relname ASC
  `);
  for (const row of rows) {
    validateCapturedIndexSpec(row);
  }
  return rows;
}

function parseDeferredIndexManifest(notes: string | null | undefined): DeferredIndexManifest | null {
  if (!notes) return null;
  for (const line of notes.split(/\r?\n/u)) {
    const idx = line.indexOf(DEFERRED_INDEX_MANIFEST_TAG);
    if (idx === -1) continue;
    const rawJson = line.slice(idx + DEFERRED_INDEX_MANIFEST_TAG.length).trim();
    try {
      const parsed = JSON.parse(rawJson) as Partial<DeferredIndexManifest>;
      if (parsed?.version === 1 && Array.isArray(parsed.indexes)) {
        const validated: CapturedSecondaryIndex[] = [];
        for (const item of parsed.indexes) {
          if (
            item &&
            typeof item.tablename === 'string' &&
            typeof item.indexname === 'string' &&
            typeof item.indexdef === 'string'
          ) {
            validateCapturedIndexSpec(item);
            validated.push({
              tablename: item.tablename,
              indexname: item.indexname,
              indexdef: item.indexdef,
            });
          }
        }
        return {
          version: 1,
          capturedFrom:
            parsed.capturedFrom === 'recovered_manifest' ||
            parsed.capturedFrom === 'fallback_baseline'
              ? parsed.capturedFrom
              : 'live_catalog',
          restored: parsed.restored === true,
          indexes: validated,
          unrestoredIndexes: Array.isArray(parsed.unrestoredIndexes)
            ? parsed.unrestoredIndexes.filter((x): x is string => typeof x === 'string')
            : undefined,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function stripDeferredIndexManifestFromNotes(notes: string | null | undefined): string {
  if (!notes) return '';
  return notes
    .split(/\r?\n/u)
    .filter((line) => !line.includes(DEFERRED_INDEX_MANIFEST_TAG))
    .join('\n')
    .trim();
}

function formatSyncRunNotesWithManifest(
  baseNotes: string | null | undefined,
  manifest: DeferredIndexManifest,
): string {
  const cleanBase = stripDeferredIndexManifestFromNotes(baseNotes);
  const manifestLine = `${DEFERRED_INDEX_MANIFEST_TAG}${JSON.stringify(manifest)}`;
  return cleanBase ? `${cleanBase}\n${manifestLine}` : manifestLine;
}

async function hasPublicationPctNumberColumn(db: PrismaClient): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ present: boolean }>>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM pg_attribute a
      WHERE a.attrelid = 'patent.publication'::regclass
        AND NOT a.attisdropped
        AND a.attname = 'pct_number'
    ) AS present
  `);
  return Boolean(rows[0]?.present);
}

async function resolveTargetSecondaryIndexes(
  db: PrismaClient,
  excludeSyncRunId: string | null,
  pctNumberPresent: boolean,
): Promise<{
  capturedFrom: 'live_catalog' | 'recovered_manifest' | 'fallback_baseline';
  targetIndexes: CapturedSecondaryIndex[];
  hasUnrecoveredPriorManifest: boolean;
}> {
  const liveValid = (await fetchLiveSecondaryIndexes(db)).filter((r) => r.indisvalid);
  const liveByName = new Map(liveValid.map((r) => [r.indexname, r]));

  const lastManifestRuns = await db.$queryRaw<
    Array<{ id: string; status: string; notes: string | null }>
  >(Prisma.sql`
    SELECT id::text AS id, status, notes
    FROM patent.sync_run
    WHERE notes LIKE ${`%${DEFERRED_INDEX_MANIFEST_TAG}%`}
      AND (${excludeSyncRunId}::uuid IS NULL OR id <> ${excludeSyncRunId}::uuid)
    ORDER BY started_at DESC
    LIMIT 1
  `);

  const priorManifest = parseDeferredIndexManifest(lastManifestRuns[0]?.notes);
  if (priorManifest && !priorManifest.restored) {
    const merged = new Map<string, CapturedSecondaryIndex>();
    for (const item of priorManifest.indexes) {
      merged.set(item.indexname, item);
    }
    for (const [name, live] of liveByName.entries()) {
      merged.set(name, {
        tablename: live.tablename,
        indexname: live.indexname,
        indexdef: live.indexdef,
      });
    }
    return {
      capturedFrom: 'recovered_manifest',
      targetIndexes: [...merged.values()].sort((a, b) =>
        a.indexname.localeCompare(b.indexname),
      ),
      hasUnrecoveredPriorManifest: true,
    };
  }

  if (liveByName.size === 0 && !priorManifest) {
    const priorFailedClearRuns = await db.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS cnt
      FROM patent.sync_run
      WHERE clears_unlogged_data = true
        AND status <> 'SUCCEEDED'
        AND (${excludeSyncRunId}::uuid IS NULL OR id <> ${excludeSyncRunId}::uuid)
    `);
    if ((priorFailedClearRuns[0]?.cnt ?? 0) > 0) {
      const fallback = FALLBACK_BASELINE_INDEXES.filter(
        (s) => !s.requiresPctNumberColumn || pctNumberPresent,
      ).map(({ tablename, indexname, indexdef }) => ({ tablename, indexname, indexdef }));
      console.warn(
        JSON.stringify({
          event: 'PATENT_IMPORT_INDEX_FALLBACK_BASELINE_USED',
          reason: 'zero live secondary indexes after interrupted legacy rebuild without manifest',
          count: fallback.length,
        }),
      );
      return {
        capturedFrom: 'fallback_baseline',
        targetIndexes: fallback.sort((a, b) => a.indexname.localeCompare(b.indexname)),
        hasUnrecoveredPriorManifest: true,
      };
    }
  }

  return {
    capturedFrom: 'live_catalog',
    targetIndexes: [...liveByName.values()]
      .map(({ tablename, indexname, indexdef }) => ({ tablename, indexname, indexdef }))
      .sort((a, b) => a.indexname.localeCompare(b.indexname)),
    hasUnrecoveredPriorManifest: false,
  };
}

async function dropCapturedBulkIndexes(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedSecondaryIndex>,
): Promise<void> {
  if (specs.length === 0) return;
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '10s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
      for (const spec of specs) {
        validateCapturedIndexSpec(spec);
        const dropDdl = `DROP INDEX IF EXISTS patent.${spec.indexname}`;
        await tx.$executeRaw(Prisma.sql`SELECT set_config('patent.ddl', ${dropDdl}, true)`);
        await tx.$executeRaw(Prisma.sql`DO $$ BEGIN EXECUTE current_setting('patent.ddl'); END $$`);
      }
    },
    { maxWait: 15_000, timeout: 90_000 },
  );
}

async function buildOneCapturedIndex(
  db: PrismaClient,
  spec: CapturedSecondaryIndex,
  lockTimeoutSec: number,
): Promise<void> {
  const createIfNotExistsDdl = validateCapturedIndexSpec(spec);
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT set_config('lock_timeout', ${`${lockTimeoutSec}s`}, true)`,
      );
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '3600s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL maintenance_work_mem = '256MB'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL max_parallel_maintenance_workers = 0`);
      await tx.$executeRaw(
        Prisma.sql`SELECT set_config('patent.ddl', ${createIfNotExistsDdl}, true)`,
      );
      await tx.$executeRaw(Prisma.sql`DO $$ BEGIN EXECUTE current_setting('patent.ddl'); END $$`);
    },
    { maxWait: 15_000, timeout: 3_600_000 },
  );
}

async function buildCapturedBulkIndexesStrict(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedSecondaryIndex>,
  activeSyncId: string,
): Promise<void> {
  for (const spec of specs) {
    await buildOneCapturedIndex(db, spec, 30);
    await refreshSyncRunHeartbeat(db, activeSyncId);
  }
}

async function restoreCapturedBulkIndexesBestEffort(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedSecondaryIndex>,
): Promise<Array<{ name: string; error: string }>> {
  const failures: Array<{ name: string; error: string }> = [];
  for (const spec of specs) {
    try {
      await buildOneCapturedIndex(db, spec, 5);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      failures.push({ name: spec.indexname, error: msg });
    }
  }
  return failures;
}

async function runOwnerTableAnalyze(
  db: PrismaClient,
  analyzeSql: Prisma.Sql,
): Promise<void> {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '30s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '1800s'`);
      await tx.$executeRaw(analyzeSql);
    },
    { maxWait: 15_000, timeout: 1_800_000 },
  );
}

export async function loadSnapshotsIntoDatabase(
  opts: LoadSnapshotsOptions,
): Promise<LoadSnapshotsSummary> {
  const { db, mainSnapshotDir } = opts;
  const batchSize = Math.min(Math.max(Math.floor(opts.batchSize ?? 1_000), 50), 5_000);
  const maxDictCacheSize = Math.max(
    Math.floor(opts.maxDictIdCacheSize ?? DEFAULT_MAX_BOUNDED_DICT_ID_CACHE),
    1,
  );
  const recentMinDate = opts.recentMinDate ?? 20240101;
  const executedBy = sanitizeExecutedBy(opts.executedBy);
  const billingMonth = currentBillingMonth();

  // 1. 严格校验 SHA256SUMS（拒绝任何未列入清单的 *.parquet，强制要求主快照含 publication + citation_edge）
  const verifiedMainFiles = verifySnapshotManifest(mainSnapshotDir, {
    requireMainTables: true,
    requireKindFull: opts.requireKindFull === true,
  });
  const mainMeta = readSnapshotManifestMeta(mainSnapshotDir);

  const pubFiles = verifiedMainFiles
    .filter((f) => f.startsWith('publication') && f.endsWith('.parquet'))
    .map((f) => join(mainSnapshotDir, f));
  const citFiles = verifiedMainFiles
    .filter((f) => f.startsWith('citation_edge') && f.endsWith('.parquet'))
    .map((f) => join(mainSnapshotDir, f));

  const benchDir = opts.benchmarkSnapshotDir || mainSnapshotDir;
  let benchFiles: string[] = [];
  if (benchDir !== mainSnapshotDir) {
    if (existsSync(join(benchDir, 'SHA256SUMS'))) {
      const verifiedBenchFiles = verifySnapshotManifest(benchDir);
      benchFiles = verifiedBenchFiles
        .filter((f) => f.startsWith('benchmark_anchor') && f.endsWith('.parquet'))
        .map((f) => join(benchDir, f));
    }
  } else {
    benchFiles = verifiedMainFiles
      .filter((f) => f.startsWith('benchmark_anchor') && f.endsWith('.parquet'))
      .map((f) => join(mainSnapshotDir, f));
  }

  // 2. 验证连接身份具备切换 patent_import_writer 角色权限且非 app_user；清空重灌模式额外要求表/schema 属主或超管权限以执行索引 DDL 与 VACUUM
  const connInfo = await db.$queryRaw<
    Array<{ session_user: string; can_set_writer: boolean; can_manage_ddl: boolean }>
  >(Prisma.sql`
    SELECT
      session_user::text AS session_user,
      (
        pg_has_role(session_user, 'patent_import_writer', 'USAGE')
        OR (SELECT rolsuper FROM pg_roles WHERE rolname = session_user)
      ) AS can_set_writer,
      (
        (SELECT rolsuper FROM pg_roles WHERE rolname = session_user)
        OR (
          pg_has_role(session_user, (SELECT relowner FROM pg_class WHERE oid = 'patent.publication'::regclass), 'USAGE')
          AND pg_has_role(session_user, (SELECT nspowner FROM pg_namespace WHERE nspname = 'patent'), 'USAGE')
        )
      ) AS can_manage_ddl
  `);
  if (!connInfo[0] || connInfo[0].session_user === 'app_user' || !connInfo[0].can_set_writer) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_ASSUME_WRITER: session_user=${connInfo[0]?.session_user ?? 'unknown'}`,
    );
  }
  if (opts.clearsUnloggedData && !connInfo[0].can_manage_ddl) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_MANAGE_INDEXES: clearsUnloggedData=true requires patent schema/table owner or superuser (session_user=${connInfo[0].session_user})`,
    );
  }

  // 3. 先收口历史超时孤儿行，抓取/恢复目标二级索引清单并持久化进 sync_run.notes
  const staleRunsClosed = await closeStaleRunningSyncRuns(db, executedBy);
  const pctNumberPresent = await hasPublicationPctNumberColumn(db);
  const resolvedIndexPlan = await resolveTargetSecondaryIndexes(
    db,
    opts.existingSyncRunId ?? null,
    pctNumberPresent,
  );
  const targetSecondaryIndexes = resolvedIndexPlan.targetIndexes;
  const stageAIndexes = targetSecondaryIndexes.filter((s) =>
    STAGE_A_PRIORITY_INDEX_NAMES.has(s.indexname),
  );
  const stageBIndexes = targetSecondaryIndexes.filter(
    (s) => !STAGE_A_PRIORITY_INDEX_NAMES.has(s.indexname),
  );

  const initialFromWatermark =
    opts.watermarkFromDate ?? mainMeta.watermarkFromDate ?? null;
  const initialToWatermark = opts.watermarkToDate ?? mainMeta.watermarkToDate ?? null;

  let baseNotes = opts.notes ?? null;
  const initialNotesToPersist = opts.clearsUnloggedData
    ? formatSyncRunNotesWithManifest(baseNotes, {
        version: 1,
        capturedFrom: resolvedIndexPlan.capturedFrom,
        restored: false,
        indexes: targetSecondaryIndexes,
      })
    : baseNotes;

  let syncRunId = opts.existingSyncRunId ?? null;
  await runAsPatentImportWriter(db, async (tx) => {
    const targetStatus = opts.clearsUnloggedData ? 'REBUILDING' : 'RUNNING';
    if (!syncRunId) {
      const created = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO patent.sync_run (
          job_kind, target_scope, billing_month, status, clears_unlogged_data,
          snapshot_tag, watermark_from_date, watermark_to_date,
          dry_run_bytes, maximum_bytes_billed, bytes_billed, project_month_bytes_before,
          bq_job_id, notes, executed_by, started_at, heartbeat_at
        )
        VALUES (
          ${opts.jobKind},
          'all',
          ${billingMonth},
          ${targetStatus},
          ${opts.clearsUnloggedData},
          ${opts.snapshotTag},
          ${initialFromWatermark},
          ${initialToWatermark},
          ${opts.dryRunBytes ?? null},
          ${opts.maximumBytesBilled ?? null},
          ${opts.bytesBilled ?? null},
          ${opts.projectMonthBytesBefore ?? null},
          ${opts.bqJobId ?? null},
          ${initialNotesToPersist},
          ${executedBy},
          clock_timestamp(),
          clock_timestamp()
        )
        RETURNING id::text AS id
      `);
      syncRunId = created[0]!.id;
    } else {
      const existingRow = await tx.$queryRaw<Array<{ notes: string | null }>>(Prisma.sql`
        SELECT notes FROM patent.sync_run WHERE id = ${syncRunId}::uuid
      `);
      baseNotes = opts.notes ?? stripDeferredIndexManifestFromNotes(existingRow[0]?.notes) ?? null;
      const mergedExistingNotes = opts.clearsUnloggedData
        ? formatSyncRunNotesWithManifest(baseNotes, {
            version: 1,
            capturedFrom: resolvedIndexPlan.capturedFrom,
            restored: false,
            indexes: targetSecondaryIndexes,
          })
        : (baseNotes || existingRow[0]?.notes || null);

      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET status = ${targetStatus},
            clears_unlogged_data = ${opts.clearsUnloggedData},
            snapshot_tag = ${opts.snapshotTag},
            watermark_from_date = COALESCE(${initialFromWatermark}, watermark_from_date),
            watermark_to_date = COALESCE(${initialToWatermark}, watermark_to_date),
            bytes_billed = COALESCE(${opts.bytesBilled ?? null}, bytes_billed),
            bq_job_id = COALESCE(${opts.bqJobId ?? null}, bq_job_id),
            notes = ${mergedExistingNotes},
            heartbeat_at = clock_timestamp()
        WHERE id = ${syncRunId}::uuid
      `);
    }

    if (opts.clearsUnloggedData) {
      await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
      await tx.$executeRaw(Prisma.sql`
        TRUNCATE TABLE
          patent.publication_inventor,
          patent.publication_assignee,
          patent.citation_edge,
          patent.benchmark_anchor,
          patent.publication,
          patent.assignee_dict
      `);
      await tx.$executeRaw(
        Prisma.sql`SELECT setval('patent.assignee_dict_id_seq', 1, false)`,
      );
    }
  });

  const activeSyncId = syncRunId!;
  const dictIdCache = new Map<string, number>();

  let publicationsLoaded = 0;
  let publicationAssigneesLoaded = 0;
  let publicationInventorsLoaded = 0;
  let benchmarkAnchorsLoaded = 0;
  let citationEdgesLoaded = 0;

  try {
    // 增量模式若发现上次清空式重建被强杀留有未恢复索引，提前拒绝以免写半截数据；
    // 全量清空重灌模式把 DROP INDEX 放进 try 块与 10s 锁超时事务内，遇错立即进 catch 收口为 FAILED。
    if (!opts.clearsUnloggedData && resolvedIndexPlan.hasUnrecoveredPriorManifest) {
      const liveNow = (await fetchLiveSecondaryIndexes(db)).filter((r) => r.indisvalid);
      const liveSet = new Set(liveNow.map((r) => `${r.indexname}\0${r.indexdef}`));
      const missingFromPrior = targetSecondaryIndexes
        .filter((s) => !liveSet.has(`${s.indexname}\0${s.indexdef}`))
        .map((s) => s.indexname);
      if (missingFromPrior.length > 0) {
        throw new Error(
          `PATENT_IMPORT_INDEXES_INCOMPLETE: prior interrupted rebuild left ${missingFromPrior.length} unrestored secondary indexes (${missingFromPrior.slice(0, 8).join(',')}); run full rebuild first`,
        );
      }
    }

    if (opts.clearsUnloggedData) {
      await dropCapturedBulkIndexes(db, targetSecondaryIndexes);
      await refreshSyncRunHeartbeat(db, activeSyncId);
    }
    // 4. 流式分批装载 publication + publication_assignee + publication_inventor + assignee_dict（常驻内存恒定）
    let pendingPubs: Array<Record<string, unknown>> = [];
    let pendingInventors: Array<Record<string, unknown>> = [];
    let pendingPubAssignees: Array<{
      publication_number: string;
      assignee_seq: number;
      dictKey: string;
      assignee_source: 'harmonized' | 'raw_front_page';
      assignee_name_raw: string;
      assignee_country_raw: string;
      is_natural_person: boolean;
      publication_date: number | null;
      filing_date: number | null;
    }> = [];
    const pendingDictSpecByKey = new Map<
      string,
      {
        name_norm: string;
        name_norm_ascii_fold: string | null;
        resolved_country: string;
        blocking_key: string;
        group_brand_stem: string;
        legal_form_code: string | null;
        has_legal_form: boolean;
        entity_kind: PatentEntityKind;
        is_natural_person: boolean;
        is_shell_candidate: boolean;
        raw_name_variants: Set<string>;
      }
    >();
    // 当前批次引用的字典键本地映射（不受 dictIdCache 容量淘汰影响，保证同一批内引用的键 100% 可解析）
    const batchResolvedDictIds = new Map<string, number>();

    const flushPublicationBatch = async (): Promise<void> => {
      if (pendingPubs.length === 0) return;
      const pubsBatch = pendingPubs;
      const invBatch = pendingInventors;
      const paRawBatch = pendingPubAssignees;
      const batchDictIds = new Map(batchResolvedDictIds);
      const dictBatch = [...pendingDictSpecByKey.entries()].map(([dictKey, v]) => ({
        dictKey,
        name_norm: v.name_norm,
        name_norm_ascii_fold: v.name_norm_ascii_fold,
        resolved_country: v.resolved_country,
        blocking_key: v.blocking_key,
        group_brand_stem: v.group_brand_stem,
        legal_form_code: v.legal_form_code,
        has_legal_form: v.has_legal_form,
        entity_kind: v.entity_kind,
        is_natural_person: v.is_natural_person,
        is_shell_candidate: v.is_shell_candidate,
        raw_name_variants: [...v.raw_name_variants].slice(0, 16),
      }));

      pendingPubs = [];
      pendingInventors = [];
      pendingPubAssignees = [];
      pendingDictSpecByKey.clear();
      batchResolvedDictIds.clear();

      await runAsPatentImportWriter(db, async (tx) => {
        if (dictBatch.length > 0) {
          const dictPayload = JSON.stringify(
            dictBatch.map(({ dictKey: _dk, ...rest }) => rest),
          );
          const upsertedDicts = await tx.$queryRaw<
            Array<{ id: bigint; name_norm: string; resolved_country: string }>
          >(Prisma.sql`
            INSERT INTO patent.assignee_dict (
              name_norm, name_norm_ascii_fold, resolved_country, blocking_key,
              group_brand_stem, legal_form_code, has_legal_form,
              entity_kind, is_natural_person, is_shell_candidate, raw_name_variants
            )
            SELECT
              r.name_norm,
              r.name_norm_ascii_fold,
              r.resolved_country,
              r.blocking_key,
              r.group_brand_stem,
              r.legal_form_code,
              r.has_legal_form,
              r.entity_kind,
              r.is_natural_person,
              r.is_shell_candidate,
              r.raw_name_variants
            FROM jsonb_to_recordset(${dictPayload}::jsonb) AS r(
              name_norm text,
              name_norm_ascii_fold text,
              resolved_country varchar(4),
              blocking_key varchar(16),
              group_brand_stem text,
              legal_form_code varchar(32),
              has_legal_form boolean,
              entity_kind text,
              is_natural_person boolean,
              is_shell_candidate boolean,
              raw_name_variants text[]
            )
            ON CONFLICT (name_norm, resolved_country) DO UPDATE SET
              entity_kind = CASE
                WHEN patent.assignee_dict.is_natural_person OR EXCLUDED.is_natural_person THEN 'natural_person'
                WHEN patent.assignee_dict.entity_kind = 'university_institute' OR EXCLUDED.entity_kind = 'university_institute' THEN 'university_institute'
                WHEN patent.assignee_dict.entity_kind = 'ip_holding_shell' OR EXCLUDED.entity_kind = 'ip_holding_shell' THEN 'ip_holding_shell'
                ELSE patent.assignee_dict.entity_kind
              END,
              is_natural_person = (patent.assignee_dict.is_natural_person OR EXCLUDED.is_natural_person),
              is_shell_candidate = (
                NOT (patent.assignee_dict.is_natural_person OR EXCLUDED.is_natural_person)
                AND (patent.assignee_dict.is_shell_candidate OR EXCLUDED.is_shell_candidate)
              ),
              updated_at = CURRENT_TIMESTAMP
            RETURNING id, name_norm, resolved_country
          `);
          for (const row of upsertedDicts) {
            const dk = `${row.name_norm}::${row.resolved_country}`;
            const numId = Number(row.id);
            batchDictIds.set(dk, numId);
            setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize);
          }
        }

        const pubNumbersInBatch = pubsBatch.map((p) => String(p.publication_number));
        if (!opts.clearsUnloggedData && pubNumbersInBatch.length > 0) {
          await tx.$executeRaw(Prisma.sql`
            DELETE FROM patent.publication_assignee
            WHERE publication_number = ANY(${pubNumbersInBatch}::text[])
          `);
          await tx.$executeRaw(Prisma.sql`
            DELETE FROM patent.publication_inventor
            WHERE publication_number = ANY(${pubNumbersInBatch}::text[])
          `);
        }

        const pubsPayload = JSON.stringify(pubsBatch);
        const pubsAffected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.publication (
            publication_number, application_number, pub_country, kind_code, application_kind,
            family_id, publication_date, filing_date, priority_date, grant_date,
            title_text, title_lang, title_original_text, title_original_lang,
            abstract_snippet, abstract_lang,
            cpc_codes, cpc_prefixes, primary_cpc_codes,
            ipc_codes, ipc_prefixes, primary_ipc_codes,
            assignees_raw, assignees_harmonized, inventor_countries,
            is_self_assigned, has_natural_person_assignee
          )
          SELECT
            r.publication_number,
            r.application_number,
            r.pub_country,
            r.kind_code,
            r.application_kind,
            r.family_id,
            r.publication_date,
            r.filing_date,
            r.priority_date,
            r.grant_date,
            r.title_text,
            r.title_lang,
            r.title_original_text,
            r.title_original_lang,
            r.abstract_snippet,
            r.abstract_lang,
            r.cpc_codes,
            r.cpc_prefixes,
            r.primary_cpc_codes,
            r.ipc_codes,
            r.ipc_prefixes,
            r.primary_ipc_codes,
            r.assignees_raw,
            r.assignees_harmonized,
            r.inventor_countries,
            r.is_self_assigned,
            r.has_natural_person_assignee
          FROM jsonb_to_recordset(${pubsPayload}::jsonb) AS r(
            publication_number text,
            application_number text,
            pub_country varchar(4),
            kind_code varchar(8),
            application_kind varchar(4),
            family_id text,
            publication_date integer,
            filing_date integer,
            priority_date integer,
            grant_date integer,
            title_text text,
            title_lang varchar(8),
            title_original_text text,
            title_original_lang varchar(8),
            abstract_snippet varchar(500),
            abstract_lang varchar(8),
            cpc_codes text[],
            cpc_prefixes text[],
            primary_cpc_codes text[],
            ipc_codes text[],
            ipc_prefixes text[],
            primary_ipc_codes text[],
            assignees_raw text[],
            assignees_harmonized jsonb,
            inventor_countries jsonb,
            is_self_assigned boolean,
            has_natural_person_assignee boolean
          )
          ON CONFLICT (publication_number) DO UPDATE SET
            application_number = EXCLUDED.application_number,
            pub_country = EXCLUDED.pub_country,
            kind_code = EXCLUDED.kind_code,
            application_kind = EXCLUDED.application_kind,
            family_id = EXCLUDED.family_id,
            publication_date = EXCLUDED.publication_date,
            filing_date = EXCLUDED.filing_date,
            priority_date = EXCLUDED.priority_date,
            grant_date = EXCLUDED.grant_date,
            title_text = EXCLUDED.title_text,
            title_lang = EXCLUDED.title_lang,
            title_original_text = EXCLUDED.title_original_text,
            title_original_lang = EXCLUDED.title_original_lang,
            abstract_snippet = EXCLUDED.abstract_snippet,
            abstract_lang = EXCLUDED.abstract_lang,
            cpc_codes = EXCLUDED.cpc_codes,
            cpc_prefixes = EXCLUDED.cpc_prefixes,
            primary_cpc_codes = EXCLUDED.primary_cpc_codes,
            ipc_codes = EXCLUDED.ipc_codes,
            ipc_prefixes = EXCLUDED.ipc_prefixes,
            primary_ipc_codes = EXCLUDED.primary_ipc_codes,
            assignees_raw = EXCLUDED.assignees_raw,
            assignees_harmonized = EXCLUDED.assignees_harmonized,
            inventor_countries = EXCLUDED.inventor_countries,
            is_self_assigned = EXCLUDED.is_self_assigned,
            has_natural_person_assignee = EXCLUDED.has_natural_person_assignee,
            synced_at = CURRENT_TIMESTAMP
        `);
        publicationsLoaded += Number(pubsAffected);

        if (paRawBatch.length > 0) {
          const missingPairs = new Map<string, { name_norm: string; resolved_country: string }>();
          for (const pa of paRawBatch) {
            if (!batchDictIds.has(pa.dictKey) && !missingPairs.has(pa.dictKey)) {
              const sep = pa.dictKey.lastIndexOf('::');
              missingPairs.set(pa.dictKey, {
                name_norm: pa.dictKey.slice(0, sep),
                resolved_country: pa.dictKey.slice(sep + 2),
              });
            }
          }
          if (missingPairs.size > 0) {
            const missingPayload = JSON.stringify([...missingPairs.values()]);
            const fetched = await tx.$queryRaw<
              Array<{ id: bigint; name_norm: string; resolved_country: string }>
            >(Prisma.sql`
              SELECT d.id, d.name_norm, d.resolved_country
              FROM patent.assignee_dict d
              JOIN jsonb_to_recordset(${missingPayload}::jsonb) AS q(
                name_norm text,
                resolved_country varchar(4)
              ) ON d.name_norm = q.name_norm AND d.resolved_country = q.resolved_country
            `);
            for (const row of fetched) {
              const dk = `${row.name_norm}::${row.resolved_country}`;
              const numId = Number(row.id);
              batchDictIds.set(dk, numId);
              setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize);
            }
          }

          const resolvedPaRows = paRawBatch.map((pa) => {
            const id = batchDictIds.get(pa.dictKey);
            if (!id) {
              throw new Error(`PATENT_ASSIGNEE_DICT_ID_MISSING: ${pa.dictKey}`);
            }
            return {
              publication_number: pa.publication_number,
              assignee_seq: pa.assignee_seq,
              assignee_dict_id: id,
              assignee_source: pa.assignee_source,
              assignee_name_raw: pa.assignee_name_raw,
              assignee_country_raw: pa.assignee_country_raw,
              is_natural_person: pa.is_natural_person,
              publication_date: pa.publication_date,
              filing_date: pa.filing_date,
            };
          });

          const paPayload = JSON.stringify(resolvedPaRows);
          const paAffected = await tx.$executeRaw(Prisma.sql`
            INSERT INTO patent.publication_assignee (
              publication_number, assignee_seq, assignee_dict_id, assignee_source,
              assignee_name_raw, assignee_country_raw, is_natural_person,
              publication_date, filing_date
            )
            SELECT
              r.publication_number,
              r.assignee_seq,
              r.assignee_dict_id,
              r.assignee_source,
              r.assignee_name_raw,
              r.assignee_country_raw,
              r.is_natural_person,
              r.publication_date,
              r.filing_date
            FROM jsonb_to_recordset(${paPayload}::jsonb) AS r(
              publication_number text,
              assignee_seq smallint,
              assignee_dict_id bigint,
              assignee_source text,
              assignee_name_raw text,
              assignee_country_raw varchar(4),
              is_natural_person boolean,
              publication_date integer,
              filing_date integer
            )
            ON CONFLICT (publication_number, assignee_seq) DO UPDATE SET
              assignee_dict_id = EXCLUDED.assignee_dict_id,
              assignee_source = EXCLUDED.assignee_source,
              assignee_name_raw = EXCLUDED.assignee_name_raw,
              assignee_country_raw = EXCLUDED.assignee_country_raw,
              is_natural_person = EXCLUDED.is_natural_person,
              publication_date = EXCLUDED.publication_date,
              filing_date = EXCLUDED.filing_date
          `);
          publicationAssigneesLoaded += Number(paAffected);
        }

        if (invBatch.length > 0) {
          const invPayload = JSON.stringify(invBatch);
          const invAffected = await tx.$executeRaw(Prisma.sql`
            INSERT INTO patent.publication_inventor (
              publication_number, inventor_ordinal, name_raw, name_harmonized,
              country_code, is_natural_person
            )
            SELECT
              r.publication_number,
              r.inventor_ordinal,
              r.name_raw,
              r.name_harmonized,
              r.country_code,
              true
            FROM jsonb_to_recordset(${invPayload}::jsonb) AS r(
              publication_number text,
              inventor_ordinal smallint,
              name_raw text,
              name_harmonized text,
              country_code varchar(4)
            )
            ON CONFLICT (publication_number, inventor_ordinal) DO UPDATE SET
              name_raw = EXCLUDED.name_raw,
              name_harmonized = EXCLUDED.name_harmonized,
              country_code = EXCLUDED.country_code
          `);
          publicationInventorsLoaded += Number(invAffected);
        }

        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      });
    };

    for (const pubFile of pubFiles) {
      for (const rg of readParquetRowGroups(pubFile)) {
        for (const row of rg) {
          const pubNumber = String(row.publication_number ?? '').trim();
          const pubCountry = String(row.pub_country ?? '').trim().toUpperCase();
          if (!pubNumber || !pubCountry || pubCountry === 'CN') continue;

          const assigneesRaw = safeJsonParseArray<string>(row.assignees_raw_json)
            .map((s) => String(s ?? '').trim())
            .filter(Boolean);
          const assigneesHarmonized = safeJsonParseArray<{
            name?: string;
            country_code?: string;
          }>(row.assignees_harmonized_json)
            .map((a) => ({
              name: String(a?.name ?? '').trim(),
              country_code: String(a?.country_code ?? '')
                .trim()
                .toUpperCase()
                .replace(/[^A-Z]/gu, '')
                .slice(0, 4),
            }))
            .filter((a) => a.name.length > 0);

          const rawInventors = safeJsonParseArray<{
            inventor_ordinal?: number;
            name_raw?: string | null;
            name_harmonized?: string | null;
            country_code?: string | null;
          }>(row.inventors_json);

          const invCountryMap = new Map<string, number>();
          const inventorNormSet = new Set<string>();
          const pubInventorNameList: string[] = [];

          for (let idx = 0; idx < rawInventors.length; idx += 1) {
            const inv = rawInventors[idx]!;
            const rawStr = inv.name_raw?.trim() || null;
            const harmInput = inv.name_harmonized?.trim() || null;
            const harmonized = harmonizePersonPatentName(rawStr, harmInput);
            if (!rawStr && !harmonized) continue;

            if (rawStr) pubInventorNameList.push(rawStr);
            if (harmInput) pubInventorNameList.push(harmInput);
            if (harmonized) {
              pubInventorNameList.push(harmonized.nameHarmonized);
              inventorNormSet.add(harmonized.nameNorm);
              if (harmonized.nameNormAsciiFold) {
                inventorNormSet.add(harmonized.nameNormAsciiFold);
              }
            }

            const ccRaw = String(inv.country_code ?? '')
              .trim()
              .toUpperCase();
            const cc = /^[A-Z]{2,4}$/.test(ccRaw) ? ccRaw : '';
            if (/^[A-Z]{2}$/.test(cc)) {
              invCountryMap.set(cc, (invCountryMap.get(cc) ?? 0) + 1);
            }

            pendingInventors.push({
              publication_number: pubNumber,
              inventor_ordinal:
                typeof inv.inventor_ordinal === 'number' && inv.inventor_ordinal >= 0
                  ? Math.trunc(inv.inventor_ordinal)
                  : idx,
              name_raw: rawStr,
              name_harmonized: harmonized?.nameHarmonized ?? harmInput,
              country_code: cc,
            });
          }

          const inventorCountries: InventorCountryCount[] = [...invCountryMap.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([country_code, inventor_count]) => ({ country_code, inventor_count }));

          const cpcItems = safeJsonParseArray<{
            code?: string;
            is_inventive?: boolean;
            is_first?: boolean;
          }>(row.cpc_list_json);
          const ipcItems = safeJsonParseArray<{
            code?: string;
            is_inventive?: boolean;
            is_first?: boolean;
          }>(row.ipc_list_json);

          const cpcCodes = [
            ...new Set(
              cpcItems
                .map((c) => normalizeClassificationCode(String(c?.code ?? '')))
                .filter((x): x is string => Boolean(x)),
            ),
          ];
          const primaryCpcCodes = [
            ...new Set(
              cpcItems
                .filter((c) => c?.is_first === true || c?.is_inventive === true)
                .map((c) => normalizeClassificationCode(String(c?.code ?? '')))
                .filter((x): x is string => Boolean(x)),
            ),
          ];
          const ipcCodes = [
            ...new Set(
              ipcItems
                .map((c) => normalizeClassificationCode(String(c?.code ?? '')))
                .filter((x): x is string => Boolean(x)),
            ),
          ];
          const primaryIpcCodes = [
            ...new Set(
              ipcItems
                .filter((c) => c?.is_first === true || c?.is_inventive === true)
                .map((c) => normalizeClassificationCode(String(c?.code ?? '')))
                .filter((x): x is string => Boolean(x)),
            ),
          ];

          const cpcPrefixes = extractClassificationPrefixes(cpcCodes);
          const ipcPrefixes = extractClassificationPrefixes(ipcCodes);

          const pubDate =
            typeof row.publication_date === 'number' ? row.publication_date : null;
          const filingDate = typeof row.filing_date === 'number' ? row.filing_date : null;
          const priorityDate =
            typeof row.priority_date === 'number' ? row.priority_date : null;
          const grantDate = typeof row.grant_date === 'number' ? row.grant_date : null;
          const familyId =
            typeof row.family_id === 'string' && row.family_id.trim()
              ? row.family_id.trim()
              : null;
          const kindCode =
            typeof row.kind_code === 'string' && row.kind_code.trim()
              ? row.kind_code.trim().toUpperCase().slice(0, 8)
              : null;
          const appKind =
            typeof row.application_kind === 'string' && row.application_kind.trim()
              ? row.application_kind.trim().toUpperCase().slice(0, 4)
              : null;
          const isSelfAssigned = Boolean(row.is_self_assigned);

          const assigneeEntries: Array<{
            rawName: string;
            country: string;
            source: 'harmonized' | 'raw_front_page';
          }> = [];
          for (const ah of assigneesHarmonized) {
            assigneeEntries.push({
              rawName: ah.name,
              country: ah.country_code,
              source: 'harmonized',
            });
          }
          if (assigneeEntries.length === 0) {
            for (const rawA of assigneesRaw) {
              assigneeEntries.push({
                rawName: rawA,
                country:
                  pubCountry.length === 2 && pubCountry !== 'EP' && pubCountry !== 'WO'
                    ? pubCountry
                    : '',
                source: 'raw_front_page',
              });
            }
          } else {
            const harmStems = new Set(
              assigneesHarmonized.map(
                (ah) =>
                  normalizePatentAssignee(ah.name, { countryCode: ah.country_code }).nameNorm,
              ),
            );
            for (const rawA of assigneesRaw) {
              const rawNorm = normalizePatentAssignee(rawA);
              if (!harmStems.has(rawNorm.nameNorm)) {
                const defaultCountry =
                  assigneesHarmonized.length === 1 ? assigneesHarmonized[0]!.country_code : '';
                assigneeEntries.push({
                  rawName: rawA,
                  country: defaultCountry,
                  source: 'raw_front_page',
                });
              }
            }
          }

          let hasNaturalPersonAssignee = isSelfAssigned;
          const seenSeqKeys = new Set<string>();
          let seq = 0;

          for (const entry of assigneeEntries) {
            const personProbe = harmonizePersonPatentName(entry.rawName, null);
            const matchesInventorExact = Boolean(
              personProbe &&
                (inventorNormSet.has(personProbe.nameNorm) ||
                  (personProbe.nameNormAsciiFold &&
                    inventorNormSet.has(personProbe.nameNormAsciiFold))),
            );

            // M3 修复：逐篇装载时绝不传入单篇 inventorCountries（单篇外籍发明人占比属于局部噪声，会随缓存淘汰时机改变壳判定）；
            // 此处仅保留纯按名称决定的强壳特征，外籍发明人集中度一律交由 Step 8d 按全表聚合后的 inventor_countries 确定性重算。
            const norm = normalizePatentAssignee(entry.rawName, {
              countryCode: entry.country,
              isSelfAssigned,
              matchesPublicationInventor: matchesInventorExact,
              inventorNames: pubInventorNameList,
            });
            if (norm.isNaturalPerson) {
              hasNaturalPersonAssignee = true;
            }

            const dictKey = `${norm.nameNorm}::${norm.resolvedCountry}`;
            if (seenSeqKeys.has(dictKey)) continue;
            seenSeqKeys.add(dictKey);

            // 若已在缓存中，立即将 ID 钉入本批本地映射并刷新缓存活跃序，防止同批后续新键淘汰该条目；
            // 若未在缓存中，或本次新识别出自然人属性需升级字典行，加入本批字典 upsert。
            const cachedDictId = dictIdCache.get(dictKey);
            if (cachedDictId !== undefined && cachedDictId > 0) {
              setBoundedCache(dictIdCache, dictKey, cachedDictId, maxDictCacheSize);
              batchResolvedDictIds.set(dictKey, cachedDictId);
            }
            const existingPending = pendingDictSpecByKey.get(dictKey);
            if (existingPending) {
              if (existingPending.raw_name_variants.size < 16) {
                existingPending.raw_name_variants.add(entry.rawName);
              }
              if (norm.isNaturalPerson && !existingPending.is_natural_person) {
                existingPending.is_natural_person = true;
                existingPending.entity_kind = 'natural_person';
                existingPending.is_shell_candidate = false;
              }
            } else if (cachedDictId === undefined || cachedDictId <= 0 || norm.isNaturalPerson) {
              pendingDictSpecByKey.set(dictKey, {
                name_norm: norm.nameNorm,
                name_norm_ascii_fold: norm.nameNormAsciiFold,
                resolved_country: norm.resolvedCountry,
                blocking_key: norm.blockingKey,
                group_brand_stem: norm.groupBrandStem,
                legal_form_code: norm.legalFormCode,
                has_legal_form: norm.hasLegalForm,
                entity_kind: norm.entityKind,
                is_natural_person: norm.isNaturalPerson,
                is_shell_candidate: norm.isShellCandidate,
                raw_name_variants: new Set([entry.rawName]),
              });
            }

            pendingPubAssignees.push({
              publication_number: pubNumber,
              assignee_seq: seq++,
              dictKey,
              assignee_source: entry.source,
              assignee_name_raw: entry.rawName,
              assignee_country_raw: norm.resolvedCountry,
              is_natural_person: norm.isNaturalPerson,
              publication_date: pubDate,
              filing_date: filingDate,
            });
          }

          const snippetRaw =
            typeof row.abstract_snippet === 'string' && row.abstract_snippet.trim()
              ? row.abstract_snippet.trim().slice(0, 500)
              : null;

          pendingPubs.push({
            publication_number: pubNumber,
            application_number:
              typeof row.application_number === 'string' && row.application_number.trim()
                ? row.application_number.trim()
                : null,
            pub_country: pubCountry,
            kind_code: kindCode && !kindCode.startsWith('T') ? kindCode : null,
            application_kind:
              appKind && ['A', 'U', 'W'].includes(appKind) ? appKind : null,
            family_id: familyId,
            publication_date: pubDate,
            filing_date: filingDate,
            priority_date: priorityDate,
            grant_date: grantDate,
            title_text:
              typeof row.title_text === 'string' && row.title_text.trim()
                ? row.title_text.trim()
                : null,
            title_lang:
              typeof row.title_lang === 'string' && row.title_lang.trim()
                ? row.title_lang.trim().slice(0, 8)
                : null,
            title_original_text:
              typeof row.title_original_text === 'string' && row.title_original_text.trim()
                ? row.title_original_text.trim()
                : null,
            title_original_lang:
              typeof row.title_original_lang === 'string' && row.title_original_lang.trim()
                ? row.title_original_lang.trim().slice(0, 8)
                : null,
            abstract_snippet: snippetRaw,
            abstract_lang:
              snippetRaw && typeof row.abstract_lang === 'string' && row.abstract_lang.trim()
                ? row.abstract_lang.trim().slice(0, 8)
                : null,
            cpc_codes: cpcCodes,
            cpc_prefixes: cpcPrefixes,
            primary_cpc_codes: primaryCpcCodes,
            ipc_codes: ipcCodes,
            ipc_prefixes: ipcPrefixes,
            primary_ipc_codes: primaryIpcCodes,
            assignees_raw: assigneesRaw,
            assignees_harmonized: assigneesHarmonized,
            inventor_countries: inventorCountries,
            is_self_assigned: isSelfAssigned,
            has_natural_person_assignee: hasNaturalPersonAssignee,
          });

          if (pendingPubs.length >= batchSize) {
            await flushPublicationBatch();
          }
        }
      }
    }
    await flushPublicationBatch();

    // 5. 流式装载 benchmark_anchor（按批向数据库解析字典 ID，不依赖全量常驻内存）
    let pendingBench: Array<{
      publication_number: string;
      family_id: string | null;
      publication_date: number | null;
      primary_cpc: string | null;
      cpc_prefixes: string[];
      assignee_norms: string[];
      dictKeys: string[];
      assignees_harmonized: Array<{ name: string; country_code: string }>;
      has_natural_person_assignee: boolean;
    }> = [];

    const flushBenchBatch = async (): Promise<void> => {
      if (pendingBench.length === 0) return;
      const batch = pendingBench;
      pendingBench = [];

      const batchBenchDictIds = new Map<string, number>();
      const uncachedPairs = new Map<string, { name_norm: string; resolved_country: string }>();
      for (const b of batch) {
        for (const dk of b.dictKeys) {
          if (batchBenchDictIds.has(dk) || uncachedPairs.has(dk)) continue;
          const cachedId = dictIdCache.get(dk);
          if (cachedId !== undefined) {
            setBoundedCache(dictIdCache, dk, cachedId, maxDictCacheSize);
            batchBenchDictIds.set(dk, cachedId);
          } else {
            const sep = dk.lastIndexOf('::');
            uncachedPairs.set(dk, {
              name_norm: dk.slice(0, sep),
              resolved_country: dk.slice(sep + 2),
            });
          }
        }
      }

      if (uncachedPairs.size > 0) {
        const lookupPayload = JSON.stringify([...uncachedPairs.values()]);
        const found = await db.$queryRaw<
          Array<{ id: bigint; name_norm: string; resolved_country: string }>
        >(Prisma.sql`
          SELECT d.id, d.name_norm, d.resolved_country
          FROM patent.assignee_dict d
          JOIN jsonb_to_recordset(${lookupPayload}::jsonb) AS q(
            name_norm text,
            resolved_country varchar(4)
          ) ON d.name_norm = q.name_norm AND d.resolved_country = q.resolved_country
        `);
        for (const row of found) {
          const dk = `${row.name_norm}::${row.resolved_country}`;
          const numId = Number(row.id);
          batchBenchDictIds.set(dk, numId);
          setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize);
        }
        for (const dk of uncachedPairs.keys()) {
          if (!batchBenchDictIds.has(dk)) {
            batchBenchDictIds.set(dk, 0);
            setBoundedCache(dictIdCache, dk, 0, maxDictCacheSize);
          }
        }
      }

      const payload = JSON.stringify(
        batch.map((b) => ({
          publication_number: b.publication_number,
          family_id: b.family_id,
          publication_date: b.publication_date,
          primary_cpc: b.primary_cpc,
          cpc_prefixes: b.cpc_prefixes,
          assignee_norms: b.assignee_norms,
          assignee_dict_ids: [
            ...new Set(
              b.dictKeys
                .map((dk) => batchBenchDictIds.get(dk))
                .filter((id): id is number => typeof id === 'number' && id > 0),
            ),
          ],
          assignees_harmonized: b.assignees_harmonized,
          has_natural_person_assignee: b.has_natural_person_assignee,
        })),
      );

      let benchAffectedCount = 0;
      await runAsPatentImportWriter(db, async (tx) => {
        const affected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.benchmark_anchor (
            publication_number, family_id, publication_date, primary_cpc,
            cpc_prefixes, assignee_norms, assignee_dict_ids,
            assignees_harmonized, has_natural_person_assignee
          )
          SELECT
            r.publication_number,
            r.family_id,
            r.publication_date,
            r.primary_cpc,
            r.cpc_prefixes,
            r.assignee_norms,
            r.assignee_dict_ids,
            r.assignees_harmonized,
            r.has_natural_person_assignee
          FROM jsonb_to_recordset(${payload}::jsonb) AS r(
            publication_number text,
            family_id text,
            publication_date integer,
            primary_cpc varchar(32),
            cpc_prefixes text[],
            assignee_norms text[],
            assignee_dict_ids bigint[],
            assignees_harmonized jsonb,
            has_natural_person_assignee boolean
          )
          ON CONFLICT (publication_number) DO UPDATE SET
            family_id = EXCLUDED.family_id,
            publication_date = EXCLUDED.publication_date,
            primary_cpc = EXCLUDED.primary_cpc,
            assignee_norms = EXCLUDED.assignee_norms,
            assignee_dict_ids = EXCLUDED.assignee_dict_ids,
            cpc_prefixes = EXCLUDED.cpc_prefixes,
            assignees_harmonized = EXCLUDED.assignees_harmonized,
            has_natural_person_assignee = EXCLUDED.has_natural_person_assignee,
            synced_at = CURRENT_TIMESTAMP
        `);
        benchAffectedCount = Number(affected);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      });
      benchmarkAnchorsLoaded += benchAffectedCount;
    };

    for (const benchFile of benchFiles) {
      for (const rg of readParquetRowGroups(benchFile)) {
        for (const row of rg) {
          const pubNo = String(row.publication_number ?? '').trim();
          if (!pubNo) continue;
          const harm = safeJsonParseArray<{ name?: string; country_code?: string }>(
            row.assignees_harmonized_json,
          )
            .map((a) => ({
              name: String(a?.name ?? '').trim(),
              country_code: String(a?.country_code ?? '')
                .trim()
                .toUpperCase()
                .replace(/[^A-Z]/gu, '')
                .slice(0, 4),
            }))
            .filter((a) => a.name.length > 0);

          const normsSet = new Set<string>();
          const dictKeysSet = new Set<string>();
          let hasNaturalPerson = false;

          for (const ah of harm) {
            const norm = normalizePatentAssignee(ah.name, {
              countryCode: ah.country_code,
            });
            normsSet.add(norm.nameNorm);
            dictKeysSet.add(`${norm.nameNorm}::${norm.resolvedCountry}`);
            if (norm.isNaturalPerson) hasNaturalPerson = true;
          }

          const primaryCpc =
            typeof row.primary_cpc === 'string' && row.primary_cpc.trim()
              ? normalizeClassificationCode(row.primary_cpc)
              : null;

          pendingBench.push({
            publication_number: pubNo,
            family_id:
              typeof row.family_id === 'string' && row.family_id.trim()
                ? row.family_id.trim()
                : null,
            publication_date:
              typeof row.publication_date === 'number' ? row.publication_date : null,
            primary_cpc: primaryCpc ? primaryCpc.slice(0, 32) : null,
            cpc_prefixes: primaryCpc ? extractClassificationPrefixes([primaryCpc]) : [],
            assignee_norms: [...normsSet],
            dictKeys: [...dictKeysSet],
            assignees_harmonized: harm,
            has_natural_person_assignee: hasNaturalPerson,
          });
          if (pendingBench.length >= batchSize * 2) {
            await flushBenchBatch();
          }
        }
      }
    }
    await flushBenchBatch();
    dictIdCache.clear();

    // 6. 流式装载 citation_edge（采用列式 UNNEST 批量绑定，免除 7,662 万行 JSON 序列化与解析开销）
    let edgeCitingPubs: string[] = [];
    let edgeCitedPubs: string[] = [];
    let edgeCitingPubDates: number[] = [];
    let edgeCitingFilingDates: number[] = [];
    let edgeCitedFilingDates: number[] = [];
    let edgeOrigins: string[] = [];
    let edgeRawCategories: string[] = [];
    let edgeRawTypes: string[] = [];
    const seenBatchEdgePairs = new Set<string>();
    const edgeBatchSize = Math.min(Math.max(batchSize * 10, 5_000), 20_000);

    const flushEdgeBatch = async (): Promise<void> => {
      if (edgeCitingPubs.length === 0) return;
      const citingPubs = edgeCitingPubs;
      const citedPubs = edgeCitedPubs;
      const citingPubDates = edgeCitingPubDates;
      const citingFilingDates = edgeCitingFilingDates;
      const citedFilingDates = edgeCitedFilingDates;
      const origins = edgeOrigins;
      const rawCategories = edgeRawCategories;
      const rawTypes = edgeRawTypes;

      edgeCitingPubs = [];
      edgeCitedPubs = [];
      edgeCitingPubDates = [];
      edgeCitingFilingDates = [];
      edgeCitedFilingDates = [];
      edgeOrigins = [];
      edgeRawCategories = [];
      edgeRawTypes = [];
      seenBatchEdgePairs.clear();

      let edgeInsertedCount = 0;
      await runAsPatentImportWriter(db, async (tx) => {
        const affected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.citation_edge (
            citing_publication_number, cited_publication_number,
            citing_publication_date, citing_filing_date, cited_filing_date,
            citation_origin, raw_category, raw_type
          )
          SELECT
            u.citing_pub,
            u.cited_pub,
            NULLIF(u.citing_pub_date, 0),
            NULLIF(u.citing_filing_date, 0),
            NULLIF(u.cited_filing_date, 0),
            u.origin,
            u.raw_cat,
            u.raw_typ
          FROM UNNEST(
            ${citingPubs}::text[],
            ${citedPubs}::text[],
            ${citingPubDates}::int4[],
            ${citingFilingDates}::int4[],
            ${citedFilingDates}::int4[],
            ${origins}::text[],
            ${rawCategories}::varchar(32)[],
            ${rawTypes}::varchar(8)[]
          ) AS u(
            citing_pub,
            cited_pub,
            citing_pub_date,
            citing_filing_date,
            cited_filing_date,
            origin,
            raw_cat,
            raw_typ
          )
          ON CONFLICT (citing_publication_number, cited_publication_number) DO NOTHING
        `);
        edgeInsertedCount = Number(affected);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      });
      citationEdgesLoaded += edgeInsertedCount;
    };

    for (const citFile of citFiles) {
      for (const rg of readParquetRowGroups(citFile)) {
        for (const row of rg) {
          const citing = String(row.citing_publication_number ?? '').trim();
          const cited = String(row.cited_publication_number ?? '').trim();
          if (!citing || !cited) continue;
          const pairKey = `${citing}\0${cited}`;
          if (seenBatchEdgePairs.has(pairKey)) continue;
          seenBatchEdgePairs.add(pairKey);

          const originRaw = String(row.citation_origin ?? 'unknown').trim();
          const origin =
            originRaw === 'applicant' || originRaw === 'examiner'
              ? originRaw
              : 'unknown';
          edgeCitingPubs.push(citing);
          edgeCitedPubs.push(cited);
          edgeCitingPubDates.push(
            typeof row.citing_publication_date === 'number' && row.citing_publication_date > 0
              ? Math.trunc(row.citing_publication_date)
              : 0,
          );
          edgeCitingFilingDates.push(
            typeof row.citing_filing_date === 'number' && row.citing_filing_date > 0
              ? Math.trunc(row.citing_filing_date)
              : 0,
          );
          edgeCitedFilingDates.push(
            typeof row.cited_filing_date === 'number' && row.cited_filing_date > 0
              ? Math.trunc(row.cited_filing_date)
              : 0,
          );
          edgeOrigins.push(origin);
          edgeRawCategories.push(String(row.raw_category ?? '').slice(0, 32));
          edgeRawTypes.push(String(row.raw_type ?? '').slice(0, 8));

          if (edgeCitingPubs.length >= edgeBatchSize) {
            await flushEdgeBatch();
          }
        }
      }
    }
    await flushEdgeBatch();

    if (opts.clearsUnloggedData && stageAIndexes.length > 0) {
      await buildCapturedBulkIndexesStrict(db, stageAIndexes, activeSyncId);
    }

    // 7. 必修 4 第 5 点 + M4 修复（跨同族/跨文献自然人无序词集合补标）：
    //    按 dict_id 键集分页循环扫描全部 2～3 词、无法定后缀的疑似个人主体（彻底移除 LIMIT 截断），
    //    核对其与本件或同族任一发明人词集合是否相同（忽略顺序），命中则统一升级为 natural_person。
    const bulkAggTxOpts: WriterTransactionOptions = {
      timeoutMs: 2_400_000,
      singleWorker: true,
    };

    const promotedNaturalPersonIds = new Set<number>();
    let lastCandidateDictId = 0n;
    while (true) {
      const candidateBatch = await runAsPatentImportWriter(
        db,
        async (tx) =>
          tx.$queryRaw<Array<{ id: bigint; assignee_raw: string }>>(Prisma.sql`
            SELECT
              d.id,
              COALESCE(d.raw_name_variants[1], d.name_norm) AS assignee_raw
            FROM patent.assignee_dict d
            WHERE d.id > ${lastCandidateDictId}
              AND d.has_legal_form = false
              AND d.entity_kind = 'corporate'
              AND d.name_norm !~ '[0-9]'
              AND array_length(string_to_array(d.name_norm, ' '), 1) BETWEEN 2 AND 3
            ORDER BY d.id ASC
            LIMIT ${STEP7_CANDIDATE_PAGE_SIZE}
          `),
        bulkAggTxOpts,
      );
      if (candidateBatch.length === 0) break;

      lastCandidateDictId = candidateBatch[candidateBatch.length - 1]!.id;
      const pageDictIds = candidateBatch.map((c) => c.id);
      const rawByDictId = new Map<number, string>(
        candidateBatch.map((c) => [Number(c.id), c.assignee_raw]),
      );

      const pageInventorPairs = await runAsPatentImportWriter(
        db,
        async (tx) =>
          tx.$queryRaw<
            Array<{
              dict_id: bigint;
              inv_raw: string | null;
              inv_harm: string | null;
            }>
          >(Prisma.sql`
            WITH linked_pubs AS (
              SELECT DISTINCT
                pa.assignee_dict_id AS dict_id,
                p.publication_number,
                p.family_id
              FROM patent.publication_assignee pa
              JOIN patent.publication p ON p.publication_number = pa.publication_number
              WHERE pa.assignee_dict_id = ANY(${pageDictIds}::bigint[])
            )
            SELECT
              lp.dict_id,
              pi.name_raw AS inv_raw,
              pi.name_harmonized AS inv_harm
            FROM linked_pubs lp
            JOIN patent.publication_inventor pi
              ON pi.publication_number = lp.publication_number
            UNION
            SELECT
              lp.dict_id,
              pi.name_raw AS inv_raw,
              pi.name_harmonized AS inv_harm
            FROM linked_pubs lp
            JOIN patent.publication p2
              ON p2.family_id = lp.family_id
            JOIN patent.publication_inventor pi
              ON pi.publication_number = p2.publication_number
            WHERE lp.family_id IS NOT NULL
              AND lp.family_id <> ''
          `),
        bulkAggTxOpts,
      );

      for (const pair of pageInventorPairs) {
        const idNum = Number(pair.dict_id);
        if (promotedNaturalPersonIds.has(idNum)) continue;
        const assigneeRaw = rawByDictId.get(idNum);
        if (!assigneeRaw) continue;
        const invCandidates = [pair.inv_raw ?? '', pair.inv_harm ?? ''].filter(Boolean);
        if (matchesAnyInventorWordSet(assigneeRaw, invCandidates)) {
          promotedNaturalPersonIds.add(idNum);
        }
      }

      await refreshSyncRunHeartbeat(db, activeSyncId);
    }

    await runAsPatentImportWriter(
      db,
      async (tx) => {
        if (promotedNaturalPersonIds.size > 0) {
          const promotedArr = [...promotedNaturalPersonIds];
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET entity_kind = 'natural_person',
                is_natural_person = true,
                is_shell_candidate = false,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${promotedArr}::bigint[])
          `);
        }

        // 确保全表自然人标记四处严格同步一致
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.publication_assignee pa
          SET is_natural_person = true
          FROM patent.assignee_dict d
          WHERE pa.assignee_dict_id = d.id
            AND d.is_natural_person = true
            AND pa.is_natural_person = false
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.publication p
          SET has_natural_person_assignee = true
          WHERE p.has_natural_person_assignee = false
            AND EXISTS (
              SELECT 1
              FROM patent.publication_assignee pa
              WHERE pa.publication_number = p.publication_number
                AND pa.is_natural_person = true
            )
        `);
        await tx.$executeRaw(Prisma.sql`
          WITH np_anchors AS (
            SELECT DISTINCT ba0.publication_number
            FROM patent.benchmark_anchor ba0
            CROSS JOIN LATERAL unnest(ba0.assignee_dict_ids) AS aid
            JOIN patent.assignee_dict d
              ON d.id = aid
             AND d.is_natural_person = true
            WHERE ba0.has_natural_person_assignee = false
          )
          UPDATE patent.benchmark_anchor ba
          SET has_natural_person_assignee = true
          FROM np_anchors na
          WHERE ba.publication_number = na.publication_number
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8a-1. SQL 全表重算 assignee_dict 标量文献计数指标（拆分为独立单步事务以压低 2 GiB PG 容器 work_mem 峰值）
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH distinct_pa AS (
            SELECT DISTINCT
              pa.assignee_dict_id,
              pa.publication_number
            FROM patent.publication_assignee pa
          ),
          scalar_agg AS (
            SELECT
              dpa.assignee_dict_id,
              COUNT(*)::int AS total_pub_count,
              COUNT(DISTINCT COALESCE(NULLIF(p.family_id, ''), dpa.publication_number))::int AS family_count,
              COUNT(*) FILTER (
                WHERE COALESCE(p.filing_date, p.publication_date, 0) >= ${recentMinDate}
              )::int AS recent_pub_count,
              COUNT(*) FILTER (
                WHERE p.kind_code IS NOT NULL AND p.kind_code LIKE 'A1%'
              )::int AS a1_pub_count,
              MAX(COALESCE(p.filing_date, p.publication_date)) AS latest_filing_date
            FROM distinct_pa dpa
            JOIN patent.publication p ON p.publication_number = dpa.publication_number
            GROUP BY dpa.assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            total_pub_count = COALESCE(sa.total_pub_count, 0),
            family_count = COALESCE(sa.family_count, 0),
            recent_pub_count = COALESCE(sa.recent_pub_count, 0),
            a1_pub_count = COALESCE(sa.a1_pub_count, 0),
            latest_filing_date = sa.latest_filing_date,
            updated_at = CURRENT_TIMESTAMP
          FROM patent.assignee_dict d0
          LEFT JOIN scalar_agg sa ON sa.assignee_dict_id = d0.id
          WHERE d.id = d0.id
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8a-2. 单遍窗口聚合重算前 16 个高频原始名称变体（替代百万次相关子查询随机回表）
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH variant_ranked AS (
            SELECT
              assignee_dict_id,
              raw_name,
              ROW_NUMBER() OVER (
                PARTITION BY assignee_dict_id
                ORDER BY cnt DESC, raw_name ASC
              ) AS rn
            FROM (
              SELECT
                pa.assignee_dict_id,
                pa.assignee_name_raw AS raw_name,
                COUNT(*)::int AS cnt
              FROM patent.publication_assignee pa
              WHERE btrim(pa.assignee_name_raw) <> ''
              GROUP BY pa.assignee_dict_id, pa.assignee_name_raw
            ) g
          ),
          variants_agg AS (
            SELECT
              assignee_dict_id,
              array_agg(raw_name ORDER BY rn ASC) AS raw_variants
            FROM variant_ranked
            WHERE rn <= 16
            GROUP BY assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            raw_name_variants = va.raw_variants,
            updated_at = CURRENT_TIMESTAMP
          FROM variants_agg va
          WHERE d.id = va.assignee_dict_id
            AND array_length(va.raw_variants, 1) > 0
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8b. SQL 全表重算匿名发明人国家分布
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH distinct_pa AS (
            SELECT DISTINCT assignee_dict_id, publication_number
            FROM patent.publication_assignee
          ),
          inv_country_counts AS (
            SELECT
              dpa.assignee_dict_id,
              (elem->>'country_code')::text AS country_code,
              SUM((elem->>'inventor_count')::int)::int AS inventor_count
            FROM distinct_pa dpa
            JOIN patent.publication p ON p.publication_number = dpa.publication_number
            CROSS JOIN LATERAL jsonb_array_elements(p.inventor_countries) AS elem
            WHERE (elem->>'country_code') ~ '^[A-Z]{2}$'
              AND (elem->>'inventor_count')::int >= 1
            GROUP BY dpa.assignee_dict_id, (elem->>'country_code')
          ),
          inv_json_agg AS (
            SELECT
              icc.assignee_dict_id,
              jsonb_agg(
                jsonb_build_object(
                  'country_code', icc.country_code,
                  'inventor_count', icc.inventor_count
                )
                ORDER BY icc.inventor_count DESC, icc.country_code ASC
              ) AS inventor_countries
            FROM inv_country_counts icc
            GROUP BY icc.assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            inventor_countries = COALESCE(ija.inventor_countries, '[]'::jsonb),
            updated_at = CURRENT_TIMESTAMP
          FROM patent.assignee_dict d0
          LEFT JOIN inv_json_agg ija ON ija.assignee_dict_id = d0.id
          WHERE d.id = d0.id
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8c-1. SQL 全表重算 top_cpc_codes（独立事务并刷新心跳）
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH distinct_pa AS (
            SELECT DISTINCT assignee_dict_id, publication_number
            FROM patent.publication_assignee
          ),
          cpc_ranked AS (
            SELECT
              assignee_dict_id,
              code,
              ROW_NUMBER() OVER (PARTITION BY assignee_dict_id ORDER BY cnt DESC, code ASC) AS rn
            FROM (
              SELECT dpa.assignee_dict_id, code, COUNT(*)::int AS cnt
              FROM distinct_pa dpa
              JOIN patent.publication p ON p.publication_number = dpa.publication_number
              CROSS JOIN LATERAL unnest(p.cpc_codes) AS code
              GROUP BY dpa.assignee_dict_id, code
            ) s
          ),
          cpc_top AS (
            SELECT assignee_dict_id, array_agg(code ORDER BY rn ASC) AS top_cpc_codes
            FROM cpc_ranked
            WHERE rn <= 12
            GROUP BY assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            top_cpc_codes = COALESCE(ct.top_cpc_codes, '{}'::text[]),
            updated_at = CURRENT_TIMESTAMP
          FROM patent.assignee_dict d0
          LEFT JOIN cpc_top ct ON ct.assignee_dict_id = d0.id
          WHERE d.id = d0.id
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8c-2. SQL 全表重算 top_ipc_codes（独立事务并刷新心跳）
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH distinct_pa AS (
            SELECT DISTINCT assignee_dict_id, publication_number
            FROM patent.publication_assignee
          ),
          ipc_ranked AS (
            SELECT
              assignee_dict_id,
              code,
              ROW_NUMBER() OVER (PARTITION BY assignee_dict_id ORDER BY cnt DESC, code ASC) AS rn
            FROM (
              SELECT dpa.assignee_dict_id, code, COUNT(*)::int AS cnt
              FROM distinct_pa dpa
              JOIN patent.publication p ON p.publication_number = dpa.publication_number
              CROSS JOIN LATERAL unnest(p.ipc_codes) AS code
              GROUP BY dpa.assignee_dict_id, code
            ) s
          ),
          ipc_top AS (
            SELECT assignee_dict_id, array_agg(code ORDER BY rn ASC) AS top_ipc_codes
            FROM ipc_ranked
            WHERE rn <= 12
            GROUP BY assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            top_ipc_codes = COALESCE(it.top_ipc_codes, '{}'::text[]),
            updated_at = CURRENT_TIMESTAMP
          FROM patent.assignee_dict d0
          LEFT JOIN ipc_top it ON it.assignee_dict_id = d0.id
          WHERE d.id = d0.id
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8c-3. SQL 全表重算 primary_cpc_prefix_counts（独立事务并刷新心跳）
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH distinct_pa AS (
            SELECT DISTINCT assignee_dict_id, publication_number
            FROM patent.publication_assignee
          ),
          primary_effective AS (
            SELECT
              dpa.assignee_dict_id,
              dpa.publication_number,
              CASE
                WHEN array_length(p.primary_cpc_codes, 1) >= 1 THEN p.primary_cpc_codes
                WHEN array_length(p.cpc_codes, 1) >= 1 THEN ARRAY[p.cpc_codes[1]]
                ELSE '{}'::text[]
              END AS codes
            FROM distinct_pa dpa
            JOIN patent.publication p ON p.publication_number = dpa.publication_number
          ),
          primary_prefixes AS (
            SELECT DISTINCT
              pe.assignee_dict_id,
              pe.publication_number,
              pref.prefix
            FROM primary_effective pe
            CROSS JOIN LATERAL unnest(pe.codes) AS c
            CROSS JOIN LATERAL (
              VALUES
                (CASE WHEN length(c) >= 3 THEN substring(c from 1 for 3) ELSE NULL END),
                (CASE WHEN c ~ '^[A-HY][0-9]{2}[A-Z]' THEN substring(c from 1 for 4) ELSE NULL END),
                (CASE WHEN length(split_part(c, '/', 1)) >= 4 THEN split_part(c, '/', 1) ELSE NULL END)
            ) AS pref(prefix)
            WHERE pref.prefix IS NOT NULL
          ),
          primary_prefix_agg AS (
            SELECT
              assignee_dict_id,
              jsonb_object_agg(prefix, cnt) AS primary_cpc_prefix_counts
            FROM (
              SELECT assignee_dict_id, prefix, COUNT(*)::int AS cnt
              FROM primary_prefixes
              GROUP BY assignee_dict_id, prefix
            ) g
            GROUP BY assignee_dict_id
          )
          UPDATE patent.assignee_dict d
          SET
            primary_cpc_prefix_counts = COALESCE(ppa.primary_cpc_prefix_counts, '{}'::jsonb),
            updated_at = CURRENT_TIMESTAMP
          FROM patent.assignee_dict d0
          LEFT JOIN primary_prefix_agg ppa ON ppa.assignee_dict_id = d0.id
          WHERE d.id = d0.id
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 8d. 基于全表聚合后的发明人国家分布，补标离岸管辖地（LU/LI/MC 与 CH/NL/IE 软控股词）壳候选，再基于全表执行三步壳穿透
    const strictJurisdictions = [...SHELL_JURISDICTIONS_STRICT];
    const holdingJurisdictions = [...SHELL_JURISDICTIONS_HOLDING];
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          WITH inv_stats AS (
            SELECT
              d.id,
              SUM((elem->>'inventor_count')::int)::int AS total_cnt,
              SUM(
                CASE
                  WHEN (elem->>'country_code') <> d.resolved_country THEN (elem->>'inventor_count')::int
                  ELSE 0
                END
              )::int AS foreign_cnt
            FROM patent.assignee_dict d
            CROSS JOIN LATERAL jsonb_array_elements(d.inventor_countries) AS elem
            WHERE d.entity_kind = 'corporate'
              AND (
                d.resolved_country = ANY(${strictJurisdictions}::text[])
                OR (
                  d.resolved_country = ANY(${holdingJurisdictions}::text[])
                  AND d.name_norm ~ '(^|\s)(holdings?|international|ip|patents?|participations|finanziaria|beheer)(\s|$)'
                )
              )
            GROUP BY d.id
          )
          UPDATE patent.assignee_dict d
          SET
            is_shell_candidate = true,
            entity_kind = 'ip_holding_shell',
            updated_at = CURRENT_TIMESTAMP
          FROM inv_stats s
          WHERE d.id = s.id
            AND s.total_cnt >= 2
            AND (s.foreign_cnt::numeric / s.total_cnt::numeric) >= 0.6
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      },
      bulkAggTxOpts,
    );

    // 仅从数据库提取壳候选主体及其同 group_brand_stem 企业同伴（远小于全表，常驻内存极低）
    const shellAndPeerRows = await db.$queryRaw<
      Array<{
        id: bigint;
        name_norm: string;
        group_brand_stem: string;
        resolved_country: string;
        entity_kind: PatentEntityKind;
        is_shell_candidate: boolean;
        inventor_countries: unknown;
      }>
    >(Prisma.sql`
      WITH shell_stems AS (
        SELECT DISTINCT group_brand_stem
        FROM patent.assignee_dict
        WHERE entity_kind = 'ip_holding_shell' OR is_shell_candidate = true
      )
      SELECT
        d.id,
        d.name_norm,
        d.group_brand_stem,
        d.resolved_country,
        d.entity_kind,
        d.is_shell_candidate,
        d.inventor_countries
      FROM patent.assignee_dict d
      WHERE d.entity_kind = 'ip_holding_shell'
         OR d.is_shell_candidate = true
         OR (
           d.entity_kind = 'corporate'
           AND d.group_brand_stem IN (SELECT group_brand_stem FROM shell_stems)
         )
    `);

    let shellsPenetrated = 0;
    let shellsUnresolved = 0;

    if (shellAndPeerRows.length > 0) {
      const candidateIds = shellAndPeerRows.map((r) => Number(r.id));
      const familyRows = await db.$queryRaw<
        Array<{ assignee_dict_id: bigint; family_key: string }>
      >(Prisma.sql`
        SELECT DISTINCT
          pa.assignee_dict_id,
          p.family_id AS family_key
        FROM patent.publication_assignee pa
        JOIN patent.publication p ON p.publication_number = pa.publication_number
        WHERE pa.assignee_dict_id = ANY(${candidateIds}::bigint[])
          AND p.family_id IS NOT NULL
          AND p.family_id <> ''
      `);

      const coAssigneeRows = await db.$queryRaw<
        Array<{ shell_id: bigint; peer_id: bigint }>
      >(Prisma.sql`
        SELECT DISTINCT
          pa1.assignee_dict_id AS shell_id,
          pa2.assignee_dict_id AS peer_id
        FROM patent.publication_assignee pa1
        JOIN patent.publication_assignee pa2
          ON pa1.publication_number = pa2.publication_number
          AND pa1.assignee_dict_id <> pa2.assignee_dict_id
        WHERE pa1.assignee_dict_id = ANY(${candidateIds}::bigint[])
          AND pa2.assignee_dict_id = ANY(${candidateIds}::bigint[])
      `);

      await refreshSyncRunHeartbeat(db, activeSyncId);

      const familiesById = new Map<number, Set<string>>();
      for (const fr of familyRows) {
        const id = Number(fr.assignee_dict_id);
        let set = familiesById.get(id);
        if (!set) {
          set = new Set();
          familiesById.set(id, set);
        }
        if (set.size < 2_000) set.add(fr.family_key);
      }

      const coAssigneesById = new Map<number, Set<number>>();
      for (const cr of coAssigneeRows) {
        const sid = Number(cr.shell_id);
        let set = coAssigneesById.get(sid);
        if (!set) {
          set = new Set();
          coAssigneesById.set(sid, set);
        }
        set.add(Number(cr.peer_id));
      }

      const shellFirstTokens = [
        ...new Set(
          shellAndPeerRows
            .filter((r) => r.entity_kind === 'ip_holding_shell' || r.is_shell_candidate)
            .map((r) => r.group_brand_stem.split(' ')[0]!)
            .filter(Boolean),
        ),
      ];

      let registryCandidates: RegistryEntityCandidate[] = [];
      if (shellFirstTokens.length > 0) {
        try {
          const regRows = await db.$queryRaw<
            Array<{
              scheme: string;
              name: string;
              name_norm: string;
              country: string;
              city: string | null;
            }>
          >(Prisma.sql`
            SELECT scheme, name, name_norm, country, city
            FROM public.registry_entity
            WHERE status = 'ACTIVE'
              AND withdrawn_at IS NULL
              AND lower(split_part(name_norm, ' ', 1)) = ANY(${shellFirstTokens}::text[])
            ORDER BY country ASC, name_norm ASC, reg_number ASC
            LIMIT 5000
          `);
          registryCandidates = regRows.map((r) => ({
            jurisdiction: r.scheme,
            name: r.name,
            nameNorm: r.name_norm,
            country: r.country.trim().toUpperCase(),
            city: r.city,
          }));
        } catch (regErr) {
          console.warn(
            JSON.stringify({
              event: 'PATENT_REGISTRY_LOOKUP_WARN',
              message:
                regErr instanceof Error
                  ? regErr.message.slice(0, 300)
                  : String(regErr).slice(0, 300),
            }),
          );
          registryCandidates = [];
        }
      }

      const shellInputs: ShellPenetrationAssigneeInput[] = shellAndPeerRows.map((r) => {
        const id = Number(r.id);
        const invArr = Array.isArray(r.inventor_countries)
          ? (r.inventor_countries as InventorCountryCount[])
          : [];
        return {
          id,
          nameNorm: r.name_norm,
          groupBrandStem: r.group_brand_stem,
          resolvedCountry: r.resolved_country,
          entityKind: r.entity_kind,
          isShellCandidate: r.is_shell_candidate,
          familyIds: familiesById.get(id) ?? new Set(),
          coAssigneeIds: coAssigneesById.get(id) ?? new Set(),
          inventorCountries: invArr,
        };
      });

      const penetrations = resolveShellPenetrations(shellInputs, registryCandidates);
      const penEntries = [...penetrations.values()];
      for (const pen of penEntries) {
        if (pen.shellUnresolved) shellsUnresolved += 1;
        else shellsPenetrated += 1;
      }

      for (let offset = 0; offset < penEntries.length; offset += batchSize) {
        const slice = penEntries.slice(offset, offset + batchSize);
        const penPayload = JSON.stringify(
          slice.map((pen) => ({
            id: pen.assigneeId,
            inferred_operating_country: pen.inferredOperatingCountry,
            secondary_operating_country: pen.secondaryOperatingCountry,
            shell_penetration_method: pen.shellPenetrationMethod,
            shell_unresolved: pen.shellUnresolved,
            operating_assignee_dict_id: pen.operatingAssigneeDictId,
            co_assignee_dict_ids: pen.coAssigneeDictIds,
            matched_registry_jurisdiction: pen.matchedRegistryJurisdiction,
            matched_registry_entity_name: pen.matchedRegistryEntityName,
            matched_registry_city: pen.matchedRegistryCity,
          })),
        );

        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict AS d
            SET
              inferred_operating_country = r.inferred_operating_country,
              secondary_operating_country = r.secondary_operating_country,
              shell_penetration_method = r.shell_penetration_method,
              shell_unresolved = r.shell_unresolved,
              operating_assignee_dict_id = r.operating_assignee_dict_id,
              co_assignee_dict_ids = r.co_assignee_dict_ids,
              matched_registry_jurisdiction = r.matched_registry_jurisdiction,
              matched_registry_entity_name = r.matched_registry_entity_name,
              matched_registry_city = r.matched_registry_city,
              updated_at = CURRENT_TIMESTAMP
            FROM jsonb_to_recordset(${penPayload}::jsonb) AS r(
              id bigint,
              inferred_operating_country varchar(2),
              secondary_operating_country varchar(2),
              shell_penetration_method text,
              shell_unresolved boolean,
              operating_assignee_dict_id bigint,
              co_assignee_dict_ids bigint[],
              matched_registry_jurisdiction varchar(16),
              matched_registry_entity_name text,
              matched_registry_city text
            )
            WHERE d.id = r.id
          `);
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.sync_run
            SET heartbeat_at = clock_timestamp()
            WHERE id = ${activeSyncId}::uuid
          `);
        });
      }
    }

    // 8e. 全量清空重灌模式下，先用 SKIP_LOCKED 回收 assignee_dict 多轮全表 UPDATE 死元组，再逐条恢复 Stage B 二级索引并刷新心跳
    if (opts.clearsUnloggedData) {
      await db.$executeRaw(Prisma.sql`VACUUM (SKIP_LOCKED) patent.assignee_dict`);
      await refreshSyncRunHeartbeat(db, activeSyncId);
      if (stageBIndexes.length > 0) {
        await buildCapturedBulkIndexesStrict(db, stageBIndexes, activeSyncId);
      }
    }

    // 9. 属主连接在带锁超时事务内执行 ANALYZE 刷新统计信息，并每步刷新心跳
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.assignee_dict`);
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.publication`);
    await refreshSyncRunHeartbeat(db, activeSyncId);
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.publication_assignee`);
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.publication_inventor`);
    await refreshSyncRunHeartbeat(db, activeSyncId);
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.benchmark_anchor`);
    await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.citation_edge`);
    await refreshSyncRunHeartbeat(db, activeSyncId);

    const countAndWatermarks = await db.$queryRaw<
      Array<{
        dict_count: number;
        pub_count: number;
        pa_count: number;
        pi_count: number;
        bench_count: number;
        edge_count: number;
        min_pub_date: number | null;
        max_pub_date: number | null;
      }>
    >(Prisma.sql`
      SELECT
        (SELECT COUNT(*)::int FROM patent.assignee_dict) AS dict_count,
        (SELECT COUNT(*)::int FROM patent.publication) AS pub_count,
        (SELECT COUNT(*)::int FROM patent.publication_assignee) AS pa_count,
        (SELECT COUNT(*)::int FROM patent.publication_inventor) AS pi_count,
        (SELECT COUNT(*)::int FROM patent.benchmark_anchor) AS bench_count,
        (SELECT COUNT(*)::int FROM patent.citation_edge) AS edge_count,
        (SELECT MIN(publication_date) FROM patent.publication) AS min_pub_date,
        (SELECT MAX(publication_date) FROM patent.publication) AS max_pub_date
    `);
    const cw = countAndWatermarks[0];
    const assigneeDictCount = cw?.dict_count ?? 0;
    const finalFromWatermark =
      initialFromWatermark ?? cw?.min_pub_date ?? null;
    const finalToWatermark =
      initialToWatermark ?? cw?.max_pub_date ?? null;

    // S5 修复：清空重灌时直接取 6 张表实际落库精确总行数；增量时取各批实际影响行数与字典总数之和
    const totalImportedRows = opts.clearsUnloggedData
      ? (cw?.pub_count ?? 0) +
        (cw?.pa_count ?? 0) +
        (cw?.pi_count ?? 0) +
        assigneeDictCount +
        (cw?.bench_count ?? 0) +
        (cw?.edge_count ?? 0)
      : publicationsLoaded +
        publicationAssigneesLoaded +
        publicationInventorsLoaded +
        assigneeDictCount +
        benchmarkAnchorsLoaded +
        citationEdgesLoaded;

    // M2 修复：发布哨兵前逐条比对当前有效二级索引集合与启动时捕获集合（表名、索引名、pg_get_indexdef 全文及 indisvalid），不一致拒绝发布
    const liveSecondaryNow = await fetchLiveSecondaryIndexes(db);
    const managedTableArray = [...MANAGED_PATENT_DATA_TABLES];
    const invalidAnyRows = await db.$queryRaw<Array<{ invalid_cnt: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS invalid_cnt
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'patent'
        AND t.relname = ANY(${managedTableArray}::text[])
        AND NOT ix.indisvalid
    `);
    if ((invalidAnyRows[0]?.invalid_cnt ?? 0) > 0) {
      throw new Error(
        `PATENT_IMPORT_INVALID_INDEXES_PRESENT: found ${invalidAnyRows[0]?.invalid_cnt} invalid indexes on managed patent tables`,
      );
    }

    if (opts.clearsUnloggedData || resolvedIndexPlan.hasUnrecoveredPriorManifest) {
      const expectedSorted = [...targetSecondaryIndexes].sort((a, b) =>
        a.indexname.localeCompare(b.indexname),
      );
      const actualValidSorted = liveSecondaryNow
        .filter((r) => r.indisvalid)
        .sort((a, b) => a.indexname.localeCompare(b.indexname));

      const mismatchReasons: string[] = [];
      const expectedByName = new Map(expectedSorted.map((s) => [s.indexname, s]));
      const actualByName = new Map(actualValidSorted.map((s) => [s.indexname, s]));

      for (const [name, exp] of expectedByName.entries()) {
        const act = actualByName.get(name);
        if (!act) {
          mismatchReasons.push(`missing:${name}`);
        } else if (act.tablename !== exp.tablename || act.indexdef !== exp.indexdef) {
          mismatchReasons.push(`def_drift:${name}`);
        }
      }
      for (const name of actualByName.keys()) {
        if (!expectedByName.has(name)) {
          mismatchReasons.push(`unexpected:${name}`);
        }
      }
      if (mismatchReasons.length > 0) {
        throw new Error(
          `PATENT_IMPORT_INDEXES_INCOMPLETE: live valid secondary indexes do not match captured set (${mismatchReasons.slice(0, 12).join(', ')})`,
        );
      }
    }

    const succeededNotes = opts.clearsUnloggedData
      ? formatSyncRunNotesWithManifest(baseNotes, {
          version: 1,
          capturedFrom: resolvedIndexPlan.capturedFrom,
          restored: true,
          indexes: targetSecondaryIndexes,
        })
      : undefined;

    // 10. 在**同一事务**内校验 6 张业务数据表非空，写入 data_generation 哨兵并置 sync_run SUCCEEDED + data_ready=true
    await runAsPatentImportWriter(db, async (tx) => {
      const checkNonEmpty = await tx.$queryRaw<Array<{ all_present: boolean }>>(
        Prisma.sql`
          SELECT (
            EXISTS (SELECT 1 FROM patent.publication LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.publication_assignee LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.publication_inventor LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.assignee_dict LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.citation_edge LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.benchmark_anchor LIMIT 1)
          ) AS all_present
        `,
      );
      if (!checkNonEmpty[0]?.all_present) {
        throw new Error(
          'PATENT_IMPORT_INCOMPLETE_TABLES: one or more of the 6 UNLOGGED data tables is empty; refusing to publish data_generation sentinel',
        );
      }

      await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO patent.data_generation (singleton, sync_run_id, snapshot_tag, published_at)
        VALUES (true, ${activeSyncId}::uuid, ${opts.snapshotTag}, clock_timestamp())
      `);
      if (succeededNotes !== undefined) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET status = 'SUCCEEDED',
              imported_row_count = ${BigInt(totalImportedRows)},
              watermark_from_date = COALESCE(${finalFromWatermark}, watermark_from_date),
              watermark_to_date = COALESCE(${finalToWatermark}, watermark_to_date),
              notes = ${succeededNotes},
              data_ready = true,
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      } else {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET status = 'SUCCEEDED',
              imported_row_count = ${BigInt(totalImportedRows)},
              watermark_from_date = COALESCE(${finalFromWatermark}, watermark_from_date),
              watermark_to_date = COALESCE(${finalToWatermark}, watermark_to_date),
              data_ready = true,
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      }
    });

    return {
      syncRunId: activeSyncId,
      snapshotTag: opts.snapshotTag,
      publicationsLoaded: opts.clearsUnloggedData ? (cw?.pub_count ?? publicationsLoaded) : publicationsLoaded,
      publicationAssigneesLoaded: opts.clearsUnloggedData ? (cw?.pa_count ?? publicationAssigneesLoaded) : publicationAssigneesLoaded,
      publicationInventorsLoaded: opts.clearsUnloggedData ? (cw?.pi_count ?? publicationInventorsLoaded) : publicationInventorsLoaded,
      assigneeDictCount,
      benchmarkAnchorsLoaded: opts.clearsUnloggedData ? (cw?.bench_count ?? benchmarkAnchorsLoaded) : benchmarkAnchorsLoaded,
      citationEdgesLoaded: opts.clearsUnloggedData ? (cw?.edge_count ?? citationEdgesLoaded) : citationEdgesLoaded,
      shellsPenetrated,
      shellsUnresolved,
      staleRunsClosed,
    };
  } catch (err) {
    const baseErrMsg = err instanceof Error ? err.message : String(err);
    const cleanupDiagParts: string[] = [];
    let failedNotes: string | undefined;

    if (opts.clearsUnloggedData) {
      // M1 + S3 修复：
      //  1) 仅当本次 sync_run 仍是最新运行记录时才尝试 TRUNCATE，防止残留子进程清空后续新运行的数据；
      //  2) TRUNCATE 失败必须打结构化错误日志并记入诊断，绝不静默吞错；
      //  3) 二级索引逐个独立尽力恢复（单个失败记录后继续恢复后续索引），未恢复的索引名写入日志与 sync_run.error_detail。
      try {
        await runAsPatentImportWriter(db, async (tx) => {
          await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '5s'`);
          await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
          const latestCheck = await tx.$queryRaw<Array<{ is_latest: boolean }>>(Prisma.sql`
            SELECT (
              (SELECT s.id FROM patent.sync_run s ORDER BY s.started_at DESC LIMIT 1) = ${activeSyncId}::uuid
            ) AS is_latest
          `);
          if (latestCheck[0]?.is_latest) {
            await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
            await tx.$executeRaw(Prisma.sql`
              TRUNCATE TABLE
                patent.publication_inventor,
                patent.publication_assignee,
                patent.citation_edge,
                patent.benchmark_anchor,
                patent.publication,
                patent.assignee_dict
            `);
          } else {
            console.warn(
              JSON.stringify({
                event: 'PATENT_IMPORT_CLEANUP_TRUNCATE_SKIPPED_NEWER_RUN',
                syncRunId: activeSyncId,
              }),
            );
          }
        });
      } catch (truncErr) {
        const truncMsg = (
          truncErr instanceof Error ? truncErr.message : String(truncErr)
        ).slice(0, 240);
        cleanupDiagParts.push(`CLEANUP_TRUNCATE_FAILED: ${truncMsg}`);
        console.error(
          JSON.stringify({
            event: 'PATENT_IMPORT_CLEANUP_TRUNCATE_FAILED',
            syncRunId: activeSyncId,
            error: truncMsg,
          }),
        );
      }

      const restoreFailures = await restoreCapturedBulkIndexesBestEffort(
        db,
        targetSecondaryIndexes,
      );
      if (restoreFailures.length > 0) {
        const unrestoredNames = restoreFailures.map((f) => f.name);
        cleanupDiagParts.unshift(
          `UNRESTORED_INDEXES(${unrestoredNames.length}): ${unrestoredNames.join(',')}`,
        );
        console.error(
          JSON.stringify({
            event: 'PATENT_IMPORT_INDEX_RESTORE_INCOMPLETE',
            syncRunId: activeSyncId,
            unrestoredCount: restoreFailures.length,
            unrestoredIndexes: unrestoredNames,
            failures: restoreFailures,
          }),
        );
        failedNotes = formatSyncRunNotesWithManifest(baseNotes, {
          version: 1,
          capturedFrom: resolvedIndexPlan.capturedFrom,
          restored: false,
          indexes: targetSecondaryIndexes,
          unrestoredIndexes: unrestoredNames,
        });
      } else {
        failedNotes = formatSyncRunNotesWithManifest(baseNotes, {
          version: 1,
          capturedFrom: resolvedIndexPlan.capturedFrom,
          restored: true,
          indexes: targetSecondaryIndexes,
        });
      }
    }

    const normalizedBaseErr = baseErrMsg.replace(/\s+/gu, ' ').trim();
    const combinedErrDetail = [...cleanupDiagParts, normalizedBaseErr].join('; ').slice(0, 1_500);
    await runAsPatentImportWriter(db, async (tx) => {
      if (opts.clearsUnloggedData) {
        const latestCheck = await tx.$queryRaw<Array<{ is_latest: boolean }>>(Prisma.sql`
          SELECT (
            (SELECT s.id FROM patent.sync_run s ORDER BY s.started_at DESC LIMIT 1) = ${activeSyncId}::uuid
          ) AS is_latest
        `);
        if (latestCheck[0]?.is_latest) {
          await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
        }
      }
      if (failedNotes !== undefined) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET status = 'FAILED',
              error_detail = ${combinedErrDetail},
              notes = ${failedNotes},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      } else {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET status = 'FAILED',
              error_detail = ${combinedErrDetail},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      }
    }).catch((updateErr) => {
      console.error(
        JSON.stringify({
          event: 'PATENT_IMPORT_SYNC_RUN_FAIL_UPDATE_ERROR',
          syncRunId: activeSyncId,
          error: updateErr instanceof Error ? updateErr.message : String(updateErr),
        }),
      );
    });
    throw err;
  }
}

/**
 * 首抽落库后按 §4.5 导出 200 家真实专利申请人分层样本（按集团词干 group_brand_stem 隔离切分
 * 100 开发集 / 100 盲测留出集），供主控验收使用。
 */
export async function exportStratifiedAssigneeSample(
  db: PrismaClient,
  outputPath: string,
): Promise<{ total: number; devCount: number; holdoutCount: number }> {
  const nonEnLegal = await db.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
    SELECT id::int AS id, name_norm, resolved_country, group_brand_stem, legal_form_code,
           entity_kind, is_natural_person, is_shell_candidate, inferred_operating_country,
           shell_penetration_method, raw_name_variants, inventor_countries
    FROM patent.assignee_dict
    WHERE entity_kind = 'corporate'
      AND legal_form_code IN (
        'gmbh & co. kg', 'se & co. kg', 's.a r.l.', 's.a.s.', 's.p.a.', 's.r.l.',
        's.a. de c.v.', 's. de r.l. de c.v.', 'sp. z o.o.', 'b.v.', 'kabushiki kaisha', 's.coop.'
      )
    ORDER BY total_pub_count DESC, id ASC
    LIMIT 80
  `);

  const shells = await db.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
    SELECT id::int AS id, name_norm, resolved_country, group_brand_stem, legal_form_code,
           entity_kind, is_natural_person, is_shell_candidate, inferred_operating_country,
           shell_penetration_method, raw_name_variants, inventor_countries
    FROM patent.assignee_dict
    WHERE entity_kind = 'ip_holding_shell'
    ORDER BY total_pub_count DESC, id ASC
    LIMIT 50
  `);

  const homonyms = await db.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
    SELECT d.id::int AS id, d.name_norm, d.resolved_country, d.group_brand_stem, d.legal_form_code,
           entity_kind, is_natural_person, is_shell_candidate, inferred_operating_country,
           shell_penetration_method, raw_name_variants, inventor_countries
    FROM patent.assignee_dict d
    WHERE d.entity_kind = 'corporate'
      AND EXISTS (
        SELECT 1 FROM patent.assignee_dict d2
        WHERE d2.group_brand_stem = d.group_brand_stem
          AND d2.id <> d.id
      )
    ORDER BY d.total_pub_count DESC, d.id ASC
    LIMIT 40
  `);

  const nonCorp = await db.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
    SELECT id::int AS id, name_norm, resolved_country, group_brand_stem, legal_form_code,
           entity_kind, is_natural_person, is_shell_candidate, inferred_operating_country,
           shell_penetration_method, raw_name_variants, inventor_countries
    FROM patent.assignee_dict
    WHERE entity_kind IN ('university_institute', 'natural_person')
    ORDER BY total_pub_count DESC, id ASC
    LIMIT 30
  `);

  const dedup = new Map<number, Record<string, unknown>>();
  for (const [stratum, list] of [
    ['non_english_compound_legal', nonEnLegal],
    ['ip_holding_shell', shells],
    ['homonym_or_multi_entity_stem', homonyms],
    ['university_or_natural_person', nonCorp],
  ] as const) {
    for (const row of list) {
      const id = Number(row.id);
      if (!dedup.has(id)) {
        dedup.set(id, { stratum, ...row });
      }
    }
  }

  const stemBucket = new Map<string, 'dev' | 'holdout'>();
  let devCount = 0;
  let holdoutCount = 0;
  const lines: string[] = [];

  for (const item of dedup.values()) {
    const stem = String(item.group_brand_stem ?? '');
    let split = stemBucket.get(stem);
    if (!split) {
      split = devCount <= holdoutCount ? 'dev' : 'holdout';
      stemBucket.set(stem, split);
    }
    if (split === 'dev') devCount += 1;
    else holdoutCount += 1;
    lines.push(JSON.stringify({ split, ...item }));
  }

  writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  return { total: dedup.size, devCount, holdoutCount };
}
