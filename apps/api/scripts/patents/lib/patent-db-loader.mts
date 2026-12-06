/**
 * P0 专利快照离线分批入库器（供受控导入器与一键 Parquet 重建脚本共用，零 BigQuery 依赖）。
 *
 * 严格遵守《P0 专利本地子集与名称归一技术规格》§3.4、§4.2、§4.3 与 §6.3：
 *  1. 强制校验管理连接（拒绝 app_user 与在线服务登录名；默认拒绝 6432 连接池端口，要求直连 PG 5432）；
 *  2. 全部写入事务内执行 `SET LOCAL ROLE patent_import_writer` 与 `SET LOCAL maintenance_work_mem = '256MB'`；
 *  3. 100% 参数化 `Prisma.sql` + `jsonb_to_recordset(${payload}::jsonb)` 批量落库（无 $executeRawUnsafe）；
 *  4. 清空式任务先删除 `patent.data_generation` 哨兵并写 `sync_run(status='REBUILDING', clears_unlogged_data=true)`，
 *     每批刷新 `heartbeat_at`，仅当 6 张 UNLOGGED 业务数据表全部非空就绪后，才在**同一事务**内写入
 *     `patent.data_generation` 与 `sync_run(status='SUCCEEDED', data_ready=true)`；中途异常确保哨兵缺席。
 */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  computePrimaryPrefixCounts,
  extractClassificationPrefixes,
  normalizeClassificationCode,
} from '../../../src/patents/cpc-prefix-utils';
import {
  harmonizePersonPatentName,
  normalizePatentAssignee,
  resolveShellPenetrations,
  type InventorCountryCount,
  type PatentEntityKind,
  type RegistryEntityCandidate,
  type ShellPenetrationAssigneeInput,
} from '../../../src/patents/patent-name-normalizer';
import {
  readParquetRowGroups,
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

export interface ValidateAdminUrlOptions {
  readonly allowPooledPort?: boolean;
}

export function assertPatentImportDatabaseUrl(
  rawUrl: string | undefined,
  options: ValidateAdminUrlOptions = {},
): string {
  if (!rawUrl?.trim()) {
    throw new Error(
      'PATENT_IMPORT_DATABASE_URL_REQUIRED: set PATENT_IMPORT_DATABASE_URL (or DATABASE_URL) to direct PG 5432 admin URL',
    );
  }
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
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

async function applyImportWriterSessionSettings(tx: PrismaTx): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '10s'`);
  await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '300s'`);
  await tx.$executeRaw(Prisma.sql`SET LOCAL maintenance_work_mem = '256MB'`);
  await tx.$executeRaw(Prisma.sql`SET LOCAL work_mem = '32MB'`);
  await tx.$executeRaw(Prisma.sql`SET LOCAL ROLE patent_import_writer`);
}

export async function runAsPatentImportWriter<T>(
  db: PrismaClient,
  fn: (tx: PrismaTx) => Promise<T>,
): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await applyImportWriterSessionSettings(tx);
      return fn(tx);
    },
    { maxWait: 15_000, timeout: 300_000 },
  );
}

interface AssigneePortfolioStats {
  id: number;
  nameNorm: string;
  nameNormAsciiFold: string | null;
  resolvedCountry: string;
  blockingKey: string;
  groupBrandStem: string;
  legalFormCode: string | null;
  hasLegalForm: boolean;
  entityKind: PatentEntityKind;
  isNaturalPerson: boolean;
  isShellCandidate: boolean;
  rawNameVariants: Set<string>;
  totalPubCount: number;
  familyIdsSample: Set<string>;
  recentPubCount: number;
  a1PubCount: number;
  latestFilingDate: number | null;
  cpcCounts: Map<string, number>;
  ipcCounts: Map<string, number>;
  primaryPrefixCounts: Record<string, number>;
  inventorCountryCounts: Map<string, number>;
  coAssigneeIds: Set<number>;
}

export interface LoadSnapshotsOptions {
  readonly db: PrismaClient;
  readonly mainSnapshotDir: string;
  readonly benchmarkSnapshotDir?: string | null;
  readonly snapshotTag: string;
  readonly jobKind: 'INITIAL_FULL' | 'MONTHLY_INCREMENTAL' | 'PARQUET_REBUILD';
  readonly clearsUnloggedData: boolean;
  readonly executedBy: string;
  readonly existingSyncRunId?: string | null;
  readonly dryRunBytes?: bigint | null;
  readonly maximumBytesBilled?: bigint | null;
  readonly bytesBilled?: bigint | null;
  readonly projectMonthBytesBefore?: bigint | null;
  readonly bqJobId?: string | null;
  readonly watermarkFromDate?: number | null;
  readonly watermarkToDate?: number | null;
  readonly batchSize?: number;
  readonly recentMinDate?: number;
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
}

function listMatchingParquetFiles(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.parquet'))
    .sort()
    .map((f) => join(dir, f));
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

function topKeysByCount(map: Map<string, number>, limit: number): string[] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k]) => k);
}

export async function loadSnapshotsIntoDatabase(
  opts: LoadSnapshotsOptions,
): Promise<LoadSnapshotsSummary> {
  const { db, mainSnapshotDir } = opts;
  const batchSize = Math.min(Math.max(Math.floor(opts.batchSize ?? 1_000), 50), 5_000);
  const recentMinDate = opts.recentMinDate ?? 20240101;
  const executedBy = sanitizeExecutedBy(opts.executedBy);
  const billingMonth = currentBillingMonth();

  // 1. 校验快照 SHA256SUMS 完整性
  verifySnapshotManifest(mainSnapshotDir);
  if (opts.benchmarkSnapshotDir && opts.benchmarkSnapshotDir !== mainSnapshotDir) {
    verifySnapshotManifest(opts.benchmarkSnapshotDir);
  }

  const pubFiles = listMatchingParquetFiles(mainSnapshotDir, 'publication');
  const citFiles = listMatchingParquetFiles(mainSnapshotDir, 'citation_edge');
  const benchDir = opts.benchmarkSnapshotDir || mainSnapshotDir;
  const benchFiles = listMatchingParquetFiles(benchDir, 'benchmark_anchor');

  if (pubFiles.length === 0) {
    throw new Error(`PATENT_SNAPSHOT_NO_PUBLICATION_PARQUET: ${mainSnapshotDir}`);
  }

  // 2. 验证连接身份不是 app_user
  const connInfo = await db.$queryRaw<
    Array<{ session_user: string; can_set_writer: boolean }>
  >(Prisma.sql`
    SELECT
      session_user::text AS session_user,
      pg_has_role(session_user, 'patent_import_writer', 'USAGE')
        OR (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) AS can_set_writer
  `);
  if (!connInfo[0] || connInfo[0].session_user === 'app_user' || !connInfo[0].can_set_writer) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_ASSUME_WRITER: session_user=${connInfo[0]?.session_user ?? 'unknown'}`,
    );
  }

  // 3. 创建或切换 sync_run 记录，若 clearsUnloggedData=true 先删哨兵并清空 6 张业务 UNLOGGED 表
  let syncRunId = opts.existingSyncRunId ?? null;
  await runAsPatentImportWriter(db, async (tx) => {
    const targetStatus = opts.clearsUnloggedData ? 'REBUILDING' : 'RUNNING';
    if (!syncRunId) {
      const created = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO patent.sync_run (
          job_kind, target_scope, billing_month, status, clears_unlogged_data,
          snapshot_tag, watermark_from_date, watermark_to_date,
          dry_run_bytes, maximum_bytes_billed, bytes_billed, project_month_bytes_before,
          bq_job_id, executed_by, started_at, heartbeat_at
        )
        VALUES (
          ${opts.jobKind},
          'all',
          ${billingMonth},
          ${targetStatus},
          ${opts.clearsUnloggedData},
          ${opts.snapshotTag},
          ${opts.watermarkFromDate ?? null},
          ${opts.watermarkToDate ?? null},
          ${opts.dryRunBytes ?? null},
          ${opts.maximumBytesBilled ?? null},
          ${opts.bytesBilled ?? null},
          ${opts.projectMonthBytesBefore ?? null},
          ${opts.bqJobId ?? null},
          ${executedBy},
          clock_timestamp(),
          clock_timestamp()
        )
        RETURNING id::text AS id
      `);
      syncRunId = created[0]!.id;
    } else {
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET status = ${targetStatus},
            clears_unlogged_data = ${opts.clearsUnloggedData},
            snapshot_tag = ${opts.snapshotTag},
            bytes_billed = COALESCE(${opts.bytesBilled ?? null}, bytes_billed),
            bq_job_id = COALESCE(${opts.bqJobId ?? null}, bq_job_id),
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
  const statsByDictKey = new Map<string, AssigneePortfolioStats>();
  const statsById = new Map<number, AssigneePortfolioStats>();

  let publicationsLoaded = 0;
  let publicationAssigneesLoaded = 0;
  let publicationInventorsLoaded = 0;
  let benchmarkAnchorsLoaded = 0;
  let citationEdgesLoaded = 0;

  try {
    // 4. 流式装载 publication + publication_assignee + publication_inventor + assignee_dict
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
    let pendingNewDictSpecs: Array<{
      dictKey: string;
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
      raw_name_variants: string[];
    }> = [];
    const queuedDictKeys = new Set<string>();

    const flushPublicationBatch = async (): Promise<void> => {
      if (pendingPubs.length === 0) return;
      const pubsBatch = pendingPubs;
      const invBatch = pendingInventors;
      const paRawBatch = pendingPubAssignees;
      const newDictBatch = pendingNewDictSpecs;

      pendingPubs = [];
      pendingInventors = [];
      pendingPubAssignees = [];
      pendingNewDictSpecs = [];
      queuedDictKeys.clear();

      await runAsPatentImportWriter(db, async (tx) => {
        if (newDictBatch.length > 0) {
          const dictPayload = JSON.stringify(
            newDictBatch.map(({ dictKey: _dk, ...rest }) => rest),
          );
          const insertedDicts = await tx.$queryRaw<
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
            ON CONFLICT (name_norm, resolved_country) DO UPDATE
              SET updated_at = CURRENT_TIMESTAMP
            RETURNING id, name_norm, resolved_country
          `);
          for (const row of insertedDicts) {
            const key = `${row.name_norm}::${row.resolved_country}`;
            const st = statsByDictKey.get(key);
            if (st) {
              st.id = Number(row.id);
              statsById.set(st.id, st);
            }
          }
        }

        const pubsPayload = JSON.stringify(pubsBatch);
        await tx.$executeRaw(Prisma.sql`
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
            publication_date = EXCLUDED.publication_date,
            filing_date = EXCLUDED.filing_date,
            grant_date = EXCLUDED.grant_date,
            title_text = EXCLUDED.title_text,
            abstract_snippet = EXCLUDED.abstract_snippet,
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
        publicationsLoaded += pubsBatch.length;

        if (paRawBatch.length > 0) {
          // 记录共申请人 ID 供壳穿透第一步使用
          const pubToIds = new Map<string, number[]>();
          const resolvedPaRows = paRawBatch.map((pa) => {
            const st = statsByDictKey.get(pa.dictKey);
            if (!st || !st.id) {
              throw new Error(`PATENT_ASSIGNEE_DICT_ID_MISSING: ${pa.dictKey}`);
            }
            const list = pubToIds.get(pa.publication_number) ?? [];
            list.push(st.id);
            pubToIds.set(pa.publication_number, list);
            return {
              publication_number: pa.publication_number,
              assignee_seq: pa.assignee_seq,
              assignee_dict_id: st.id,
              assignee_source: pa.assignee_source,
              assignee_name_raw: pa.assignee_name_raw,
              assignee_country_raw: pa.assignee_country_raw,
              is_natural_person: pa.is_natural_person,
              publication_date: pa.publication_date,
              filing_date: pa.filing_date,
            };
          });
          for (const ids of pubToIds.values()) {
            if (ids.length > 1) {
              for (const idA of ids) {
                const stA = statsById.get(idA);
                if (!stA) continue;
                for (const idB of ids) {
                  if (idA !== idB && stA.coAssigneeIds.size < 64) {
                    stA.coAssigneeIds.add(idB);
                  }
                }
              }
            }
          }

          const paPayload = JSON.stringify(resolvedPaRows);
          await tx.$executeRaw(Prisma.sql`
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
              is_natural_person = EXCLUDED.is_natural_person
          `);
          publicationAssigneesLoaded += resolvedPaRows.length;
        }

        if (invBatch.length > 0) {
          const invPayload = JSON.stringify(invBatch);
          await tx.$executeRaw(Prisma.sql`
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
          publicationInventorsLoaded += invBatch.length;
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
          for (let idx = 0; idx < rawInventors.length; idx += 1) {
            const inv = rawInventors[idx]!;
            const rawStr = inv.name_raw?.trim() || null;
            const harmInput = inv.name_harmonized?.trim() || null;
            const harmonized = harmonizePersonPatentName(rawStr, harmInput);
            if (!rawStr && !harmonized) continue;

            if (harmonized) {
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

          // 合并谐调申请人与未覆盖的扉页原始申请人（保留当地运营子公司原名）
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
                country: pubCountry.length === 2 && pubCountry !== 'EP' && pubCountry !== 'WO' ? pubCountry : '',
                source: 'raw_front_page',
              });
            }
          } else {
            const harmStems = new Set(
              assigneesHarmonized.map((ah) =>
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
            const matchesInventor = Boolean(
              personProbe &&
                (inventorNormSet.has(personProbe.nameNorm) ||
                  (personProbe.nameNormAsciiFold &&
                    inventorNormSet.has(personProbe.nameNormAsciiFold))),
            );

            const norm = normalizePatentAssignee(entry.rawName, {
              countryCode: entry.country,
              isSelfAssigned,
              matchesPublicationInventor: matchesInventor,
              inventorCountries,
            });
            if (norm.isNaturalPerson) {
              hasNaturalPersonAssignee = true;
            }

            const dictKey = `${norm.nameNorm}::${norm.resolvedCountry}`;
            if (seenSeqKeys.has(dictKey)) continue;
            seenSeqKeys.add(dictKey);

            let stats = statsByDictKey.get(dictKey);
            if (!stats) {
              stats = {
                id: 0,
                nameNorm: norm.nameNorm,
                nameNormAsciiFold: norm.nameNormAsciiFold,
                resolvedCountry: norm.resolvedCountry,
                blockingKey: norm.blockingKey,
                groupBrandStem: norm.groupBrandStem,
                legalFormCode: norm.legalFormCode,
                hasLegalForm: norm.hasLegalForm,
                entityKind: norm.entityKind,
                isNaturalPerson: norm.isNaturalPerson,
                isShellCandidate: norm.isShellCandidate,
                rawNameVariants: new Set([entry.rawName]),
                totalPubCount: 0,
                familyIdsSample: new Set(),
                recentPubCount: 0,
                a1PubCount: 0,
                latestFilingDate: null,
                cpcCounts: new Map(),
                ipcCounts: new Map(),
                primaryPrefixCounts: {},
                inventorCountryCounts: new Map(),
                coAssigneeIds: new Set(),
              };
              statsByDictKey.set(dictKey, stats);
            } else if (stats.rawNameVariants.size < 16) {
              stats.rawNameVariants.add(entry.rawName);
            }

            if (!stats.id && !queuedDictKeys.has(dictKey)) {
              queuedDictKeys.add(dictKey);
              pendingNewDictSpecs.push({
                dictKey,
                name_norm: stats.nameNorm,
                name_norm_ascii_fold: stats.nameNormAsciiFold,
                resolved_country: stats.resolvedCountry,
                blocking_key: stats.blockingKey,
                group_brand_stem: stats.groupBrandStem,
                legal_form_code: stats.legalFormCode,
                has_legal_form: stats.hasLegalForm,
                entity_kind: stats.entityKind,
                is_natural_person: stats.isNaturalPerson,
                is_shell_candidate: stats.isShellCandidate,
                raw_name_variants: [...stats.rawNameVariants],
              });
            }

            // 更新申请人统计特征
            stats.totalPubCount += 1;
            if (stats.familyIdsSample.size < 1_000) {
              stats.familyIdsSample.add(familyId ?? pubNumber);
            }
            if ((filingDate ?? pubDate ?? 0) >= recentMinDate) {
              stats.recentPubCount += 1;
            }
            if (kindCode && kindCode.startsWith('A1')) {
              stats.a1PubCount += 1;
            }
            const effFiling = filingDate ?? pubDate;
            if (
              effFiling &&
              (!stats.latestFilingDate || effFiling > stats.latestFilingDate)
            ) {
              stats.latestFilingDate = effFiling;
            }
            for (const c of cpcCodes) {
              stats.cpcCounts.set(c, (stats.cpcCounts.get(c) ?? 0) + 1);
            }
            for (const ic of ipcCodes) {
              stats.ipcCounts.set(ic, (stats.ipcCounts.get(ic) ?? 0) + 1);
            }
            const pubPrimaryCounts = computePrimaryPrefixCounts(
              primaryCpcCodes.length > 0 ? primaryCpcCodes : cpcCodes.slice(0, 1),
            );
            for (const key of Object.keys(pubPrimaryCounts)) {
              stats.primaryPrefixCounts[key] =
                (stats.primaryPrefixCounts[key] ?? 0) + 1;
            }
            for (const ic of inventorCountries) {
              stats.inventorCountryCounts.set(
                ic.country_code,
                (stats.inventorCountryCounts.get(ic.country_code) ?? 0) + ic.inventor_count,
              );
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

    // 5. 执行 IP 控股壳公司三步穿透（先用管理连接只读查询 public.registry_entity 同商号候选）
    const shellStems = [
      ...new Set(
        [...statsById.values()]
          .filter((s) => s.entityKind === 'ip_holding_shell' || s.isShellCandidate)
          .map((s) => s.groupBrandStem),
      ),
    ];

    let registryCandidates: RegistryEntityCandidate[] = [];
    if (shellStems.length > 0) {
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
            AND lower(split_part(name_norm, ' ', 1)) = ANY(${shellStems.map((s) => s.split(' ')[0]!)}::text[])
          LIMIT 2000
        `);
        registryCandidates = regRows.map((r) => ({
          jurisdiction: r.scheme,
          name: r.name,
          nameNorm: r.name_norm,
          country: r.country.trim().toUpperCase(),
          city: r.city,
        }));
      } catch {
        // 若本地库尚未灌入 registry_entity，跳过第三步工商城市补充，保持前两步正常生效
        registryCandidates = [];
      }
    }

    const shellInputs: ShellPenetrationAssigneeInput[] = [...statsById.values()].map(
      (s) => ({
        id: s.id,
        nameNorm: s.nameNorm,
        groupBrandStem: s.groupBrandStem,
        resolvedCountry: s.resolvedCountry,
        entityKind: s.entityKind,
        isShellCandidate: s.isShellCandidate,
        familyIds: s.familyIdsSample,
        coAssigneeIds: s.coAssigneeIds,
        inventorCountries: [...s.inventorCountryCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([country_code, inventor_count]) => ({ country_code, inventor_count })),
      }),
    );

    const penetrations = resolveShellPenetrations(shellInputs, registryCandidates);
    let shellsPenetrated = 0;
    let shellsUnresolved = 0;
    for (const pen of penetrations.values()) {
      if (pen.shellUnresolved) shellsUnresolved += 1;
      else shellsPenetrated += 1;
    }

    // 分批回写 assignee_dict 聚合统计与壳穿透结论
    const allAssigneeStats = [...statsById.values()];
    for (let offset = 0; offset < allAssigneeStats.length; offset += batchSize) {
      const slice = allAssigneeStats.slice(offset, offset + batchSize);
      const updatePayload = JSON.stringify(
        slice.map((s) => {
          const pen = penetrations.get(s.id);
          const invList: InventorCountryCount[] = [...s.inventorCountryCounts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([country_code, inventor_count]) => ({ country_code, inventor_count }));
          return {
            id: s.id,
            raw_name_variants: [...s.rawNameVariants],
            inferred_operating_country: pen?.inferredOperatingCountry ?? null,
            secondary_operating_country: pen?.secondaryOperatingCountry ?? null,
            shell_penetration_method: pen?.shellPenetrationMethod ?? null,
            shell_unresolved: pen?.shellUnresolved ?? false,
            operating_assignee_dict_id: pen?.operatingAssigneeDictId ?? null,
            co_assignee_dict_ids: pen?.coAssigneeDictIds ?? [],
            inventor_countries: invList,
            matched_registry_jurisdiction: pen?.matchedRegistryJurisdiction ?? null,
            matched_registry_entity_name: pen?.matchedRegistryEntityName ?? null,
            matched_registry_city: pen?.matchedRegistryCity ?? null,
            total_pub_count: s.totalPubCount,
            family_count: s.familyIdsSample.size,
            recent_pub_count: s.recentPubCount,
            a1_pub_count: s.a1PubCount,
            latest_filing_date: s.latestFilingDate,
            top_cpc_codes: topKeysByCount(s.cpcCounts, 12),
            top_ipc_codes: topKeysByCount(s.ipcCounts, 12),
            primary_cpc_prefix_counts: s.primaryPrefixCounts,
          };
        }),
      );

      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.assignee_dict AS d
          SET
            raw_name_variants = r.raw_name_variants,
            inferred_operating_country = r.inferred_operating_country,
            secondary_operating_country = r.secondary_operating_country,
            shell_penetration_method = r.shell_penetration_method,
            shell_unresolved = r.shell_unresolved,
            operating_assignee_dict_id = r.operating_assignee_dict_id,
            co_assignee_dict_ids = r.co_assignee_dict_ids,
            inventor_countries = r.inventor_countries,
            matched_registry_jurisdiction = r.matched_registry_jurisdiction,
            matched_registry_entity_name = r.matched_registry_entity_name,
            matched_registry_city = r.matched_registry_city,
            total_pub_count = r.total_pub_count,
            family_count = r.family_count,
            recent_pub_count = r.recent_pub_count,
            a1_pub_count = r.a1_pub_count,
            latest_filing_date = r.latest_filing_date,
            top_cpc_codes = r.top_cpc_codes,
            top_ipc_codes = r.top_ipc_codes,
            primary_cpc_prefix_counts = r.primary_cpc_prefix_counts,
            updated_at = CURRENT_TIMESTAMP
          FROM jsonb_to_recordset(${updatePayload}::jsonb) AS r(
            id bigint,
            raw_name_variants text[],
            inferred_operating_country varchar(2),
            secondary_operating_country varchar(2),
            shell_penetration_method text,
            shell_unresolved boolean,
            operating_assignee_dict_id bigint,
            co_assignee_dict_ids bigint[],
            inventor_countries jsonb,
            matched_registry_jurisdiction varchar(16),
            matched_registry_entity_name text,
            matched_registry_city text,
            total_pub_count integer,
            family_count integer,
            recent_pub_count integer,
            a1_pub_count integer,
            latest_filing_date integer,
            top_cpc_codes text[],
            top_ipc_codes text[],
            primary_cpc_prefix_counts jsonb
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

    // 6. 流式装载 benchmark_anchor
    let pendingBench: Array<Record<string, unknown>> = [];
    const flushBenchBatch = async (): Promise<void> => {
      if (pendingBench.length === 0) return;
      const batch = pendingBench;
      pendingBench = [];
      const payload = JSON.stringify(batch);
      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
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
            assignee_norms = EXCLUDED.assignee_norms,
            assignee_dict_ids = EXCLUDED.assignee_dict_ids,
            cpc_prefixes = EXCLUDED.cpc_prefixes,
            has_natural_person_assignee = EXCLUDED.has_natural_person_assignee,
            synced_at = CURRENT_TIMESTAMP
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      });
      benchmarkAnchorsLoaded += batch.length;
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
          const dictIdsSet = new Set<number>();
          let hasNaturalPerson = false;

          for (const ah of harm) {
            const norm = normalizePatentAssignee(ah.name, {
              countryCode: ah.country_code,
            });
            normsSet.add(norm.nameNorm);
            if (norm.isNaturalPerson) hasNaturalPerson = true;
            const matchedDict = statsByDictKey.get(
              `${norm.nameNorm}::${norm.resolvedCountry}`,
            );
            if (matchedDict?.id) dictIdsSet.add(matchedDict.id);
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
            assignee_dict_ids: [...dictIdsSet],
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

    // 7. 流式装载 citation_edge
    let pendingEdges: Array<Record<string, unknown>> = [];
    const edgeBatchSize = Math.min(batchSize * 4, 5_000);
    const flushEdgeBatch = async (): Promise<void> => {
      if (pendingEdges.length === 0) return;
      const batch = pendingEdges;
      pendingEdges = [];
      const payload = JSON.stringify(batch);
      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.citation_edge (
            citing_publication_number, cited_publication_number,
            citing_publication_date, citing_filing_date, cited_filing_date,
            citation_origin, raw_category, raw_type
          )
          SELECT
            r.citing_publication_number,
            r.cited_publication_number,
            r.citing_publication_date,
            r.citing_filing_date,
            r.cited_filing_date,
            r.citation_origin,
            r.raw_category,
            r.raw_type
          FROM jsonb_to_recordset(${payload}::jsonb) AS r(
            citing_publication_number text,
            cited_publication_number text,
            citing_publication_date integer,
            citing_filing_date integer,
            cited_filing_date integer,
            citation_origin text,
            raw_category varchar(32),
            raw_type varchar(8)
          )
          ON CONFLICT (citing_publication_number, cited_publication_number) DO NOTHING
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET heartbeat_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid
        `);
      });
      citationEdgesLoaded += batch.length;
    };

    for (const citFile of citFiles) {
      for (const rg of readParquetRowGroups(citFile)) {
        for (const row of rg) {
          const citing = String(row.citing_publication_number ?? '').trim();
          const cited = String(row.cited_publication_number ?? '').trim();
          if (!citing || !cited) continue;
          const originRaw = String(row.citation_origin ?? 'unknown').trim();
          const origin =
            originRaw === 'applicant' || originRaw === 'examiner'
              ? originRaw
              : 'unknown';
          pendingEdges.push({
            citing_publication_number: citing,
            cited_publication_number: cited,
            citing_publication_date:
              typeof row.citing_publication_date === 'number'
                ? row.citing_publication_date
                : null,
            citing_filing_date:
              typeof row.citing_filing_date === 'number'
                ? row.citing_filing_date
                : null,
            cited_filing_date:
              typeof row.cited_filing_date === 'number'
                ? row.cited_filing_date
                : null,
            citation_origin: origin,
            raw_category: String(row.raw_category ?? '').slice(0, 32),
            raw_type: String(row.raw_type ?? '').slice(0, 8),
          });
          if (pendingEdges.length >= edgeBatchSize) {
            await flushEdgeBatch();
          }
        }
      }
    }
    await flushEdgeBatch();

    // 8. 属主连接执行 ANALYZE 刷新统计信息
    await db.$executeRaw(Prisma.sql`ANALYZE patent.assignee_dict`);
    await db.$executeRaw(Prisma.sql`ANALYZE patent.publication`);
    await db.$executeRaw(Prisma.sql`ANALYZE patent.publication_assignee`);
    await db.$executeRaw(Prisma.sql`ANALYZE patent.publication_inventor`);
    await db.$executeRaw(Prisma.sql`ANALYZE patent.benchmark_anchor`);
    await db.$executeRaw(Prisma.sql`ANALYZE patent.citation_edge`);

    // 9. 在**同一事务**内校验 6 张业务数据表非空，写入 data_generation 哨兵并置 sync_run SUCCEEDED + data_ready=true
    const totalImportedRows =
      publicationsLoaded +
      publicationAssigneesLoaded +
      publicationInventorsLoaded +
      allAssigneeStats.length +
      benchmarkAnchorsLoaded +
      citationEdgesLoaded;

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
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET status = 'SUCCEEDED',
            imported_row_count = ${BigInt(totalImportedRows)},
            data_ready = true,
            heartbeat_at = clock_timestamp(),
            finished_at = clock_timestamp()
        WHERE id = ${activeSyncId}::uuid
      `);
    });

    return {
      syncRunId: activeSyncId,
      snapshotTag: opts.snapshotTag,
      publicationsLoaded,
      publicationAssigneesLoaded,
      publicationInventorsLoaded,
      assigneeDictCount: allAssigneeStats.length,
      benchmarkAnchorsLoaded,
      citationEdgesLoaded,
      shellsPenetrated,
      shellsUnresolved,
    };
  } catch (err) {
    const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 1_500);
    await runAsPatentImportWriter(db, async (tx) => {
      await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET status = 'FAILED',
            error_detail = ${errMsg},
            heartbeat_at = clock_timestamp(),
            finished_at = clock_timestamp()
        WHERE id = ${activeSyncId}::uuid
      `);
    }).catch(() => {});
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
           d.entity_kind, d.is_natural_person, d.is_shell_candidate, d.inferred_operating_country,
           d.shell_penetration_method, d.raw_name_variants, d.inventor_countries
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

  // 按 group_brand_stem 确定性哈希切分 dev / holdout，确保同一集团不跨集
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
