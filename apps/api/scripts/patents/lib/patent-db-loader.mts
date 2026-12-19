/**
 * P0 专利快照离线分批入库器（供受控导入器与一键 Parquet 重建脚本共用，零 BigQuery 依赖）。
 *
 * 严格遵守《P0 专利本地子集与名称归一技术规格》§3.4、§4.2、§4.3、§6.3 及 #1308 审查结论：
 *  1. 强制校验管理连接（拒绝 app_user 与在线服务登录名；默认拒绝 6432 连接池端口；支持从 0600 权限文件读取 URL）；
 *  2. 启动时自动将心跳超时（>30m）的残留 RUNNING/REBUILDING 孤儿行收口为 FAILED；
 *  3. 仅装载经 SHA256SUMS 校验通过的文件列表（严禁全目录前缀盲扫）；
 *  4. 装载期间仅维护有界字典 ID 缓存（常驻内存恒定），装载完成后通过 SQL 全表 GROUP BY 重算
 *     `assignee_dict` 全部统计指标、跨同族发明人无序词集合自然人标记与三步控股壳穿透，每步刷新 `heartbeat_at`；
 *  5. 仅当 6 张核心业务表全部非空就绪后，才在同一事务内写入 `patent.data_generation` 哨兵与
 *     `sync_run(status='SUCCEEDED', data_ready=true)`（附完整水位线）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  extractClassificationPrefixes,
  normalizeClassificationCode,
} from '../../../src/patents/cpc-prefix-utils';
import {
  NAME_ONLY_NATURAL_PERSON_HIGH_VOLUME_THRESHOLD,
  PATENT_COMMERCIAL_LEGAL_CODES,
  PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH,
  PATENT_NONPROFIT_PUBLIC_LEGAL_CODES,
  SHELL_JURISDICTIONS_HOLDING,
  SHELL_JURISDICTIONS_STRICT,
  collectShellRegistryLookupTargets,
  computeCanonicalShellKey,
  computeGroupBrandAcronym,
  detectCommercialLegalFormFromVariants,
  evaluateFullTableShellStatus,
  findHoldingZeroDomesticNeighborOnlyCountry,
  harmonizePersonPatentName,
  isCommercialLegalFormCode,
  isDistinctiveGroupStem,
  isEligibleCorporateRegistryScheme,
  isNonCorporateAssigneeCandidate,
  matchesPreparedAssigneeWordSet,
  normalizePatentAssignee,
  prepareAssigneeWordSetProbe,
  resolveShellPenetrations,
  type AssigneeWordSetProbe,
  type InventorCountryCount,
  type InventorWordSetKeyEntry,
  type PatentEntityKind,
  type RegistryEntityCandidate,
  type ShellFamilyCountryCount,
  type ShellInventorFamilySummary,
  type ShellPenetrationAssigneeInput,
  type ShellRegistryLookupTarget,
} from '../../../src/patents/patent-name-normalizer';
import { warmupCjkReadingsIndex } from '../../../src/patents/patent-cjk-readings';
import { warmupRorNonCompanyIndex } from '../../../src/patents/patent-ror-index';
import {
  ParquetFileWriter,
  readParquetRowGroups,
  readSnapshotManifestMeta,
  verifySnapshotManifest,
  type ParquetColumnSpec,
  type ParquetRow,
} from './patent-parquet.mts';
import {
  CITATION_EDGE_PARQUET_SCHEMA,
  PUBLICATION_PARQUET_SCHEMA,
  currentBillingMonth,
} from './patent-sql-queries.mts';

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

export const DEFAULT_MAX_BOUNDED_DICT_ID_CACHE = 3_000_000;
export const DEFAULT_LOAD_BATCH_SIZE = 2_000;
export const PATENT_IMPORT_ADVISORY_LOCK_NS = 0x50415445; // 'PATE' (1346458693)
export const PATENT_IMPORT_ADVISORY_LOCK_ID = 0x4c4f4144; // 'LOAD' (1280262468)
// 写入栅栏键：导入写事务先持共享锁再核对所有权；新持锁者接管时若旧写事务仍在途则拒绝启动
export const PATENT_IMPORT_FENCE_LOCK_ID = 0x46454e43; // 'FENC' (1178947139)
// 持锁会话代次键：每次运行在持锁会话上另持一把随机键，PID 被复用也无法冒认
export const PATENT_IMPORT_GENERATION_LOCK_NS = 0x5047454e; // 'PGEN' (1346848078)
const DEFERRED_INDEX_MANIFEST_TAG = '[deferred-index-manifest-v1] ';
const DEFERRED_AUTOVACUUM_MANIFEST_TAG = '[deferred-autovacuum-manifest-v1] ';
const SAFE_PG_BOOL_RELOPT_RE = /^[a-z0-9]+$/iu;
const STEP7_CANDIDATE_INSERT_CHUNK = 20_000;
const STEP7_NESTLOOP_MAX_OUTER_ROWS = 2_000;
export const DEFAULT_STEP8_TARGET_PA_ROWS_PER_CHUNK = 350_000;
const STEP8_MAX_CHUNKS = 64;
const STEP8D_EVAL_PAGE_SIZE = 20_000;
const STEP8D_UPDATE_CHUNK_SIZE = 20_000;
const STEP8D_SHELL_NAME_PREFILTER_REGEX =
  '((^|[[:space:]])(ip|holdings?|intellectual[[:space:]]+property|patentverwertungs[[:alnum:]_]*|patente|patents?|licensing|licen[cs]es?|royalt(y|ies)|beteiligungs[[:alnum:]_]*|verwaltungs[[:alnum:]_]*|affiliates?|participations|finanziaria|beheer|netherlands|nederland|holland|switzerland|schweiz|suisse|luxembourg|luxemburg|ireland)([[:space:]]|$)|知识产权|知識產權|智财|智財|专利管理|專利管理|专利许可|專利許可|专利控股|專利控股|许可公司|許可公司|知的財産|インテレクチュアル|ライセン|ロイヤリティ|パテント|지식재산|지적재산|라이선싱|라이센싱|로열티|페이턴트|控股|国际|國際|全球|ホールディングス|インターナショナル|グローバル|홀딩스|인터내셔널|글로벌|интеллектуальн|лицензинг|роялти|холдинг|интернэшнл|интернациональн|الملكية|القابضة|إنترناشيونال|انترناشيونال)';
// M2：Step 8d 确定性重算院所/高校标记的宽预筛正则（覆盖全部潜在院所行，配合 entity_kind = 'university_institute' 保证可升可降、与写入顺序无关）
const STEP8D_UNIV_NAME_PREFILTER_REGEX =
  '(univ|universt|unversit|univesit|universidad|uniwersytet|univerzit|egyetem|yliopisto|korkeakoul|hoegskol|hogskol|hoeyskol|hoejskol|hochschul|politecn|polytechn|politechn|institu|insitut|institue|istitut|instytut|^inst[[:space:]]|(^|[[:space:]])(chu|chru)[[:space:]]|centre|center|centro|zentrum|academ|akadem|fraunhofer|max[[:space:]]+planck|helmholtz|cnrs|inria|inserm|inrae|csic|epfl|ecole|riken|aist|kaist|postech|csiro|hospital|hopital|hopitaux|klinikum|stichting|foundation|fundacion|fondation|fondazione|stiftung|ministry|ministere|ministerio|ministerium|bundesanstalt|government|gov|secretary|represented|school|distr|laborator|college|gemeinnuetzig|gemeinnutzig|ggmbh|organization[[:space:]]+of|daigaku|kenkyu|gakuen|gakuin|daehak|yeongu|daxue|yanjiu|大学|大學|学園|學園|研究所|研究院|研究机构|研究機構|科学院|科學院|工程院|ユニバーシティ|インスティ|アカデミー|ホスピタル|산학협력단|대학|연구|과학|유니버시티|유니베르시|인스티튜|인스티투|폴리테크닉|프라운호퍼|라이브니츠|헬름홀츠|университет|институт|академи|политехн|лаборатори|министерств|госпитал|больниц|юниверсити|фгбу|фгбоу|фгаоу|يونيفيرسيت|يونيفرسيت|إنستيتيوت|انستيتيوت|إنستيتوت|جامعة|معهد|أكاديمية|اكاديمية|مستشفى|وزارة)';
const COMMERCIAL_LEGAL_CODES_LIST = [...PATENT_COMMERCIAL_LEGAL_CODES];
const NONPROFIT_PUBLIC_LEGAL_CODES_LIST = [...PATENT_NONPROFIT_PUBLIC_LEGAL_CODES];
const HEARTBEAT_MIN_INTERVAL_MS = 30_000;
const PROGRESS_LOG_MIN_INTERVAL_MS = 15_000;
const DEFAULT_PROGRESS_LOG_EVERY_BATCHES = 20;
const DEFAULT_PRESORT_PUB_RUN_ROWS = 250_000;
const DEFAULT_PRESORT_EDGE_RUN_ROWS = 1_500_000;

export const MANAGED_PATENT_DATA_TABLE_LIST = [
  'assignee_dict',
  'benchmark_anchor',
  'citation_edge',
  'publication',
  'publication_assignee',
  'publication_inventor',
] as const;

type ManagedPatentDataTable = (typeof MANAGED_PATENT_DATA_TABLE_LIST)[number];

const MANAGED_PATENT_DATA_TABLES = new Set<string>(MANAGED_PATENT_DATA_TABLE_LIST);

/** Stage A 索引名：若存在于捕获清单中，则在 Step 6 后优先恢复以加速 Step 7 / Step 8 关联查询 */
export const STAGE_A_PRIORITY_INDEX_NAMES = new Set<string>([
  'publication_family_id_idx',
  'publication_assignee_dict_filing_idx',
]);

export interface CapturedSecondaryIndex {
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

interface CapturedTableAutovacuumSetting {
  readonly tablename: ManagedPatentDataTable;
  readonly autovacuumEnabled: boolean | null;
  readonly autovacuumRawValue?: string | null;
  readonly toastAutovacuumEnabled: boolean | null;
  readonly toastAutovacuumRawValue?: string | null;
}

interface DeferredAutovacuumManifest {
  readonly version: 1;
  readonly capturedFrom: 'live_catalog' | 'recovered_manifest';
  readonly restored: boolean;
  readonly tables: ReadonlyArray<CapturedTableAutovacuumSetting>;
  readonly unrestoredTables?: ReadonlyArray<string>;
}

export interface SnapshotTableOrderStats {
  readonly filesScanned: number;
  readonly rowsSampled: number;
  readonly distinctTransitions: number;
  readonly inversions: number;
  readonly inversionRate: number;
  readonly prefixSwitches: number;
  readonly prefixSwitchRate: number;
  readonly verdict: 'ordered' | 'partially_clustered' | 'shuffled' | 'insufficient_data';
}

export interface SnapshotOrderInspectionReport {
  readonly snapshotDir: string;
  readonly maxRowsPerTable: number;
  readonly publication: SnapshotTableOrderStats;
  readonly citationEdgeByCiting: SnapshotTableOrderStats;
  readonly citationEdgeByPair: SnapshotTableOrderStats;
  readonly recommendPresort: boolean;
}

function finalizeOrderStats(
  filesScanned: number,
  rowsSampled: number,
  distinctTransitions: number,
  inversions: number,
  prefixSwitches: number,
): SnapshotTableOrderStats {
  if (distinctTransitions < 10) {
    return {
      filesScanned,
      rowsSampled,
      distinctTransitions,
      inversions,
      inversionRate: 0,
      prefixSwitches,
      prefixSwitchRate: 0,
      verdict: 'insufficient_data',
    };
  }
  const inversionRate = Number((inversions / distinctTransitions).toFixed(4));
  const prefixSwitchRate = Number((prefixSwitches / distinctTransitions).toFixed(4));
  const verdict =
    inversionRate < 0.05
      ? 'ordered'
      : inversionRate < 0.25
        ? 'partially_clustered'
        : 'shuffled';
  return {
    filesScanned,
    rowsSampled,
    distinctTransitions,
    inversions,
    inversionRate,
    prefixSwitches,
    prefixSwitchRate,
    verdict,
  };
}

/**
 * 离线只读抽样检查 Parquet 快照的主键顺序局部性（不连接数据库、不调用 BigQuery）。
 * 对 publication-*.parquet 与 citation_edge-*.parquet 各读取前 maxRowsPerTable 行，
 * 统计相邻不同键发生逆序（key < prevKey）与国别前缀切换的比例，用于决定是否开启 `--presort-dir`。
 */
export function inspectSnapshotOrder(
  mainSnapshotDir: string,
  maxRowsPerTable = 500_000,
): SnapshotOrderInspectionReport {
  const verifiedFiles = verifySnapshotManifest(mainSnapshotDir, {
    requireMainTables: true,
    requireKindFull: false,
  });
  const pubFiles = verifiedFiles
    .filter((f) => f.startsWith('publication') && f.endsWith('.parquet'))
    .map((f) => join(mainSnapshotDir, f));
  const citFiles = verifiedFiles
    .filter((f) => f.startsWith('citation_edge') && f.endsWith('.parquet'))
    .map((f) => join(mainSnapshotDir, f));

  const limit = Math.max(Math.floor(maxRowsPerTable), 100);

  let pubFilesScanned = 0;
  let pubRows = 0;
  let pubTrans = 0;
  let pubInv = 0;
  let pubPrefSw = 0;
  let prevPub = '';
  let prevPubPref = '';
  outerPub: for (const f of pubFiles) {
    pubFilesScanned += 1;
    for (const rg of readParquetRowGroups(f)) {
      for (const row of rg) {
        const k = String(row.publication_number ?? '').trim();
        if (!k) continue;
        pubRows += 1;
        const pref = k.slice(0, 2);
        if (prevPub && k !== prevPub) {
          pubTrans += 1;
          if (k < prevPub) pubInv += 1;
          if (pref !== prevPubPref) pubPrefSw += 1;
        }
        prevPub = k;
        prevPubPref = pref;
        if (pubRows >= limit) break outerPub;
      }
    }
  }

  let citFilesScanned = 0;
  let citRows = 0;
  let citingTrans = 0;
  let citingInv = 0;
  let citingPrefSw = 0;
  let pairTrans = 0;
  let pairInv = 0;
  let pairPrefSw = 0;
  let prevCiting = '';
  let prevCited = '';
  let prevCitPref = '';
  outerCit: for (const f of citFiles) {
    citFilesScanned += 1;
    for (const rg of readParquetRowGroups(f)) {
      for (const row of rg) {
        const citing = String(row.citing_publication_number ?? '').trim();
        const cited = String(row.cited_publication_number ?? '').trim();
        if (!citing || !cited) continue;
        citRows += 1;
        const pref = citing.slice(0, 2);
        if (prevCiting) {
          if (citing !== prevCiting) {
            citingTrans += 1;
            if (citing < prevCiting) citingInv += 1;
            if (pref !== prevCitPref) citingPrefSw += 1;
          }
          if (citing !== prevCiting || cited !== prevCited) {
            pairTrans += 1;
            if (citing < prevCiting || (citing === prevCiting && cited < prevCited)) {
              pairInv += 1;
            }
            if (pref !== prevCitPref) pairPrefSw += 1;
          }
        }
        prevCiting = citing;
        prevCited = cited;
        prevCitPref = pref;
        if (citRows >= limit) break outerCit;
      }
    }
  }

  const publication = finalizeOrderStats(pubFilesScanned, pubRows, pubTrans, pubInv, pubPrefSw);
  const citationEdgeByCiting = finalizeOrderStats(
    citFilesScanned,
    citRows,
    citingTrans,
    citingInv,
    citingPrefSw,
  );
  const citationEdgeByPair = finalizeOrderStats(
    citFilesScanned,
    citRows,
    pairTrans,
    pairInv,
    pairPrefSw,
  );
  const recommendPresort =
    publication.inversionRate >= 0.1 ||
    citationEdgeByCiting.inversionRate >= 0.1 ||
    citationEdgeByPair.inversionRate >= 0.1;

  return {
    snapshotDir: resolve(mainSnapshotDir),
    maxRowsPerTable: limit,
    publication,
    citationEdgeByCiting,
    citationEdgeByPair,
    recommendPresort,
  };
}

interface PresortRunCursor {
  readonly runIdx: number;
  readonly gen: Generator<ParquetRow[], void, void>;
  chunk: ParquetRow[];
  offset: number;
  curRow: ParquetRow;
  curK1: string;
  curK2: string;
}

function comparePresortCursors(a: PresortRunCursor, b: PresortRunCursor): number {
  if (a.curK1 !== b.curK1) return a.curK1 < b.curK1 ? -1 : 1;
  if (a.curK2 !== b.curK2) return a.curK2 < b.curK2 ? -1 : 1;
  return a.runIdx - b.runIdx;
}

function heapSiftUp(heap: PresortRunCursor[], idx: number): void {
  let i = idx;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (comparePresortCursors(heap[i]!, heap[parent]!) < 0) {
      const tmp = heap[i]!;
      heap[i] = heap[parent]!;
      heap[parent] = tmp;
      i = parent;
    } else {
      break;
    }
  }
}

function heapSiftDown(heap: PresortRunCursor[], idx: number): void {
  const n = heap.length;
  let i = idx;
  while (true) {
    let smallest = i;
    const left = (i << 1) + 1;
    const right = left + 1;
    if (left < n && comparePresortCursors(heap[left]!, heap[smallest]!) < 0) smallest = left;
    if (right < n && comparePresortCursors(heap[right]!, heap[smallest]!) < 0) smallest = right;
    if (smallest === i) break;
    const tmp = heap[i]!;
    heap[i] = heap[smallest]!;
    heap[smallest] = tmp;
    i = smallest;
  }
}

function openPresortRunCursor(
  runPath: string,
  runIdx: number,
  extractKeys: (row: ParquetRow) => [string, string],
): PresortRunCursor | null {
  const gen = readParquetRowGroups(runPath);
  while (true) {
    const next = gen.next();
    if (next.done) return null;
    if (next.value.length > 0) {
      const firstRow = next.value[0]!;
      const [curK1, curK2] = extractKeys(firstRow);
      return { runIdx, gen, chunk: next.value, offset: 0, curRow: firstRow, curK1, curK2 };
    }
  }
}

function advancePresortRunCursor(
  cursor: PresortRunCursor,
  extractKeys: (row: ParquetRow) => [string, string],
): boolean {
  cursor.offset += 1;
  while (cursor.offset >= cursor.chunk.length) {
    const next = cursor.gen.next();
    if (next.done) return false;
    cursor.chunk = next.value;
    cursor.offset = 0;
  }
  const row = cursor.chunk[cursor.offset]!;
  const [k1, k2] = extractKeys(row);
  cursor.curRow = row;
  cursor.curK1 = k1;
  cursor.curK2 = k2;
  return true;
}

/**
 * 零外部依赖的流式外部 k 路归并排序（按主键稳定排序，保留重复键原始相对顺序）：
 *  1) 顺序读原始只读 Parquet，按 runMaxRows 切片在内存稳定排序后以 ZSTD Parquet 写临时有序分段；
 *  2) 通过最小堆 k 路归并直接流式吐出给入库批缓冲，无需二遍落盘全量排序文件；
 *  3) 无论成功或异常，finally 立即删除本次临时分段目录，临时磁盘峰值约等于单表 Parquet 压缩体积。
 */
async function* iteratePresortedParquetChunks(opts: {
  readonly files: ReadonlyArray<string>;
  readonly schema: ReadonlyArray<ParquetColumnSpec>;
  readonly tempRootDir: string;
  readonly runPrefix: string;
  readonly runMaxRows: number;
  readonly runRowGroupSize: number;
  readonly yieldChunkSize: number;
  readonly syncRunId: string;
  readonly stepName: string;
  readonly extractKeys: (row: ParquetRow) => [string, string];
  readonly onHeartbeat?: () => Promise<void>;
  readonly onMetrics?: (metrics: { sortPhaseMs: number; peakDiskBytes: number; runsCreated: number }) => void;
}): AsyncGenerator<ParquetRow[], void, void> {
  const runWorkDir = join(opts.tempRootDir, `presort-${opts.syncRunId}-${opts.runPrefix}`);
  mkdirSync(runWorkDir, { recursive: true });
  const runFiles: string[] = [];
  const openCursors: PresortRunCursor[] = [];
  const tSortStart = Date.now();
  let totalReadRows = 0;
  let peakDiskBytes = 0;

  try {
    type SortEntry = { row: ParquetRow; k1: string; k2: string };
    let buf: SortEntry[] = [];

    const writeSortedRun = (entries: SortEntry[]): string => {
      entries.sort((a, b) => {
        if (a.k1 !== b.k1) return a.k1 < b.k1 ? -1 : 1;
        if (a.k2 !== b.k2) return a.k2 < b.k2 ? -1 : 1;
        return 0; // V8 TimSort 保证稳定，保留同键原始先后顺序
      });
      const runPath = join(
        runWorkDir,
        `${opts.runPrefix}-run-${String(runFiles.length).padStart(5, '0')}.parquet`,
      );
      const writer = new ParquetFileWriter(runPath, opts.schema, opts.runRowGroupSize);
      for (let i = 0; i < entries.length; i += 1) {
        writer.appendRow(entries[i]!.row);
      }
      writer.close();
      runFiles.push(runPath);
      try {
        peakDiskBytes += statSync(runPath).size;
      } catch {
        // ignore stat failure
      }
      return runPath;
    };

    for (const filePath of opts.files) {
      for (const rg of readParquetRowGroups(filePath)) {
        for (let i = 0; i < rg.length; i += 1) {
          const row = rg[i]!;
          const [k1, k2] = opts.extractKeys(row);
          buf.push({ row, k1, k2 });
          totalReadRows += 1;
          if (buf.length >= opts.runMaxRows) {
            writeSortedRun(buf);
            buf = [];
            await opts.onHeartbeat?.();
            emitLoadProgress({
              syncRunId: opts.syncRunId,
              step: opts.stepName,
              phaseDone: false,
              runsCreated: runFiles.length,
              rowsSorted: totalReadRows,
              tempDiskMb: Number((peakDiskBytes / 1_048_576).toFixed(1)),
              elapsedSec: Number(((Date.now() - tSortStart) / 1000).toFixed(1)),
              nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
            });
          }
        }
      }
    }

    // 单分段快路径：全部行可一次装进单次内存排序，零临时文件直接流式吐出
    if (runFiles.length === 0) {
      buf.sort((a, b) => {
        if (a.k1 !== b.k1) return a.k1 < b.k1 ? -1 : 1;
        if (a.k2 !== b.k2) return a.k2 < b.k2 ? -1 : 1;
        return 0;
      });
      const sortPhaseMs = Date.now() - tSortStart;
      opts.onMetrics?.({ sortPhaseMs, peakDiskBytes: 0, runsCreated: 0 });
      emitLoadProgress({
        syncRunId: opts.syncRunId,
        step: opts.stepName,
        phaseDone: true,
        inMemorySingleRun: true,
        runsCreated: 0,
        rowsSorted: totalReadRows,
        tempDiskMb: 0,
        durationSec: Number((sortPhaseMs / 1000).toFixed(2)),
        nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      });
      for (let i = 0; i < buf.length; i += opts.yieldChunkSize) {
        const end = Math.min(i + opts.yieldChunkSize, buf.length);
        const out = new Array<ParquetRow>(end - i);
        for (let j = i; j < end; j += 1) out[j - i] = buf[j]!.row;
        yield out;
      }
      return;
    }

    if (buf.length > 0) {
      writeSortedRun(buf);
      buf = [];
      await opts.onHeartbeat?.();
    }

    // 若分段超过 96 个，先做一轮 64 路中间合并，避免打开过多文件与行组缓冲
    let activeRuns = [...runFiles];
    let mergeWaveIdx = 0;
    while (activeRuns.length > 96) {
      const batch = activeRuns.splice(0, 64);
      const mergedPath = join(
        runWorkDir,
        `${opts.runPrefix}-wave-${String(mergeWaveIdx++).padStart(4, '0')}.parquet`,
      );
      const waveHeap: PresortRunCursor[] = [];
      for (let i = 0; i < batch.length; i += 1) {
        const cur = openPresortRunCursor(batch[i]!, i, opts.extractKeys);
        if (cur) {
          waveHeap.push(cur);
          heapSiftUp(waveHeap, waveHeap.length - 1);
        }
      }
      const writer = new ParquetFileWriter(mergedPath, opts.schema, opts.runRowGroupSize);
      while (waveHeap.length > 0) {
        const top = waveHeap[0]!;
        writer.appendRow(top.curRow);
        if (advancePresortRunCursor(top, opts.extractKeys)) {
          heapSiftDown(waveHeap, 0);
        } else {
          const last = waveHeap.pop()!;
          if (waveHeap.length > 0) {
            waveHeap[0] = last;
            heapSiftDown(waveHeap, 0);
          }
        }
      }
      writer.close();
      try {
        peakDiskBytes = Math.max(peakDiskBytes, peakDiskBytes + statSync(mergedPath).size);
      } catch {
        // ignore
      }
      for (const oldPath of batch) {
        try {
          rmSync(oldPath, { force: true });
        } catch {
          // ignore
        }
      }
      activeRuns.unshift(mergedPath);
      await opts.onHeartbeat?.();
    }

    const sortPhaseMs = Date.now() - tSortStart;
    opts.onMetrics?.({ sortPhaseMs, peakDiskBytes, runsCreated: runFiles.length });
    emitLoadProgress({
      syncRunId: opts.syncRunId,
      step: opts.stepName,
      phaseDone: true,
      inMemorySingleRun: false,
      runsCreated: runFiles.length,
      activeMergeRuns: activeRuns.length,
      rowsSorted: totalReadRows,
      tempDiskMb: Number((peakDiskBytes / 1_048_576).toFixed(1)),
      durationSec: Number((sortPhaseMs / 1000).toFixed(2)),
      nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
    });

    const heap: PresortRunCursor[] = [];
    for (let i = 0; i < activeRuns.length; i += 1) {
      const cur = openPresortRunCursor(activeRuns[i]!, i, opts.extractKeys);
      if (cur) {
        openCursors.push(cur);
        heap.push(cur);
        heapSiftUp(heap, heap.length - 1);
      }
    }

    let outChunk: ParquetRow[] = [];
    while (heap.length > 0) {
      const top = heap[0]!;
      outChunk.push(top.curRow);
      if (advancePresortRunCursor(top, opts.extractKeys)) {
        heapSiftDown(heap, 0);
      } else {
        const last = heap.pop()!;
        if (heap.length > 0) {
          heap[0] = last;
          heapSiftDown(heap, 0);
        }
      }
      if (outChunk.length >= opts.yieldChunkSize) {
        yield outChunk;
        outChunk = [];
      }
    }
    if (outChunk.length > 0) {
      yield outChunk;
    }
  } finally {
    for (const cur of openCursors) {
      try {
        cur.gen.return();
      } catch {
        // ignore
      }
    }
    try {
      rmSync(runWorkDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

/**
 * 零堆对象开销的确定性双哈希 Bloom Filter（0% 假阴性）。
 * 用于全量清空装载期间判定主键是否绝对首次出现：
 *  - 返回 false：数学保证此前从未写入，走纯 INSERT（跳过 ON CONFLICT 推测插入开销）；
 *  - 返回 true：可能已出现（含极低概率假阳性），走 ON CONFLICT 兜底保证精确等价。
 */
class FastBitBloomFilter {
  private readonly bits: Uint8Array;
  private readonly bitMask: number;
  private readonly k: number;

  constructor(byteSizePowerOf2: number, hashCount: number) {
    this.bits = new Uint8Array(byteSizePowerOf2);
    this.bitMask = (byteSizePowerOf2 * 8 - 1) >>> 0;
    this.k = hashCount;
  }

  private hashPair(a: string, b?: string): [number, number] {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < a.length; i += 1) {
      const c = a.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul((h2 ^ c) + ((h2 << 5) | (h2 >>> 27)), 0x85ebca6b);
    }
    if (b !== undefined) {
      h1 = Math.imul(h1 ^ 0xff, 0x01000193);
      h2 = Math.imul((h2 ^ 0xff) + ((h2 << 5) | (h2 >>> 27)), 0x85ebca6b);
      for (let i = 0; i < b.length; i += 1) {
        const c = b.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul((h2 ^ c) + ((h2 << 5) | (h2 >>> 27)), 0x85ebca6b);
      }
    }
    h1 ^= h1 >>> 16;
    h1 = Math.imul(h1, 0x85ebca6b);
    h1 ^= h1 >>> 13;
    h1 = Math.imul(h1, 0xc2b2ae35);
    h1 ^= h1 >>> 16;

    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
    h2 = Math.imul(h2, 0xc2b2ae35);
    h2 ^= h2 >>> 16;

    return [h1 >>> 0, (h2 | 1) >>> 0];
  }

  /** 返回 true 表示可能已存在；返回 false 表示绝对首次出现（并同时置位） */
  testAndAdd(a: string, b?: string): boolean {
    const [h1, h2] = this.hashPair(a, b);
    let allSet = true;
    for (let i = 0; i < this.k; i += 1) {
      const bitIdx = ((h1 + Math.imul(i, h2)) >>> 0) & this.bitMask;
      const byteIdx = bitIdx >>> 3;
      const mask = 1 << (bitIdx & 7);
      if ((this.bits[byteIdx]! & mask) === 0) {
        allSet = false;
        this.bits[byteIdx]! |= mask;
      }
    }
    return allSet;
  }
}

function sumFilesSizeBytes(paths: ReadonlyArray<string>): number {
  let total = 0;
  for (const p of paths) {
    try {
      total += statSync(p).size;
    } catch {
      // ignore stat failure
    }
  }
  return total;
}

function emitLoadProgress(payload: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      event: 'PATENT_IMPORT_PROGRESS',
      ts: new Date().toISOString(),
      ...payload,
    }),
  );
}

/**
 * 专利子集 6 张受管业务表的完整二级索引基线（与数据库迁移 SQL 中创建的非唯一二级索引保持严格一致）。
 * 清空式重建（clearsUnloggedData=true）的目标集合至少包含按 pct_number 列存在性过滤后的完整基线，
 * 再叠加未恢复清单与 live 目录，防止 live 仅剩迁移新建子集时漏建历史二级索引；
 * 同名索引以 live 目录（或未恢复清单）的定义为准，保留后续迁移对索引定义的演进。
 */
export const FALLBACK_BASELINE_INDEXES: ReadonlyArray<CapturedSecondaryIndex> = [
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
  /** 仅供失败收尾改本次 sync_run 自身状态：失锁也放行，事务内写共享数据前须自行 probePatentImportFence */
  readonly ownRowOnly?: boolean;
}

interface PatentImportFence {
  readonly backendPid: number;
  readonly generation: number;
  lost: boolean;
}

// 导入运行期间的持锁身份；loadSnapshotsIntoDatabase 内的写事务与 DDL 事务据此核对所有权
const patentImportFenceStorage = new AsyncLocalStorage<PatentImportFence>();

/** 研究补数或本地恢复在同一个写事务内调用。失败必须回滚，不能只检查导入会话锁。 */
export async function lockPatentResearchSync(tx: PrismaTx): Promise<void> {
  const [guard] = await tx.$queryRaw<Array<{ acquired: boolean }>>(Prisma.sql`
    SELECT CASE WHEN pg_try_advisory_xact_lock(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_FENCE_LOCK_ID}::int4)
      THEN pg_try_advisory_xact_lock(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_ADVISORY_LOCK_ID}::int4)
      ELSE false END AS acquired
  `);
  if (!guard?.acquired) throw new Error('PATENT_IMPORT_ALREADY_RUNNING: another writer is active');
}

/**
 * 写入栅栏：事务内先持栅栏共享锁（到事务结束才释放），再核对导入锁仍由本次运行的同一持锁会话
 * （PID + 本次随机代次键）持有。新持锁者接管时独占探测栅栏键，旧事务在途即拒绝启动，
 * 所以通过核对的事务不会与新运行的写入交错。不在导入运行内时直接放行。
 */
async function probePatentImportFence(tx: PrismaTx): Promise<boolean> {
  const fence = patentImportFenceStorage.getStore();
  if (!fence) return true;
  if (fence.lost) return false;
  await tx.$executeRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock_shared(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_FENCE_LOCK_ID}::int4)
  `);
  if (!(await ownsPatentImportLock(tx, fence))) fence.lost = true;
  return !fence.lost;
}

async function ownsPatentImportLock(
  db: Pick<PrismaTx, '$queryRaw'>,
  fence: PatentImportFence,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ owned: boolean }>>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1
      FROM pg_locks o
      JOIN pg_locks g ON g.pid = o.pid AND g.database = o.database
      WHERE o.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND o.pid = ${fence.backendPid}::int4
        AND o.locktype = 'advisory' AND o.mode = 'ExclusiveLock' AND o.granted AND o.objsubid = 2
        AND o.classid = ${PATENT_IMPORT_ADVISORY_LOCK_NS}::int8::oid
        AND o.objid = ${PATENT_IMPORT_ADVISORY_LOCK_ID}::int8::oid
        AND g.locktype = 'advisory' AND g.mode = 'ExclusiveLock' AND g.granted AND g.objsubid = 2
        AND g.classid = ${PATENT_IMPORT_GENERATION_LOCK_NS}::int8::oid
        AND g.objid = ${fence.generation}::int8::oid
    ) AS owned
  `);
  return rows[0]?.owned === true;
}

function patentImportLockLost(fence: PatentImportFence | undefined): Error {
  return new Error(
    `PATENT_IMPORT_LOCK_LOST: lock session pid=${fence?.backendPid ?? 'unknown'} no longer holds the import advisory lock; refusing further writes from this run`,
  );
}

async function assertPatentImportFence(tx: PrismaTx): Promise<void> {
  if (await probePatentImportFence(tx)) return;
  throw patentImportLockLost(patentImportFenceStorage.getStore());
}

async function applyImportWriterSessionSettings(
  tx: PrismaTx,
  options: WriterTransactionOptions = {},
): Promise<void> {
  const timeoutMs = Math.max(Math.floor(options.timeoutMs ?? 600_000), 10_000);
  // 生产 global-postgres 容器 mem_limit=2g（shared_buffers=512MB），work_mem 按算子节点分配；
  // 收紧至 32MB 并在大表聚合时关掉并行 worker，防止多节点叠加触发容器 OOM。
  // 合并为单条 SELECT set_config(..., true) 减少每批往返开销，随后显式 SET LOCAL ROLE。
  if (options.singleWorker) {
    await tx.$executeRaw(Prisma.sql`
      SELECT
        set_config('lock_timeout', '10s', true),
        set_config('statement_timeout', ${`${timeoutMs}ms`}, true),
        set_config('maintenance_work_mem', '256MB', true),
        set_config('work_mem', '32MB', true),
        set_config('max_parallel_workers_per_gather', '0', true)
    `);
  } else {
    await tx.$executeRaw(Prisma.sql`
      SELECT
        set_config('lock_timeout', '10s', true),
        set_config('statement_timeout', ${`${timeoutMs}ms`}, true),
        set_config('maintenance_work_mem', '256MB', true),
        set_config('work_mem', '32MB', true)
    `);
  }
  if (!options.ownRowOnly) {
    await assertPatentImportFence(tx);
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
  /** 沿用 sync_run.clears_unlogged_data 字段名，表示是否清表重建，与表持久性无关。 */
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
  readonly progressLogIntervalBatches?: number;
  /** 专用连接 URL（用于持有会话级 pg_try_advisory_lock；不传时自动从 db 实例提取） */
  readonly lockDatabaseUrl?: string | null;
  /** 可选：全量重灌前在指定临时目录按主键外部归并排序 Parquet（仅 clearsUnloggedData=true 生效） */
  readonly presortTempDir?: string | null;
  readonly presortPubRunRows?: number;
  readonly presortEdgeRunRows?: number;
  /** 可选：Step 8 按主体分段聚合时每段目标 publication_assignee 行数（默认 350,000） */
  readonly step8TargetPaRowsPerChunk?: number;
}

export interface LoadSnapshotsPerfMetrics {
  readonly batchSize: number;
  readonly edgeBatchSize: number;
  readonly dictCacheMaxSize: number;
  readonly dictCachePeakSize: number;
  readonly dictCacheHits: number;
  readonly dictCacheMisses: number;
  readonly dictCacheHitRate: number;
  readonly dictCacheEvictions: number;
  readonly dictUpsertsSent: number;
  readonly dictUpsertConflicts: number;
  readonly dictUpsertConflictRate: number;
  readonly pubPureInsertRows: number;
  readonly pubConflictFallbackRows: number;
  readonly pubActualConflicts: number;
  readonly paPureInsertRows: number;
  readonly paConflictFallbackRows: number;
  readonly invPureInsertRows: number;
  readonly invConflictFallbackRows: number;
  readonly benchPureInsertRows: number;
  readonly benchConflictFallbackRows: number;
  readonly edgePureInsertRows: number;
  readonly edgeConflictFallbackRows: number;
  readonly autovacuumPausedTables: number;
  readonly presortEnabled: boolean;
  readonly presortPeakDiskBytes: number;
  readonly stepDurationsMs: Readonly<Record<string, number>>;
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
  readonly corporateRecallRowsBuilt?: number;
  readonly perfMetrics?: LoadSnapshotsPerfMetrics;
}

export interface RefreshCorporateRecallSliceOptions {
  readonly db: PrismaClient;
  readonly lockDatabaseUrl?: string | null;
  readonly executedBy?: string;
}

export interface RefreshCorporateRecallSliceSummary {
  readonly syncRunId: string;
  readonly snapshotTag: string;
  readonly corporateRecallRowsBuilt: number;
  readonly staleRunsClosed: number;
  readonly durationMs: number;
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

/**
 * 写入有界字典缓存；仅在达到上限时执行 LRU 淘汰或活跃序刷新，未满时避免对百万级 Map 做无谓删改。
 * 返回 true 表示本次写入触发了淘汰。
 */
function setBoundedCache(
  map: Map<string, number>,
  key: string,
  val: number,
  maxSize: number = DEFAULT_MAX_BOUNDED_DICT_ID_CACHE,
): boolean {
  if (map.has(key)) {
    if (map.size >= maxSize) {
      map.delete(key);
      map.set(key, val);
    } else if (map.get(key) !== val) {
      map.set(key, val);
    }
    return false;
  }
  let evicted = false;
  if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
      evicted = true;
    }
  }
  map.set(key, val);
  return evicted;
}

function touchBoundedCacheIfFull(
  map: Map<string, number>,
  key: string,
  val: number,
  maxSize: number,
): void {
  if (map.size >= maxSize) {
    map.delete(key);
    map.set(key, val);
  }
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

function sanitizeAutovacuumRawValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 16 || !SAFE_PG_BOOL_RELOPT_RE.test(trimmed)) return null;
  return trimmed;
}

function parseManifestBoolField(val: unknown): { ok: boolean; value: boolean | null } {
  if (val === null) return { ok: true, value: null };
  if (typeof val === 'boolean') return { ok: true, value: val };
  if (val === 'true') return { ok: true, value: true };
  if (val === 'false') return { ok: true, value: false };
  return { ok: false, value: null };
}

function parseDeferredAutovacuumManifest(
  notes: string | null | undefined,
): DeferredAutovacuumManifest | null {
  if (!notes) return null;
  for (const line of notes.split(/\r?\n/u)) {
    const idx = line.indexOf(DEFERRED_AUTOVACUUM_MANIFEST_TAG);
    if (idx === -1) continue;
    const rawJson = line.slice(idx + DEFERRED_AUTOVACUUM_MANIFEST_TAG.length).trim();
    try {
      const parsed = JSON.parse(rawJson) as Partial<DeferredAutovacuumManifest>;
      if (parsed?.version === 1 && Array.isArray(parsed.tables)) {
        const validated: CapturedTableAutovacuumSetting[] = [];
        for (const item of parsed.tables) {
          if (!item || typeof item.tablename !== 'string' || !MANAGED_PATENT_DATA_TABLES.has(item.tablename)) {
            continue;
          }
          const mainBool = parseManifestBoolField(item.autovacuumEnabled);
          const toastBool = parseManifestBoolField(item.toastAutovacuumEnabled);
          if (!mainBool.ok || !toastBool.ok) continue;
          const mainRaw = sanitizeAutovacuumRawValue(item.autovacuumRawValue);
          const toastRaw = sanitizeAutovacuumRawValue(item.toastAutovacuumRawValue);
          validated.push({
            tablename: item.tablename as ManagedPatentDataTable,
            autovacuumEnabled: mainBool.value,
            ...(mainRaw !== null ? { autovacuumRawValue: mainRaw } : {}),
            toastAutovacuumEnabled: toastBool.value,
            ...(toastRaw !== null ? { toastAutovacuumRawValue: toastRaw } : {}),
          });
        }
        if (validated.length > 0) {
          return {
            version: 1,
            capturedFrom:
              parsed.capturedFrom === 'recovered_manifest'
                ? 'recovered_manifest'
                : 'live_catalog',
            restored: parsed.restored === true,
            tables: validated,
            unrestoredTables: Array.isArray(parsed.unrestoredTables)
              ? parsed.unrestoredTables.filter((x): x is string => typeof x === 'string')
              : undefined,
          };
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

function stripDeferredManifestsFromNotes(notes: string | null | undefined): string {
  if (!notes) return '';
  return notes
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !line.includes(DEFERRED_INDEX_MANIFEST_TAG) &&
        !line.includes(DEFERRED_AUTOVACUUM_MANIFEST_TAG),
    )
    .join('\n')
    .trim();
}

function formatSyncRunNotesWithManifests(
  baseNotes: string | null | undefined,
  manifests: {
    readonly indexManifest?: DeferredIndexManifest;
    readonly autovacuumManifest?: DeferredAutovacuumManifest;
  },
): string {
  const parts: string[] = [];
  const cleanBase = stripDeferredManifestsFromNotes(baseNotes);
  if (cleanBase) parts.push(cleanBase);
  if (manifests.indexManifest) {
    parts.push(`${DEFERRED_INDEX_MANIFEST_TAG}${JSON.stringify(manifests.indexManifest)}`);
  }
  if (manifests.autovacuumManifest) {
    parts.push(
      `${DEFERRED_AUTOVACUUM_MANIFEST_TAG}${JSON.stringify(manifests.autovacuumManifest)}`,
    );
  }
  return parts.join('\n');
}

/**
 * 在 PostgreSQL SQL 内直接用 `::boolean` 解析 `autovacuum_enabled`（支持 true/false/t/f/yes/no/on/off/1/0 等全部合法写法），
 * 同时捕获原始文本（经白名单正则校验后原样写回，保持 pg_class.reloptions 原样不变）。
 */
async function fetchLiveAutovacuumSettings(
  db: PrismaClient,
): Promise<CapturedTableAutovacuumSetting[]> {
  const managedList = [...MANAGED_PATENT_DATA_TABLE_LIST];
  const rows = await db.$queryRaw<
    Array<{
      tablename: string;
      autovacuum_enabled: boolean | null;
      autovacuum_raw: string | null;
      toast_autovacuum_enabled: boolean | null;
      toast_autovacuum_raw: string | null;
    }>
  >(Prisma.sql`
    SELECT
      c.relname AS tablename,
      (
        SELECT split_part(opt, '=', 2)::boolean
        FROM unnest(COALESCE(c.reloptions, '{}'::text[])) AS opt
        WHERE opt LIKE 'autovacuum_enabled=%'
        LIMIT 1
      ) AS autovacuum_enabled,
      (
        SELECT split_part(opt, '=', 2)
        FROM unnest(COALESCE(c.reloptions, '{}'::text[])) AS opt
        WHERE opt LIKE 'autovacuum_enabled=%'
        LIMIT 1
      ) AS autovacuum_raw,
      (
        SELECT split_part(opt, '=', 2)::boolean
        FROM unnest(COALESCE(t.reloptions, '{}'::text[])) AS opt
        WHERE opt LIKE 'autovacuum_enabled=%'
        LIMIT 1
      ) AS toast_autovacuum_enabled,
      (
        SELECT split_part(opt, '=', 2)
        FROM unnest(COALESCE(t.reloptions, '{}'::text[])) AS opt
        WHERE opt LIKE 'autovacuum_enabled=%'
        LIMIT 1
      ) AS toast_autovacuum_raw
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class t ON t.oid = c.reltoastrelid
    WHERE n.nspname = 'patent'
      AND c.relkind = 'r'
      AND c.relname = ANY(${managedList}::text[])
    ORDER BY c.relname ASC
  `);
  return rows
    .filter((r) => MANAGED_PATENT_DATA_TABLES.has(r.tablename))
    .map((r) => {
      const mainRaw = sanitizeAutovacuumRawValue(r.autovacuum_raw);
      const toastRaw = sanitizeAutovacuumRawValue(r.toast_autovacuum_raw);
      return {
        tablename: r.tablename as ManagedPatentDataTable,
        autovacuumEnabled: typeof r.autovacuum_enabled === 'boolean' ? r.autovacuum_enabled : null,
        ...(mainRaw !== null ? { autovacuumRawValue: mainRaw } : {}),
        toastAutovacuumEnabled:
          typeof r.toast_autovacuum_enabled === 'boolean' ? r.toast_autovacuum_enabled : null,
        ...(toastRaw !== null ? { toastAutovacuumRawValue: toastRaw } : {}),
      };
    });
}

async function resolveTargetAutovacuumSettings(
  db: PrismaClient,
  excludeSyncRunId: string | null,
): Promise<{
  capturedFrom: 'live_catalog' | 'recovered_manifest';
  targetSettings: CapturedTableAutovacuumSetting[];
  hasUnrecoveredPriorManifest: boolean;
}> {
  const liveSettings = await fetchLiveAutovacuumSettings(db);
  const recentManifestRuns = await db.$queryRaw<
    Array<{ id: string; status: string; notes: string | null }>
  >(Prisma.sql`
    SELECT id::text AS id, status, notes
    FROM patent.sync_run
    WHERE notes LIKE ${`%${DEFERRED_AUTOVACUUM_MANIFEST_TAG}%`}
      AND (${excludeSyncRunId}::uuid IS NULL OR id <> ${excludeSyncRunId}::uuid)
    ORDER BY started_at DESC
    LIMIT 20
  `);
  const latestManifest = parseDeferredAutovacuumManifest(recentManifestRuns[0]?.notes);
  if (latestManifest && !latestManifest.restored) {
    const merged = new Map<ManagedPatentDataTable, CapturedTableAutovacuumSetting>();
    for (const s of liveSettings) merged.set(s.tablename, s);
    for (const s of latestManifest.tables) merged.set(s.tablename, s);
    return {
      capturedFrom: 'recovered_manifest',
      targetSettings: [...merged.values()].sort((a, b) =>
        a.tablename.localeCompare(b.tablename),
      ),
      hasUnrecoveredPriorManifest: true,
    };
  }

  // S1 二道防线：若当前 6 张表及 TOAST 恰好全部处于 autovacuum_enabled=false（与本入库器暂停特征完全一致），
  // 但最新清单已标 restored=true 或不存在未恢复最新清单，绝不把 false 当成原值并覆盖清单，也不猜测更早历史行，
  // 而是直接打印醒目告警并拒绝启动，要求人工核对 pg_class.reloptions 或执行 RESET。
  const allLivePaused =
    liveSettings.length === MANAGED_PATENT_DATA_TABLE_LIST.length &&
    liveSettings.every(
      (s) => s.autovacuumEnabled === false && s.toastAutovacuumEnabled === false,
    );
  if (allLivePaused) {
    console.error(
      JSON.stringify({
        event: 'PATENT_IMPORT_AUTOVACUUM_ALL_PAUSED_AMBIGUOUS',
        latestManifestSyncRunId: recentManifestRuns[0]?.id ?? null,
        latestManifestRestored: latestManifest?.restored ?? null,
        tables: liveSettings.map((s) => s.tablename),
        actionRequired:
          'inspect pg_class.reloptions on patent.* tables and run ALTER TABLE patent.<table> RESET (autovacuum_enabled, toast.autovacuum_enabled) before retrying',
      }),
    );
    throw new Error(
      'PATENT_IMPORT_AUTOVACUUM_ALL_PAUSED_AMBIGUOUS: all 6 patent tables and TOAST tables currently have autovacuum_enabled=false while latest manifest is restored=true or absent; refusing to treat false as original baseline (inspect pg_class.reloptions and run ALTER TABLE patent.<table> RESET (autovacuum_enabled, toast.autovacuum_enabled) before retrying)',
    );
  }

  return {
    capturedFrom: 'live_catalog',
    targetSettings: liveSettings,
    hasUnrecoveredPriorManifest: false,
  };
}

function buildAutovacuumRestoreDdls(spec: CapturedTableAutovacuumSetting): string[] {
  if (!MANAGED_PATENT_DATA_TABLES.has(spec.tablename)) {
    throw new Error(`PATENT_AUTOVACUUM_TABLE_FORBIDDEN: ${spec.tablename}`);
  }
  const fq = `patent.${spec.tablename}`;
  if (spec.autovacuumEnabled === null && spec.toastAutovacuumEnabled === null) {
    return [`ALTER TABLE ${fq} RESET (autovacuum_enabled, toast.autovacuum_enabled)`];
  }
  const ddls: string[] = [];
  if (spec.autovacuumEnabled === null) {
    ddls.push(`ALTER TABLE ${fq} RESET (autovacuum_enabled)`);
  } else {
    const rawVal =
      sanitizeAutovacuumRawValue(spec.autovacuumRawValue) ??
      (spec.autovacuumEnabled ? 'true' : 'false');
    ddls.push(`ALTER TABLE ${fq} SET (autovacuum_enabled = '${rawVal}')`);
  }
  if (spec.toastAutovacuumEnabled === null) {
    ddls.push(`ALTER TABLE ${fq} RESET (toast.autovacuum_enabled)`);
  } else {
    const rawToastVal =
      sanitizeAutovacuumRawValue(spec.toastAutovacuumRawValue) ??
      (spec.toastAutovacuumEnabled ? 'true' : 'false');
    ddls.push(`ALTER TABLE ${fq} SET (toast.autovacuum_enabled = '${rawToastVal}')`);
  }
  return ddls;
}

interface PatentImportAdvisoryLockHandle {
  readonly backendPid: number;
  readonly fence: PatentImportFence;
  readonly vacuum: (statement: Prisma.Sql) => Promise<void>;
  readonly release: () => Promise<void>;
}

function extractDatasourceUrlFromPrisma(
  db: PrismaClient,
  explicitUrl?: string | null,
): string | null {
  if (explicitUrl && explicitUrl.trim()) return explicitUrl.trim();
  const internal = db as unknown as {
    _engineConfig?: {
      overrideDatasources?: { db?: { url?: string } };
      datasources?: Array<{ url?: { value?: string } }>;
    };
  };
  const overrideUrl = internal._engineConfig?.overrideDatasources?.db?.url?.trim();
  if (overrideUrl) return overrideUrl;
  const dsUrl = internal._engineConfig?.datasources?.[0]?.url?.value?.trim();
  if (dsUrl) return dsUrl;
  const envUrl = process.env.DATABASE_URL?.trim();
  return envUrl || null;
}

function buildSingleConnectionLockUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set('connection_limit', '1');
  parsed.searchParams.set('pool_timeout', '15');
  return parsed.toString();
}

/**
 * S1 互斥锁：在一条独立专用单连接（connection_limit=1）上申请会话级 pg_try_advisory_lock，
 * 全程不开事务（pg_stat_activity 中保持 state='idle'、backend_xid/backend_xmin 均为 NULL，绝不卡住库级 xmin 地平线）；
 * 第二个并发装载（全量或增量）拿不到锁立即抛出 PATENT_IMPORT_ALREADY_RUNNING 退出；
 * 进程若被 SIGKILL 强杀，PostgreSQL 会随 TCP/socket 断开立即自动释放会话锁。
 */
async function acquirePatentImportAdvisoryLock(
  db: PrismaClient,
  explicitUrl?: string | null,
): Promise<PatentImportAdvisoryLockHandle> {
  const baseUrl = extractDatasourceUrlFromPrisma(db, explicitUrl);
  if (!baseUrl) {
    throw new Error(
      'PATENT_IMPORT_LOCK_URL_MISSING: cannot create dedicated advisory-lock connection (pass lockDatabaseUrl or construct PrismaClient with datasourceUrl)',
    );
  }
  const ClientCtor = db.constructor as new (args: { datasourceUrl: string }) => PrismaClient;
  const lockUrl = new URL(buildSingleConnectionLockUrl(baseUrl));
  // 持锁连接禁止连接池按空闲或寿命回收：换成新连接后不再持锁，解锁会落空
  lockUrl.searchParams.set('max_idle_connection_lifetime', '0');
  lockUrl.searchParams.set('max_connection_lifetime', '0');
  const lockClient = new ClientCtor({
    datasourceUrl: lockUrl.toString(),
  });
  try {
    await lockClient.$connect();
    // 先阻止新旧写事务交错，再在同一条语句内锁定本次会话和代次。
    const generation = randomInt(1, 0x7fffffff);
    const [guard] = await lockClient.$queryRaw<
      Array<{ pid: number; drained: boolean; locked: boolean; generation_locked: boolean }>
    >(Prisma.sql`
      WITH barrier AS MATERIALIZED (
        SELECT pg_try_advisory_xact_lock(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_FENCE_LOCK_ID}::int4) AS drained
      ), owner AS MATERIALIZED (
        SELECT drained, CASE WHEN drained THEN pg_try_advisory_lock(
          ${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_ADVISORY_LOCK_ID}::int4
        ) ELSE false END AS locked FROM barrier
      )
      SELECT pg_backend_pid()::int AS pid, drained, locked,
        CASE WHEN locked THEN pg_try_advisory_lock(
          ${PATENT_IMPORT_GENERATION_LOCK_NS}::int4, ${generation}::int4
        ) ELSE false END AS generation_locked
      FROM owner
    `);
    if (!guard?.locked || !guard.generation_locked || !guard.pid) {
      throw new Error(
        `PATENT_IMPORT_ALREADY_RUNNING: ${guard?.drained === false ? 'a writer transaction of the previous lock holder is still in flight' : 'another patent import holds the lock'}`,
      );
    }
    const backendPid = guard.pid;
    let released = false;
    return {
      backendPid,
      fence: { backendPid, generation, lost: false },
      // VACUUM 不能在事务内执行。独占一条不回收的连接，事务内先验证所有权，
      // 再将共享锁延续到事务外，维护完成或连接断开即释放，不占用主连接池。
      vacuum: async (statement) => {
        const maintenance = new ClientCtor({ datasourceUrl: lockUrl.toString() });
        try {
          await maintenance.$transaction(async (tx) => {
            await assertPatentImportFence(tx);
            await tx.$executeRaw(Prisma.sql`
              SELECT pg_advisory_lock_shared(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_FENCE_LOCK_ID}::int4)
            `);
          });
          await maintenance.$executeRaw(statement);
        } finally {
          await maintenance.$disconnect();
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        try {
          const unlockRows = await lockClient.$queryRaw<
            Array<{ unlocked: boolean; generation_unlocked: boolean }>
          >(Prisma.sql`
            SELECT
              pg_advisory_unlock(${PATENT_IMPORT_ADVISORY_LOCK_NS}::int4, ${PATENT_IMPORT_ADVISORY_LOCK_ID}::int4) AS unlocked,
              pg_advisory_unlock(${PATENT_IMPORT_GENERATION_LOCK_NS}::int4, ${generation}::int4) AS generation_unlocked
          `);
          if (unlockRows[0]?.unlocked !== true || unlockRows[0]?.generation_unlocked !== true) {
            console.error(
              JSON.stringify({
                event: 'PATENT_IMPORT_LOCK_RELEASE_NOT_HELD',
                backendPid,
                detail: 'lock session was replaced or terminated before release; writes after the loss were refused by the fence',
              }),
            );
          }
        } catch (err) {
          console.error(
            JSON.stringify({
              event: 'PATENT_IMPORT_LOCK_RELEASE_FAILED',
              backendPid,
              error: err instanceof Error ? err.name : 'unknown',
            }),
          );
        } finally {
          await lockClient.$disconnect().catch(() => undefined);
        }
      },
    };
  } catch (err) {
    await lockClient.$disconnect().catch(() => undefined);
    throw err;
  }
}

async function withPatentImportAdvisoryLock<T>(
  db: PrismaClient,
  lockDatabaseUrl: string | null | undefined,
  run: (lock: PatentImportAdvisoryLockHandle) => Promise<T>,
): Promise<T> {
  const lock = await acquirePatentImportAdvisoryLock(db, lockDatabaseUrl);
  try {
    return await patentImportFenceStorage.run(lock.fence, () => run(lock));
  } finally {
    lock.fence.lost = true;
    await lock.release();
  }
}

export interface PatentImportRun {
  /** 可在持有事务共享栅栏时发布同步文件，外部调用只在发起前做检查。 */
  readonly runFenced: (write?: () => void) => Promise<void>;
  readonly loadSnapshots: (
    opts: Omit<LoadSnapshotsOptions, 'db' | 'lockDatabaseUrl'>,
  ) => Promise<LoadSnapshotsSummary>;
}

/** 抽取和落库共用同一持锁会话，落库阶段直接沿用该会话及其失锁围栏。 */
export function withPatentImportLock<T>(
  db: PrismaClient,
  lockDatabaseUrl: string | null,
  run: (importRun: PatentImportRun) => Promise<T>,
): Promise<T> {
  return withPatentImportAdvisoryLock(db, lockDatabaseUrl, (lock) => run({
    runFenced: async (write) => {
      const fence = lock.fence;
      if (patentImportFenceStorage.getStore() !== fence || fence.lost) {
        throw patentImportLockLost(fence);
      }
      let waitingForFence = false;
      try {
        await db.$transaction(async (tx) => {
          await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '2s'`);
          waitingForFence = true;
          await assertPatentImportFence(tx);
          waitingForFence = false;
          write?.();
        }, { maxWait: 15_000, timeout: 10_000 });
      } catch (err) {
        // 排他研究事务可以在旧会话失锁后接管。等待超时后用新事务视图核实归属；
        // 仍持锁时保留原数据库错误，避免把短暂的锁竞争误报为失锁。
        if (waitingForFence && extractPgSqlState(err) === '55P03' &&
            (fence.lost || !(await ownsPatentImportLock(db, fence)))) {
          fence.lost = true;
          throw patentImportLockLost(fence);
        }
        throw err;
      }
    },
    loadSnapshots: async (opts) => {
      if (patentImportFenceStorage.getStore() !== lock.fence || lock.fence.lost) {
        throw patentImportLockLost(lock.fence);
      }
      return loadSnapshots({ ...opts, db, lockDatabaseUrl }, lock);
    },
  }));
}

async function pauseAutovacuumOnManagedTables(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedTableAutovacuumSetting>,
): Promise<void> {
  if (specs.length === 0) return;
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '10s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
      await assertPatentImportFence(tx);
      for (const spec of specs) {
        if (!MANAGED_PATENT_DATA_TABLES.has(spec.tablename)) {
          throw new Error(`PATENT_AUTOVACUUM_TABLE_FORBIDDEN: ${spec.tablename}`);
        }
        const ddl = `ALTER TABLE patent.${spec.tablename} SET (autovacuum_enabled = false, toast.autovacuum_enabled = false)`;
        await tx.$executeRaw(Prisma.sql`SELECT set_config('patent.ddl', ${ddl}, true)`);
        await tx.$executeRaw(Prisma.sql`DO $$ BEGIN EXECUTE current_setting('patent.ddl'); END $$`);
      }
    },
    { maxWait: 15_000, timeout: 90_000 },
  );
}

async function restoreOneTableAutovacuum(
  db: PrismaClient,
  spec: CapturedTableAutovacuumSetting,
  lockTimeoutSec: number,
): Promise<void> {
  const ddls = buildAutovacuumRestoreDdls(spec);
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT set_config('lock_timeout', ${`${lockTimeoutSec}s`}, true)`,
      );
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
      await assertPatentImportFence(tx);
      for (const ddl of ddls) {
        await tx.$executeRaw(Prisma.sql`SELECT set_config('patent.ddl', ${ddl}, true)`);
        await tx.$executeRaw(Prisma.sql`DO $$ BEGIN EXECUTE current_setting('patent.ddl'); END $$`);
      }
    },
    { maxWait: 15_000, timeout: 90_000 },
  );
}

async function restoreAutovacuumSettingsStrict(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedTableAutovacuumSetting>,
  lockTimeoutSec = 30,
): Promise<void> {
  for (const spec of specs) {
    await restoreOneTableAutovacuum(db, spec, lockTimeoutSec);
  }
}

async function restoreAutovacuumSettingsBestEffort(
  db: PrismaClient,
  specs: ReadonlyArray<CapturedTableAutovacuumSetting>,
): Promise<Array<{ tablename: string; error: string }>> {
  const failures: Array<{ tablename: string; error: string }> = [];
  for (const spec of specs) {
    try {
      await restoreOneTableAutovacuum(db, spec, 5);
    } catch (err) {
      if (patentImportFenceStorage.getStore()?.lost) throw err;
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      failures.push({ tablename: spec.tablename, error: msg });
    }
  }
  return failures;
}

function diffAutovacuumSettings(
  expected: ReadonlyArray<CapturedTableAutovacuumSetting>,
  actual: ReadonlyArray<CapturedTableAutovacuumSetting>,
): string[] {
  const actualByName = new Map(actual.map((s) => [s.tablename, s]));
  const mismatches: string[] = [];
  for (const exp of expected) {
    const act = actualByName.get(exp.tablename);
    if (!act) {
      mismatches.push(`missing:${exp.tablename}`);
    } else if (
      act.autovacuumEnabled !== exp.autovacuumEnabled ||
      act.toastAutovacuumEnabled !== exp.toastAutovacuumEnabled
    ) {
      mismatches.push(
        `mismatch:${exp.tablename}(expected=${String(exp.autovacuumEnabled)}/${String(exp.toastAutovacuumEnabled)},actual=${String(act.autovacuumEnabled)}/${String(act.toastAutovacuumEnabled)})`,
      );
    }
  }
  return mismatches;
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

const CORPORATE_RECALL_INDEX_NAMES: ReadonlySet<string> = new Set([
  'corporate_publication_recall_country_idx',
  'corporate_publication_recall_prefixes_gin_idx',
]);

async function hasCorporatePublicationRecallSchema(db: PrismaClient): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ present: boolean }>>(Prisma.sql`
    SELECT (
      to_regclass('patent.corporate_publication_recall') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM pg_attribute a
        WHERE a.attrelid = to_regclass('patent.data_generation')
          AND a.attname = 'recall_ready_sync_run_id'
          AND NOT a.attisdropped
      )
      AND EXISTS (
        SELECT 1
        FROM pg_attribute a
        WHERE a.attrelid = to_regclass('patent.data_generation')
          AND a.attname = 'recall_published_at'
          AND NOT a.attisdropped
      )
    ) AS present
  `);
  return Boolean(rows[0]?.present);
}

async function dropCorporateRecallIndexes(db: PrismaClient): Promise<void> {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '15s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
      await assertPatentImportFence(tx);
      await tx.$executeRaw(
        Prisma.sql`DROP INDEX IF EXISTS patent.corporate_publication_recall_country_idx`,
      );
      await tx.$executeRaw(
        Prisma.sql`DROP INDEX IF EXISTS patent.corporate_publication_recall_prefixes_gin_idx`,
      );
    },
    { maxWait: 15_000, timeout: 90_000 },
  );
}

async function ensureCorporateRecallIndexes(
  db: PrismaClient,
  lockTimeoutSec = 30,
): Promise<void> {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT set_config('lock_timeout', ${`${lockTimeoutSec}s`}, true)`,
      );
      await assertPatentImportFence(tx);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '3600s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL maintenance_work_mem = '256MB'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL max_parallel_maintenance_workers = 0`);
      await tx.$executeRaw(Prisma.sql`
        CREATE INDEX IF NOT EXISTS corporate_publication_recall_country_idx
          ON patent.corporate_publication_recall (effective_country)
      `);
      await tx.$executeRaw(Prisma.sql`
        CREATE INDEX IF NOT EXISTS corporate_publication_recall_prefixes_gin_idx
          ON patent.corporate_publication_recall USING gin (all_prefixes)
          WITH (fastupdate = off)
      `);
    },
    { maxWait: 15_000, timeout: 3_600_000 },
  );
}

async function rebuildCorporatePublicationRecallSlice(opts: {
  readonly db: PrismaClient;
  readonly lockDatabaseUrl?: string | null;
  readonly activeSyncId: string | null;
  readonly advisoryLock: PatentImportAdvisoryLockHandle;
}): Promise<number> {
  const { db, lockDatabaseUrl, activeSyncId, advisoryLock } = opts;
  const hbKeeper = await startOutOfBandHeartbeat(db, lockDatabaseUrl, activeSyncId);
  try {
    await dropCorporateRecallIndexes(db);

    const insertedRows = await runAsPatentImportWriter(
      db,
      async (tx) => {
        // singleWorker=true 已设定 work_mem='32MB'、maintenance_work_mem='256MB'、max_parallel_workers_per_gather='0'
        // （严守 2 GiB 容器与 64 MiB /dev/shm 红线）；此处仅补充禁用大连接嵌套循环。
        await tx.$executeRaw(Prisma.sql`SELECT set_config('enable_nestloop', 'off', true)`);
        await tx.$executeRaw(Prisma.sql`TRUNCATE TABLE patent.corporate_publication_recall`);
        const affected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.corporate_publication_recall (
            effective_country,
            assignee_dict_id,
            assignee_seq,
            recent_pub_count,
            pa_filing_date,
            pa_publication_date,
            pub_filing_date,
            pub_publication_date,
            publication_number,
            family_key,
            all_prefixes
          )
          SELECT
            s.effective_country,
            s.assignee_dict_id,
            s.assignee_seq,
            s.recent_pub_count,
            s.pa_filing_date,
            s.pa_publication_date,
            s.pub_filing_date,
            s.pub_publication_date,
            s.publication_number,
            s.family_key,
            s.all_prefixes
          FROM (
            SELECT
              COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
              pa.assignee_dict_id,
              pa.assignee_seq,
              d.recent_pub_count,
              pa.filing_date AS pa_filing_date,
              pa.publication_date AS pa_publication_date,
              p.filing_date AS pub_filing_date,
              p.publication_date AS pub_publication_date,
              pa.publication_number,
              COALESCE(NULLIF(btrim(p.family_id), ''), pa.publication_number) AS family_key,
              ARRAY(
                SELECT DISTINCT pref
                FROM unnest(p.cpc_prefixes || p.ipc_prefixes) AS pref
                WHERE pref IS NOT NULL AND pref <> ''
                ORDER BY pref
              ) AS all_prefixes
            FROM patent.publication_assignee pa
            JOIN patent.assignee_dict d
              ON d.id = pa.assignee_dict_id
            JOIN patent.publication p
              ON p.publication_number = pa.publication_number
            WHERE d.entity_kind IN ('corporate', 'ip_holding_shell')
              AND d.is_natural_person = false
              AND d.shell_unresolved = false
              AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) ~ '^[A-Z]{2,4}$'
              AND (cardinality(p.cpc_prefixes) > 0 OR cardinality(p.ipc_prefixes) > 0)
          ) s
          WHERE cardinality(s.all_prefixes) > 0
          ORDER BY
            s.effective_country ASC,
            s.assignee_dict_id ASC,
            s.pa_filing_date DESC NULLS LAST,
            s.pa_publication_date DESC NULLS LAST,
            s.publication_number DESC,
            s.assignee_seq ASC
        `);
        return Number(affected);
      },
      { timeoutMs: 3_600_000, singleWorker: true },
    );

    await ensureCorporateRecallIndexes(db, 30);
    await hbKeeper.pulseNow();
    await advisoryLock.vacuum(
      Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0) patent.corporate_publication_recall`,
    );
    await runOwnerTableAnalyze(
      db,
      Prisma.sql`ANALYZE patent.corporate_publication_recall`,
    );

    const idxVerify = await db.$queryRaw<Array<{ valid_cnt: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS valid_cnt
      FROM pg_index ix
      JOIN pg_class i ON i.oid = ix.indexrelid
      WHERE ix.indrelid = 'patent.corporate_publication_recall'::regclass
        AND ix.indisvalid
        AND i.relname IN (
          'corporate_publication_recall_country_idx',
          'corporate_publication_recall_prefixes_gin_idx'
        )
    `);
    if ((idxVerify[0]?.valid_cnt ?? 0) !== 2) {
      throw new Error(
        `PATENT_CORPORATE_RECALL_INDEXES_INVALID: expected 2 valid indexes on patent.corporate_publication_recall, got ${idxVerify[0]?.valid_cnt ?? 0}`,
      );
    }

    return insertedRows;
  } finally {
    await hbKeeper.stop();
  }
}

/**
 * 独立受导入锁保护的离线窄切片刷新入口（供纯 DDL 迁移落地后或增量导入完成后按需构建/刷新）：
 *  1) 复用 `acquirePatentImportAdvisoryLock` 独占 `(PATE, FENC)/(PATE, LOAD)`，与在途重建/增量/研究同步互斥；
 *  2) 先将 `data_generation.recall_ready_sync_run_id` 置为 `NULL` 提交，使在线读侧无锁切回基表回退路径；
 *  3) 按 `work_mem='32MB'`、`max_parallel_workers_per_gather='0'`、`enable_nestloop='off'` 聚簇重灌，
 *     重建 2 座紧凑索引并执行 `VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0)` 与 `ANALYZE`；
 *  4) 仅在 `data_generation.sync_run_id` 未变时原子绑定 `recall_ready_sync_run_id` 与 `recall_published_at`。
 */
export async function refreshCorporatePublicationRecallSlice(
  opts: RefreshCorporateRecallSliceOptions,
): Promise<RefreshCorporateRecallSliceSummary> {
  const { db } = opts;
  const startedMs = Date.now();
  const executedBy = sanitizeExecutedBy(opts.executedBy ?? 'recall-slice-refresh-cli');

  const connInfo = await db.$queryRaw<
    Array<{
      session_user: string;
      can_set_writer: boolean;
      can_manage_ddl: boolean;
    }>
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
  if (!connInfo[0].can_manage_ddl) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_MANAGE_INDEXES: recall slice refresh requires patent schema/table owner or superuser (session_user=${connInfo[0].session_user})`,
    );
  }
  if (!(await hasCorporatePublicationRecallSchema(db))) {
    throw new Error(
      'PATENT_CORPORATE_RECALL_SCHEMA_MISSING: apply migration 20261214040000_patent_corporate_recall_slice before refreshing recall slice',
    );
  }

  const advisoryLock = await acquirePatentImportAdvisoryLock(db, opts.lockDatabaseUrl);
  try {
    return await patentImportFenceStorage.run(advisoryLock.fence, async () => {
      const staleRunsClosed = await closeStaleRunningSyncRuns(db, executedBy);

      const readyRows = await db.$queryRaw<
        Array<{
          ready_ok: boolean;
          sync_run_id: string | null;
          snapshot_tag: string | null;
        }>
      >(Prisma.sql`
        WITH latest_ready_run AS (
          SELECT id, finished_at, snapshot_tag
          FROM patent.sync_run
          WHERE status = 'SUCCEEDED' AND data_ready = true
          ORDER BY finished_at DESC NULLS LAST, started_at DESC
          LIMIT 1
        ),
        active_mutating_run AS (
          SELECT id
          FROM patent.sync_run
          WHERE status IN ('RUNNING', 'REBUILDING')
            AND job_kind IN ('INITIAL_FULL', 'PARQUET_REBUILD', 'MONTHLY_INCREMENTAL')
            AND heartbeat_at >= clock_timestamp() - interval '30 minutes'
          LIMIT 1
        ),
        valid_sentinel AS (
          SELECT g.sync_run_id::text AS sync_run_id, g.snapshot_tag
          FROM patent.data_generation g
          JOIN latest_ready_run r ON r.id = g.sync_run_id
          WHERE g.singleton = true
            AND g.snapshot_tag = r.snapshot_tag
            AND btrim(g.snapshot_tag) <> ''
            AND r.finished_at IS NOT NULL
        ),
        base_tables_nonempty AS (
          SELECT (
            EXISTS (SELECT 1 FROM patent.publication LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.publication_assignee LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.publication_inventor LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.assignee_dict LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.citation_edge LIMIT 1)
            AND EXISTS (SELECT 1 FROM patent.benchmark_anchor LIMIT 1)
          ) AS ok
        )
        SELECT
          (
            NOT EXISTS (SELECT 1 FROM active_mutating_run)
            AND EXISTS (SELECT 1 FROM valid_sentinel)
            AND (SELECT ok FROM base_tables_nonempty)
          ) AS ready_ok,
          (SELECT sync_run_id FROM valid_sentinel LIMIT 1) AS sync_run_id,
          (SELECT snapshot_tag FROM valid_sentinel LIMIT 1) AS snapshot_tag
      `);

      const targetSyncRunId = readyRows[0]?.sync_run_id ?? null;
      const targetSnapshotTag = readyRows[0]?.snapshot_tag ?? null;
      if (!readyRows[0]?.ready_ok || !targetSyncRunId || !targetSnapshotTag) {
        throw new Error(
          'PATENT_CORPORATE_RECALL_SOURCE_NOT_READY: base patent subset must be in a valid READY state without active mutating runs before refreshing corporate_publication_recall',
        );
      }

      // 先解绑代次并提交，确保在线读侧在窄片删建索引与 TRUNCATE 期间全部无锁走基表回退路径
      await runAsPatentImportWriter(db, async (tx) => {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.data_generation
          SET recall_ready_sync_run_id = NULL,
              recall_published_at = NULL
          WHERE singleton = true
            AND (recall_ready_sync_run_id IS NOT NULL OR recall_published_at IS NOT NULL)
        `);
      });

      let corporateRecallRowsBuilt = 0;
      try {
        corporateRecallRowsBuilt = await rebuildCorporatePublicationRecallSlice({
          db,
          lockDatabaseUrl: opts.lockDatabaseUrl,
          activeSyncId: null,
          advisoryLock,
        });
      } catch (buildErr) {
        if (!advisoryLock.fence.lost) {
          await runAsPatentImportWriter(db, async (tx) => {
            await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '5s'`);
            await tx.$executeRaw(Prisma.sql`
              UPDATE patent.data_generation
              SET recall_ready_sync_run_id = NULL,
                  recall_published_at = NULL
              WHERE singleton = true
            `);
            await tx.$executeRaw(Prisma.sql`TRUNCATE TABLE patent.corporate_publication_recall`);
          }).catch(() => undefined);
          await ensureCorporateRecallIndexes(db, 5).catch(() => undefined);
        }
        throw buildErr;
      }

      await runAsPatentImportWriter(db, async (tx) => {
        const updated = await tx.$executeRaw(Prisma.sql`
          UPDATE patent.data_generation
          SET recall_ready_sync_run_id = ${targetSyncRunId}::uuid,
              recall_published_at = clock_timestamp()
          WHERE singleton = true
            AND sync_run_id = ${targetSyncRunId}::uuid
            AND snapshot_tag = ${targetSnapshotTag}
        `);
        if (Number(updated) !== 1) {
          await tx.$executeRaw(Prisma.sql`TRUNCATE TABLE patent.corporate_publication_recall`);
          throw new Error(
            `PATENT_CORPORATE_RECALL_GENERATION_CHANGED: data_generation changed during slice refresh (expected sync_run_id=${targetSyncRunId})`,
          );
        }
      });
      await runOwnerTableAnalyze(db, Prisma.sql`ANALYZE patent.data_generation`);

      return {
        syncRunId: targetSyncRunId,
        snapshotTag: targetSnapshotTag,
        corporateRecallRowsBuilt,
        staleRunsClosed,
        durationMs: Date.now() - startedMs,
      };
    });
  } finally {
    await advisoryLock.release();
  }
}

export function getFilteredBaselineSecondaryIndexes(
  pctNumberPresent: boolean,
): CapturedSecondaryIndex[] {
  return FALLBACK_BASELINE_INDEXES.filter(
    (s) => !s.requiresPctNumberColumn || pctNumberPresent,
  )
    .map(({ tablename, indexname, indexdef }) => ({ tablename, indexname, indexdef }))
    .sort((a, b) => a.indexname.localeCompare(b.indexname));
}

export async function resolveTargetSecondaryIndexes(
  db: PrismaClient,
  excludeSyncRunId: string | null,
  pctNumberPresent: boolean,
  clearsUnloggedData = false,
): Promise<{
  capturedFrom: 'live_catalog' | 'recovered_manifest' | 'fallback_baseline';
  targetIndexes: CapturedSecondaryIndex[];
  hasUnrecoveredPriorManifest: boolean;
  missingBaselineIndexes: string[];
}> {
  const liveValid = (await fetchLiveSecondaryIndexes(db)).filter((r) => r.indisvalid);
  const liveByName = new Map(liveValid.map((r) => [r.indexname, r]));
  const filteredBaseline = getFilteredBaselineSecondaryIndexes(pctNumberPresent);
  const missingBaselineFromLive = filteredBaseline
    .filter((b) => !liveByName.has(b.indexname))
    .map((b) => b.indexname);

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
  const hasUnrecoveredManifest = Boolean(priorManifest && !priorManifest.restored);

  const buildMergedUnion = (opts: {
    includeBaseline: boolean;
    includePriorManifest: boolean;
  }): CapturedSecondaryIndex[] => {
    const merged = new Map<string, CapturedSecondaryIndex>();
    if (opts.includeBaseline) {
      for (const base of filteredBaseline) {
        merged.set(base.indexname, base);
      }
    }
    if (opts.includePriorManifest && priorManifest) {
      for (const item of priorManifest.indexes) {
        if (!pctNumberPresent && item.indexname === 'publication_pct_number_idx') continue;
        merged.set(item.indexname, item);
      }
    }
    for (const [name, live] of liveByName.entries()) {
      merged.set(name, {
        tablename: live.tablename,
        indexname: live.indexname,
        indexdef: live.indexdef,
      });
    }
    return [...merged.values()].sort((a, b) => a.indexname.localeCompare(b.indexname));
  };

  const fetchLatestClearRunStatus = async () => {
    const latestClearRuns = await db.$queryRaw<
      Array<{ id: string; status: string; notes: string | null }>
    >(Prisma.sql`
      SELECT id::text AS id, status, notes
      FROM patent.sync_run
      WHERE clears_unlogged_data = true
        AND (${excludeSyncRunId}::uuid IS NULL OR id <> ${excludeSyncRunId}::uuid)
      ORDER BY started_at DESC
      LIMIT 1
    `);
    const run = latestClearRuns[0] ?? null;
    const manifest = parseDeferredIndexManifest(run?.notes);
    const manifestNames = manifest
      ? new Set(manifest.indexes.map((item) => item.indexname))
      : null;
    const coreBaseline = getFilteredBaselineSecondaryIndexes(false);
    const isCompleteSuccess = Boolean(
      run &&
        run.status === 'SUCCEEDED' &&
        manifest &&
        manifest.restored === true &&
        manifestNames &&
        coreBaseline.every((b) => manifestNames.has(b.indexname)),
    );
    return { run, manifest, manifestNames, isCompleteSuccess };
  };

  if (clearsUnloggedData) {
    // M1 防漂移：若基线索引既不在 live 也不在未恢复 manifest，先核对最近一次清空式重建是否「完整成功」
    // （status='SUCCEEDED'、restored=true 且覆盖全部核心基线索引，排除类似 7001ac1e 仅含 1 索引的残缺 manifest）。
    // 若最近一次完整成功的 manifest 中包含该缺失基线索引，说明它是在成功重建之后才被迁移删除或改名的，
    // 绝不静默建回，直接在开跑/TRUNCATE 之前报错停下并提示更新 FALLBACK_BASELINE_INDEXES。
    const priorManifestNames =
      hasUnrecoveredManifest && priorManifest
        ? new Set(priorManifest.indexes.map((item) => item.indexname))
        : null;
    const missingFromLiveAndPriorManifest = filteredBaseline
      .filter(
        (b) =>
          !liveByName.has(b.indexname) &&
          (!priorManifestNames || !priorManifestNames.has(b.indexname)),
      )
      .map((b) => b.indexname);

    if (missingFromLiveAndPriorManifest.length > 0) {
      const latestClear = await fetchLatestClearRunStatus();
      if (latestClear.run && latestClear.isCompleteSuccess && latestClear.manifestNames) {
        const driftedBaselineIndexes = missingFromLiveAndPriorManifest.filter((name) =>
          latestClear.manifestNames!.has(name),
        );
        if (driftedBaselineIndexes.length > 0) {
          console.error(
            JSON.stringify({
              event: 'PATENT_IMPORT_BASELINE_DRIFT',
              latestCompleteSyncRunId: latestClear.run.id,
              driftedBaselineIndexes,
              liveCount: liveByName.size,
              actionRequired:
                '若迁移有意删除或改名上述索引，请先更新 FALLBACK_BASELINE_INDEXES 后再重试；否则请核实并手工补建',
            }),
          );
          throw new Error(
            `PATENT_IMPORT_BASELINE_DRIFT: ${driftedBaselineIndexes.length} baseline secondary index(es) disappeared after complete successful rebuild (sync_run=${latestClear.run.id}): ${driftedBaselineIndexes.join(', ')}; 若迁移已删除或改名上述索引，请先更新 FALLBACK_BASELINE_INDEXES 后再重试（若系误删请先核实并手工补建）`,
          );
        }
      }
    }

    // 清空式重建：目标集合必须至少包含按 pct_number 过滤后的完整基线，再合并未恢复清单与 live 目录
    // （同名索引按 live > 未恢复清单 > 基线 覆盖，保证既不漏建历史基线，也保留后续迁移对索引定义的更新）。
    const targetIndexes = buildMergedUnion({
      includeBaseline: true,
      includePriorManifest: hasUnrecoveredManifest,
    });

    if (hasUnrecoveredManifest && priorManifest) {
      const priorNames = new Set(priorManifest.indexes.map((item) => item.indexname));
      const backfilledBeyondManifest = filteredBaseline
        .filter((b) => !liveByName.has(b.indexname) && !priorNames.has(b.indexname))
        .map((b) => b.indexname);
      if (backfilledBeyondManifest.length > 0) {
        console.warn(
          JSON.stringify({
            event: 'PATENT_IMPORT_INDEX_FALLBACK_BASELINE_USED',
            reason:
              'baseline backfilled secondary indexes missing from both live catalog and unrecovered manifest',
            liveCount: liveByName.size,
            manifestCount: priorManifest.indexes.length,
            missingBaselineCount: backfilledBeyondManifest.length,
            missingBaselineIndexes: backfilledBeyondManifest,
            totalTargetCount: targetIndexes.length,
          }),
        );
      }
      return {
        capturedFrom: 'recovered_manifest',
        targetIndexes,
        hasUnrecoveredPriorManifest: true,
        missingBaselineIndexes: missingBaselineFromLive,
      };
    }

    if (missingBaselineFromLive.length > 0) {
      console.warn(
        JSON.stringify({
          event: 'PATENT_IMPORT_INDEX_FALLBACK_BASELINE_USED',
          reason:
            liveByName.size === 0
              ? 'zero live secondary indexes; restored full baseline target set'
              : 'live secondary indexes are missing baseline entries; merged full baseline with live catalog',
          liveCount: liveByName.size,
          missingBaselineCount: missingBaselineFromLive.length,
          missingBaselineIndexes: missingBaselineFromLive,
          totalTargetCount: targetIndexes.length,
        }),
      );
      return {
        capturedFrom: 'fallback_baseline',
        targetIndexes,
        hasUnrecoveredPriorManifest: true,
        missingBaselineIndexes: missingBaselineFromLive,
      };
    }

    return {
      capturedFrom: 'live_catalog',
      targetIndexes,
      hasUnrecoveredPriorManifest: false,
      missingBaselineIndexes: [],
    };
  }

  // 增量模式（clearsUnloggedData=false）：不删建索引，但发现未恢复清单或基线缺失（上次旧版失败/不完整清单遗留）时拦截启动
  if (hasUnrecoveredManifest) {
    return {
      capturedFrom: 'recovered_manifest',
      targetIndexes: buildMergedUnion({
        includeBaseline: true,
        includePriorManifest: true,
      }),
      hasUnrecoveredPriorManifest: true,
      missingBaselineIndexes: missingBaselineFromLive,
    };
  }

  if (missingBaselineFromLive.length > 0) {
    const latestClear = await fetchLatestClearRunStatus();
    const priorManifestNames = priorManifest
      ? new Set(priorManifest.indexes.map((item) => item.indexname))
      : null;
    const priorManifestIncomplete =
      !priorManifestNames ||
      filteredBaseline.some((b) => !priorManifestNames.has(b.indexname));
    if (
      (latestClear.run !== null && !latestClear.isCompleteSuccess) ||
      (priorManifest !== null && priorManifestIncomplete)
    ) {
      const targetIndexes = buildMergedUnion({
        includeBaseline: true,
        includePriorManifest: false,
      });
      console.warn(
        JSON.stringify({
          event: 'PATENT_IMPORT_INDEX_FALLBACK_BASELINE_USED',
          reason:
            'incremental run detected missing baseline secondary indexes without complete restored manifest',
          liveCount: liveByName.size,
          latestClearRunId: latestClear.run?.id ?? null,
          latestClearRunStatus: latestClear.run?.status ?? null,
          missingBaselineCount: missingBaselineFromLive.length,
          missingBaselineIndexes: missingBaselineFromLive,
          totalTargetCount: targetIndexes.length,
        }),
      );
      return {
        capturedFrom: 'fallback_baseline',
        targetIndexes,
        hasUnrecoveredPriorManifest: true,
        missingBaselineIndexes: missingBaselineFromLive,
      };
    }
  }

  return {
    capturedFrom: 'live_catalog',
    targetIndexes: [...liveByName.values()]
      .map(({ tablename, indexname, indexdef }) => ({ tablename, indexname, indexdef }))
      .sort((a, b) => a.indexname.localeCompare(b.indexname)),
    hasUnrecoveredPriorManifest: false,
    missingBaselineIndexes: missingBaselineFromLive,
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
      await assertPatentImportFence(tx);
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
      await assertPatentImportFence(tx);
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
  stageLabel: string,
): Promise<void> {
  const stageStartMs = Date.now();
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const idxStartMs = Date.now();
    await buildOneCapturedIndex(db, spec, 30);
    await refreshSyncRunHeartbeat(db, activeSyncId);
    emitLoadProgress({
      syncRunId: activeSyncId,
      step: stageLabel,
      indexName: spec.indexname,
      tableName: spec.tablename,
      completed: i + 1,
      total: specs.length,
      indexDurationSec: Number(((Date.now() - idxStartMs) / 1000).toFixed(2)),
      elapsedSec: Number(((Date.now() - stageStartMs) / 1000).toFixed(1)),
      nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
    });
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
      if (patentImportFenceStorage.getStore()?.lost) throw err;
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      failures.push({ name: spec.indexname, error: msg });
    }
  }
  return failures;
}

export interface NaturalPersonPromotionScanStats {
  readonly candidatesScanned: number;
  readonly eligibleCandidates: number;
  readonly directPubsCount: number;
  readonly targetFamiliesCount: number;
  readonly neededPubsCount: number;
  readonly inventorPairsScanned: number;
  readonly promotedIds: Set<number>;
}

export interface NaturalPersonPromotionStageProgress {
  readonly substep:
    | 'candidates_loaded'
    | 'direct_pubs_resolved'
    | 'pub_families_resolved'
    | 'family_pubs_expanded'
    | 'inventors_collected'
    | 'cursor_direct_scan'
    | 'cursor_family_scan';
  readonly candidatesScanned: number;
  readonly eligibleCandidates: number;
  readonly directPubsCount: number;
  readonly targetFamiliesCount: number;
  readonly neededPubsCount: number;
  readonly inventorPairsScanned: number;
  readonly promotedCount: number;
  readonly elapsedSec: number;
}

export interface NaturalPersonPromotionHooks {
  readonly onStageProgress?: (
    progress: NaturalPersonPromotionStageProgress,
  ) => Promise<void> | void;
}

/**
 * Step 7 集合式自然人补标（单遍扫描，零逐页循环全表扫）：
 *  1) 一次读取 assignee_dict 全部 2～8 词（实词 2～6 词）及 2～5 字非 ASCII、无法定后缀、无数字的 corporate 候选，
 *     并在内存中用 prepareAssigneeWordSetProbe 做无损预筛（剔除含组织/高校词根或含 & 等不可能命中的候选）；
 *  2) 将全部有效候选一次性写入事务级 TEMP TABLE，按 publication_assignee → publication（直连与同族）
 *     → publication_inventor 逐阶段单遍集合连接（大外表自动关闭 NestLoop/MergeJoin 强制 Hash Join 顺序扫描，
 *     杜绝机械盘数十万次随机寻道或逐页重复全表扫描），每阶段完成后触发进度与独立连接心跳回调；
 *  3) 通过无缓冲单向 CURSOR 分批（20,000 行/批）流回 Node.js，配合有界发明人词集合键缓存调用
 *     matchesPreparedAssigneeWordSet（与 matchesAnyInventorWordSet 同源实现，含 S1 Unihan 跨文字比对）完成 100% 精确判定。
 */
export async function findNaturalPersonCandidatesToPromote(
  db: PrismaClient,
  txOpts: WriterTransactionOptions = { timeoutMs: 2_400_000, singleWorker: true },
  hooks?: NaturalPersonPromotionHooks,
): Promise<NaturalPersonPromotionScanStats> {
  const startedAtMs = Date.now();
  const promotedIds = new Set<number>();

  const rawCandidates = await runAsPatentImportWriter(
    db,
    async (tx) =>
      tx.$queryRaw<Array<{ id: bigint; assignee_raw: string; resolved_country: string }>>(Prisma.sql`
        SELECT
          d.id,
          COALESCE(d.raw_name_variants[1], d.name_norm) AS assignee_raw,
          d.resolved_country
        FROM patent.assignee_dict d
        WHERE d.has_legal_form = false
          AND d.entity_kind = 'corporate'
          AND d.name_norm !~ '[0-9]'
          AND (
            array_length(string_to_array(d.name_norm, ' '), 1) BETWEEN 2 AND 8
            OR (
              array_length(string_to_array(d.name_norm, ' '), 1) = 1
              AND char_length(d.name_norm) BETWEEN 2 AND 5
              AND d.name_norm ~ '[^\\x00-\\x7F]'
            )
          )
        ORDER BY d.id ASC
      `),
    txOpts,
  );

  const probeByDictId = new Map<number, AssigneeWordSetProbe>();
  const validDictIds: bigint[] = [];
  for (const cand of rawCandidates) {
    if (!cand.assignee_raw) continue;
    const probe = prepareAssigneeWordSetProbe(cand.assignee_raw, cand.resolved_country);
    if (!probe) continue;
    probeByDictId.set(Number(cand.id), probe);
    validDictIds.push(cand.id);
  }

  let directPubsCount = 0;
  let targetFamiliesCount = 0;
  let neededPubsCount = 0;
  let inventorPairsScanned = 0;

  const notifyStage = async (
    substep: NaturalPersonPromotionStageProgress['substep'],
  ): Promise<void> => {
    if (!hooks?.onStageProgress) return;
    await hooks.onStageProgress({
      substep,
      candidatesScanned: rawCandidates.length,
      eligibleCandidates: validDictIds.length,
      directPubsCount,
      targetFamiliesCount,
      neededPubsCount,
      inventorPairsScanned,
      promotedCount: promotedIds.size,
      elapsedSec: Number(((Date.now() - startedAtMs) / 1000).toFixed(1)),
    });
  };

  await notifyStage('candidates_loaded');

  if (validDictIds.length === 0) {
    return {
      candidatesScanned: rawCandidates.length,
      eligibleCandidates: 0,
      directPubsCount: 0,
      targetFamiliesCount: 0,
      neededPubsCount: 0,
      inventorPairsScanned: 0,
      promotedIds,
    };
  }

  const inventorKeyCache = new Map<string, InventorWordSetKeyEntry>();

  await runAsPatentImportWriter(
    db,
    async (tx) => {
      const setLargeJoinStrategy = async (outerRows: number): Promise<void> => {
        const allowNestLoop = outerRows <= STEP7_NESTLOOP_MAX_OUTER_ROWS ? 'on' : 'off';
        await tx.$executeRaw(Prisma.sql`
          SELECT
            set_config('enable_nestloop', ${allowNestLoop}, true),
            set_config('enable_mergejoin', ${allowNestLoop}, true)
        `);
      };

      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_cand (
          dict_id BIGINT PRIMARY KEY
        ) ON COMMIT DROP
      `);
      for (let i = 0; i < validDictIds.length; i += STEP7_CANDIDATE_INSERT_CHUNK) {
        const slice = validDictIds.slice(i, i + STEP7_CANDIDATE_INSERT_CHUNK);
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO tmp_step7_cand (dict_id)
          SELECT u.id
          FROM UNNEST(${slice}::bigint[]) AS u(id)
        `);
      }
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_cand`);

      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_direct_pubs ON COMMIT DROP AS
        SELECT DISTINCT
          pa.assignee_dict_id AS dict_id,
          pa.publication_number
        FROM patent.publication_assignee pa
        JOIN tmp_step7_cand c ON c.dict_id = pa.assignee_dict_id
      `);
      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_distinct_direct_pubs ON COMMIT DROP AS
        SELECT DISTINCT publication_number
        FROM tmp_step7_direct_pubs
      `);
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_direct_pubs`);
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_distinct_direct_pubs`);

      const directCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS cnt FROM tmp_step7_distinct_direct_pubs
      `);
      directPubsCount = directCntRows[0]?.cnt ?? 0;
      await notifyStage('direct_pubs_resolved');
      if (directPubsCount === 0) return;

      await setLargeJoinStrategy(directPubsCount);
      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_pub_fam ON COMMIT DROP AS
        SELECT
          p.publication_number,
          NULLIF(p.family_id, '') AS family_id
        FROM tmp_step7_distinct_direct_pubs dp
        JOIN patent.publication p ON p.publication_number = dp.publication_number
      `);
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_pub_fam`);

      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_target_fams ON COMMIT DROP AS
        SELECT DISTINCT family_id
        FROM tmp_step7_pub_fam
        WHERE family_id IS NOT NULL
      `);
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_target_fams`);

      const famCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS cnt FROM tmp_step7_target_fams
      `);
      targetFamiliesCount = famCntRows[0]?.cnt ?? 0;
      await notifyStage('pub_families_resolved');

      if (targetFamiliesCount > 0) {
        await setLargeJoinStrategy(targetFamiliesCount);
        await tx.$executeRaw(Prisma.sql`
          CREATE TEMP TABLE tmp_step7_fam_pubs ON COMMIT DROP AS
          SELECT
            p2.family_id,
            p2.publication_number
          FROM patent.publication p2
          JOIN tmp_step7_target_fams tf ON tf.family_id = p2.family_id
          WHERE p2.family_id IS NOT NULL
        `);
        await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_fam_pubs`);
      }

      if (targetFamiliesCount > 0) {
        await tx.$executeRaw(Prisma.sql`
          CREATE TEMP TABLE tmp_step7_needed_pubs ON COMMIT DROP AS
          SELECT publication_number
          FROM tmp_step7_pub_fam
          WHERE family_id IS NULL
          UNION
          SELECT publication_number
          FROM tmp_step7_fam_pubs
        `);
      } else {
        await tx.$executeRaw(Prisma.sql`
          CREATE TEMP TABLE tmp_step7_needed_pubs ON COMMIT DROP AS
          SELECT publication_number
          FROM tmp_step7_pub_fam
          WHERE family_id IS NULL
        `);
      }
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_needed_pubs`);

      const neededCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS cnt FROM tmp_step7_needed_pubs
      `);
      neededPubsCount = neededCntRows[0]?.cnt ?? 0;
      await notifyStage('family_pubs_expanded');
      if (neededPubsCount === 0) return;

      await setLargeJoinStrategy(neededPubsCount);
      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE tmp_step7_pub_inventors ON COMMIT DROP AS
        SELECT DISTINCT
          pi.publication_number,
          pi.name_raw,
          pi.name_harmonized
        FROM patent.publication_inventor pi
        JOIN tmp_step7_needed_pubs np ON np.publication_number = pi.publication_number
      `);
      await tx.$executeRaw(Prisma.sql`ANALYZE tmp_step7_pub_inventors`);
      await notifyStage('inventors_collected');

      // 恢复优化器开关后，经单向无滚动游标分批读取关联结果，在 Node.js 精确运行 matchesPreparedAssigneeWordSet
      await tx.$executeRaw(Prisma.sql`
        SELECT
          set_config('enable_nestloop', 'on', true),
          set_config('enable_mergejoin', 'on', true)
      `);

      const processPairBatch = (
        rows: ReadonlyArray<{
          dict_id: bigint;
          inv_raw: string | null;
          inv_harm: string | null;
        }>,
      ): void => {
        for (const pair of rows) {
          inventorPairsScanned += 1;
          const idNum = Number(pair.dict_id);
          if (promotedIds.has(idNum)) continue;
          const probe = probeByDictId.get(idNum);
          if (!probe) continue;
          const invCandidates: string[] = [];
          if (pair.inv_raw) invCandidates.push(pair.inv_raw);
          if (pair.inv_harm) invCandidates.push(pair.inv_harm);
          if (
            invCandidates.length > 0 &&
            matchesPreparedAssigneeWordSet(probe, invCandidates, inventorKeyCache)
          ) {
            promotedIds.add(idNum);
          }
        }
      };

      let lastCursorNotifyMs = Date.now();
      const maybeNotifyCursor = async (
        substep: 'cursor_direct_scan' | 'cursor_family_scan',
      ): Promise<void> => {
        const now = Date.now();
        if (now - lastCursorNotifyMs >= PROGRESS_LOG_MIN_INTERVAL_MS) {
          await notifyStage(substep);
          lastCursorNotifyMs = now;
        }
      };

      const nullFamCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS cnt
        FROM tmp_step7_pub_fam
        WHERE family_id IS NULL
      `);
      if ((nullFamCntRows[0]?.cnt ?? 0) > 0) {
        await tx.$executeRaw(Prisma.sql`
          DECLARE step7_direct_cur NO SCROLL CURSOR FOR
          SELECT
            dp.dict_id,
            pi.name_raw AS inv_raw,
            pi.name_harmonized AS inv_harm
          FROM tmp_step7_direct_pubs dp
          JOIN tmp_step7_pub_fam pf
            ON pf.publication_number = dp.publication_number
           AND pf.family_id IS NULL
          JOIN tmp_step7_pub_inventors pi
            ON pi.publication_number = dp.publication_number
        `);
        while (true) {
          const rows = await tx.$queryRaw<
            Array<{
              dict_id: bigint;
              inv_raw: string | null;
              inv_harm: string | null;
            }>
          >(Prisma.sql`FETCH 20000 FROM step7_direct_cur`);
          if (rows.length === 0) break;
          processPairBatch(rows);
          await maybeNotifyCursor('cursor_direct_scan');
        }
        await tx.$executeRaw(Prisma.sql`CLOSE step7_direct_cur`);
      }

      if (targetFamiliesCount > 0) {
        await tx.$executeRaw(Prisma.sql`
          DECLARE step7_family_cur NO SCROLL CURSOR FOR
          WITH dict_fams AS (
            SELECT DISTINCT dp.dict_id, pf.family_id
            FROM tmp_step7_direct_pubs dp
            JOIN tmp_step7_pub_fam pf
              ON pf.publication_number = dp.publication_number
             AND pf.family_id IS NOT NULL
          ),
          fam_invs AS (
            SELECT DISTINCT fp.family_id, pi.name_raw, pi.name_harmonized
            FROM tmp_step7_fam_pubs fp
            JOIN tmp_step7_pub_inventors pi
              ON pi.publication_number = fp.publication_number
          )
          SELECT
            df.dict_id,
            fi.name_raw AS inv_raw,
            fi.name_harmonized AS inv_harm
          FROM dict_fams df
          JOIN fam_invs fi ON fi.family_id = df.family_id
        `);
        while (true) {
          const rows = await tx.$queryRaw<
            Array<{
              dict_id: bigint;
              inv_raw: string | null;
              inv_harm: string | null;
            }>
          >(Prisma.sql`FETCH 20000 FROM step7_family_cur`);
          if (rows.length === 0) break;
          processPairBatch(rows);
          await maybeNotifyCursor('cursor_family_scan');
        }
        await tx.$executeRaw(Prisma.sql`CLOSE step7_family_cur`);
      }
    },
    txOpts,
  );

  inventorKeyCache.clear();

  return {
    candidatesScanned: rawCandidates.length,
    eligibleCandidates: validDictIds.length,
    directPubsCount,
    targetFamiliesCount,
    neededPubsCount,
    inventorPairsScanned,
    promotedIds,
  };
}

async function runOwnerTableAnalyze(
  db: PrismaClient,
  analyzeSql: Prisma.Sql,
): Promise<void> {
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '30s'`);
      await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '1800s'`);
      await assertPatentImportFence(tx);
      await tx.$executeRaw(analyzeSql);
    },
    { maxWait: 15_000, timeout: 1_800_000 },
  );
}

interface OutOfBandHeartbeatKeeper {
  readonly pulseNow: () => Promise<void>;
  readonly getPulseCount: () => number;
  readonly stop: () => Promise<void>;
}

/**
 * 在长事务/分段聚合期间通过独立单连接周期性刷新 patent.sync_run.heartbeat_at（不动咨询锁连接、单连接池亦不死锁）。
 * 单飞防重入；瞬时心跳失败仅打告警，不中断主聚合；退出时在 finally 彻底清理定时器并断开专用连接。
 */
async function startOutOfBandHeartbeat(
  db: PrismaClient,
  explicitUrl: string | null | undefined,
  syncRunId: string | null,
  intervalMs: number = HEARTBEAT_MIN_INTERVAL_MS,
): Promise<OutOfBandHeartbeatKeeper> {
  if (!syncRunId) {
    return {
      pulseNow: async () => undefined,
      getPulseCount: () => 0,
      stop: async () => undefined,
    };
  }
  const baseUrl = extractDatasourceUrlFromPrisma(db, explicitUrl);
  if (!baseUrl) {
    return {
      pulseNow: async () => undefined,
      getPulseCount: () => 0,
      stop: async () => undefined,
    };
  }

  const ClientCtor = db.constructor as new (args: { datasourceUrl: string }) => PrismaClient;
  const hbClient = new ClientCtor({
    datasourceUrl: buildSingleConnectionLockUrl(baseUrl),
  });
  await hbClient.$connect();

  let stopped = false;
  let pulseCount = 0;
  let inFlight: Promise<void> | null = null;

  const doPulse = async (): Promise<void> => {
    if (stopped) return;
    if (inFlight) return inFlight;
    let currentPulse: Promise<void> | null = null;
    currentPulse = (async () => {
      try {
        await runAsPatentImportWriter(
          hbClient,
          async (hbTx) => {
            await hbTx.$executeRaw(Prisma.sql`
              UPDATE patent.sync_run
              SET heartbeat_at = clock_timestamp()
              WHERE id = ${syncRunId}::uuid
            `);
          },
          { timeoutMs: 30_000 },
        );
        pulseCount += 1;
      } catch (err) {
        console.warn(
          JSON.stringify({
            event: 'PATENT_IMPORT_OOB_HEARTBEAT_WARN',
            syncRunId,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          }),
        );
      } finally {
        if (inFlight === currentPulse) {
          inFlight = null;
        }
      }
    })();
    inFlight = currentPulse;
    return currentPulse;
  };

  const timer = setInterval(() => {
    void doPulse();
  }, Math.max(intervalMs, 5_000));
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    pulseNow: doPulse,
    getPulseCount: () => pulseCount,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
      await hbClient.$disconnect().catch(() => undefined);
    },
  };
}

export interface Step8ChunkBounds {
  readonly bucket: number;
  readonly minId: bigint;
  readonly maxId: bigint;
  readonly dictRows: number;
  readonly paRows: number;
}

export interface Step8AggregationOptions {
  readonly db: PrismaClient;
  readonly syncRunId: string | null;
  readonly recentMinDate: number;
  readonly batchSize: number;
  readonly lockDatabaseUrl?: string | null;
  readonly txOpts?: WriterTransactionOptions;
  readonly targetPaRowsPerChunk?: number;
  readonly heartbeatIntervalMs?: number;
  /** B1：本次装载/Step 7 中由强证据（发明人比对/自报）确认的自然人字典 ID 集合 */
  readonly strongNaturalPersonIds?: ReadonlySet<number>;
  /** B1：装载阶段从 name_only 自然人降级为企业的字典 ID，Step 8d 负责同步清理 publication_assignee/publication 自然人标志 */
  readonly demotedNameOnlyNaturalPersonIds?: ReadonlySet<number | bigint>;
}

export interface Step8AggregationResult {
  readonly shellsPenetrated: number;
  readonly shellsUnresolved: number;
  readonly shellsUpgraded: number;
  readonly shellsDowngraded: number;
  readonly stalePenetrationsCleared: number;
  readonly chunkCount: number;
  readonly oobHeartbeatPulses: number;
  readonly chunkDurationsMs: ReadonlyArray<number>;
  readonly substepDurationsMs: Readonly<Record<string, number>>;
}

async function aggregateOneStep8ChunkInTx(
  tx: PrismaTx,
  params: {
    readonly minId: bigint;
    readonly maxId: bigint;
    readonly paRowsEstimate: number;
    readonly recentMinDate: number;
    readonly syncRunId: string | null;
  },
): Promise<void> {
  const { minId, maxId, paRowsEstimate, recentMinDate, syncRunId } = params;

  // 若本段全是无文献孤儿主体，跳过 publication 扫描，直接归零统计列
  if (paRowsEstimate <= 0) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE patent.assignee_dict d
      SET
        total_pub_count = 0,
        family_count = 0,
        recent_pub_count = 0,
        a1_pub_count = 0,
        latest_filing_date = NULL,
        inventor_countries = '[]'::jsonb,
        top_cpc_codes = '{}'::text[],
        top_ipc_codes = '{}'::text[],
        primary_cpc_prefix_counts = '{}'::jsonb,
        updated_at = CURRENT_TIMESTAMP
      WHERE d.id >= ${minId}
        AND d.id <= ${maxId}
        AND (
          d.total_pub_count IS DISTINCT FROM 0
          OR d.family_count IS DISTINCT FROM 0
          OR d.recent_pub_count IS DISTINCT FROM 0
          OR d.a1_pub_count IS DISTINCT FROM 0
          OR d.latest_filing_date IS NOT NULL
          OR d.inventor_countries IS DISTINCT FROM '[]'::jsonb
          OR d.top_cpc_codes IS DISTINCT FROM '{}'::text[]
          OR d.top_ipc_codes IS DISTINCT FROM '{}'::text[]
          OR d.primary_cpc_prefix_counts IS DISTINCT FROM '{}'::jsonb
        )
    `);
    if (syncRunId) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET heartbeat_at = clock_timestamp()
        WHERE id = ${syncRunId}::uuid
      `);
    }
    return;
  }

  // 1) 经 publication_assignee_dict_filing_idx 仅抽取本段主体的 pa 行（默认 ~350k 行，完全在单事务 ON COMMIT DROP 内）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_pa ON COMMIT DROP AS
    SELECT
      pa.assignee_dict_id,
      pa.publication_number,
      pa.assignee_name_raw
    FROM patent.publication_assignee pa
    WHERE pa.assignee_dict_id >= ${minId}
      AND pa.assignee_dict_id <= ${maxId}
  `);

  // 8a-2. 前 16 个高频原始名称变体（与全表 GROUP BY + ORDER BY cnt DESC, raw_name ASC 严格等价）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_variants ON COMMIT DROP AS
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
          pa0.assignee_dict_id,
          pa0.assignee_name_raw AS raw_name,
          COUNT(*)::int AS cnt
        FROM tmp_c_pa pa0
        WHERE btrim(pa0.assignee_name_raw) <> ''
        GROUP BY pa0.assignee_dict_id, pa0.assignee_name_raw
      ) g
    )
    SELECT
      assignee_dict_id,
      array_agg(raw_name ORDER BY rn ASC) AS raw_variants
    FROM variant_ranked
    WHERE rn <= 16
    GROUP BY assignee_dict_id
  `);

  // 去重本段 (assignee_dict_id, publication_number) 并立即释放 tmp_c_pa；
  // 350k 行哈希表约 ~24 MB < 32 MB work_mem，与 patent.publication 做 Hash Join 时可单批常驻内存、零 publication 落盘。
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_distinct_pa ON COMMIT DROP AS
    SELECT DISTINCT
      assignee_dict_id,
      publication_number
    FROM tmp_c_pa
  `);
  await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_c_pa`);
  await tx.$executeRaw(Prisma.sql`ANALYZE tmp_c_distinct_pa`);

  if (paRowsEstimate > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
    await tx.$executeRaw(Prisma.sql`
      SELECT
        set_config('enable_nestloop', 'off', true),
        set_config('enable_mergejoin', 'off', true)
    `);
  }
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_joined ON COMMIT DROP AS
    SELECT
      dpa.assignee_dict_id,
      dpa.publication_number,
      NULLIF(p.family_id, '') AS family_id,
      p.filing_date,
      p.publication_date,
      p.kind_code,
      p.inventor_countries,
      p.cpc_codes,
      p.ipc_codes,
      ARRAY(
        SELECT DISTINCT pref.prefix
        FROM unnest(
          CASE
            WHEN array_length(p.primary_cpc_codes, 1) >= 1 THEN p.primary_cpc_codes
            WHEN array_length(p.cpc_codes, 1) >= 1 THEN ARRAY[p.cpc_codes[1]]
            ELSE '{}'::text[]
          END
        ) AS c
        CROSS JOIN LATERAL (
          VALUES
            (CASE WHEN length(c) >= 3 THEN substring(c from 1 for 3) ELSE NULL END),
            (CASE WHEN c ~ '^[A-HY][0-9]{2}[A-Z]' THEN substring(c from 1 for 4) ELSE NULL END),
            (CASE WHEN length(split_part(c, '/', 1)) >= 4 THEN split_part(c, '/', 1) ELSE NULL END)
        ) AS pref(prefix)
        WHERE pref.prefix IS NOT NULL
      ) AS primary_cpc_prefixes
    FROM tmp_c_distinct_pa dpa
    JOIN patent.publication p ON p.publication_number = dpa.publication_number
  `);
  if (paRowsEstimate > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
    await tx.$executeRaw(Prisma.sql`
      SELECT
        set_config('enable_nestloop', 'on', true),
        set_config('enable_mergejoin', 'on', true)
    `);
  }
  await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_c_distinct_pa`);
  await tx.$executeRaw(Prisma.sql`ANALYZE tmp_c_joined`);

  // 8a-1. 标量计数指标
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_scalar ON COMMIT DROP AS
    SELECT
      j.assignee_dict_id,
      COUNT(*)::int AS total_pub_count,
      COUNT(DISTINCT COALESCE(j.family_id, j.publication_number))::int AS family_count,
      COUNT(*) FILTER (
        WHERE COALESCE(j.filing_date, j.publication_date, 0) >= ${recentMinDate}
      )::int AS recent_pub_count,
      COUNT(*) FILTER (
        WHERE j.kind_code IS NOT NULL AND j.kind_code LIKE 'A1%'
      )::int AS a1_pub_count,
      MAX(COALESCE(j.filing_date, j.publication_date)) AS latest_filing_date
    FROM tmp_c_joined j
    GROUP BY j.assignee_dict_id
  `);

  // 8b. 匿名发明人国家分布（R1：不依赖跨局发明人姓名，按「每同族、每国家取单篇公开件里的最大人数」去重累加）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_inv ON COMMIT DROP AS
    WITH per_pub_inv AS (
      SELECT
        j.assignee_dict_id,
        COALESCE(j.family_id, j.publication_number) AS family_key,
        j.publication_number,
        CASE upper(btrim(elem->>'country_code'))
          WHEN 'UK' THEN 'GB'
          WHEN 'EL' THEN 'GR'
          ELSE upper(btrim(elem->>'country_code'))
        END AS country_code,
        SUM((elem->>'inventor_count')::int)::int AS pub_inv_count
      FROM tmp_c_joined j
      CROSS JOIN LATERAL jsonb_array_elements(j.inventor_countries) AS elem
      WHERE upper(btrim(elem->>'country_code')) ~ '^[A-Z]{2}$'
        AND upper(btrim(elem->>'country_code')) NOT IN ('EP', 'WO')
        AND (elem->>'inventor_count')::int >= 1
      GROUP BY
        j.assignee_dict_id,
        COALESCE(j.family_id, j.publication_number),
        j.publication_number,
        CASE upper(btrim(elem->>'country_code'))
          WHEN 'UK' THEN 'GB'
          WHEN 'EL' THEN 'GR'
          ELSE upper(btrim(elem->>'country_code'))
        END
    ),
    per_family_inv AS (
      SELECT
        ppi.assignee_dict_id,
        ppi.family_key,
        ppi.country_code,
        MAX(ppi.pub_inv_count)::int AS fam_inv_count
      FROM per_pub_inv ppi
      GROUP BY ppi.assignee_dict_id, ppi.family_key, ppi.country_code
    ),
    inv_country_counts AS (
      SELECT
        pfi.assignee_dict_id,
        pfi.country_code,
        SUM(pfi.fam_inv_count)::int AS inventor_count
      FROM per_family_inv pfi
      GROUP BY pfi.assignee_dict_id, pfi.country_code
    )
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
  `);

  // 8c-1. top_cpc_codes（仅聚合本段 ~350k 文献，彻底消除千万级全表落盘排序）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_cpc ON COMMIT DROP AS
    WITH cpc_ranked AS (
      SELECT
        assignee_dict_id,
        code,
        ROW_NUMBER() OVER (PARTITION BY assignee_dict_id ORDER BY cnt DESC, code ASC) AS rn
      FROM (
        SELECT
          j.assignee_dict_id,
          code,
          COUNT(*)::int AS cnt
        FROM tmp_c_joined j
        CROSS JOIN LATERAL unnest(j.cpc_codes) AS code
        GROUP BY j.assignee_dict_id, code
      ) s
    )
    SELECT
      assignee_dict_id,
      array_agg(code ORDER BY rn ASC) AS top_cpc_codes
    FROM cpc_ranked
    WHERE rn <= 12
    GROUP BY assignee_dict_id
  `);

  // 8c-2. top_ipc_codes（复用本段 tmp_c_joined，不再重复回表）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_ipc ON COMMIT DROP AS
    WITH ipc_ranked AS (
      SELECT
        assignee_dict_id,
        code,
        ROW_NUMBER() OVER (PARTITION BY assignee_dict_id ORDER BY cnt DESC, code ASC) AS rn
      FROM (
        SELECT
          j.assignee_dict_id,
          code,
          COUNT(*)::int AS cnt
        FROM tmp_c_joined j
        CROSS JOIN LATERAL unnest(j.ipc_codes) AS code
        GROUP BY j.assignee_dict_id, code
      ) s
    )
    SELECT
      assignee_dict_id,
      array_agg(code ORDER BY rn ASC) AS top_ipc_codes
    FROM ipc_ranked
    WHERE rn <= 12
    GROUP BY assignee_dict_id
  `);

  // 8c-3. primary_cpc_prefix_counts（每篇文献主分类前缀已在 JOIN 阶段去重，免去千万级全局 DISTINCT 排序）
  await tx.$executeRaw(Prisma.sql`
    CREATE TEMP TABLE tmp_c_pref ON COMMIT DROP AS
    SELECT
      assignee_dict_id,
      jsonb_object_agg(prefix, cnt) AS primary_cpc_prefix_counts
    FROM (
      SELECT
        j.assignee_dict_id,
        prefix,
        COUNT(*)::int AS cnt
      FROM tmp_c_joined j
      CROSS JOIN LATERAL unnest(j.primary_cpc_prefixes) AS prefix
      GROUP BY j.assignee_dict_id, prefix
    ) g
    GROUP BY assignee_dict_id
  `);

  await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_c_joined`);

  // 单次合并回写本段全部 10 列（替代 6 轮全表 UPDATE 膨胀与多轮中间 VACUUM）
  await tx.$executeRaw(Prisma.sql`
    UPDATE patent.assignee_dict d
    SET
      total_pub_count = COALESCE(sa.total_pub_count, 0),
      family_count = COALESCE(sa.family_count, 0),
      recent_pub_count = COALESCE(sa.recent_pub_count, 0),
      a1_pub_count = COALESCE(sa.a1_pub_count, 0),
      latest_filing_date = sa.latest_filing_date,
      raw_name_variants = CASE
        WHEN va.raw_variants IS NOT NULL AND array_length(va.raw_variants, 1) > 0
        THEN va.raw_variants
        ELSE d.raw_name_variants
      END,
      inventor_countries = COALESCE(ija.inventor_countries, '[]'::jsonb),
      top_cpc_codes = COALESCE(ct.top_cpc_codes, '{}'::text[]),
      top_ipc_codes = COALESCE(it.top_ipc_codes, '{}'::text[]),
      primary_cpc_prefix_counts = COALESCE(ppa.primary_cpc_prefix_counts, '{}'::jsonb),
      updated_at = CURRENT_TIMESTAMP
    FROM patent.assignee_dict d0
    LEFT JOIN tmp_c_scalar sa ON sa.assignee_dict_id = d0.id
    LEFT JOIN tmp_c_variants va ON va.assignee_dict_id = d0.id
    LEFT JOIN tmp_c_inv ija ON ija.assignee_dict_id = d0.id
    LEFT JOIN tmp_c_cpc ct ON ct.assignee_dict_id = d0.id
    LEFT JOIN tmp_c_ipc it ON it.assignee_dict_id = d0.id
    LEFT JOIN tmp_c_pref ppa ON ppa.assignee_dict_id = d0.id
    WHERE d.id = d0.id
      AND d0.id >= ${minId}
      AND d0.id <= ${maxId}
      AND (
        d.total_pub_count IS DISTINCT FROM COALESCE(sa.total_pub_count, 0)
        OR d.family_count IS DISTINCT FROM COALESCE(sa.family_count, 0)
        OR d.recent_pub_count IS DISTINCT FROM COALESCE(sa.recent_pub_count, 0)
        OR d.a1_pub_count IS DISTINCT FROM COALESCE(sa.a1_pub_count, 0)
        OR d.latest_filing_date IS DISTINCT FROM sa.latest_filing_date
        OR (
          va.raw_variants IS NOT NULL
          AND array_length(va.raw_variants, 1) > 0
          AND d.raw_name_variants IS DISTINCT FROM va.raw_variants
        )
        OR d.inventor_countries IS DISTINCT FROM COALESCE(ija.inventor_countries, '[]'::jsonb)
        OR d.top_cpc_codes IS DISTINCT FROM COALESCE(ct.top_cpc_codes, '{}'::text[])
        OR d.top_ipc_codes IS DISTINCT FROM COALESCE(it.top_ipc_codes, '{}'::text[])
        OR d.primary_cpc_prefix_counts IS DISTINCT FROM COALESCE(ppa.primary_cpc_prefix_counts, '{}'::jsonb)
      )
  `);

  if (syncRunId) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE patent.sync_run
      SET heartbeat_at = clock_timestamp()
      WHERE id = ${syncRunId}::uuid
    `);
  }
}

const REGISTRY_LOOKUP_TARGET_BATCH_SIZE = 250;
const REGISTRY_PER_TARGET_CANDIDATE_CAP = 50;
const REGISTRY_LOOKUP_TX_TIMEOUT_MS = 30_000;
const NON_CORPORATE_REGISTRY_SCHEME_SQL_RE =
  '(^|_)(assoc|association|directory|trade_fair|exhibitor|member|leis?|gleif[a-z0-9]*|candidates?|subset|partial)(_|$)';

// ACTIVE 仅表示可以使用该帧。专利归属另需整国来源及本次快照分别明确准入。
// 只忽略已知的描述性字段，缺失、未知范围标记及字符串形式的布尔值均拒收。
const ELIGIBLE_COMPLETE_CORPORATE_REGISTRY_FRAME_SQL = Prisma.sql`
  AND f.country <> 'XX'
  AND CASE WHEN jsonb_typeof(f.config) = 'object' THEN
      COALESCE(jsonb_typeof(f.config->'fileNamePattern'), 'string') = 'string' AND
      COALESCE(jsonb_typeof(f.config->'encoding'), 'string') = 'string' AND
      COALESCE(jsonb_typeof(f.config->'attribution'), 'string') = 'string' AND
      (f.config - ARRAY['fileNamePattern','encoding','attribution']) =
        '{"scope":"full_registry","fullCountryCoverage":true,"patentAttribution":true}'::jsonb
    ELSE false END
  AND CASE WHEN jsonb_typeof(s.manifest) = 'object' THEN
      COALESCE(jsonb_typeof(s.manifest->'attribution'), 'string') = 'string' AND
      COALESCE(jsonb_typeof(s.manifest->'sha256'), 'string') = 'string' AND
      COALESCE(jsonb_typeof(s.manifest->'publishedAt'), 'string') = 'string' AND
      (s.manifest - ARRAY['attribution','sha256','publishedAt']) =
        '{"scope":"full_registry","fullCountryCoverage":true,"patentAttribution":true}'::jsonb
    ELSE false END
`;
const REGISTRY_TRANSLATE_FROM = 'äöüáàâãåéèêëíìîïóòôõøúùûýÿñçčćđðłńřšśťžźżı';
const REGISTRY_TRANSLATE_TO = 'aouaaaaaeeeeiiiiooooouuuyyncccddlnrsstzzzi';
const REGISTRY_SQL_UMLAUT_RE = '([bcdfghjklmnpqrstvwxyz])([aou])e';
const REGISTRY_SQL_INITIAL_UMLAUT_RE = '(^|[[:space:]])([aou])e';
const REGISTRY_SQL_BACKREF_12 = '\\1\\2';
const REGISTRY_SQL_APOSTROPHE_SPLIT_RE =
  "(^|[^[:alnum:]])(l|d|c|j|n|s|t|qu|dell|all|nell|sull|dall)['’`]([[:alpha:]])";
const REGISTRY_SQL_APOSTROPHE_SPLIT_REPL = '\\1\\2 \\3';
const REGISTRY_SQL_APOSTROPHE_STRIP_RE = "['’`]";
const REGISTRY_SQL_NON_ALNUM_RE = '[^[:alnum:]]+';
const REGISTRY_SQL_WHITESPACE_RE = '[[:space:]]+';

type RegistryLookupFailureReason =
  | 'missing_table'
  | 'permission_denied'
  | 'query_timeout'
  | 'query_error';

function extractPgSqlState(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; meta?: { code?: unknown } };
    if (typeof rec.meta?.code === 'string' && /^[0-9A-Z]{5}$/u.test(rec.meta.code)) {
      return rec.meta.code;
    }
    if (typeof rec.code === 'string' && /^[0-9A-Z]{5}$/u.test(rec.code) && !rec.code.startsWith('P')) {
      return rec.code;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/Code:\s*`([0-9A-Z]{5})`/u);
  return match?.[1] ?? null;
}

function classifyRegistryLookupError(err: unknown): {
  readonly sqlState: string | null;
  readonly reason: RegistryLookupFailureReason;
} {
  const sqlState = extractPgSqlState(err);
  if (sqlState === '42P01') return { sqlState, reason: 'missing_table' };
  if (sqlState === '42501') return { sqlState, reason: 'permission_denied' };
  if (sqlState === '57014') return { sqlState, reason: 'query_timeout' };
  return { sqlState, reason: 'query_error' };
}

/**
 * 工商只读事务封装：沿用外层连接身份（不扩大 `patent_import_writer` 权限），
 * 强制只读与单工作进程内存/超时上限，并在独立事务内隔离 `42P01`/`42501` 防止污染写事务（25P02）。
 */
async function runRegistryReadOnlyTransaction<T>(
  db: PrismaClient,
  fn: (tx: PrismaTx) => Promise<T>,
  timeoutMs = REGISTRY_LOOKUP_TX_TIMEOUT_MS,
): Promise<T> {
  const boundedTimeoutMs = Math.max(Math.floor(timeoutMs), 5_000);
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      await tx.$executeRaw(Prisma.sql`
        SELECT
          set_config('lock_timeout', '5s', true),
          set_config('statement_timeout', ${`${boundedTimeoutMs}ms`}, true),
          set_config('work_mem', '32MB', true),
          set_config('max_parallel_workers_per_gather', '0', true)
      `);
      return fn(tx);
    },
    { maxWait: 15_000, timeout: boundedTimeoutMs + 5_000 },
  );
}

export interface RegistryJurisdictionPreflightResult {
  readonly targetMaxLength: number | null;
  readonly targetFormattedType: string;
  readonly checkedSource: boolean;
  readonly maxActiveSchemeLength: number;
  readonly unavailableReason?: RegistryLookupFailureReason;
}

async function inspectMatchedRegistryJurisdictionMaxLength(db: PrismaClient): Promise<{
  readonly maxLength: number | null;
  readonly formattedType: string;
}> {
  const rows = await db.$queryRaw<
    Array<{ max_char_length: number | null; formatted_type: string }>
  >(Prisma.sql`
    SELECT
      CASE
        WHEN a.atttypid IN ('character varying'::regtype, 'character'::regtype) AND a.atttypmod > 4
          THEN (a.atttypmod - 4)::int
        ELSE NULL::int
      END AS max_char_length,
      format_type(a.atttypid, a.atttypmod) AS formatted_type
    FROM pg_attribute a
    WHERE a.attrelid = 'patent.assignee_dict'::regclass
      AND a.attname = 'matched_registry_jurisdiction'
      AND NOT a.attisdropped
  `);
  const row = rows[0];
  if (!row) {
    throw new Error(
      'PATENT_ASSIGNEE_DICT_REGISTRY_COLUMN_MISSING: patent.assignee_dict.matched_registry_jurisdiction not found',
    );
  }
  return {
    maxLength: row.max_char_length === null ? null : Number(row.max_char_length),
    formattedType: row.formatted_type,
  };
}

/**
 * R09 P0-02 工商登记标识宽度与旧库兼容预检（在清表之前执行）：
 *  - 新库（VARCHAR(40)）直接与 `public.registry_entity.scheme VARCHAR(40)` 对齐；
 *  - 未迁移旧库（如仍为 VARCHAR(16)）若检测到活跃有效法定工商帧/实体含超过目标列宽度的 scheme，
 *    立刻在清表前报错中止（绝不静默截短标识、绝不先 TRUNCATE 再崩溃）；
 *  - 旧库若活跃有效 scheme 均在目标列宽度内，打印兼容告警并放行；
 *  - 若缺工商表（42P01）或无读取权限（42501），按可降级场景放行，Step 8 不再沿用无来源标识的历史关联。
 */
export async function preflightRegistryJurisdictionWidth(
  db: PrismaClient,
): Promise<RegistryJurisdictionPreflightResult> {
  const col = await inspectMatchedRegistryJurisdictionMaxLength(db);
  const effectiveLimit = col.maxLength ?? PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH;

  let sourceCheck: {
    readonly maxLen: number;
    readonly offendingCount: number;
    readonly offendingSample: string | null;
  };
  try {
    sourceCheck = await runRegistryReadOnlyTransaction(db, async (tx) => {
      // 先探测三张工商表的存在性与 SELECT 权限（零全表扫描）
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM public.registry_entity LIMIT 0`);
      await tx.$queryRaw(Prisma.sql`SELECT 1 FROM public.registry_snapshot LIMIT 0`);
      const rows = await tx.$queryRaw<
        Array<{
          max_len: number;
          offending_count: number;
          offending_sample: string | null;
        }>
      >(Prisma.sql`
        WITH active_frames AS (
          SELECT f.scheme
          FROM public.registry_frame f
          JOIN public.registry_snapshot s ON s.frame_id = f.id AND s.status = 'PARSED'
          WHERE f.status = 'ACTIVE'
            AND lower(f.scheme) ~ '^[a-z0-9_]{2,40}$'
            AND lower(f.scheme) !~ ${NON_CORPORATE_REGISTRY_SCHEME_SQL_RE}
            ${ELIGIBLE_COMPLETE_CORPORATE_REGISTRY_FRAME_SQL}
        )
        SELECT
          COALESCE(MAX(char_length(scheme)), 0)::int AS max_len,
          COUNT(*) FILTER (WHERE char_length(scheme) > ${effectiveLimit})::int AS offending_count,
          MIN(scheme) FILTER (WHERE char_length(scheme) > ${effectiveLimit}) AS offending_sample
        FROM active_frames
      `);
      const r = rows[0];
      return {
        maxLen: Number(r?.max_len ?? 0),
        offendingCount: Number(r?.offending_count ?? 0),
        offendingSample: r?.offending_sample ?? null,
      };
    });
  } catch (err) {
    const classified = classifyRegistryLookupError(err);
    if (classified.reason === 'missing_table' || classified.reason === 'permission_denied') {
      if (col.maxLength !== null && col.maxLength < PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH) {
        console.warn(
          JSON.stringify({
            event: 'PATENT_REGISTRY_SCHEMA_WIDTH_COMPAT_WARN',
            targetColumnType: col.formattedType,
            expectedWidth: PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH,
            sourceChecked: false,
            reason: classified.reason,
            sqlState: classified.sqlState,
          }),
        );
      }
      return {
        targetMaxLength: col.maxLength,
        targetFormattedType: col.formattedType,
        checkedSource: false,
        maxActiveSchemeLength: 0,
        unavailableReason: classified.reason,
      };
    }
    throw err;
  }

  if (sourceCheck.offendingCount > 0) {
    throw new Error(
      `PATENT_REGISTRY_SCHEME_WIDTH_INCOMPATIBLE: patent.assignee_dict.matched_registry_jurisdiction is ${col.formattedType} (max=${effectiveLimit} chars), ` +
        `but public.registry_frame contains ${sourceCheck.offendingCount} active corporate scheme(s) exceeding ${effectiveLimit} chars ` +
        `(max=${sourceCheck.maxLen}, sample=${sourceCheck.offendingSample ?? 'unknown'}); ` +
        `apply the forward migration widening matched_registry_jurisdiction to VARCHAR(${PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH}) before retrying`,
    );
  }

  if (col.maxLength !== null && col.maxLength < PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH) {
    console.warn(
      JSON.stringify({
        event: 'PATENT_REGISTRY_SCHEMA_WIDTH_COMPAT_WARN',
        targetColumnType: col.formattedType,
        expectedWidth: PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH,
        sourceChecked: true,
        maxActiveSchemeLength: sourceCheck.maxLen,
      }),
    );
  }

  return {
    targetMaxLength: col.maxLength,
    targetFormattedType: col.formattedType,
    checkedSource: true,
    maxActiveSchemeLength: sourceCheck.maxLen,
  };
}

export interface VerifiedRegistryCandidateFetchResult {
  readonly available: boolean;
  readonly reason?: RegistryLookupFailureReason;
  readonly sqlState?: string | null;
  readonly candidates: RegistryEntityCandidate[];
  readonly truncatedBuckets: Set<string>;
}

/**
 * 按精确 `(country, groupBrandStem)` 目标分批查询有效工商主档候选：
 *  - 来源有效性：强制 JOIN `registry_frame(status='ACTIVE', scheme一致, 单国完整法定登记帧)` 与 `registry_snapshot(status='PARSED', frame_id一致)`，
 *    要求 `f.country = e.country`（拒绝 `lei`/`gleif*`/`XX` 对齐源、`config.scope='patent_name_candidates'`、非完整投影及 `assoc_member` 等非工商目录）；
 *  - 规范化对齐：基于 `normalize(COALESCE(NULLIF(btrim(e.name), ''), e.name_norm), NFC)` 折叠变音符、标点与撇号，
 *    匹配目标词干首词，多词时同时校验末词（覆盖法语 `SAS`、英语 `The`、德语变音符等前缀与拼写差异），CJK 目标走子串匹配；
 *  - 消除全局 5000 截断：按 `(target_country, target_stem)` 分桶排序并单桶封顶；若单桶超限则记录告警并标记该桶 fail-closed，
 *    绝不挤压其他国家或其他壳的候选；
 *  - 区分「无法读取」与「核对后确无匹配」：遇到 `42501`/`42P01`/超时/查询错误返回 `available: false` 供调用方停用工商佐证。
 */
async function fetchVerifiedRegistryCandidatesForShells(
  db: PrismaClient,
  targets: ReadonlyArray<ShellRegistryLookupTarget>,
): Promise<VerifiedRegistryCandidateFetchResult> {
  const candidatesByEntity = new Map<string, RegistryEntityCandidate>();
  const truncatedBuckets = new Set<string>();

  // 即使目标列表为空，也需探测表可读性以准确区分「核对后确无候选」与「无权限/缺表」
  if (targets.length === 0) {
    try {
      await runRegistryReadOnlyTransaction(db, async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT 1 FROM public.registry_entity LIMIT 0`);
        await tx.$queryRaw(Prisma.sql`SELECT 1 FROM public.registry_frame LIMIT 0`);
        await tx.$queryRaw(Prisma.sql`SELECT 1 FROM public.registry_snapshot LIMIT 0`);
      });
      return { available: true, candidates: [], truncatedBuckets };
    } catch (regErr) {
      const classified = classifyRegistryLookupError(regErr);
      console.warn(
        JSON.stringify({
          event: 'PATENT_REGISTRY_LOOKUP_WARN',
          reason: classified.reason,
          sqlState: classified.sqlState,
          registryEvidenceAvailable: false,
          errorType: regErr instanceof Error ? regErr.name : 'unknown',
        }),
      );
      return {
        available: false,
        reason: classified.reason,
        sqlState: classified.sqlState,
        candidates: [],
        truncatedBuckets,
      };
    }
  }

  try {
    for (let offset = 0; offset < targets.length; offset += REGISTRY_LOOKUP_TARGET_BATCH_SIZE) {
      const batch = targets.slice(offset, offset + REGISTRY_LOOKUP_TARGET_BATCH_SIZE);
      const batchCountries = [...new Set(batch.map((t) => t.country))].sort();
      const targetsPayload = JSON.stringify(
        batch.map((t) => ({
          country: t.country,
          stem_key: t.groupBrandStem,
          stem_folded: t.stemFolded,
          match_tokens: t.matchTokens,
          is_cjk: t.isCjk,
        })),
      );

      const rows = await runRegistryReadOnlyTransaction(db, async (tx) =>
        tx.$queryRaw<
          Array<{
            target_country: string;
            target_stem: string;
            scheme: string;
            reg_number: string;
            name: string;
            name_norm: string;
            country: string;
            city: string | null;
            legal_form: string | null;
            bucket_total: number;
          }>
        >(Prisma.sql`
          WITH targets AS (
            SELECT
              t.country,
              t.stem_key,
              t.stem_folded,
              t.match_tokens,
              t.is_cjk
            FROM jsonb_to_recordset(${targetsPayload}::jsonb) AS t(
              country text,
              stem_key text,
              stem_folded text,
              match_tokens text[],
              is_cjk boolean
            )
          ),
          valid_entities AS MATERIALIZED (
            SELECT
              e.scheme,
              e.reg_number,
              e.name,
              e.name_norm,
              btrim(e.country) AS country,
              e.city,
              e.legal_form,
              btrim(
                regexp_replace(
                  regexp_replace(
                    regexp_replace(
                      regexp_replace(
                        regexp_replace(
                          translate(
                            replace(
                              replace(
                                replace(
                                  replace(
                                    replace(lower(normalize(COALESCE(NULLIF(btrim(e.name), ''), e.name_norm), NFKC)), 'å', 'aa'),
                                    'ß', 'ss'
                                  ),
                                  'æ', 'ae'
                                ),
                                'œ', 'oe'
                              ),
                              'þ', 'th'
                            ),
                            ${REGISTRY_TRANSLATE_FROM},
                            ${REGISTRY_TRANSLATE_TO}
                          ),
                          ${REGISTRY_SQL_UMLAUT_RE},
                          ${REGISTRY_SQL_BACKREF_12},
                          'g'
                        ),
                        ${REGISTRY_SQL_INITIAL_UMLAUT_RE},
                        ${REGISTRY_SQL_BACKREF_12},
                        'g'
                      ),
                      ${REGISTRY_SQL_APOSTROPHE_SPLIT_RE},
                      ${REGISTRY_SQL_APOSTROPHE_SPLIT_REPL},
                      'g'
                    ),
                    ${REGISTRY_SQL_APOSTROPHE_STRIP_RE},
                    '',
                    'g'
                  ),
                  ${REGISTRY_SQL_NON_ALNUM_RE},
                  ' ',
                  'g'
                )
              ) AS folded_name
            FROM public.registry_entity e
            JOIN public.registry_frame f
              ON f.id = e.source_frame_id
             AND f.scheme = e.scheme
            JOIN public.registry_snapshot s
              ON s.id = e.last_snapshot_id
             AND s.frame_id = f.id
            WHERE e.status = 'ACTIVE'
              AND e.withdrawn_at IS NULL
              AND COALESCE(e.nace, '') !~ '^(64[.]?[23]0|77[.]?40)'
              AND lower(COALESCE(e.legal_form, '')) !~ '(guarantee|non[ _-]?profit|sole[ _-]?(prop|trad)|individual|entrepreneur individuel|(^|_)(clg|sicav|trust|fund|foundation|association)(_|$))'
              AND f.status = 'ACTIVE'
              AND s.status = 'PARSED'
              AND f.country = e.country
              AND f.country = ANY(${batchCountries}::bpchar[])
              AND e.country = ANY(${batchCountries}::bpchar[])
              AND btrim(e.country) = ANY(${batchCountries}::text[])
              AND lower(e.scheme) ~ '^[a-z0-9_]{2,40}$'
              AND lower(e.scheme) !~ ${NON_CORPORATE_REGISTRY_SCHEME_SQL_RE}
              ${ELIGIBLE_COMPLETE_CORPORATE_REGISTRY_FRAME_SQL}
          ),
          tokenized_entities AS MATERIALIZED (
            SELECT
              ve.*,
              regexp_split_to_array(ve.folded_name, ${REGISTRY_SQL_WHITESPACE_RE}) AS folded_tokens
            FROM valid_entities ve
            WHERE ve.folded_name <> ''
          ),
          -- 按国别与词元做等值连接，避免同国每个主体逐行比较整批数组。
          -- 以登记体系与注册号去重，同一登记项重复命中同一目标只计一次。
          latin_targets AS (
            SELECT country, stem_key, stem_folded, unnest(match_tokens) AS token
            FROM targets WHERE NOT is_cjk
          ),
          -- 先展开再连接，避免规划器按国家连接后才为每个目标重复展开。
          latin_entities AS MATERIALIZED (
            SELECT country, scheme, reg_number, name, name_norm, city, legal_form, folded_name,
                   unnest(folded_tokens) AS token
            FROM tokenized_entities
          ),
          latin_hits AS (
            SELECT DISTINCT ON (t.country, t.stem_key, fe.scheme, fe.reg_number)
              t.country, t.stem_key, t.stem_folded, fe.scheme, fe.reg_number,
              fe.name, fe.name_norm, fe.city, fe.legal_form, fe.folded_name
            FROM latin_entities fe
            -- Å 可转写为 a 或 aa。仅在召回时扩展候选，是否同名仍由原始登记名判定。
            JOIN latin_targets t ON t.country = fe.country
              AND replace(t.token, 'aa', 'a') = replace(fe.token, 'aa', 'a')
            -- 多词目标还要包含末词，避免常见首词的无关法人挤满整个桶。
            WHERE position(' ' in t.stem_folded) = 0
               OR position(' ' || replace(split_part(t.stem_folded, ' ', -1), 'aa', 'a') || ' '
                           in ' ' || replace(fe.folded_name, 'aa', 'a') || ' ') > 0
          ),
          hits AS (
            SELECT * FROM latin_hits
            UNION ALL
            SELECT t.country, t.stem_key, t.stem_folded, fe.scheme, fe.reg_number,
                   fe.name, fe.name_norm, fe.city, fe.legal_form, fe.folded_name
            FROM targets t JOIN tokenized_entities fe ON t.country = fe.country
            WHERE t.is_cjk AND position(t.stem_folded in fe.folded_name) > 0
          ),
          matched AS (
            SELECT
              t.country AS target_country,
              t.stem_key AS target_stem,
              t.scheme,
              t.reg_number,
              t.name,
              t.name_norm,
              t.country,
              t.city,
              t.legal_form,
              ROW_NUMBER() OVER (
                PARTITION BY t.country, t.stem_key
                ORDER BY
                  CASE WHEN t.folded_name = t.stem_folded THEN 0 ELSE 1 END ASC,
                  char_length(t.folded_name) ASC,
                  t.name_norm ASC,
                  t.reg_number ASC, t.scheme ASC
              ) AS bucket_rn,
              COUNT(*) OVER (
                PARTITION BY t.country, t.stem_key
              )::int AS bucket_total
            FROM hits t
          )
          SELECT
            target_country,
            target_stem,
            scheme,
            reg_number,
            name,
            name_norm,
            country,
            city,
            legal_form,
            bucket_total
          FROM matched
          WHERE bucket_rn <= ${REGISTRY_PER_TARGET_CANDIDATE_CAP}
          ORDER BY target_country ASC, target_stem ASC, bucket_rn ASC
        `),
      );

      for (const r of rows) {
        const bucketKey = `${r.target_country}|${r.target_stem}`;
        if (Number(r.bucket_total) > REGISTRY_PER_TARGET_CANDIDATE_CAP && !truncatedBuckets.has(bucketKey)) {
          truncatedBuckets.add(bucketKey);
          console.warn(
            JSON.stringify({
              event: 'PATENT_REGISTRY_BUCKET_TRUNCATED_WARN',
              country: r.target_country,
              totalInBucket: Number(r.bucket_total),
              cap: REGISTRY_PER_TARGET_CANDIDATE_CAP,
            }),
          );
        }
        if (truncatedBuckets.has(bucketKey)) continue;
        const normalizedScheme = r.scheme.trim().toLowerCase();
        if (!isEligibleCorporateRegistryScheme(normalizedScheme)) continue;
        const entityKey = JSON.stringify([r.target_country, r.target_stem, r.scheme, r.reg_number]);
        if (!candidatesByEntity.has(entityKey)) {
          candidatesByEntity.set(entityKey, {
            jurisdiction: normalizedScheme,
            legalForm: r.legal_form,
            targetStem: r.target_stem,
            name: r.name,
            nameNorm: r.name_norm,
            country: r.country.trim().toUpperCase(),
            city: r.city,
            regNumber: r.reg_number,
          });
        }
      }
    }
    return {
      available: true,
      candidates: [...candidatesByEntity.values()],
      truncatedBuckets,
    };
  } catch (regErr) {
    const classified = classifyRegistryLookupError(regErr);
    console.warn(
      JSON.stringify({
        event: 'PATENT_REGISTRY_LOOKUP_WARN',
        reason: classified.reason,
        sqlState: classified.sqlState,
        registryEvidenceAvailable: false,
        errorType: regErr instanceof Error ? regErr.name : 'unknown',
      }),
    );
    return {
      available: false,
      reason: classified.reason,
      sqlState: classified.sqlState,
      candidates: [],
      truncatedBuckets: new Set<string>(),
    };
  }
}

/**
 * Step 8（8a-1 ～ 8d）按主体独立分段聚合 + 全表确定性壳分类与三步穿透：
 *  1) 按 publication_assignee 权重把 assignee_dict.id 切成均衡区间段（每段默认 ~350k 行，使 Hash Join 单批常驻 32MB work_mem）；
 *  2) 每段在完全自包含的独立事务（仅用 ON COMMIT DROP 临时表，零跨事务临时表，不受连接池回收/长连接超时影响）内
 *     一次完成 8a-1/8a-2/8b/8c-1/8c-2/8c-3 与单次合并回写，每段提交即回收临时空间并刷新心跳；
 *  3) 8d 按 §4.3 单一真源（evaluateFullTableShellStatus）全表双向重算壳标记（可升可降），清理所有非壳残留穿透列，
 *     再以确定性顺序执行三步壳穿透（限定壳 × 同商号目标买方国同伴的共享同族/共申，消除无序截断与并列漂移）；
 *  4) 全程通过独立单连接带外心跳守护器周期刷新 heartbeat_at。
 */
export async function runStep8AssigneeDictAggregation(
  opts: Step8AggregationOptions,
): Promise<Step8AggregationResult> {
  const {
    db,
    syncRunId,
    recentMinDate,
    batchSize,
    lockDatabaseUrl,
    targetPaRowsPerChunk = DEFAULT_STEP8_TARGET_PA_ROWS_PER_CHUNK,
    heartbeatIntervalMs = HEARTBEAT_MIN_INTERVAL_MS,
    strongNaturalPersonIds,
    demotedNameOnlyNaturalPersonIds,
  } = opts;
  const txOpts: WriterTransactionOptions = opts.txOpts ?? {
    timeoutMs: 2_400_000,
    singleWorker: true,
  };
  const substepDurationsMs: Record<string, number> = {};
  const chunkDurationsMs: number[] = [];

  const hbKeeper = await startOutOfBandHeartbeat(
    db,
    lockDatabaseUrl,
    syncRunId,
    heartbeatIntervalMs,
  );

  try {
    // 8.0 规划按 publication_assignee 权重均衡的 assignee_dict_id 分段
    const tPlan0 = Date.now();
    const overview = await runAsPatentImportWriter(
      db,
      async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            dict_count: number;
            min_id: bigint | null;
            max_id: bigint | null;
            pa_count: bigint;
          }>
        >(Prisma.sql`
          SELECT
            (SELECT COUNT(*)::int FROM patent.assignee_dict) AS dict_count,
            (SELECT MIN(id)::bigint FROM patent.assignee_dict) AS min_id,
            (SELECT MAX(id)::bigint FROM patent.assignee_dict) AS max_id,
            (SELECT COUNT(*)::bigint FROM patent.publication_assignee) AS pa_count
        `);
        return rows[0]!;
      },
      txOpts,
    );

    const dictCount = Number(overview.dict_count ?? 0);
    const paCount = Number(overview.pa_count ?? 0n);
    if (dictCount === 0 || overview.min_id === null || overview.max_id === null) {
      substepDurationsMs.step8_plan_chunks = Date.now() - tPlan0;
      return {
        shellsPenetrated: 0,
        shellsUnresolved: 0,
        shellsUpgraded: 0,
        shellsDowngraded: 0,
        stalePenetrationsCleared: 0,
        chunkCount: 0,
        oobHeartbeatPulses: hbKeeper.getPulseCount(),
        chunkDurationsMs,
        substepDurationsMs,
      };
    }

    const effectiveTargetPa = Math.max(Math.floor(targetPaRowsPerChunk), 1);
    const desiredChunks =
      paCount <= effectiveTargetPa
        ? 1
        : Math.min(STEP8_MAX_CHUNKS, Math.max(2, Math.ceil(paCount / effectiveTargetPa)));

    let chunks: Step8ChunkBounds[];
    if (desiredChunks === 1) {
      chunks = [
        {
          bucket: 0,
          minId: overview.min_id,
          maxId: overview.max_id,
          dictRows: dictCount,
          paRows: paCount,
        },
      ];
    } else {
      const planRows = await runAsPatentImportWriter(
        db,
        async (tx) =>
          tx.$queryRaw<
            Array<{
              bucket: number;
              min_id: bigint;
              max_id: bigint;
              dict_rows: number;
              pa_rows: bigint;
            }>
          >(Prisma.sql`
            WITH per_dict AS (
              SELECT
                d.id,
                COALESCE(pa.cnt, 0)::bigint AS pa_cnt
              FROM patent.assignee_dict d
              LEFT JOIN (
                SELECT assignee_dict_id, COUNT(*)::bigint AS cnt
                FROM patent.publication_assignee
                GROUP BY assignee_dict_id
              ) pa ON pa.assignee_dict_id = d.id
            ),
            running AS (
              SELECT
                id,
                pa_cnt,
                SUM(GREATEST(pa_cnt, 1)) OVER (ORDER BY id ASC) AS cum_weight,
                SUM(GREATEST(pa_cnt, 1)) OVER () AS total_weight
              FROM per_dict
            ),
            bucketed AS (
              SELECT
                id,
                pa_cnt,
                LEAST(
                  ${desiredChunks}::int - 1,
                  FLOOR(
                    ((cum_weight - 1)::numeric * ${desiredChunks}::numeric) /
                    GREATEST(total_weight, 1)::numeric
                  )::int
                ) AS bucket
              FROM running
            )
            SELECT
              bucket,
              MIN(id)::bigint AS min_id,
              MAX(id)::bigint AS max_id,
              COUNT(*)::int AS dict_rows,
              SUM(pa_cnt)::bigint AS pa_rows
            FROM bucketed
            GROUP BY bucket
            ORDER BY bucket ASC
          `),
        txOpts,
      );
      chunks = planRows.map((r, idx) => ({
        bucket: idx,
        minId: r.min_id,
        maxId: r.max_id,
        dictRows: Number(r.dict_rows),
        paRows: Number(r.pa_rows),
      }));
    }
    substepDurationsMs.step8_plan_chunks = Date.now() - tPlan0;
    await hbKeeper.pulseNow();

    // 8.1 逐段自包含独立提交（每段仅用 ON COMMIT DROP 临时表，零跨事务临时表，每段完成即提交释放并刷心跳）
    const tChunks0 = Date.now();
    let maxChunkMs = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const tc0 = Date.now();
      await runAsPatentImportWriter(
        db,
        async (tx) => {
          await aggregateOneStep8ChunkInTx(tx, {
            minId: chunk.minId,
            maxId: chunk.maxId,
            paRowsEstimate: chunk.paRows,
            recentMinDate,
            syncRunId,
          });
        },
        txOpts,
      );
      const chunkMs = Date.now() - tc0;
      chunkDurationsMs.push(chunkMs);
      if (chunkMs > maxChunkMs) maxChunkMs = chunkMs;
      if (syncRunId) {
        emitLoadProgress({
          syncRunId,
          step: 'aggregate_assignee_dict_chunk',
          chunkIndex: i + 1,
          chunkCount: chunks.length,
          dictRows: chunk.dictRows,
          paRows: chunk.paRows,
          chunkDurationSec: Number((chunkMs / 1000).toFixed(2)),
          maxChunkDurationSec: Number((maxChunkMs / 1000).toFixed(2)),
          elapsedSec: Number(((Date.now() - tChunks0) / 1000).toFixed(1)),
          nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
        });
      }
    }
    substepDurationsMs.step8_chunk_agg_total = Date.now() - tChunks0;
    substepDurationsMs.step8_chunk_agg_max = maxChunkMs;

    // 8d-0. B1 + 高产量保护复核：按全部 raw_name_variants 与聚合后的 total_pub_count 复核 natural_person 行；
    //       只有强证据（Step 7 发明人比对、本件发明人同名、自报）可以让整行保持自然人；
    //       纯看名字猜出（name_only）的结论若同一行任一写法带商业法定形式、累计公开专利数 >= 30 或复核为非自然人，立即降级并同步四表自然人标志。
    const t8dNpReview0 = Date.now();
    const demotedToCorporateRows: Array<{ id: bigint; legalFormCode: string | null }> = [];
    const demotedToUnivIds: bigint[] = [];
    const allDemotedNpDictIds = new Set<bigint>();
    if (demotedNameOnlyNaturalPersonIds) {
      for (const id of demotedNameOnlyNaturalPersonIds) {
        allDemotedNpDictIds.add(BigInt(id));
      }
    }

    let lastNpReviewId = 0n;
    const npReviewInventorCache = new Map<string, InventorWordSetKeyEntry>();
    while (true) {
      const npPage = await runAsPatentImportWriter(
        db,
        async (tx) =>
          tx.$queryRaw<
            Array<{
              id: bigint;
              name_norm: string;
              raw_name_variants: string[];
              resolved_country: string;
              has_legal_form: boolean;
              legal_form_code: string | null;
              total_pub_count: number;
            }>
          >(Prisma.sql`
            SELECT
              d.id,
              d.name_norm,
              d.raw_name_variants,
              d.resolved_country,
              d.has_legal_form,
              d.legal_form_code,
              d.total_pub_count
            FROM patent.assignee_dict d
            WHERE d.id > ${lastNpReviewId}
              AND (d.is_natural_person = true OR d.entity_kind = 'natural_person')
              AND (
                d.has_legal_form = true
                OR cardinality(d.raw_name_variants) >= 2
                OR d.total_pub_count >= ${NAME_ONLY_NATURAL_PERSON_HIGH_VOLUME_THRESHOLD}
              )
            ORDER BY d.id ASC
            LIMIT ${STEP8D_EVAL_PAGE_SIZE}
          `),
        txOpts,
      );
      if (npPage.length === 0) break;
      lastNpReviewId = npPage[npPage.length - 1]!.id;

      const suspectById = new Map<
        number,
        {
          readonly id: bigint;
          readonly resolvedCountry: string;
          readonly commercialCode: string | null;
          readonly targetKind: 'corporate' | 'university_institute';
        }
      >();

      for (const row of npPage) {
        const numId = Number(row.id);
        if (strongNaturalPersonIds?.has(numId)) continue;
        const variants = Array.isArray(row.raw_name_variants) ? row.raw_name_variants : [];
        const variantCommercialCode = detectCommercialLegalFormFromVariants(
          variants,
          row.resolved_country,
        );
        const existingCommercialCode =
          row.has_legal_form && isCommercialLegalFormCode(row.legal_form_code)
            ? row.legal_form_code
            : null;
        const commercialCode = variantCommercialCode ?? existingCommercialCode;
        const readCheck = isNonCorporateAssigneeCandidate(
          row.name_norm,
          variants,
          row.resolved_country,
          commercialCode !== null,
          row.total_pub_count,
        );
        if (commercialCode !== null) {
          suspectById.set(numId, {
            id: row.id,
            resolvedCountry: row.resolved_country,
            commercialCode,
            targetKind: 'corporate',
          });
        } else if (!readCheck.isNonCorporate || readCheck.kind === 'university_institute') {
          suspectById.set(numId, {
            id: row.id,
            resolvedCountry: row.resolved_country,
            commercialCode: null,
            targetKind:
              readCheck.kind === 'university_institute' ? 'university_institute' : 'corporate',
          });
        }
      }

      if (suspectById.size > 0) {
        const suspectIds = [...suspectById.values()].map((s) => s.id);
        // 核对数据库层强证据（自报或本件/同族发明人姓名匹配于无法定形式写法），保护增量重跑中已由 Step 7 晋升的自然人
        const evidenceRows = await runAsPatentImportWriter(
          db,
          async (tx) =>
            tx.$queryRaw<
              Array<{
                dict_id: bigint;
                assignee_name_raw: string;
                is_self_assigned: boolean;
                inv_raw: string | null;
                inv_harm: string | null;
              }>
            >(Prisma.sql`
              WITH target_pa AS (
                SELECT
                  pa.assignee_dict_id AS dict_id,
                  pa.publication_number,
                  pa.assignee_name_raw,
                  p.is_self_assigned,
                  NULLIF(p.family_id, '') AS family_id
                FROM patent.publication_assignee pa
                JOIN patent.publication p ON p.publication_number = pa.publication_number
                WHERE pa.assignee_dict_id = ANY(${suspectIds}::bigint[])
              ),
              target_pubs AS (
                SELECT DISTINCT dict_id, assignee_name_raw, is_self_assigned, publication_number
                FROM target_pa
                UNION
                SELECT DISTINCT tp.dict_id, tp.assignee_name_raw, tp.is_self_assigned, p2.publication_number
                FROM target_pa tp
                JOIN patent.publication p2 ON p2.family_id = tp.family_id
                WHERE tp.family_id IS NOT NULL
              )
              SELECT DISTINCT
                tp.dict_id,
                tp.assignee_name_raw,
                tp.is_self_assigned,
                pi.name_raw AS inv_raw,
                pi.name_harmonized AS inv_harm
              FROM target_pubs tp
              LEFT JOIN patent.publication_inventor pi
                ON pi.publication_number = tp.publication_number
            `),
          txOpts,
        );

        const confirmedStrongInDb = new Set<number>();
        const probeCacheLocal = new Map<string, AssigneeWordSetProbe | null>();
        for (const ev of evidenceRows) {
          const numId = Number(ev.dict_id);
          if (confirmedStrongInDb.has(numId)) continue;
          const spec = suspectById.get(numId);
          if (!spec) continue;
          const cacheKey = `${spec.resolvedCountry}::${ev.assignee_name_raw}`;
          let probe = probeCacheLocal.get(cacheKey);
          if (probe === undefined) {
            probe = prepareAssigneeWordSetProbe(ev.assignee_name_raw, spec.resolvedCountry);
            probeCacheLocal.set(cacheKey, probe);
          }
          if (!probe) continue;
          if (ev.is_self_assigned) {
            confirmedStrongInDb.add(numId);
            continue;
          }
          const invList: string[] = [];
          if (ev.inv_raw) invList.push(ev.inv_raw);
          if (ev.inv_harm) invList.push(ev.inv_harm);
          if (
            invList.length > 0 &&
            matchesPreparedAssigneeWordSet(probe, invList, npReviewInventorCache)
          ) {
            confirmedStrongInDb.add(numId);
          }
        }

        for (const [numId, spec] of suspectById.entries()) {
          if (confirmedStrongInDb.has(numId)) continue;
          allDemotedNpDictIds.add(spec.id);
          if (spec.targetKind === 'university_institute') {
            demotedToUnivIds.push(spec.id);
          } else {
            demotedToCorporateRows.push({
              id: spec.id,
              legalFormCode: spec.commercialCode,
            });
          }
        }
      }

      if (npPage.length < STEP8D_EVAL_PAGE_SIZE) break;
    }
    npReviewInventorCache.clear();

    if (
      demotedToCorporateRows.length > 0 ||
      demotedToUnivIds.length > 0 ||
      allDemotedNpDictIds.size > 0
    ) {
      await runAsPatentImportWriter(
        db,
        async (tx) => {
          for (let i = 0; i < demotedToCorporateRows.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
            const slice = demotedToCorporateRows.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
            const payload = JSON.stringify(
              slice.map((item) => ({
                id: Number(item.id),
                legal_form_code: item.legalFormCode,
              })),
            );
            await tx.$executeRaw(Prisma.sql`
              UPDATE patent.assignee_dict d
              SET entity_kind = 'corporate',
                  is_natural_person = false,
                  is_shell_candidate = false,
                  has_legal_form = CASE
                    WHEN q.legal_form_code IS NOT NULL THEN true
                    ELSE d.has_legal_form
                  END,
                  legal_form_code = CASE
                    WHEN q.legal_form_code IS NOT NULL THEN q.legal_form_code
                    ELSE d.legal_form_code
                  END,
                  updated_at = CURRENT_TIMESTAMP
              FROM jsonb_to_recordset(${payload}::jsonb) AS q(
                id bigint,
                legal_form_code varchar(32)
              )
              WHERE d.id = q.id
            `);
          }
          for (let i = 0; i < demotedToUnivIds.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
            const slice = demotedToUnivIds.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
            await tx.$executeRaw(Prisma.sql`
              UPDATE patent.assignee_dict
              SET entity_kind = 'university_institute',
                  is_natural_person = false,
                  is_shell_candidate = false,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ANY(${slice}::bigint[])
            `);
          }
          if (allDemotedNpDictIds.size > 0) {
            const demotedArr = [...allDemotedNpDictIds];
            for (let i = 0; i < demotedArr.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
              const slice = demotedArr.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
              // 顺序执行三条独立 UPDATE（避免同条 SQL 内数据修改 CTE 共享旧快照，确保重算看到最新的 pa/dict 状态）
              await tx.$executeRaw(Prisma.sql`
                UPDATE patent.publication_assignee pa
                SET is_natural_person = false
                WHERE pa.assignee_dict_id = ANY(${slice}::bigint[])
                  AND pa.is_natural_person = true
              `);
              await tx.$executeRaw(Prisma.sql`
                UPDATE patent.publication p
                SET has_natural_person_assignee = (
                  p.is_self_assigned
                  OR EXISTS (
                    SELECT 1
                    FROM patent.publication_assignee pa2
                    WHERE pa2.publication_number = p.publication_number
                      AND pa2.is_natural_person = true
                  )
                )
                WHERE p.has_natural_person_assignee = true
                  AND EXISTS (
                    SELECT 1
                    FROM patent.publication_assignee pa1
                    WHERE pa1.publication_number = p.publication_number
                      AND pa1.assignee_dict_id = ANY(${slice}::bigint[])
                  )
              `);
              await tx.$executeRaw(Prisma.sql`
                UPDATE patent.benchmark_anchor ba
                SET has_natural_person_assignee = EXISTS (
                  SELECT 1
                  FROM unnest(ba.assignee_dict_ids) AS aid
                  JOIN patent.assignee_dict d ON d.id = aid AND d.is_natural_person = true
                )
                WHERE ba.has_natural_person_assignee = true
                  AND ba.assignee_dict_ids && ${slice}::bigint[]
              `);
            }
          }
        },
        txOpts,
      );
    }
    substepDurationsMs.step8_np_demotion_review = Date.now() - t8dNpReview0;

    // 8d-1. 全表确定性壳分类（可升可降，单一真源 evaluateFullTableShellStatus）：
    //       先确保所有 natural_person / university_institute 的 is_shell_candidate=false，
    //       再按键集分页扫描全部候选超集并双向更新 upgrade / downgrade，最后清理所有非壳行的残留穿透列。
    const t8dClassify0 = Date.now();
    const allShellJurisdictions = [
      ...SHELL_JURISDICTIONS_STRICT,
      ...SHELL_JURISDICTIONS_HOLDING,
    ];
    const upgradeShellIds: bigint[] = [];
    const downgradeShellIds: bigint[] = [];
    const upgradeUnivFromShellScanIds: bigint[] = [];

    let lastEvalId = 0n;
    while (true) {
      const page = await runAsPatentImportWriter(
        db,
        async (tx) =>
          tx.$queryRaw<
            Array<{
              id: bigint;
              name_norm: string;
              raw_name_variants: string[];
              resolved_country: string;
              has_legal_form: boolean;
              legal_form_code: string | null;
              entity_kind: PatentEntityKind;
              is_shell_candidate: boolean;
              inventor_countries: unknown;
            }>
          >(Prisma.sql`
            SELECT
              d.id,
              d.name_norm,
              d.raw_name_variants,
              d.resolved_country,
              d.has_legal_form,
              d.legal_form_code,
              d.entity_kind,
              d.is_shell_candidate,
              d.inventor_countries
            FROM patent.assignee_dict d
            WHERE d.id > ${lastEvalId}
              AND d.is_natural_person = false
              AND d.entity_kind <> 'natural_person'
              AND (
                d.entity_kind IN ('ip_holding_shell', 'university_institute')
                OR d.is_shell_candidate = true
                OR d.resolved_country = ANY(${allShellJurisdictions}::text[])
                OR d.legal_form_code IN ('s.a r.l.', 's.a.r.l.', 'b.v.', 'n.v.', 'ab', 'ab (publ)')
                OR d.legal_form_code = ANY(${NONPROFIT_PUBLIC_LEGAL_CODES_LIST}::text[])
                OR d.name_norm ~ ${STEP8D_SHELL_NAME_PREFILTER_REGEX}
                OR d.name_norm ~ ${STEP8D_UNIV_NAME_PREFILTER_REGEX}
              )
            ORDER BY d.id ASC
            LIMIT ${STEP8D_EVAL_PAGE_SIZE}
          `),
        txOpts,
      );
      if (page.length === 0) break;
      lastEvalId = page[page.length - 1]!.id;

      // M4：仅对 CH/NL/IE 零本土且外籍全为邻国的极小候选子集，批量查同族共同申请企业所在国别作独立信号
      const neighborOnlyCheckIds: bigint[] = [];
      for (const row of page) {
        const invArr = Array.isArray(row.inventor_countries)
          ? (row.inventor_countries as InventorCountryCount[])
          : [];
        if (findHoldingZeroDomesticNeighborOnlyCountry(row.resolved_country, invArr) !== null) {
          neighborOnlyCheckIds.push(row.id);
        }
      }
      const familyCoCountriesByDictId = new Map<number, Set<string>>();
      if (neighborOnlyCheckIds.length > 0) {
        const coRows = await runAsPatentImportWriter(
          db,
          async (tx) =>
            tx.$queryRaw<Array<{ dict_id: bigint; peer_country: string }>>(Prisma.sql`
              WITH target_fams AS (
                SELECT DISTINCT
                  pa.assignee_dict_id AS dict_id,
                  NULLIF(p.family_id, '') AS family_id
                FROM patent.publication_assignee pa
                JOIN patent.publication p ON p.publication_number = pa.publication_number
                WHERE pa.assignee_dict_id = ANY(${neighborOnlyCheckIds}::bigint[])
                  AND NULLIF(p.family_id, '') IS NOT NULL
              )
              SELECT DISTINCT
                tf.dict_id,
                d2.resolved_country AS peer_country
              FROM target_fams tf
              JOIN patent.publication p2 ON p2.family_id = tf.family_id
              JOIN patent.publication_assignee pa2 ON pa2.publication_number = p2.publication_number
              JOIN patent.assignee_dict d2 ON d2.id = pa2.assignee_dict_id
              WHERE d2.id <> tf.dict_id
                AND d2.entity_kind = 'corporate'
                AND d2.is_shell_candidate = false
                AND d2.resolved_country <> ''
            `),
          txOpts,
        );
        for (const cr of coRows) {
          const idNum = Number(cr.dict_id);
          let set = familyCoCountriesByDictId.get(idNum);
          if (!set) {
            set = new Set<string>();
            familyCoCountriesByDictId.set(idNum, set);
          }
          set.add(cr.peer_country);
        }
      }

      for (const row of page) {
        const invArr = Array.isArray(row.inventor_countries)
          ? (row.inventor_countries as InventorCountryCount[])
          : [];
        const evaluated = evaluateFullTableShellStatus({
          nameNorm: row.name_norm,
          rawNameVariants: Array.isArray(row.raw_name_variants) ? row.raw_name_variants : [],
          resolvedCountry: row.resolved_country,
          hasLegalForm: row.has_legal_form,
          legalFormCode: row.legal_form_code,
          entityKind: row.entity_kind,
          inventorCountries: invArr,
          familyCoAssigneeCountries: familyCoCountriesByDictId.get(Number(row.id)),
        });
        if (evaluated.entityKind === 'university_institute') {
          if (row.entity_kind !== 'university_institute' || row.is_shell_candidate) {
            upgradeUnivFromShellScanIds.push(row.id);
          }
        } else if (evaluated.isShellCandidate) {
          if (row.entity_kind !== 'ip_holding_shell' || !row.is_shell_candidate) {
            upgradeShellIds.push(row.id);
          }
        } else if (row.entity_kind !== 'corporate' || row.is_shell_candidate) {
          downgradeShellIds.push(row.id);
        }
      }
      if (page.length < STEP8D_EVAL_PAGE_SIZE) break;
    }

    let stalePenetrationsCleared = 0;
    await runAsPatentImportWriter(
      db,
      async (tx) => {
        for (let i = 0; i < upgradeUnivFromShellScanIds.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
          const slice = upgradeUnivFromShellScanIds.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET is_shell_candidate = false,
                entity_kind = 'university_institute',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${slice}::bigint[])
              AND is_natural_person = false
              AND entity_kind <> 'natural_person'
          `);
        }
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.assignee_dict
          SET is_shell_candidate = false,
              updated_at = CURRENT_TIMESTAMP
          WHERE entity_kind IN ('natural_person', 'university_institute')
            AND is_shell_candidate = true
        `);
        for (let i = 0; i < upgradeShellIds.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
          const slice = upgradeShellIds.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET is_shell_candidate = true,
                entity_kind = 'ip_holding_shell',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${slice}::bigint[])
              AND is_natural_person = false
              AND entity_kind <> 'natural_person'
          `);
        }
        for (let i = 0; i < downgradeShellIds.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
          const slice = downgradeShellIds.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET is_shell_candidate = false,
                entity_kind = 'corporate',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${slice}::bigint[])
              AND is_natural_person = false
              AND entity_kind <> 'natural_person'
          `);
        }
        const cleared = await tx.$executeRaw(Prisma.sql`
          UPDATE patent.assignee_dict
          SET
            inferred_operating_country = NULL,
            secondary_operating_country = NULL,
            shell_penetration_method = NULL,
            shell_unresolved = false,
            operating_assignee_dict_id = NULL,
            co_assignee_dict_ids = '{}'::bigint[],
            matched_registry_jurisdiction = NULL,
            matched_registry_entity_name = NULL,
            matched_registry_city = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE is_shell_candidate = false
            AND entity_kind <> 'ip_holding_shell'
            AND (
              inferred_operating_country IS NOT NULL
              OR secondary_operating_country IS NOT NULL
              OR shell_penetration_method IS NOT NULL
              OR shell_unresolved = true
              OR operating_assignee_dict_id IS NOT NULL
              OR cardinality(co_assignee_dict_ids) > 0
              OR matched_registry_jurisdiction IS NOT NULL
              OR matched_registry_entity_name IS NOT NULL
              OR matched_registry_city IS NOT NULL
            )
        `);
        stalePenetrationsCleared = Number(cleared);
        if (syncRunId) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.sync_run
            SET heartbeat_at = clock_timestamp()
            WHERE id = ${syncRunId}::uuid
          `);
        }
      },
      txOpts,
    );
    substepDurationsMs.step8_shell_classify = Date.now() - t8dClassify0;

    // 8d-2. 基于全表确定性壳集合执行穿透（R1–R6：同族去重人次 + OECD 同族分数权重 + 同族/共申企业 + 强区分度同实体池化 + Pass 2 本国研发护栏 + 工商主档城市补齐）
    const t8dPen0 = Date.now();
    const strictOffshoreList = [...SHELL_JURISDICTIONS_STRICT];
    const shellAndPeerRows = await runAsPatentImportWriter(
      db,
      async (tx) =>
        tx.$queryRaw<
          Array<{
            id: bigint;
            name_norm: string;
            group_brand_stem: string;
            resolved_country: string;
            legal_form_code: string | null;
            entity_kind: PatentEntityKind;
            is_shell_candidate: boolean;
            raw_name_variants: string[];
            total_pub_count: number;
            family_count: number;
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
            d.legal_form_code,
            d.entity_kind,
            d.is_shell_candidate,
            d.raw_name_variants,
            d.total_pub_count,
            d.family_count,
            d.inventor_countries
          FROM patent.assignee_dict d
          WHERE d.entity_kind = 'ip_holding_shell'
             OR d.is_shell_candidate = true
             OR (
               d.entity_kind = 'corporate'
               AND d.is_shell_candidate = false
               AND d.resolved_country ~ '^[A-Z]{2}$'
               AND d.resolved_country NOT IN ('EP', 'WO')
               AND NOT (d.resolved_country = ANY(${strictOffshoreList}::text[]))
               AND d.group_brand_stem IN (SELECT group_brand_stem FROM shell_stems)
             )
          ORDER BY d.name_norm ASC, d.resolved_country ASC, d.id ASC
        `),
      txOpts,
    );

    let shellsPenetrated = 0;
    let shellsUnresolved = 0;

    const shellRowsOnly = shellAndPeerRows.filter(
      (r) => r.entity_kind === 'ip_holding_shell' || r.is_shell_candidate,
    );
    const peerRowsOnly = shellAndPeerRows.filter(
      (r) =>
        r.entity_kind === 'corporate' &&
        !r.is_shell_candidate &&
        /^[A-Z]{2}$/u.test(r.resolved_country) &&
        r.resolved_country !== 'EP' &&
        r.resolved_country !== 'WO' &&
        !SHELL_JURISDICTIONS_STRICT.has(r.resolved_country),
    );

    if (shellRowsOnly.length > 0) {
      const familiesById = new Map<number, Set<string>>();
      const coAssigneesById = new Map<number, Set<number>>();
      const shellInvSummaryById = new Map<number, ShellInventorFamilySummary>();
      const shellFamCcById = new Map<number, ShellFamilyCountryCount[]>();
      const shellDistinctKeysById = new Map<number, string[] | null>();

      // 仅对存在多行同 canonicalShellKey 兄弟的壳提取紧凑 (family_key, cc, max_cnt) 与去重发明人哈希键供跨兄弟行池化
      const shellIdsByCanonKey = new Map<string, bigint[]>();
      for (const r of shellRowsOnly) {
        const canonKey = computeCanonicalShellKey(r.name_norm);
        if (canonKey.length >= 4 && isDistinctiveGroupStem(r.group_brand_stem)) {
          const arr = shellIdsByCanonKey.get(canonKey) ?? [];
          arr.push(r.id);
          shellIdsByCanonKey.set(canonKey, arr);
        }
      }
      const multiSiblingShellIds: bigint[] = [];
      for (const arr of shellIdsByCanonKey.values()) {
        if (arr.length >= 2) {
          for (const id of arr) multiSiblingShellIds.push(id);
        }
      }

      {
        const {
          sharedFamilyRows,
          coAssigneeRows,
          shellInvSummaryRows,
          shellFamCcRows,
          shellDistinctKeyRows,
          incompleteMultiSiblingIds,
        } = await runAsPatentImportWriter(
          db,
          async (tx) => {
            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shells (
                id BIGINT PRIMARY KEY,
                stem TEXT NOT NULL,
                acronym TEXT
              ) ON COMMIT DROP
            `);
            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_peers (
                id BIGINT PRIMARY KEY,
                stem TEXT NOT NULL
              ) ON COMMIT DROP
            `);

            for (let i = 0; i < shellRowsOnly.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
              const slice = shellRowsOnly.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
              const ids = slice.map((r) => r.id);
              const stems = slice.map((r) => r.group_brand_stem);
              const acronyms = slice.map((r) => computeGroupBrandAcronym(r.group_brand_stem) ?? '');
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO tmp_8d_shells (id, stem, acronym)
                SELECT u.id, u.stem, NULLIF(u.acronym, '')
                FROM UNNEST(${ids}::bigint[], ${stems}::text[], ${acronyms}::text[]) AS u(id, stem, acronym)
              `);
            }
            for (let i = 0; i < peerRowsOnly.length; i += STEP8D_UPDATE_CHUNK_SIZE) {
              const slice = peerRowsOnly.slice(i, i + STEP8D_UPDATE_CHUNK_SIZE);
              const ids = slice.map((r) => r.id);
              const stems = slice.map((r) => r.group_brand_stem);
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO tmp_8d_peers (id, stem)
                SELECT u.id, u.stem
                FROM UNNEST(${ids}::bigint[], ${stems}::text[]) AS u(id, stem)
              `);
            }
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shells`);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_peers`);

            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_pubs ON COMMIT DROP AS
              SELECT DISTINCT
                s.id AS shell_id,
                s.stem,
                s.acronym,
                pa.publication_number
              FROM tmp_8d_shells s
              JOIN patent.publication_assignee pa ON pa.assignee_dict_id = s.id
            `);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_pubs`);

            const shellPubCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
              SELECT COUNT(DISTINCT publication_number)::int AS cnt FROM tmp_8d_shell_pubs
            `);
            const distinctShellPubs = shellPubCntRows[0]?.cnt ?? 0;

            if (distinctShellPubs > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
              await tx.$executeRaw(Prisma.sql`
                SELECT
                  set_config('enable_nestloop', 'off', true),
                  set_config('enable_mergejoin', 'off', true)
              `);
            }
            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_pub_fam ON COMMIT DROP AS
              SELECT DISTINCT
                sp.shell_id,
                sp.stem,
                sp.acronym,
                sp.publication_number,
                NULLIF(p.family_id, '') AS raw_family_id,
                COALESCE(NULLIF(p.family_id, ''), p.publication_number) AS family_key,
                p.inventor_countries AS pub_inv_countries
              FROM tmp_8d_shell_pubs sp
              JOIN patent.publication p ON p.publication_number = sp.publication_number
            `);
            await tx.$executeRaw(Prisma.sql`
              SELECT
                set_config('enable_nestloop', 'on', true),
                set_config('enable_mergejoin', 'on', true)
              `);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_pub_fam`);

            // R1：与 Step 8b 严格同口径——不依赖跨局发明人姓名一致，按「每同族、每国家取单篇公开件里的最大人数」
            // 统计同族去重人次与 OECD 同族分数权重（每个同族总权重 1.0）。
            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_fam_cc ON COMMIT DROP AS
              WITH per_pub_cc AS (
                SELECT
                  spf.shell_id,
                  spf.family_key,
                  spf.publication_number,
                  CASE upper(btrim(elem->>'country_code'))
                    WHEN 'UK' THEN 'GB'
                    WHEN 'EL' THEN 'GR'
                    ELSE upper(btrim(elem->>'country_code'))
                  END AS country_code,
                  SUM((elem->>'inventor_count')::int)::int AS pub_cnt
                FROM tmp_8d_shell_pub_fam spf
                CROSS JOIN LATERAL jsonb_array_elements(spf.pub_inv_countries) AS elem
                WHERE upper(btrim(elem->>'country_code')) ~ '^[A-Z]{2}$'
                  AND upper(btrim(elem->>'country_code')) NOT IN ('EP', 'WO')
                  AND (elem->>'inventor_count')::int >= 1
                GROUP BY
                  spf.shell_id,
                  spf.family_key,
                  spf.publication_number,
                  CASE upper(btrim(elem->>'country_code'))
                    WHEN 'UK' THEN 'GB'
                    WHEN 'EL' THEN 'GR'
                    ELSE upper(btrim(elem->>'country_code'))
                  END
              )
              SELECT
                shell_id,
                family_key,
                country_code,
                MAX(pub_cnt)::int AS max_cnt
              FROM per_pub_cc
              GROUP BY shell_id, family_key, country_code
            `);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_fam_cc`);

            // 仅对存在多国分流（>= 2 个国家）或参与多行兄弟池化的壳扫描 publication_inventor，
            // 专门用于「多国分流时至少 2 个去重自然人」守卫（绝不参与人次与分数权重放大）。
            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_need_distinct ON COMMIT DROP AS
              SELECT shell_id
              FROM (
                SELECT shell_id
                FROM tmp_8d_shell_fam_cc
                GROUP BY shell_id
                HAVING COUNT(DISTINCT country_code) >= 2
                UNION
                SELECT UNNEST(${multiSiblingShellIds}::bigint[]) AS shell_id
              ) t
            `);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_need_distinct`);

            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_distinct_pubs ON COMMIT DROP AS
              SELECT DISTINCT
                spf.shell_id,
                spf.family_key,
                spf.publication_number
              FROM tmp_8d_shell_pub_fam spf
              JOIN tmp_8d_shell_need_distinct nd ON nd.shell_id = spf.shell_id
            `);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_distinct_pubs`);

            const distinctNeedPubCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
              SELECT COUNT(DISTINCT publication_number)::int AS cnt FROM tmp_8d_distinct_pubs
            `);
            const distinctNeedPubs = distinctNeedPubCntRows[0]?.cnt ?? 0;

            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_distinct_cnt (
                shell_id BIGINT PRIMARY KEY,
                distinct_inventors INT NOT NULL
              ) ON COMMIT DROP
            `);

            let distinctKeyRows: Array<{ shell_id: bigint; inv_key: string }> = [];
            let incompleteMultiSiblingRows: Array<{ shell_id: bigint }> = [];

            if (distinctNeedPubs > 0) {
              if (distinctNeedPubs > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
                await tx.$executeRaw(Prisma.sql`
                  SELECT
                    set_config('enable_nestloop', 'off', true),
                    set_config('enable_mergejoin', 'off', true)
                `);
              }
              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_shell_inv_raw ON COMMIT DROP AS
                SELECT DISTINCT
                  dp.shell_id,
                  dp.family_key,
                  COALESCE(
                    NULLIF(btrim(pi.name_harmonized), ''),
                    NULLIF(btrim(pi.name_raw), ''),
                    '__ord_' || pi.inventor_ordinal::text
                  ) AS raw_inv_name
                FROM tmp_8d_distinct_pubs dp
                JOIN patent.publication_inventor pi
                  ON pi.publication_number = dp.publication_number
                WHERE upper(btrim(pi.country_code)) ~ '^[A-Z]{2}$'
                  AND upper(btrim(pi.country_code)) NOT IN ('EP', 'WO')
              `);
              await tx.$executeRaw(Prisma.sql`
                SELECT
                  set_config('enable_nestloop', 'on', true),
                  set_config('enable_mergejoin', 'on', true)
              `);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_inv_raw`);

              // 若某壳在 tmp_8d_shell_fam_cc 中有同族但在 publication_inventor 缺行，则不造伪姓名，直接将 distinct_inventors 视作未知（NULL）
              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_shell_inv_fams_present ON COMMIT DROP AS
                SELECT DISTINCT shell_id, family_key
                FROM tmp_8d_shell_inv_raw
              `);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_inv_fams_present`);

              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_incomplete_shells ON COMMIT DROP AS
                SELECT DISTINCT fc.shell_id
                FROM tmp_8d_shell_fam_cc fc
                JOIN tmp_8d_shell_need_distinct nd ON nd.shell_id = fc.shell_id
                LEFT JOIN tmp_8d_shell_inv_fams_present fp
                  ON fp.shell_id = fc.shell_id
                 AND fp.family_key = fc.family_key
                WHERE fp.shell_id IS NULL
              `);
              await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_inv_fams_present`);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_incomplete_shells`);

              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_inv_name_map ON COMMIT DROP AS
                SELECT
                  u.raw_inv_name,
                  COALESCE(
                    NULLIF(
                      (
                        SELECT string_agg(tok, ' ' ORDER BY tok)
                        FROM (
                          SELECT DISTINCT tok
                          FROM regexp_split_to_table(
                            btrim(
                              regexp_replace(
                                translate(
                                  replace(replace(replace(replace(replace(replace(replace(
                                    lower(u.raw_inv_name),
                                    'ß', 'ss'), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'æ', 'ae'), 'ø', 'oe'), 'å', 'aa'),
                                  'áàâãéèêëíìîïóòôõúùûýÿñçłśźżćńđı',
                                  'aaaaeeeeiiiioooouuuyynclszzcndi'
                                ),
                                '[[:punct:][:space:]]+', ' ', 'g'
                              )
                            ),
                            '[[:space:]]+'
                          ) AS tok
                          WHERE tok <> ''
                        ) t
                      ),
                      ''
                    ),
                    lower(u.raw_inv_name)
                  ) AS inv_norm
                FROM (SELECT DISTINCT raw_inv_name FROM tmp_8d_shell_inv_raw) u
              `);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_inv_name_map`);

              await tx.$executeRaw(Prisma.sql`
                INSERT INTO tmp_8d_shell_distinct_cnt (shell_id, distinct_inventors)
                SELECT
                  r.shell_id,
                  COUNT(DISTINCT m.inv_norm)::int AS distinct_inventors
                FROM tmp_8d_shell_inv_raw r
                JOIN tmp_8d_inv_name_map m ON m.raw_inv_name = r.raw_inv_name
                LEFT JOIN tmp_8d_incomplete_shells inc ON inc.shell_id = r.shell_id
                WHERE inc.shell_id IS NULL
                GROUP BY r.shell_id
              `);

              if (multiSiblingShellIds.length > 0) {
                incompleteMultiSiblingRows = await tx.$queryRaw<Array<{ shell_id: bigint }>>(
                  Prisma.sql`
                    SELECT shell_id
                    FROM tmp_8d_incomplete_shells
                    WHERE shell_id = ANY(${multiSiblingShellIds}::bigint[])
                  `,
                );
                distinctKeyRows = await tx.$queryRaw<
                  Array<{ shell_id: bigint; inv_key: string }>
                >(Prisma.sql`
                  SELECT DISTINCT
                    r.shell_id,
                    left(md5(m.inv_norm), 16) AS inv_key
                  FROM tmp_8d_shell_inv_raw r
                  JOIN tmp_8d_inv_name_map m ON m.raw_inv_name = r.raw_inv_name
                  LEFT JOIN tmp_8d_incomplete_shells inc ON inc.shell_id = r.shell_id
                  WHERE inc.shell_id IS NULL
                    AND r.shell_id = ANY(${multiSiblingShellIds}::bigint[])
                  ORDER BY r.shell_id ASC, inv_key ASC
                `);
              }

              await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_inv_raw`);
              await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_inv_name_map`);
              await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_incomplete_shells`);
            }
            await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_distinct_pubs`);
            await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_need_distinct`);

            const invSummaryRows = await tx.$queryRaw<
              Array<{
                shell_id: bigint;
                country_code: string;
                family_dedup_count: number;
                fractional_family_weight: number;
                distinct_inventors: number | null;
                inventor_family_count: number;
              }>
            >(Prisma.sql`
              WITH fam_sizes AS (
                SELECT
                  shell_id,
                  family_key,
                  SUM(max_cnt)::double precision AS fam_inv_cnt
                FROM tmp_8d_shell_fam_cc
                GROUP BY shell_id, family_key
              ),
              per_country AS (
                SELECT
                  fc.shell_id,
                  fc.country_code,
                  SUM(fc.max_cnt)::int AS family_dedup_count,
                  SUM(fc.max_cnt::double precision / fs.fam_inv_cnt)::double precision AS fractional_family_weight
                FROM tmp_8d_shell_fam_cc fc
                JOIN fam_sizes fs
                  ON fs.shell_id = fc.shell_id
                 AND fs.family_key = fc.family_key
                GROUP BY fc.shell_id, fc.country_code
              ),
              per_shell AS (
                SELECT
                  shell_id,
                  COUNT(DISTINCT family_key)::int AS inventor_family_count
                FROM tmp_8d_shell_fam_cc
                GROUP BY shell_id
              )
              SELECT
                pc.shell_id,
                pc.country_code,
                pc.family_dedup_count,
                pc.fractional_family_weight,
                dc.distinct_inventors,
                ps.inventor_family_count
              FROM per_country pc
              JOIN per_shell ps ON ps.shell_id = pc.shell_id
              LEFT JOIN tmp_8d_shell_distinct_cnt dc ON dc.shell_id = pc.shell_id
              ORDER BY pc.shell_id ASC, pc.family_dedup_count DESC, pc.country_code ASC
            `);

            const famCcRows =
              multiSiblingShellIds.length > 0
                ? await tx.$queryRaw<
                    Array<{
                      shell_id: bigint;
                      family_key: string;
                      country_code: string;
                      max_cnt: number;
                    }>
                  >(Prisma.sql`
                    SELECT
                      fc.shell_id,
                      fc.family_key,
                      fc.country_code,
                      fc.max_cnt
                    FROM tmp_8d_shell_fam_cc fc
                    WHERE fc.shell_id = ANY(${multiSiblingShellIds}::bigint[])
                    ORDER BY fc.shell_id ASC, fc.family_key ASC, fc.country_code ASC
                  `)
                : [];
            await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_distinct_cnt`);
            await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_fam_cc`);

            await tx.$executeRaw(Prisma.sql`
              CREATE TEMP TABLE tmp_8d_shell_fams ON COMMIT DROP AS
              SELECT DISTINCT
                spf.shell_id,
                spf.stem,
                spf.acronym,
                spf.raw_family_id AS family_id
              FROM tmp_8d_shell_pub_fam spf
              WHERE spf.raw_family_id IS NOT NULL
            `);
            await tx.$executeRaw(Prisma.sql`DROP TABLE tmp_8d_shell_pub_fam`);
            await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_shell_fams`);

            const shellFamCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
              SELECT COUNT(DISTINCT family_id)::int AS cnt FROM tmp_8d_shell_fams
            `);
            const distinctShellFams = shellFamCntRows[0]?.cnt ?? 0;

            let sharedFamRows: Array<{ shell_id: bigint; peer_id: bigint; family_id: string }> = [];
            if (distinctShellFams > 0) {
              if (distinctShellFams > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
                await tx.$executeRaw(Prisma.sql`
                  SELECT
                    set_config('enable_nestloop', 'off', true),
                    set_config('enable_mergejoin', 'off', true)
                `);
              }
              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_target_fams ON COMMIT DROP AS
                SELECT DISTINCT family_id FROM tmp_8d_shell_fams
              `);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_target_fams`);

              await tx.$executeRaw(Prisma.sql`
                CREATE TEMP TABLE tmp_8d_fam_pubs ON COMMIT DROP AS
                SELECT
                  p2.family_id,
                  p2.publication_number
                FROM patent.publication p2
                JOIN tmp_8d_target_fams tf ON tf.family_id = p2.family_id
                WHERE p2.family_id IS NOT NULL
              `);
              await tx.$executeRaw(Prisma.sql`
                SELECT
                  set_config('enable_nestloop', 'on', true),
                  set_config('enable_mergejoin', 'on', true)
              `);
              await tx.$executeRaw(Prisma.sql`ANALYZE tmp_8d_fam_pubs`);

              const famPubCntRows = await tx.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
                SELECT COUNT(*)::int AS cnt FROM tmp_8d_fam_pubs
              `);
              if ((famPubCntRows[0]?.cnt ?? 0) > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
                await tx.$executeRaw(Prisma.sql`
                  SELECT
                    set_config('enable_nestloop', 'off', true),
                    set_config('enable_mergejoin', 'off', true)
                `);
              }
              const corpFamRows =
                peerRowsOnly.length > 0
                  ? await tx.$queryRaw<
                      Array<{ shell_id: bigint; peer_id: bigint; family_id: string }>
                    >(Prisma.sql`
                      WITH peer_fams AS (
                        SELECT DISTINCT
                          pr.id AS peer_id,
                          pr.stem,
                          fp.family_id
                        FROM tmp_8d_fam_pubs fp
                        JOIN patent.publication_assignee pa2 ON pa2.publication_number = fp.publication_number
                        JOIN tmp_8d_peers pr ON pr.id = pa2.assignee_dict_id
                      )
                      SELECT DISTINCT
                        sf.shell_id,
                        pf.peer_id,
                        sf.family_id
                      FROM tmp_8d_shell_fams sf
                      JOIN peer_fams pf
                        ON pf.family_id = sf.family_id
                       AND pf.stem = sf.stem
                      WHERE pf.peer_id <> sf.shell_id
                      ORDER BY sf.shell_id ASC, pf.peer_id ASC, sf.family_id ASC
                    `)
                  : [];
              const shellShellFamRows = await tx.$queryRaw<
                Array<{ shell_id: bigint; peer_id: bigint; family_id: string }>
              >(Prisma.sql`
                SELECT DISTINCT
                  sf1.shell_id,
                  sf2.shell_id AS peer_id,
                  sf1.family_id
                FROM tmp_8d_shell_fams sf1
                JOIN tmp_8d_shell_fams sf2
                  ON sf2.family_id = sf1.family_id
                 AND sf2.shell_id <> sf1.shell_id
                 AND (
                   sf2.stem = sf1.stem
                   OR (sf1.acronym IS NOT NULL AND sf2.stem = sf1.acronym)
                   OR (sf2.acronym IS NOT NULL AND sf1.stem = sf2.acronym)
                 )
                ORDER BY sf1.shell_id ASC, sf2.shell_id ASC, sf1.family_id ASC
              `);
              sharedFamRows = [...corpFamRows, ...shellShellFamRows];
              await tx.$executeRaw(Prisma.sql`
                SELECT
                  set_config('enable_nestloop', 'on', true),
                  set_config('enable_mergejoin', 'on', true)
              `);
            }

            if (distinctShellPubs > STEP7_NESTLOOP_MAX_OUTER_ROWS) {
              await tx.$executeRaw(Prisma.sql`
                SELECT
                  set_config('enable_nestloop', 'off', true),
                  set_config('enable_mergejoin', 'off', true)
              `);
            }
            const corpCoRows =
              peerRowsOnly.length > 0
                ? await tx.$queryRaw<Array<{ shell_id: bigint; peer_id: bigint }>>(
                    Prisma.sql`
                      SELECT DISTINCT
                        sp.shell_id,
                        pr.id AS peer_id
                      FROM tmp_8d_shell_pubs sp
                      JOIN patent.publication_assignee pa2
                        ON pa2.publication_number = sp.publication_number
                       AND pa2.assignee_dict_id <> sp.shell_id
                      JOIN tmp_8d_peers pr
                        ON pr.id = pa2.assignee_dict_id
                       AND pr.stem = sp.stem
                      ORDER BY sp.shell_id ASC, pr.id ASC
                    `,
                  )
                : [];
            const shellCoRows = await tx.$queryRaw<Array<{ shell_id: bigint; peer_id: bigint }>>(
              Prisma.sql`
                SELECT DISTINCT
                  sp1.shell_id,
                  sp2.shell_id AS peer_id
                FROM tmp_8d_shell_pubs sp1
                JOIN tmp_8d_shell_pubs sp2
                  ON sp2.publication_number = sp1.publication_number
                 AND sp2.shell_id <> sp1.shell_id
                 AND (
                   sp2.stem = sp1.stem
                   OR (sp1.acronym IS NOT NULL AND sp2.stem = sp1.acronym)
                   OR (sp2.acronym IS NOT NULL AND sp1.stem = sp2.acronym)
                 )
                ORDER BY sp1.shell_id ASC, sp2.shell_id ASC
              `,
            );
            const coRows = [...corpCoRows, ...shellCoRows];
            await tx.$executeRaw(Prisma.sql`
              SELECT
                set_config('enable_nestloop', 'on', true),
                set_config('enable_mergejoin', 'on', true)
            `);

            return {
              sharedFamilyRows: sharedFamRows,
              coAssigneeRows: coRows,
              shellInvSummaryRows: invSummaryRows,
              shellFamCcRows: famCcRows,
              shellDistinctKeyRows: distinctKeyRows,
              incompleteMultiSiblingIds: incompleteMultiSiblingRows.map((r) => Number(r.shell_id)),
            };
          },
          txOpts,
        );

        for (const row of shellInvSummaryRows) {
          const sid = Number(row.shell_id);
          let summary = shellInvSummaryById.get(sid);
          if (!summary) {
            summary = {
              countries: [],
              distinctInventors:
                row.distinct_inventors === null || row.distinct_inventors === undefined
                  ? null
                  : Number(row.distinct_inventors),
              inventorFamilyCount: Number(row.inventor_family_count ?? 0),
            };
            shellInvSummaryById.set(sid, summary);
          }
          (summary.countries as Array<{
            country_code: string;
            family_dedup_count: number;
            fractional_family_weight: number;
          }>).push({
            country_code: row.country_code,
            family_dedup_count: Number(row.family_dedup_count ?? 0),
            fractional_family_weight: Number(row.fractional_family_weight ?? 0),
          });
        }

        // 确保多行兄弟壳即便零发明人也显式拥有空数组，使 summarizePooledShellInventors 走非姓名同族最大值池化路径
        const incompleteMultiSiblingSet = new Set<number>(incompleteMultiSiblingIds);
        for (const bigId of multiSiblingShellIds) {
          const sid = Number(bigId);
          shellFamCcById.set(sid, []);
          shellDistinctKeysById.set(sid, incompleteMultiSiblingSet.has(sid) ? null : []);
        }
        for (const row of shellFamCcRows) {
          const sid = Number(row.shell_id);
          let list = shellFamCcById.get(sid);
          if (!list) {
            list = [];
            shellFamCcById.set(sid, list);
          }
          list.push({
            familyKey: row.family_key,
            countryCode: row.country_code,
            maxCount: Number(row.max_cnt ?? 0),
          });
        }
        for (const row of shellDistinctKeyRows) {
          const sid = Number(row.shell_id);
          if (incompleteMultiSiblingSet.has(sid)) continue;
          let list = shellDistinctKeysById.get(sid);
          if (!list) {
            list = [];
            shellDistinctKeysById.set(sid, list);
          }
          list.push(row.inv_key);
        }

        for (const fr of sharedFamilyRows) {
          const sid = Number(fr.shell_id);
          const pid = Number(fr.peer_id);
          let sSet = familiesById.get(sid);
          if (!sSet) {
            sSet = new Set();
            familiesById.set(sid, sSet);
          }
          sSet.add(fr.family_id);

          let pSet = familiesById.get(pid);
          if (!pSet) {
            pSet = new Set();
            familiesById.set(pid, pSet);
          }
          pSet.add(fr.family_id);
        }

        for (const cr of coAssigneeRows) {
          const sid = Number(cr.shell_id);
          let set = coAssigneesById.get(sid);
          if (!set) {
            set = new Set();
            coAssigneesById.set(sid, set);
          }
          set.add(Number(cr.peer_id));
        }
      }

      if (syncRunId) {
        await refreshSyncRunHeartbeat(db, syncRunId);
      }

      const shellInputs: ShellPenetrationAssigneeInput[] = shellAndPeerRows.map((r) => {
        const id = Number(r.id);
        const isShellRow = r.entity_kind === 'ip_holding_shell' || r.is_shell_candidate;
        const invArr = Array.isArray(r.inventor_countries)
          ? (r.inventor_countries as InventorCountryCount[])
          : [];
        const invSummary = isShellRow
          ? (shellInvSummaryById.get(id) ?? {
              countries: [],
              distinctInventors: null,
              inventorFamilyCount: 0,
            })
          : undefined;
        const famCcCounts = isShellRow ? shellFamCcById.get(id) : undefined;
        const distinctKeys = isShellRow ? shellDistinctKeysById.get(id) : undefined;
        return {
          id,
          nameNorm: r.name_norm,
          groupBrandStem: r.group_brand_stem,
          resolvedCountry: r.resolved_country,
          legalFormCode: r.legal_form_code,
          entityKind: r.entity_kind,
          isShellCandidate: r.is_shell_candidate,
          familyIds: familiesById.get(id) ?? new Set(),
          coAssigneeIds: coAssigneesById.get(id) ?? new Set(),
          inventorCountries: invArr,
          ...(invSummary !== undefined ? { inventorFamilySummary: invSummary } : {}),
          ...(famCcCounts !== undefined ? { familyCountryCounts: famCcCounts } : {}),
          ...(distinctKeys !== undefined ? { distinctInventorKeys: distinctKeys } : {}),
          rawNameVariants: Array.isArray(r.raw_name_variants) ? r.raw_name_variants : [],
          totalPubCount: Number(r.total_pub_count ?? 0),
          familyCount: Number(r.family_count ?? 0),
        };
      });

      const jurisdictionCol = await inspectMatchedRegistryJurisdictionMaxLength(db);
      const lookupTargets = collectShellRegistryLookupTargets(shellInputs);
      const registryLookup = await fetchVerifiedRegistryCandidatesForShells(db, lookupTargets);

      // 旧库预检与实际回写之间，来源可能刚启用。本批无法完整保存时停用
      // 工商佐证，不截短标识，也不能在主数据已清空后因辅助信息失败。
      const width = jurisdictionCol.maxLength ?? PATENT_MATCHED_REGISTRY_JURISDICTION_MAX_LENGTH;
      const tooWide = registryLookup.candidates.some(c => Array.from(c.jurisdiction).length > width);
      if (tooWide) {
        console.warn(JSON.stringify({
          event: 'PATENT_REGISTRY_WIDTH_CHANGED_AFTER_PREFLIGHT',
          maxLength: width,
        }));
      }
      const penetrations = resolveShellPenetrations(
        shellInputs,
        tooWide ? [] : registryLookup.candidates,
        [],
        {
          registryLookupAvailable: registryLookup.available && !tooWide,
          truncatedRegistryBuckets: registryLookup.truncatedBuckets,
        },
      );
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
              matched_registry_jurisdiction varchar(40),
              matched_registry_entity_name text,
              matched_registry_city text
            )
            WHERE d.id = r.id
              AND (
                d.inferred_operating_country IS DISTINCT FROM r.inferred_operating_country
                OR d.secondary_operating_country IS DISTINCT FROM r.secondary_operating_country
                OR d.shell_penetration_method IS DISTINCT FROM r.shell_penetration_method
                OR d.shell_unresolved IS DISTINCT FROM r.shell_unresolved
                OR d.operating_assignee_dict_id IS DISTINCT FROM r.operating_assignee_dict_id
                OR d.co_assignee_dict_ids IS DISTINCT FROM r.co_assignee_dict_ids
                OR d.matched_registry_jurisdiction IS DISTINCT FROM r.matched_registry_jurisdiction
                OR d.matched_registry_entity_name IS DISTINCT FROM r.matched_registry_entity_name
                OR d.matched_registry_city IS DISTINCT FROM r.matched_registry_city
              )
          `);
          if (syncRunId) {
            await tx.$executeRaw(Prisma.sql`
              UPDATE patent.sync_run
              SET heartbeat_at = clock_timestamp()
              WHERE id = ${syncRunId}::uuid
            `);
          }
        });
      }
    }
    substepDurationsMs.step8_shell_penetrate = Date.now() - t8dPen0;

    return {
      shellsPenetrated,
      shellsUnresolved,
      shellsUpgraded: upgradeShellIds.length,
      shellsDowngraded: downgradeShellIds.length,
      stalePenetrationsCleared,
      chunkCount: chunks.length,
      oobHeartbeatPulses: hbKeeper.getPulseCount(),
      chunkDurationsMs,
      substepDurationsMs,
    };
  } finally {
    await hbKeeper.stop();
  }
}

export function loadSnapshotsIntoDatabase(
  opts: LoadSnapshotsOptions,
): Promise<LoadSnapshotsSummary> {
  return loadSnapshots(opts);
}

async function loadSnapshots(
  opts: LoadSnapshotsOptions,
  heldLock?: PatentImportAdvisoryLockHandle,
): Promise<LoadSnapshotsSummary> {
  const { db, mainSnapshotDir } = opts;
  const batchSize = Math.min(
    Math.max(Math.floor(opts.batchSize ?? DEFAULT_LOAD_BATCH_SIZE), 50),
    10_000,
  );
  const edgeBatchSize = Math.min(Math.max(batchSize * 10, 5_000), 50_000);
  const maxDictCacheSize = Math.max(
    Math.floor(opts.maxDictIdCacheSize ?? DEFAULT_MAX_BOUNDED_DICT_ID_CACHE),
    1,
  );
  const progressEveryBatches = Math.max(
    Math.floor(opts.progressLogIntervalBatches ?? DEFAULT_PROGRESS_LOG_EVERY_BATCHES),
    1,
  );
  const recentMinDate = opts.recentMinDate ?? 20240101;
  const executedBy = sanitizeExecutedBy(opts.executedBy);
  const billingMonth = currentBillingMonth();
  const stepDurationsMs: Record<string, number> = {};

  // S5：导入启动即预热并校验 ROR 与 Unihan 离线词表，缺失时立即失败，绝不静默降级
  warmupRorNonCompanyIndex();
  warmupCjkReadingsIndex();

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

  // 2. 验证连接身份具备切换 patent_import_writer 角色权限且非 app_user、patent_import_writer 具备 TEMP 权限（供 Step 7 建临时表）；
  //    清空重灌模式额外要求表/schema 属主或超管权限以执行索引 DDL 与 VACUUM
  const connInfo = await db.$queryRaw<
    Array<{
      session_user: string;
      can_set_writer: boolean;
      can_manage_ddl: boolean;
      writer_can_create_temp: boolean;
    }>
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
      ) AS can_manage_ddl,
      has_database_privilege('patent_import_writer', current_database(), 'TEMP') AS writer_can_create_temp
  `);
  if (!connInfo[0] || connInfo[0].session_user === 'app_user' || !connInfo[0].can_set_writer) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_ASSUME_WRITER: session_user=${connInfo[0]?.session_user ?? 'unknown'}`,
    );
  }
  if (!connInfo[0].writer_can_create_temp) {
    throw new Error(
      'PATENT_IMPORT_WRITER_MISSING_TEMP_PRIVILEGE: role patent_import_writer lacks TEMP privilege on current database (required by Step 7 temp tables); grant TEMP on database to patent_import_writer before retrying',
    );
  }
  if (opts.clearsUnloggedData && !connInfo[0].can_manage_ddl) {
    throw new Error(
      `PATENT_IMPORT_PRINCIPAL_CANNOT_MANAGE_INDEXES: clearsUnloggedData=true requires patent schema/table owner or superuser (session_user=${connInfo[0].session_user})`,
    );
  }

  // 2.2 R09 P0-02 工商登记标识宽度与旧库兼容预检（必须在清表前拒绝不兼容的超宽 scheme，绝不静默截短）
  await preflightRegistryJurisdictionWidth(db);

  // 独立重建在预检后获取锁。抽取后落库沿用导入入口持有的锁。
  const loadWithLock = async (
    advisoryLock: PatentImportAdvisoryLockHandle,
  ): Promise<LoadSnapshotsSummary> => {
  // 3. 先收口历史超时孤儿行，抓取/恢复目标二级索引清单与 autovacuum 设置清单并持久化进 sync_run.notes
  const staleRunsClosed = await closeStaleRunningSyncRuns(db, executedBy);
  const pctNumberPresent = await hasPublicationPctNumberColumn(db);
  const corporateRecallSchemaPresent = await hasCorporatePublicationRecallSchema(db);
  const canManageDdl = Boolean(connInfo[0]?.can_manage_ddl);
  const resolvedIndexPlan = await resolveTargetSecondaryIndexes(
    db,
    opts.existingSyncRunId ?? null,
    pctNumberPresent,
    opts.clearsUnloggedData,
  );
  const targetSecondaryIndexes = resolvedIndexPlan.targetIndexes;

  // S3 启动预检：开跑前（TRUNCATE 之前）即拦截受管表（及企业召回窄片表）上不会被本次重建清理的无效索引
  const managedStartupArray = corporateRecallSchemaPresent
    ? [...MANAGED_PATENT_DATA_TABLE_LIST, 'corporate_publication_recall']
    : [...MANAGED_PATENT_DATA_TABLE_LIST];
  const startupInvalidRows = await db.$queryRaw<
    Array<{ tablename: string; indexname: string }>
  >(Prisma.sql`
    SELECT
      t.relname AS tablename,
      i.relname AS indexname
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'patent'
      AND t.relname = ANY(${managedStartupArray}::text[])
      AND NOT ix.indisvalid
    ORDER BY i.relname ASC
  `);
  if (startupInvalidRows.length > 0) {
    const targetNameSet = new Set(targetSecondaryIndexes.map((s) => s.indexname));
    const blockingInvalid = opts.clearsUnloggedData
      ? startupInvalidRows.filter(
          (r) => !targetNameSet.has(r.indexname) && !CORPORATE_RECALL_INDEX_NAMES.has(r.indexname),
        )
      : startupInvalidRows;
    if (blockingInvalid.length > 0) {
      throw new Error(
        `PATENT_IMPORT_INVALID_INDEXES_PRESENT: found ${blockingInvalid.length} invalid index(es) on managed patent tables at startup (${blockingInvalid.map((r) => `${r.tablename}.${r.indexname}`).join(', ')}); drop or rebuild invalid indexes before retrying`,
      );
    }
  }

  const resolvedAutovacuumPlan = await resolveTargetAutovacuumSettings(
    db,
    opts.existingSyncRunId ?? null,
  );
  const targetAutovacuumSettings = resolvedAutovacuumPlan.targetSettings;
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
    ? formatSyncRunNotesWithManifests(baseNotes, {
        indexManifest: {
          version: 1,
          capturedFrom: resolvedIndexPlan.capturedFrom,
          restored: false,
          indexes: targetSecondaryIndexes,
        },
        autovacuumManifest: {
          version: 1,
          capturedFrom: resolvedAutovacuumPlan.capturedFrom,
          restored: false,
          tables: targetAutovacuumSettings,
        },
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
      if (existingRow.length === 0) {
        throw new Error(`PATENT_SYNC_RUN_NOT_FOUND: existingSyncRunId=${syncRunId} does not exist`);
      }
      baseNotes = opts.notes ?? stripDeferredManifestsFromNotes(existingRow[0]?.notes) ?? null;
      const mergedExistingNotes = opts.clearsUnloggedData
        ? formatSyncRunNotesWithManifests(baseNotes, {
            indexManifest: {
              version: 1,
              capturedFrom: resolvedIndexPlan.capturedFrom,
              restored: false,
              indexes: targetSecondaryIndexes,
            },
            autovacuumManifest: {
              version: 1,
              capturedFrom: resolvedAutovacuumPlan.capturedFrom,
              restored: false,
              tables: targetAutovacuumSettings,
            },
          })
        : (baseNotes || existingRow[0]?.notes || null);

      const updatedRows = await tx.$executeRaw(Prisma.sql`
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
      if (Number(updatedRows) !== 1) {
        throw new Error(
          `PATENT_SYNC_RUN_MANIFEST_PERSIST_FAILED: expected 1 updated row for syncRunId=${syncRunId}, got ${String(updatedRows)}`,
        );
      }
    }

    if (opts.clearsUnloggedData) {
      await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
      if (corporateRecallSchemaPresent) {
        await tx.$executeRaw(Prisma.sql`TRUNCATE TABLE patent.corporate_publication_recall`);
      }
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
    } else if (corporateRecallSchemaPresent) {
      // P0-2：增量模式在改写任何基表前立刻解绑 recall_ready_sync_run_id（零在线删索引、零 TRUNCATE 长排他锁），
      // 在线读侧自动走基表回退查询，彻底防止 Steps 4~8 期间或失败后读到与基表分叉的旧代窄片。
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.data_generation
        SET recall_ready_sync_run_id = NULL,
            recall_published_at = NULL
        WHERE singleton = true
          AND (recall_ready_sync_run_id IS NOT NULL OR recall_published_at IS NOT NULL)
      `);
    }
  });

  const activeSyncId = syncRunId!;
  const dictIdCache = new Map<string, number>();
  const dictKnownNaturalPersonIds = new Set<number>();
  const dictKnownStrongNaturalPersonIds = new Set<number>();
  const dictKnownCommercialLegalFormIds = new Set<number>();
  const dictKnownUniversityIds = new Set<number>();
  const demotedNameOnlyNaturalPersonIds = new Set<bigint>();

  let publicationsLoaded = 0;
  let publicationAssigneesLoaded = 0;
  let publicationInventorsLoaded = 0;
  let benchmarkAnchorsLoaded = 0;
  let citationEdgesLoaded = 0;

  let dictCacheHits = 0;
  let dictCacheMisses = 0;
  let dictCacheEvictions = 0;
  let dictCachePeakSize = 0;
  let dictUpsertsSent = 0;
  let dictUpsertConflicts = 0;
  let pubPureInsertRows = 0;
  let pubConflictFallbackRows = 0;
  let pubActualConflicts = 0;
  let paPureInsertRows = 0;
  let paConflictFallbackRows = 0;
  let invPureInsertRows = 0;
  let invConflictFallbackRows = 0;
  let benchPureInsertRows = 0;
  let benchConflictFallbackRows = 0;
  let edgePureInsertRows = 0;
  let edgeConflictFallbackRows = 0;
  let autovacuumPausedTables = 0;
  let presortPeakDiskBytes = 0;
  const presortTempDir =
    opts.clearsUnloggedData && opts.presortTempDir && opts.presortTempDir.trim()
      ? resolve(opts.presortTempDir.trim())
      : null;
  const presortPubRunRows = Math.max(
    Math.floor(opts.presortPubRunRows ?? DEFAULT_PRESORT_PUB_RUN_ROWS),
    10_000,
  );
  const presortEdgeRunRows = Math.max(
    Math.floor(opts.presortEdgeRunRows ?? DEFAULT_PRESORT_EDGE_RUN_ROWS),
    50_000,
  );
  let recoveredPriorAutovacuumInIncremental = false;
  let lastHeartbeatMs = Date.now();

  const maybeTouchHeartbeatInTx = async (tx: PrismaTx): Promise<void> => {
    const now = Date.now();
    if (now - lastHeartbeatMs >= HEARTBEAT_MIN_INTERVAL_MS) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE patent.sync_run
        SET heartbeat_at = clock_timestamp()
        WHERE id = ${activeSyncId}::uuid
      `);
      lastHeartbeatMs = now;
    }
  };

  try {
    // 增量模式若发现上次清空式重建被强杀留有未恢复索引，提前拒绝以免写半截数据；
    // 若索引已完整但上次强杀遗留了未恢复的 autovacuum 设置，则在具备 DDL 权限时自动恢复。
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

    if (!opts.clearsUnloggedData && resolvedAutovacuumPlan.hasUnrecoveredPriorManifest) {
      const liveAvNow = await fetchLiveAutovacuumSettings(db);
      const avDiff = diffAutovacuumSettings(targetAutovacuumSettings, liveAvNow);
      if (avDiff.length > 0) {
        if (!connInfo[0].can_manage_ddl) {
          throw new Error(
            `PATENT_IMPORT_AUTOVACUUM_NOT_RESTORED: prior interrupted rebuild left autovacuum disabled (${avDiff.join(', ')}) and session_user=${connInfo[0].session_user} cannot ALTER TABLE`,
          );
        }
        await restoreAutovacuumSettingsStrict(db, targetAutovacuumSettings, 10);
        console.warn(
          JSON.stringify({
            event: 'PATENT_IMPORT_PRIOR_AUTOVACUUM_RECOVERED',
            syncRunId: activeSyncId,
            recoveredTables: targetAutovacuumSettings.map((t) => t.tablename),
          }),
        );
      }
      recoveredPriorAutovacuumInIncremental = true;
    }

    if (opts.clearsUnloggedData) {
      const prepStartMs = Date.now();
      await dropCapturedBulkIndexes(db, targetSecondaryIndexes);
      stepDurationsMs.drop_indexes = Date.now() - prepStartMs;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'drop_indexes',
        droppedCount: targetSecondaryIndexes.length,
        targetCount: targetSecondaryIndexes.length,
        missingBaselineCount: resolvedIndexPlan.missingBaselineIndexes.length,
        capturedFrom: resolvedIndexPlan.capturedFrom,
        durationSec: Number((stepDurationsMs.drop_indexes / 1000).toFixed(2)),
      });

      const avPauseStartMs = Date.now();
      await pauseAutovacuumOnManagedTables(db, targetAutovacuumSettings);
      autovacuumPausedTables = targetAutovacuumSettings.length;
      stepDurationsMs.pause_autovacuum = Date.now() - avPauseStartMs;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'pause_autovacuum',
        pausedTables: targetAutovacuumSettings.map((t) => t.tablename),
        durationSec: Number((stepDurationsMs.pause_autovacuum / 1000).toFixed(2)),
      });

      await refreshSyncRunHeartbeat(db, activeSyncId);
      lastHeartbeatMs = Date.now();
    }
    // 4. 流式分批装载 publication + publication_assignee + publication_inventor + assignee_dict
    const step4StartMs = Date.now();
    let pubWindowStartMs = step4StartMs;
    let pubWindowStartRows = 0;
    let pubWindowStartDictHits = 0;
    let pubWindowStartDictMisses = 0;
    let pubBatchesDone = 0;
    let pubBatchesSinceLog = 0;
    let pubRowsProcessed = 0;

    let pubBloom: FastBitBloomFilter | null = opts.clearsUnloggedData
      ? new FastBitBloomFilter(
          sumFilesSizeBytes(pubFiles) < 2_000_000 ? 1 << 21 : 1 << 25,
          4,
        )
      : null;

    type PendingPaRow = {
      publication_number: string;
      assignee_seq: number;
      dictKey: string;
      assignee_source: 'harmonized' | 'raw_front_page';
      assignee_name_raw: string;
      assignee_country_raw: string;
      is_natural_person: boolean;
      publication_date: number | null;
      filing_date: number | null;
    };
    type PendingInvRow = {
      publication_number: string;
      inventor_ordinal: number;
      name_raw: string | null;
      name_harmonized: string | null;
      country_code: string;
    };

    let pendingPubsInsert: Array<Record<string, unknown>> = [];
    let pendingPubsUpsert: Array<Record<string, unknown>> = [];
    let pendingPaInsert: PendingPaRow[] = [];
    let pendingPaUpsert: PendingPaRow[] = [];
    let pendingInvInsert: PendingInvRow[] = [];
    let pendingInvUpsert: PendingInvRow[] = [];
    const batchSeenPubs = new Set<string>();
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
        natural_person_strong: boolean;
        had_demoted_name_only_np: boolean;
        is_shell_candidate: boolean;
        raw_name_variants: Set<string>;
      }
    >();
    const pendingDictStrongNpUpgradeIds = new Set<number>();
    const pendingDictNameOnlyNpUpgradeIds = new Set<number>();
    const pendingDictCommercialFormUpgradeById = new Map<number, string>();
    const pendingDictUniversityUpgradeIds = new Set<number>();
    // 当前批次引用的字典键本地映射（不受 dictIdCache 容量淘汰影响，保证同一批内引用的键 100% 可解析）
    const batchResolvedDictIds = new Map<string, number>();

    const insertPublicationAssigneeRows = async (
      tx: PrismaTx,
      rows: ReadonlyArray<PendingPaRow>,
      batchDictIds: Map<string, number>,
      pureInsert: boolean,
    ): Promise<number> => {
      if (rows.length === 0) return 0;
      const pubNos: string[] = new Array(rows.length);
      const seqs: number[] = new Array(rows.length);
      const dictIds: number[] = new Array(rows.length);
      const sources: string[] = new Array(rows.length);
      const namesRaw: string[] = new Array(rows.length);
      const countriesRaw: string[] = new Array(rows.length);
      const isNatural: boolean[] = new Array(rows.length);
      const pubDates: number[] = new Array(rows.length);
      const filingDates: number[] = new Array(rows.length);
      for (let i = 0; i < rows.length; i += 1) {
        const pa = rows[i]!;
        const id = batchDictIds.get(pa.dictKey);
        if (!id) {
          throw new Error(`PATENT_ASSIGNEE_DICT_ID_MISSING: ${pa.dictKey}`);
        }
        pubNos[i] = pa.publication_number;
        seqs[i] = pa.assignee_seq;
        dictIds[i] = id;
        sources[i] = pa.assignee_source;
        namesRaw[i] = pa.assignee_name_raw;
        countriesRaw[i] = pa.assignee_country_raw;
        isNatural[i] = pa.is_natural_person;
        pubDates[i] = pa.publication_date ?? 0;
        filingDates[i] = pa.filing_date ?? 0;
      }

      if (pureInsert) {
        const affected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.publication_assignee (
            publication_number, assignee_seq, assignee_dict_id, assignee_source,
            assignee_name_raw, assignee_country_raw, is_natural_person,
            publication_date, filing_date
          )
          SELECT
            u.publication_number,
            u.assignee_seq::smallint,
            u.assignee_dict_id,
            u.assignee_source,
            u.assignee_name_raw,
            u.assignee_country_raw,
            u.is_natural_person,
            NULLIF(u.publication_date, 0),
            NULLIF(u.filing_date, 0)
          FROM UNNEST(
            ${pubNos}::text[],
            ${seqs}::int4[],
            ${dictIds}::bigint[],
            ${sources}::text[],
            ${namesRaw}::text[],
            ${countriesRaw}::varchar(4)[],
            ${isNatural}::boolean[],
            ${pubDates}::int4[],
            ${filingDates}::int4[]
          ) AS u(
            publication_number,
            assignee_seq,
            assignee_dict_id,
            assignee_source,
            assignee_name_raw,
            assignee_country_raw,
            is_natural_person,
            publication_date,
            filing_date
          )
        `);
        paPureInsertRows += rows.length;
        return Number(affected);
      }

      const affected = await tx.$executeRaw(Prisma.sql`
        INSERT INTO patent.publication_assignee (
          publication_number, assignee_seq, assignee_dict_id, assignee_source,
          assignee_name_raw, assignee_country_raw, is_natural_person,
          publication_date, filing_date
        )
        SELECT
          u.publication_number,
          u.assignee_seq::smallint,
          u.assignee_dict_id,
          u.assignee_source,
          u.assignee_name_raw,
          u.assignee_country_raw,
          u.is_natural_person,
          NULLIF(u.publication_date, 0),
          NULLIF(u.filing_date, 0)
        FROM UNNEST(
          ${pubNos}::text[],
          ${seqs}::int4[],
          ${dictIds}::bigint[],
          ${sources}::text[],
          ${namesRaw}::text[],
          ${countriesRaw}::varchar(4)[],
          ${isNatural}::boolean[],
          ${pubDates}::int4[],
          ${filingDates}::int4[]
        ) AS u(
          publication_number,
          assignee_seq,
          assignee_dict_id,
          assignee_source,
          assignee_name_raw,
          assignee_country_raw,
          is_natural_person,
          publication_date,
          filing_date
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
      paConflictFallbackRows += rows.length;
      return Number(affected);
    };

    const insertPublicationInventorRows = async (
      tx: PrismaTx,
      rows: ReadonlyArray<PendingInvRow>,
      pureInsert: boolean,
    ): Promise<number> => {
      if (rows.length === 0) return 0;
      const pubNos: string[] = new Array(rows.length);
      const ordinals: number[] = new Array(rows.length);
      const namesRaw: string[] = new Array(rows.length);
      const namesHarm: string[] = new Array(rows.length);
      const countries: string[] = new Array(rows.length);
      for (let i = 0; i < rows.length; i += 1) {
        const inv = rows[i]!;
        pubNos[i] = inv.publication_number;
        ordinals[i] = inv.inventor_ordinal;
        namesRaw[i] = inv.name_raw ?? '';
        namesHarm[i] = inv.name_harmonized ?? '';
        countries[i] = inv.country_code;
      }

      if (pureInsert) {
        const affected = await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.publication_inventor (
            publication_number, inventor_ordinal, name_raw, name_harmonized,
            country_code, is_natural_person
          )
          SELECT
            u.publication_number,
            u.inventor_ordinal::smallint,
            NULLIF(u.name_raw, ''),
            NULLIF(u.name_harmonized, ''),
            u.country_code,
            true
          FROM UNNEST(
            ${pubNos}::text[],
            ${ordinals}::int4[],
            ${namesRaw}::text[],
            ${namesHarm}::text[],
            ${countries}::varchar(4)[]
          ) AS u(
            publication_number,
            inventor_ordinal,
            name_raw,
            name_harmonized,
            country_code
          )
        `);
        invPureInsertRows += rows.length;
        return Number(affected);
      }

      const affected = await tx.$executeRaw(Prisma.sql`
        INSERT INTO patent.publication_inventor (
          publication_number, inventor_ordinal, name_raw, name_harmonized,
          country_code, is_natural_person
        )
        SELECT
          u.publication_number,
          u.inventor_ordinal::smallint,
          NULLIF(u.name_raw, ''),
          NULLIF(u.name_harmonized, ''),
          u.country_code,
          true
        FROM UNNEST(
          ${pubNos}::text[],
          ${ordinals}::int4[],
          ${namesRaw}::text[],
          ${namesHarm}::text[],
          ${countries}::varchar(4)[]
        ) AS u(
          publication_number,
          inventor_ordinal,
          name_raw,
          name_harmonized,
          country_code
        )
        ON CONFLICT (publication_number, inventor_ordinal) DO UPDATE SET
          name_raw = EXCLUDED.name_raw,
          name_harmonized = EXCLUDED.name_harmonized,
          country_code = EXCLUDED.country_code
      `);
      invConflictFallbackRows += rows.length;
      return Number(affected);
    };

    const emitPubProgress = (phaseDone: boolean): void => {
      const now = Date.now();
      const windowSec = Math.max((now - pubWindowStartMs) / 1000, 0.001);
      const totalSec = Math.max((now - step4StartMs) / 1000, 0.001);
      const windowRows = pubRowsProcessed - pubWindowStartRows;
      const totalLookups = dictCacheHits + dictCacheMisses;
      const windowHits = dictCacheHits - pubWindowStartDictHits;
      const windowMisses = dictCacheMisses - pubWindowStartDictMisses;
      const windowLookups = windowHits + windowMisses;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'load_publication',
        phaseDone,
        batchesCompleted: pubBatchesDone,
        rowsProcessed: pubRowsProcessed,
        recentRowsPerMin: Math.round((windowRows / windowSec) * 60),
        avgRowsPerMin: Math.round((pubRowsProcessed / totalSec) * 60),
        elapsedSec: Number(totalSec.toFixed(1)),
        dictSize: dictIdCache.size,
        dictCacheHitRate:
          totalLookups > 0 ? Number((dictCacheHits / totalLookups).toFixed(4)) : 1,
        recentDictCacheHitRate:
          windowLookups > 0 ? Number((windowHits / windowLookups).toFixed(4)) : 1,
        dictUpsertsSent,
        dictUpsertConflicts,
        dictUpsertConflictRate:
          dictUpsertsSent > 0
            ? Number((dictUpsertConflicts / dictUpsertsSent).toFixed(4))
            : 0,
        pureInsertRows: pubPureInsertRows,
        conflictFallbackRows: pubConflictFallbackRows,
        nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      });
      pubWindowStartMs = now;
      pubWindowStartRows = pubRowsProcessed;
      pubWindowStartDictHits = dictCacheHits;
      pubWindowStartDictMisses = dictCacheMisses;
      pubBatchesSinceLog = 0;
    };

    const flushPublicationBatch = async (): Promise<void> => {
      const batchPubTotal = pendingPubsInsert.length + pendingPubsUpsert.length;
      if (batchPubTotal === 0) return;
      const pubsInsertBatch = pendingPubsInsert;
      const pubsUpsertBatch = pendingPubsUpsert;
      const paInsertBatch = pendingPaInsert;
      const paUpsertBatch = pendingPaUpsert;
      const invInsertBatch = pendingInvInsert;
      const invUpsertBatch = pendingInvUpsert;
      const batchDictIds = new Map(batchResolvedDictIds);
      const strongNpUpgradeIds = [...pendingDictStrongNpUpgradeIds];
      const strongNpUpgradeSet = new Set(strongNpUpgradeIds);
      const nameOnlyNpUpgradeIds = [...pendingDictNameOnlyNpUpgradeIds];
      const commercialFormUpgrades = [...pendingDictCommercialFormUpgradeById.entries()].map(
        ([id, legal_form_code]) => ({
          id,
          legal_form_code,
          can_demote_np:
            opts.clearsUnloggedData &&
            !dictKnownStrongNaturalPersonIds.has(id) &&
            !strongNpUpgradeSet.has(id),
        }),
      );
      const commercialFormUpgradeIdSet = new Set(commercialFormUpgrades.map((item) => item.id));
      const univUpgradeIds = [...pendingDictUniversityUpgradeIds];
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
        natural_person_strong: v.natural_person_strong,
        had_demoted_name_only_np: v.had_demoted_name_only_np,
        is_shell_candidate: v.is_shell_candidate,
        raw_name_variants: [...v.raw_name_variants].slice(0, 16),
      }));
      const dictSpecByKeyInBatch = new Map(dictBatch.map((item) => [item.dictKey, item]));

      pendingPubsInsert = [];
      pendingPubsUpsert = [];
      pendingPaInsert = [];
      pendingPaUpsert = [];
      pendingInvInsert = [];
      pendingInvUpsert = [];
      batchSeenPubs.clear();
      pendingDictSpecByKey.clear();
      pendingDictStrongNpUpgradeIds.clear();
      pendingDictNameOnlyNpUpgradeIds.clear();
      pendingDictCommercialFormUpgradeById.clear();
      pendingDictUniversityUpgradeIds.clear();
      batchResolvedDictIds.clear();

      await runAsPatentImportWriter(db, async (tx) => {
        if (dictBatch.length > 0) {
          dictUpsertsSent += dictBatch.length;
          // 全量清空装载且字典缓存从未淘汰过时，pendingDictSpecByKey 中全部为首次出现的键，走纯 INSERT（零冲突开销）
          if (opts.clearsUnloggedData && dictCacheEvictions === 0) {
            const dictPayload = JSON.stringify(
              dictBatch.map(
                ({
                  dictKey: _dk,
                  natural_person_strong: _strong,
                  had_demoted_name_only_np: _demoted,
                  ...rest
                }) => rest,
              ),
            );
            const insertedDicts = await tx.$queryRaw<
              Array<{
                id: bigint;
                name_norm: string;
                resolved_country: string;
                is_natural_person: boolean;
                entity_kind: PatentEntityKind;
                has_legal_form: boolean;
                legal_form_code: string | null;
              }>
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
              RETURNING id, name_norm, resolved_country, is_natural_person, entity_kind, has_legal_form, legal_form_code
            `);
            for (const row of insertedDicts) {
              const dk = `${row.name_norm}::${row.resolved_country}`;
              const numId = Number(row.id);
              const spec = dictSpecByKeyInBatch.get(dk);
              batchDictIds.set(dk, numId);
              if (row.has_legal_form && isCommercialLegalFormCode(row.legal_form_code)) {
                dictKnownCommercialLegalFormIds.add(numId);
              }
              if (row.is_natural_person) {
                dictKnownNaturalPersonIds.add(numId);
                if (spec?.natural_person_strong) {
                  dictKnownStrongNaturalPersonIds.add(numId);
                }
              } else {
                if (row.entity_kind === 'university_institute') {
                  dictKnownUniversityIds.add(numId);
                }
                if (spec?.had_demoted_name_only_np) {
                  demotedNameOnlyNaturalPersonIds.add(row.id);
                }
              }
              if (setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize)) {
                dictCacheEvictions += 1;
              }
              if (dictIdCache.size > dictCachePeakSize) {
                dictCachePeakSize = dictIdCache.size;
              }
            }
          } else {
            const strongNpDictBatch = dictBatch.filter((d) => d.natural_person_strong);
            const otherDictBatch = dictBatch.filter((d) => !d.natural_person_strong);

            if (strongNpDictBatch.length > 0) {
              const strongPayload = JSON.stringify(
                strongNpDictBatch.map(
                  ({
                    dictKey: _dk,
                    natural_person_strong: _strong,
                    had_demoted_name_only_np: _demoted,
                    ...rest
                  }) => rest,
                ),
              );
              const upsertedStrong = await tx.$queryRaw<
                Array<{
                  id: bigint;
                  name_norm: string;
                  resolved_country: string;
                  is_natural_person: boolean;
                  entity_kind: PatentEntityKind;
                  has_legal_form: boolean;
                  legal_form_code: string | null;
                  was_conflict: boolean;
                }>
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
                FROM jsonb_to_recordset(${strongPayload}::jsonb) AS r(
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
                  has_legal_form = (patent.assignee_dict.has_legal_form OR EXCLUDED.has_legal_form),
                  legal_form_code = CASE
                    WHEN EXCLUDED.legal_form_code = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]) THEN EXCLUDED.legal_form_code
                    ELSE COALESCE(patent.assignee_dict.legal_form_code, EXCLUDED.legal_form_code)
                  END,
                  entity_kind = 'natural_person',
                  is_natural_person = true,
                  is_shell_candidate = false,
                  updated_at = CURRENT_TIMESTAMP
                RETURNING id, name_norm, resolved_country, is_natural_person, entity_kind, has_legal_form, legal_form_code, (xmax <> 0) AS was_conflict
              `);
              for (const row of upsertedStrong) {
                if (row.was_conflict) {
                  dictUpsertConflicts += 1;
                }
                const dk = `${row.name_norm}::${row.resolved_country}`;
                const numId = Number(row.id);
                batchDictIds.set(dk, numId);
                dictKnownNaturalPersonIds.add(numId);
                dictKnownStrongNaturalPersonIds.add(numId);
                demotedNameOnlyNaturalPersonIds.delete(row.id);
                if (row.has_legal_form && isCommercialLegalFormCode(row.legal_form_code)) {
                  dictKnownCommercialLegalFormIds.add(numId);
                }
                if (setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize)) {
                  dictCacheEvictions += 1;
                }
                if (dictIdCache.size > dictCachePeakSize) {
                  dictCachePeakSize = dictIdCache.size;
                }
              }
            }

            if (otherDictBatch.length > 0) {
              const otherPayload = JSON.stringify(
                otherDictBatch.map(
                  ({
                    dictKey: _dk,
                    natural_person_strong: _strong,
                    had_demoted_name_only_np: _demoted,
                    ...rest
                  }) => rest,
                ),
              );
              const upsertedOther = await tx.$queryRaw<
                Array<{
                  id: bigint;
                  name_norm: string;
                  resolved_country: string;
                  is_natural_person: boolean;
                  entity_kind: PatentEntityKind;
                  has_legal_form: boolean;
                  legal_form_code: string | null;
                  was_conflict: boolean;
                }>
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
                FROM jsonb_to_recordset(${otherPayload}::jsonb) AS r(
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
                  has_legal_form = (patent.assignee_dict.has_legal_form OR EXCLUDED.has_legal_form),
                  legal_form_code = CASE
                    WHEN EXCLUDED.legal_form_code = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]) THEN EXCLUDED.legal_form_code
                    ELSE COALESCE(patent.assignee_dict.legal_form_code, EXCLUDED.legal_form_code)
                  END,
                  entity_kind = CASE
                    WHEN patent.assignee_dict.is_natural_person THEN 'natural_person'
                    WHEN (
                      (patent.assignee_dict.has_legal_form AND COALESCE(patent.assignee_dict.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                      OR (EXCLUDED.has_legal_form AND COALESCE(EXCLUDED.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                    ) THEN
                      CASE
                        WHEN patent.assignee_dict.entity_kind = 'university_institute' THEN 'corporate'
                        ELSE patent.assignee_dict.entity_kind
                      END
                    WHEN EXCLUDED.is_natural_person THEN 'natural_person'
                    WHEN patent.assignee_dict.entity_kind = 'university_institute' OR EXCLUDED.entity_kind = 'university_institute' THEN 'university_institute'
                    ELSE patent.assignee_dict.entity_kind
                  END,
                  is_natural_person = CASE
                    WHEN patent.assignee_dict.is_natural_person THEN true
                    WHEN (
                      (patent.assignee_dict.has_legal_form AND COALESCE(patent.assignee_dict.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                      OR (EXCLUDED.has_legal_form AND COALESCE(EXCLUDED.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                    ) THEN false
                    ELSE EXCLUDED.is_natural_person
                  END,
                  is_shell_candidate = CASE
                    WHEN patent.assignee_dict.is_natural_person THEN false
                    WHEN (
                      (patent.assignee_dict.has_legal_form AND COALESCE(patent.assignee_dict.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                      OR (EXCLUDED.has_legal_form AND COALESCE(EXCLUDED.legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
                    ) THEN patent.assignee_dict.is_shell_candidate
                    WHEN EXCLUDED.is_natural_person
                      OR patent.assignee_dict.entity_kind = 'university_institute'
                      OR EXCLUDED.entity_kind = 'university_institute' THEN false
                    ELSE patent.assignee_dict.is_shell_candidate
                  END,
                  updated_at = CURRENT_TIMESTAMP
                RETURNING id, name_norm, resolved_country, is_natural_person, entity_kind, has_legal_form, legal_form_code, (xmax <> 0) AS was_conflict
              `);
              const conflictDemoteIds: bigint[] = [];
              for (const row of upsertedOther) {
                if (row.was_conflict) {
                  dictUpsertConflicts += 1;
                }
                const dk = `${row.name_norm}::${row.resolved_country}`;
                const numId = Number(row.id);
                const spec = dictSpecByKeyInBatch.get(dk);
                const rowHasCommercial =
                  row.has_legal_form && isCommercialLegalFormCode(row.legal_form_code);
                batchDictIds.set(dk, numId);
                if (rowHasCommercial) {
                  dictKnownCommercialLegalFormIds.add(numId);
                }
                if (
                  row.was_conflict &&
                  row.is_natural_person &&
                  rowHasCommercial &&
                  opts.clearsUnloggedData &&
                  !dictKnownStrongNaturalPersonIds.has(numId)
                ) {
                  conflictDemoteIds.push(row.id);
                  dictKnownNaturalPersonIds.delete(numId);
                  demotedNameOnlyNaturalPersonIds.add(row.id);
                } else if (row.is_natural_person) {
                  dictKnownNaturalPersonIds.add(numId);
                } else {
                  if (row.entity_kind === 'university_institute') {
                    dictKnownUniversityIds.add(numId);
                  }
                  if (spec && (spec.is_natural_person || spec.had_demoted_name_only_np)) {
                    demotedNameOnlyNaturalPersonIds.add(row.id);
                  }
                }
                if (setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize)) {
                  dictCacheEvictions += 1;
                }
                if (dictIdCache.size > dictCachePeakSize) {
                  dictCachePeakSize = dictIdCache.size;
                }
              }
              if (conflictDemoteIds.length > 0) {
                await tx.$executeRaw(Prisma.sql`
                  UPDATE patent.assignee_dict
                  SET entity_kind = 'corporate',
                      is_natural_person = false,
                      is_shell_candidate = false,
                      updated_at = CURRENT_TIMESTAMP
                  WHERE id = ANY(${conflictDemoteIds}::bigint[])
                `);
              }
            }
          }
        }

        if (commercialFormUpgrades.length > 0) {
          const commUpgradePayload = JSON.stringify(commercialFormUpgrades);
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict d
            SET has_legal_form = true,
                legal_form_code = q.legal_form_code,
                entity_kind = CASE
                  WHEN d.is_natural_person AND q.can_demote_np THEN 'corporate'
                  WHEN d.entity_kind = 'university_institute' THEN 'corporate'
                  ELSE d.entity_kind
                END,
                is_natural_person = CASE
                  WHEN d.is_natural_person AND q.can_demote_np THEN false
                  ELSE d.is_natural_person
                END,
                is_shell_candidate = CASE
                  WHEN d.is_natural_person AND q.can_demote_np THEN false
                  ELSE d.is_shell_candidate
                END,
                updated_at = CURRENT_TIMESTAMP
            FROM jsonb_to_recordset(${commUpgradePayload}::jsonb) AS q(
              id bigint,
              legal_form_code varchar(32),
              can_demote_np boolean
            )
            WHERE d.id = q.id
          `);
          for (const item of commercialFormUpgrades) {
            dictKnownCommercialLegalFormIds.add(item.id);
            if (item.can_demote_np && dictKnownNaturalPersonIds.has(item.id)) {
              dictKnownNaturalPersonIds.delete(item.id);
              demotedNameOnlyNaturalPersonIds.add(BigInt(item.id));
            }
          }
        }

        if (strongNpUpgradeIds.length > 0) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET entity_kind = 'natural_person',
                is_natural_person = true,
                is_shell_candidate = false,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${strongNpUpgradeIds}::bigint[])
              AND is_natural_person = false
          `);
          for (const id of strongNpUpgradeIds) {
            dictKnownNaturalPersonIds.add(id);
            dictKnownStrongNaturalPersonIds.add(id);
            demotedNameOnlyNaturalPersonIds.delete(BigInt(id));
          }
        }

        const filteredNameOnlyNpUpgradeIds = nameOnlyNpUpgradeIds.filter(
          (id) =>
            !strongNpUpgradeSet.has(id) &&
            !commercialFormUpgradeIdSet.has(id) &&
            !dictKnownCommercialLegalFormIds.has(id),
        );
        if (filteredNameOnlyNpUpgradeIds.length > 0) {
          const upgradedNameOnlyRows = await tx.$queryRaw<Array<{ id: bigint }>>(Prisma.sql`
            UPDATE patent.assignee_dict
            SET entity_kind = 'natural_person',
                is_natural_person = true,
                is_shell_candidate = false,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${filteredNameOnlyNpUpgradeIds}::bigint[])
              AND is_natural_person = false
              AND NOT (has_legal_form = true AND COALESCE(legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
            RETURNING id
          `);
          const upgradedSet = new Set(upgradedNameOnlyRows.map((r) => Number(r.id)));
          for (const id of filteredNameOnlyNpUpgradeIds) {
            if (upgradedSet.has(id)) {
              dictKnownNaturalPersonIds.add(id);
            } else if (!dictKnownNaturalPersonIds.has(id)) {
              dictKnownCommercialLegalFormIds.add(id);
              demotedNameOnlyNaturalPersonIds.add(BigInt(id));
            }
          }
        }

        if (univUpgradeIds.length > 0) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE patent.assignee_dict
            SET entity_kind = 'university_institute',
                is_shell_candidate = false,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ANY(${univUpgradeIds}::bigint[])
              AND is_natural_person = false
              AND NOT (has_legal_form = true AND COALESCE(legal_form_code, '') = ANY(${COMMERCIAL_LEGAL_CODES_LIST}::text[]))
              AND entity_kind <> 'university_institute'
          `);
          for (const id of univUpgradeIds) {
            dictKnownUniversityIds.add(id);
          }
        }

        if (!opts.clearsUnloggedData && pubsUpsertBatch.length > 0) {
          const pubNumbersInBatch = pubsUpsertBatch.map((p) => String(p.publication_number));
          await tx.$executeRaw(Prisma.sql`
            DELETE FROM patent.publication_assignee
            WHERE publication_number = ANY(${pubNumbersInBatch}::text[])
          `);
          await tx.$executeRaw(Prisma.sql`
            DELETE FROM patent.publication_inventor
            WHERE publication_number = ANY(${pubNumbersInBatch}::text[])
          `);
        }

        if (pubsInsertBatch.length > 0) {
          const pubsPayload = JSON.stringify(pubsInsertBatch);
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
          `);
          publicationsLoaded += Number(pubsAffected);
          pubPureInsertRows += pubsInsertBatch.length;
        }

        if (pubsUpsertBatch.length > 0) {
          const pubsPayload = JSON.stringify(pubsUpsertBatch);
          const pubsUpsertRes = await tx.$queryRaw<Array<{ was_conflict: boolean }>>(Prisma.sql`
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
            RETURNING (xmax <> 0) AS was_conflict
          `);
          publicationsLoaded += pubsUpsertRes.length;
          pubConflictFallbackRows += pubsUpsertBatch.length;
          for (const ur of pubsUpsertRes) {
            if (ur.was_conflict) pubActualConflicts += 1;
          }
        }

        if (paInsertBatch.length > 0 || paUpsertBatch.length > 0) {
          const missingPairs = new Map<string, { name_norm: string; resolved_country: string }>();
          for (const pa of paInsertBatch) {
            if (!batchDictIds.has(pa.dictKey) && !missingPairs.has(pa.dictKey)) {
              const sep = pa.dictKey.lastIndexOf('::');
              missingPairs.set(pa.dictKey, {
                name_norm: pa.dictKey.slice(0, sep),
                resolved_country: pa.dictKey.slice(sep + 2),
              });
            }
          }
          for (const pa of paUpsertBatch) {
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
              Array<{
                id: bigint;
                name_norm: string;
                resolved_country: string;
                is_natural_person: boolean;
                entity_kind: PatentEntityKind;
                has_legal_form: boolean;
                legal_form_code: string | null;
              }>
            >(Prisma.sql`
              SELECT d.id, d.name_norm, d.resolved_country, d.is_natural_person, d.entity_kind, d.has_legal_form, d.legal_form_code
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
              if (row.has_legal_form && isCommercialLegalFormCode(row.legal_form_code)) {
                dictKnownCommercialLegalFormIds.add(numId);
              }
              if (row.is_natural_person) {
                dictKnownNaturalPersonIds.add(numId);
              } else if (row.entity_kind === 'university_institute') {
                dictKnownUniversityIds.add(numId);
              }
              if (setBoundedCache(dictIdCache, dk, numId, maxDictCacheSize)) {
                dictCacheEvictions += 1;
              }
              if (dictIdCache.size > dictCachePeakSize) {
                dictCachePeakSize = dictIdCache.size;
              }
            }
          }

          if (paInsertBatch.length > 0) {
            publicationAssigneesLoaded += await insertPublicationAssigneeRows(
              tx,
              paInsertBatch,
              batchDictIds,
              true,
            );
          }
          if (paUpsertBatch.length > 0) {
            publicationAssigneesLoaded += await insertPublicationAssigneeRows(
              tx,
              paUpsertBatch,
              batchDictIds,
              false,
            );
          }
        }

        if (invInsertBatch.length > 0) {
          publicationInventorsLoaded += await insertPublicationInventorRows(
            tx,
            invInsertBatch,
            true,
          );
        }
        if (invUpsertBatch.length > 0) {
          publicationInventorsLoaded += await insertPublicationInventorRows(
            tx,
            invUpsertBatch,
            false,
          );
        }

        await maybeTouchHeartbeatInTx(tx);
      });

      pubBatchesDone += 1;
      pubBatchesSinceLog += 1;
      pubRowsProcessed += batchPubTotal;
      if (
        pubBatchesSinceLog >= progressEveryBatches ||
        Date.now() - pubWindowStartMs >= PROGRESS_LOG_MIN_INTERVAL_MS
      ) {
        emitPubProgress(false);
      }
    };

    async function* streamPubChunks(): AsyncGenerator<ParquetRow[], void, void> {
      if (presortTempDir) {
        yield* iteratePresortedParquetChunks({
          files: pubFiles,
          schema: PUBLICATION_PARQUET_SCHEMA,
          tempRootDir: presortTempDir,
          runPrefix: 'pub',
          runMaxRows: presortPubRunRows,
          runRowGroupSize: 1_000,
          yieldChunkSize: batchSize,
          syncRunId: activeSyncId,
          stepName: 'presort_publication',
          extractKeys: (r) => [String(r.publication_number ?? '').trim(), ''],
          onHeartbeat: async () => {
            const now = Date.now();
            if (now - lastHeartbeatMs >= HEARTBEAT_MIN_INTERVAL_MS) {
              await refreshSyncRunHeartbeat(db, activeSyncId);
              lastHeartbeatMs = now;
            }
          },
          onMetrics: (m) => {
            stepDurationsMs.presort_publication = m.sortPhaseMs;
            presortPeakDiskBytes = Math.max(presortPeakDiskBytes, m.peakDiskBytes);
            pubWindowStartMs = Date.now();
          },
        });
      } else {
        for (const pubFile of pubFiles) {
          for (const rg of readParquetRowGroups(pubFile)) {
            yield rg;
          }
        }
      }
    }

    for await (const rg of streamPubChunks()) {
      for (const row of rg) {
          const pubNumber = String(row.publication_number ?? '').trim();
          const pubCountry = String(row.pub_country ?? '').trim().toUpperCase();
          if (!pubNumber || !pubCountry || pubCountry === 'CN') continue;

          // 若同一批内再次遇到相同 publication_number，先落盘本批避免同语句主键重复或 ON CONFLICT 21000 报错
          if (batchSeenPubs.has(pubNumber)) {
            await flushPublicationBatch();
          }
          batchSeenPubs.add(pubNumber);
          const usePureInsert = Boolean(
            opts.clearsUnloggedData && pubBloom && !pubBloom.testAndAdd(pubNumber),
          );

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
          const seenInvOrdinals = new Set<number>();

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

            const ordinal =
              typeof inv.inventor_ordinal === 'number' && inv.inventor_ordinal >= 0
                ? Math.trunc(inv.inventor_ordinal)
                : idx;
            if (seenInvOrdinals.has(ordinal)) continue;
            seenInvOrdinals.add(ordinal);

            const targetInvArr = usePureInsert ? pendingInvInsert : pendingInvUpsert;
            targetInvArr.push({
              publication_number: pubNumber,
              inventor_ordinal: ordinal,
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
          } else if (assigneesRaw.length > 0) {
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

            // 装载期绝不依据单篇文献设定壳标记（避免受缓存淘汰与文件顺序影响）：
            // 所有非自然人、非高校主体在装载期统一以 corporate + is_shell_candidate=false 入库，
            // 最终壳标记（is_shell_candidate / ip_holding_shell）及穿透结论完全由 Step 8d 基于全表分布确定性重算（可升可降）。
            const norm = normalizePatentAssignee(entry.rawName, {
              countryCode: entry.country,
              isSelfAssigned,
              matchesPublicationInventor: matchesInventorExact,
              inventorNames: pubInventorNameList,
            });
            const isStrongNaturalPerson =
              norm.isNaturalPerson &&
              (norm.naturalPersonSource === 'inventor_match' ||
                norm.naturalPersonSource === 'self_assigned');
            const hasIncomingCommercialForm =
              norm.hasLegalForm && isCommercialLegalFormCode(norm.legalFormCode);
            const loadEntityKind: PatentEntityKind = norm.isNaturalPerson
              ? 'natural_person'
              : norm.entityKind === 'university_institute'
                ? 'university_institute'
                : 'corporate';
            let effectiveIsNaturalPerson = norm.isNaturalPerson;

            const dictKey = `${norm.nameNorm}::${norm.resolvedCountry}`;
            if (seenSeqKeys.has(dictKey)) continue;
            seenSeqKeys.add(dictKey);

            // 若已在缓存中，立即将 ID 钉入本批本地映射，避免反复回库 upsert；
            // B1 优先级：强证据 natural_person（发明人匹配/自报）> 商业法定形式（corporate）> name_only natural_person / university_institute > 普通 corporate。
            const cachedDictId = dictIdCache.get(dictKey);
            if (cachedDictId !== undefined && cachedDictId > 0) {
              dictCacheHits += 1;
              touchBoundedCacheIfFull(dictIdCache, dictKey, cachedDictId, maxDictCacheSize);
              batchResolvedDictIds.set(dictKey, cachedDictId);
              if (isStrongNaturalPerson) {
                dictKnownStrongNaturalPersonIds.add(cachedDictId);
                demotedNameOnlyNaturalPersonIds.delete(BigInt(cachedDictId));
                if (!dictKnownNaturalPersonIds.has(cachedDictId)) {
                  pendingDictStrongNpUpgradeIds.add(cachedDictId);
                }
              } else if (hasIncomingCommercialForm && norm.legalFormCode) {
                if (
                  !dictKnownCommercialLegalFormIds.has(cachedDictId) ||
                  (dictKnownNaturalPersonIds.has(cachedDictId) &&
                    !dictKnownStrongNaturalPersonIds.has(cachedDictId))
                ) {
                  pendingDictCommercialFormUpgradeById.set(cachedDictId, norm.legalFormCode);
                }
                if (
                  dictKnownNaturalPersonIds.has(cachedDictId) &&
                  !dictKnownStrongNaturalPersonIds.has(cachedDictId)
                ) {
                  demotedNameOnlyNaturalPersonIds.add(BigInt(cachedDictId));
                }
              } else if (norm.isNaturalPerson) {
                const alreadyCommercial =
                  (dictKnownCommercialLegalFormIds.has(cachedDictId) ||
                    pendingDictCommercialFormUpgradeById.has(cachedDictId)) &&
                  !dictKnownStrongNaturalPersonIds.has(cachedDictId);
                if (alreadyCommercial) {
                  effectiveIsNaturalPerson = false;
                } else if (!dictKnownNaturalPersonIds.has(cachedDictId)) {
                  pendingDictNameOnlyNpUpgradeIds.add(cachedDictId);
                }
              } else if (
                loadEntityKind === 'university_institute' &&
                !dictKnownNaturalPersonIds.has(cachedDictId) &&
                !dictKnownUniversityIds.has(cachedDictId) &&
                !dictKnownCommercialLegalFormIds.has(cachedDictId) &&
                !pendingDictCommercialFormUpgradeById.has(cachedDictId)
              ) {
                pendingDictUniversityUpgradeIds.add(cachedDictId);
              }
            } else {
              const existingPending = pendingDictSpecByKey.get(dictKey);
              if (existingPending) {
                dictCacheHits += 1;
                if (existingPending.raw_name_variants.size < 16) {
                  existingPending.raw_name_variants.add(entry.rawName);
                }
                if (norm.hasLegalForm) {
                  existingPending.has_legal_form = true;
                  if (
                    norm.legalFormCode &&
                    (!existingPending.legal_form_code ||
                      isCommercialLegalFormCode(norm.legalFormCode))
                  ) {
                    existingPending.legal_form_code = norm.legalFormCode;
                  }
                }
                const existingHasCommercial =
                  existingPending.has_legal_form &&
                  isCommercialLegalFormCode(existingPending.legal_form_code);
                if (isStrongNaturalPerson) {
                  existingPending.natural_person_strong = true;
                  existingPending.is_natural_person = true;
                  existingPending.entity_kind = 'natural_person';
                  existingPending.is_shell_candidate = false;
                  existingPending.had_demoted_name_only_np = false;
                } else if (existingPending.natural_person_strong) {
                  // 强证据自然人不受后续商业后缀或普通变体降级
                } else if (existingHasCommercial) {
                  if (existingPending.is_natural_person) {
                    existingPending.is_natural_person = false;
                    existingPending.entity_kind = 'corporate';
                    existingPending.is_shell_candidate = false;
                    existingPending.had_demoted_name_only_np = true;
                  } else if (existingPending.entity_kind === 'university_institute') {
                    existingPending.entity_kind = 'corporate';
                  }
                  if (norm.isNaturalPerson) {
                    effectiveIsNaturalPerson = false;
                  }
                } else if (norm.isNaturalPerson) {
                  existingPending.is_natural_person = true;
                  existingPending.entity_kind = 'natural_person';
                  existingPending.is_shell_candidate = false;
                } else if (
                  !existingPending.is_natural_person &&
                  loadEntityKind === 'university_institute'
                ) {
                  existingPending.entity_kind = 'university_institute';
                  existingPending.is_shell_candidate = false;
                }
              } else {
                dictCacheMisses += 1;
                pendingDictSpecByKey.set(dictKey, {
                  name_norm: norm.nameNorm,
                  name_norm_ascii_fold: norm.nameNormAsciiFold,
                  resolved_country: norm.resolvedCountry,
                  blocking_key: norm.blockingKey,
                  group_brand_stem: norm.groupBrandStem,
                  legal_form_code: norm.legalFormCode,
                  has_legal_form: norm.hasLegalForm,
                  entity_kind: loadEntityKind,
                  is_natural_person: norm.isNaturalPerson,
                  natural_person_strong: isStrongNaturalPerson,
                  had_demoted_name_only_np: false,
                  is_shell_candidate: false,
                  raw_name_variants: new Set([entry.rawName]),
                });
              }
            }

            if (effectiveIsNaturalPerson) {
              hasNaturalPersonAssignee = true;
            }

            const targetPaArr = usePureInsert ? pendingPaInsert : pendingPaUpsert;
            targetPaArr.push({
              publication_number: pubNumber,
              assignee_seq: seq++,
              dictKey,
              assignee_source: entry.source,
              assignee_name_raw: entry.rawName,
              assignee_country_raw: norm.resolvedCountry,
              is_natural_person: effectiveIsNaturalPerson,
              publication_date: pubDate,
              filing_date: filingDate,
            });
          }

          const snippetRaw =
            typeof row.abstract_snippet === 'string' && row.abstract_snippet.trim()
              ? row.abstract_snippet.trim().slice(0, 500)
              : null;

          const targetPubArr = usePureInsert ? pendingPubsInsert : pendingPubsUpsert;
          targetPubArr.push({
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

          if (pendingPubsInsert.length + pendingPubsUpsert.length >= batchSize) {
            await flushPublicationBatch();
          }
      }
    }
    await flushPublicationBatch();
    pubBloom = null;
    stepDurationsMs.load_publication =
      Date.now() - step4StartMs - (stepDurationsMs.presort_publication ?? 0);
    await refreshSyncRunHeartbeat(db, activeSyncId);
    lastHeartbeatMs = Date.now();
    emitPubProgress(true);

    // 5. 流式装载 benchmark_anchor（按批向数据库解析字典 ID，复用大字典缓存）
    const step5StartMs = Date.now();
    let benchWindowStartMs = step5StartMs;
    let benchWindowStartRows = 0;
    let benchBatchesDone = 0;
    let benchBatchesSinceLog = 0;
    let benchRowsProcessed = 0;
    let benchCacheHits = 0;
    let benchCacheMisses = 0;

    let benchBloom: FastBitBloomFilter | null = opts.clearsUnloggedData
      ? new FastBitBloomFilter(
          sumFilesSizeBytes(benchFiles) < 2_000_000 ? 1 << 21 : 1 << 23,
          4,
        )
      : null;

    type PendingBenchRow = {
      publication_number: string;
      family_id: string | null;
      publication_date: number | null;
      primary_cpc: string | null;
      cpc_prefixes: string[];
      assignee_norms: string[];
      dictKeys: string[];
      assignees_harmonized: Array<{ name: string; country_code: string }>;
      has_natural_person_assignee: boolean;
    };
    let pendingBenchInsert: PendingBenchRow[] = [];
    let pendingBenchUpsert: PendingBenchRow[] = [];
    const batchSeenBenchPubs = new Set<string>();

    const emitBenchProgress = (phaseDone: boolean): void => {
      const now = Date.now();
      const windowSec = Math.max((now - benchWindowStartMs) / 1000, 0.001);
      const totalSec = Math.max((now - step5StartMs) / 1000, 0.001);
      const windowRows = benchRowsProcessed - benchWindowStartRows;
      const totalBenchLookups = benchCacheHits + benchCacheMisses;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'load_benchmark_anchor',
        phaseDone,
        batchesCompleted: benchBatchesDone,
        rowsProcessed: benchRowsProcessed,
        recentRowsPerMin: Math.round((windowRows / windowSec) * 60),
        avgRowsPerMin: Math.round((benchRowsProcessed / totalSec) * 60),
        elapsedSec: Number(totalSec.toFixed(1)),
        dictSize: dictIdCache.size,
        dictCacheHitRate:
          totalBenchLookups > 0 ? Number((benchCacheHits / totalBenchLookups).toFixed(4)) : 1,
        pureInsertRows: benchPureInsertRows,
        conflictFallbackRows: benchConflictFallbackRows,
        nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      });
      benchWindowStartMs = now;
      benchWindowStartRows = benchRowsProcessed;
      benchBatchesSinceLog = 0;
    };

    const flushBenchBatch = async (): Promise<void> => {
      const batchLen = pendingBenchInsert.length + pendingBenchUpsert.length;
      if (batchLen === 0) return;
      const insertBatch = pendingBenchInsert;
      const upsertBatch = pendingBenchUpsert;
      pendingBenchInsert = [];
      pendingBenchUpsert = [];
      batchSeenBenchPubs.clear();

      const batchBenchDictIds = new Map<string, number>();
      const uncachedPairs = new Map<string, { name_norm: string; resolved_country: string }>();
      const resolveDictKeys = (rows: ReadonlyArray<PendingBenchRow>): void => {
        for (const b of rows) {
          for (const dk of b.dictKeys) {
            if (batchBenchDictIds.has(dk) || uncachedPairs.has(dk)) continue;
            const cachedId = dictIdCache.get(dk);
            if (cachedId !== undefined) {
              benchCacheHits += 1;
              touchBoundedCacheIfFull(dictIdCache, dk, cachedId, maxDictCacheSize);
              batchBenchDictIds.set(dk, cachedId);
            } else {
              benchCacheMisses += 1;
              const sep = dk.lastIndexOf('::');
              uncachedPairs.set(dk, {
                name_norm: dk.slice(0, sep),
                resolved_country: dk.slice(sep + 2),
              });
            }
          }
        }
      };
      resolveDictKeys(insertBatch);
      resolveDictKeys(upsertBatch);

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

      const mapBenchPayload = (rows: ReadonlyArray<PendingBenchRow>): string =>
        JSON.stringify(
          rows.map((b) => ({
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
        if (insertBatch.length > 0) {
          const payload = mapBenchPayload(insertBatch);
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
          `);
          benchAffectedCount += Number(affected);
          benchPureInsertRows += insertBatch.length;
        }
        if (upsertBatch.length > 0) {
          const payload = mapBenchPayload(upsertBatch);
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
          benchAffectedCount += Number(affected);
          benchConflictFallbackRows += upsertBatch.length;
        }
        await maybeTouchHeartbeatInTx(tx);
      });
      benchmarkAnchorsLoaded += benchAffectedCount;
      benchBatchesDone += 1;
      benchBatchesSinceLog += 1;
      benchRowsProcessed += batchLen;
      if (
        benchBatchesSinceLog >= progressEveryBatches ||
        Date.now() - benchWindowStartMs >= PROGRESS_LOG_MIN_INTERVAL_MS
      ) {
        emitBenchProgress(false);
      }
    };

    for (const benchFile of benchFiles) {
      for (const rg of readParquetRowGroups(benchFile)) {
        for (const row of rg) {
          const pubNo = String(row.publication_number ?? '').trim();
          if (!pubNo) continue;
          if (batchSeenBenchPubs.has(pubNo)) {
            await flushBenchBatch();
          }
          batchSeenBenchPubs.add(pubNo);
          const usePureInsert = Boolean(
            opts.clearsUnloggedData && benchBloom && !benchBloom.testAndAdd(pubNo),
          );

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
            const dk = `${norm.nameNorm}::${norm.resolvedCountry}`;
            dictKeysSet.add(dk);
            const cachedBenchDictId = dictIdCache.get(dk);
            const suppressedByCommercial =
              cachedBenchDictId !== undefined &&
              cachedBenchDictId > 0 &&
              norm.naturalPersonSource === 'name_only' &&
              dictKnownCommercialLegalFormIds.has(cachedBenchDictId) &&
              !dictKnownStrongNaturalPersonIds.has(cachedBenchDictId);
            if (norm.isNaturalPerson && !suppressedByCommercial) hasNaturalPerson = true;
          }

          const primaryCpc =
            typeof row.primary_cpc === 'string' && row.primary_cpc.trim()
              ? normalizeClassificationCode(row.primary_cpc)
              : null;

          const targetBenchArr = usePureInsert ? pendingBenchInsert : pendingBenchUpsert;
          targetBenchArr.push({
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
          if (pendingBenchInsert.length + pendingBenchUpsert.length >= batchSize * 2) {
            await flushBenchBatch();
          }
        }
      }
    }
    await flushBenchBatch();
    benchBloom = null;
    const dictFinalCacheSizeBeforeClear = dictIdCache.size;
    stepDurationsMs.load_benchmark_anchor = Date.now() - step5StartMs;
    await refreshSyncRunHeartbeat(db, activeSyncId);
    lastHeartbeatMs = Date.now();
    if (benchFiles.length > 0) {
      emitBenchProgress(true);
    }
    dictIdCache.clear();
    dictKnownNaturalPersonIds.clear();
    dictKnownCommercialLegalFormIds.clear();
    dictKnownUniversityIds.clear();

    // 6. 流式装载 citation_edge（列式 UNNEST + 全量 Bloom Filter 纯 INSERT 路径 + 极少数重复边 ON CONFLICT DO NOTHING 兜底）
    const step6StartMs = Date.now();
    let edgeWindowStartMs = step6StartMs;
    let edgeWindowStartRows = 0;
    let edgeBatchesDone = 0;
    let edgeBatchesSinceLog = 0;
    let edgeRowsRead = 0;

    const citTotalBytes = sumFilesSizeBytes(citFiles);
    let edgeBloom: FastBitBloomFilter | null = opts.clearsUnloggedData
      ? new FastBitBloomFilter(
          citTotalBytes < 2_000_000
            ? 1 << 21
            : citTotalBytes < 20_000_000
              ? 1 << 24
              : 1 << 27,
          4,
        )
      : null;

    let edgePureCitingPubs: string[] = [];
    let edgePureCitedPubs: string[] = [];
    let edgePureCitingPubDates: number[] = [];
    let edgePureCitingFilingDates: number[] = [];
    let edgePureCitedFilingDates: number[] = [];
    let edgePureOrigins: string[] = [];
    let edgePureRawCategories: string[] = [];
    let edgePureRawTypes: string[] = [];

    let edgeConfCitingPubs: string[] = [];
    let edgeConfCitedPubs: string[] = [];
    let edgeConfCitingPubDates: number[] = [];
    let edgeConfCitingFilingDates: number[] = [];
    let edgeConfCitedFilingDates: number[] = [];
    let edgeConfOrigins: string[] = [];
    let edgeConfRawCategories: string[] = [];
    let edgeConfRawTypes: string[] = [];
    const seenConflictEdgePairs = new Set<string>();

    const emitEdgeProgress = (phaseDone: boolean): void => {
      const now = Date.now();
      const windowSec = Math.max((now - edgeWindowStartMs) / 1000, 0.001);
      const totalSec = Math.max((now - step6StartMs) / 1000, 0.001);
      const windowRows = edgeRowsRead - edgeWindowStartRows;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'load_citation_edge',
        phaseDone,
        batchesCompleted: edgeBatchesDone,
        rowsProcessed: edgeRowsRead,
        rowsInserted: citationEdgesLoaded,
        recentRowsPerMin: Math.round((windowRows / windowSec) * 60),
        avgRowsPerMin: Math.round((edgeRowsRead / totalSec) * 60),
        elapsedSec: Number(totalSec.toFixed(1)),
        dictSize: dictFinalCacheSizeBeforeClear,
        dictCacheHitRate:
          dictCacheHits + dictCacheMisses > 0
            ? Number((dictCacheHits / (dictCacheHits + dictCacheMisses)).toFixed(4))
            : 1,
        pureInsertRows: edgePureInsertRows,
        conflictFallbackRows: edgeConflictFallbackRows,
        nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      });
      edgeWindowStartMs = now;
      edgeWindowStartRows = edgeRowsRead;
      edgeBatchesSinceLog = 0;
    };

    const flushEdgeBatch = async (): Promise<void> => {
      const pureLen = edgePureCitingPubs.length;
      const confLen = edgeConfCitingPubs.length;
      if (pureLen === 0 && confLen === 0) return;

      const pCiting = edgePureCitingPubs;
      const pCited = edgePureCitedPubs;
      const pCitingPubDates = edgePureCitingPubDates;
      const pCitingFilingDates = edgePureCitingFilingDates;
      const pCitedFilingDates = edgePureCitedFilingDates;
      const pOrigins = edgePureOrigins;
      const pRawCats = edgePureRawCategories;
      const pRawTypes = edgePureRawTypes;

      const cCiting = edgeConfCitingPubs;
      const cCited = edgeConfCitedPubs;
      const cCitingPubDates = edgeConfCitingPubDates;
      const cCitingFilingDates = edgeConfCitingFilingDates;
      const cCitedFilingDates = edgeConfCitedFilingDates;
      const cOrigins = edgeConfOrigins;
      const cRawCats = edgeConfRawCategories;
      const cRawTypes = edgeConfRawTypes;

      edgePureCitingPubs = [];
      edgePureCitedPubs = [];
      edgePureCitingPubDates = [];
      edgePureCitingFilingDates = [];
      edgePureCitedFilingDates = [];
      edgePureOrigins = [];
      edgePureRawCategories = [];
      edgePureRawTypes = [];

      edgeConfCitingPubs = [];
      edgeConfCitedPubs = [];
      edgeConfCitingPubDates = [];
      edgeConfCitingFilingDates = [];
      edgeConfCitedFilingDates = [];
      edgeConfOrigins = [];
      edgeConfRawCategories = [];
      edgeConfRawTypes = [];
      seenConflictEdgePairs.clear();

      let edgeInsertedCount = 0;
      await runAsPatentImportWriter(db, async (tx) => {
        if (pureLen > 0) {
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
              ${pCiting}::text[],
              ${pCited}::text[],
              ${pCitingPubDates}::int4[],
              ${pCitingFilingDates}::int4[],
              ${pCitedFilingDates}::int4[],
              ${pOrigins}::text[],
              ${pRawCats}::varchar(32)[],
              ${pRawTypes}::varchar(8)[]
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
          `);
          edgeInsertedCount += Number(affected);
          edgePureInsertRows += pureLen;
        }
        if (confLen > 0) {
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
              ${cCiting}::text[],
              ${cCited}::text[],
              ${cCitingPubDates}::int4[],
              ${cCitingFilingDates}::int4[],
              ${cCitedFilingDates}::int4[],
              ${cOrigins}::text[],
              ${cRawCats}::varchar(32)[],
              ${cRawTypes}::varchar(8)[]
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
          edgeInsertedCount += Number(affected);
          edgeConflictFallbackRows += confLen;
        }
        await maybeTouchHeartbeatInTx(tx);
      });
      citationEdgesLoaded += edgeInsertedCount;
      edgeBatchesDone += 1;
      edgeBatchesSinceLog += 1;
      if (
        edgeBatchesSinceLog >= progressEveryBatches ||
        Date.now() - edgeWindowStartMs >= PROGRESS_LOG_MIN_INTERVAL_MS
      ) {
        emitEdgeProgress(false);
      }
    };

    async function* streamCitChunks(): AsyncGenerator<ParquetRow[], void, void> {
      if (presortTempDir) {
        yield* iteratePresortedParquetChunks({
          files: citFiles,
          schema: CITATION_EDGE_PARQUET_SCHEMA,
          tempRootDir: presortTempDir,
          runPrefix: 'edge',
          runMaxRows: presortEdgeRunRows,
          runRowGroupSize: 4_000,
          yieldChunkSize: 5_000,
          syncRunId: activeSyncId,
          stepName: 'presort_citation_edge',
          extractKeys: (r) => [
            String(r.citing_publication_number ?? '').trim(),
            String(r.cited_publication_number ?? '').trim(),
          ],
          onHeartbeat: async () => {
            const now = Date.now();
            if (now - lastHeartbeatMs >= HEARTBEAT_MIN_INTERVAL_MS) {
              await refreshSyncRunHeartbeat(db, activeSyncId);
              lastHeartbeatMs = now;
            }
          },
          onMetrics: (m) => {
            stepDurationsMs.presort_citation_edge = m.sortPhaseMs;
            presortPeakDiskBytes = Math.max(presortPeakDiskBytes, m.peakDiskBytes);
            edgeWindowStartMs = Date.now();
          },
        });
      } else {
        for (const citFile of citFiles) {
          for (const rg of readParquetRowGroups(citFile)) {
            yield rg;
          }
        }
      }
    }

    for await (const rg of streamCitChunks()) {
      for (const row of rg) {
          const citing = String(row.citing_publication_number ?? '').trim();
          const cited = String(row.cited_publication_number ?? '').trim();
          if (!citing || !cited) continue;
          edgeRowsRead += 1;

          const originRaw = String(row.citation_origin ?? 'unknown').trim();
          const origin =
            originRaw === 'applicant' || originRaw === 'examiner'
              ? originRaw
              : 'unknown';
          const citingPubDate =
            typeof row.citing_publication_date === 'number' && row.citing_publication_date > 0
              ? Math.trunc(row.citing_publication_date)
              : 0;
          const citingFilingDate =
            typeof row.citing_filing_date === 'number' && row.citing_filing_date > 0
              ? Math.trunc(row.citing_filing_date)
              : 0;
          const citedFilingDate =
            typeof row.cited_filing_date === 'number' && row.cited_filing_date > 0
              ? Math.trunc(row.cited_filing_date)
              : 0;
          const rawCat = String(row.raw_category ?? '').slice(0, 32);
          const rawTyp = String(row.raw_type ?? '').slice(0, 8);

          if (opts.clearsUnloggedData && edgeBloom && !edgeBloom.testAndAdd(citing, cited)) {
            edgePureCitingPubs.push(citing);
            edgePureCitedPubs.push(cited);
            edgePureCitingPubDates.push(citingPubDate);
            edgePureCitingFilingDates.push(citingFilingDate);
            edgePureCitedFilingDates.push(citedFilingDate);
            edgePureOrigins.push(origin);
            edgePureRawCategories.push(rawCat);
            edgePureRawTypes.push(rawTyp);
          } else {
            const pairKey = `${citing}\0${cited}`;
            if (seenConflictEdgePairs.has(pairKey)) continue;
            seenConflictEdgePairs.add(pairKey);
            edgeConfCitingPubs.push(citing);
            edgeConfCitedPubs.push(cited);
            edgeConfCitingPubDates.push(citingPubDate);
            edgeConfCitingFilingDates.push(citingFilingDate);
            edgeConfCitedFilingDates.push(citedFilingDate);
            edgeConfOrigins.push(origin);
            edgeConfRawCategories.push(rawCat);
            edgeConfRawTypes.push(rawTyp);
          }

          if (edgePureCitingPubs.length + edgeConfCitingPubs.length >= edgeBatchSize) {
            await flushEdgeBatch();
          }
      }
    }
    await flushEdgeBatch();
    edgeBloom = null;
    stepDurationsMs.load_citation_edge =
      Date.now() - step6StartMs - (stepDurationsMs.presort_citation_edge ?? 0);
    await refreshSyncRunHeartbeat(db, activeSyncId);
    lastHeartbeatMs = Date.now();
    emitEdgeProgress(true);

    if (opts.clearsUnloggedData && stageAIndexes.length > 0) {
      const stageAStartMs = Date.now();
      await buildCapturedBulkIndexesStrict(db, stageAIndexes, activeSyncId, 'build_stage_a_indexes');
      stepDurationsMs.build_stage_a_indexes = Date.now() - stageAStartMs;
      lastHeartbeatMs = Date.now();
    }

    // 暂停 autovacuum 会同时抑制 autoanalyze 与 Visibility Map / Hint Bits 建立；
    // Stage A 索引完成后、Step 7/8/Stage B 开始前，先对 6 张刚灌完的业务表做一次单线程 VACUUM (FREEZE, ANALYZE)：
    //  1) 一遍顺序扫描刷齐所有堆页 Hint Bits、冻结事务号并建立 100% ALL-VISIBLE Visibility Map，
    //     避免 Step 7 覆盖索引退化为机械盘随机回表，并消除 Step 8 / Stage B 扫描时把 1GB+ 堆页标脏回写磁盘；
    //  2) 生成 pg_statistic 供 Step 7 / Step 8 优化器选出正确计划；
    //  3) 此时 Stage B 二级索引尚未建立，VACUUM 无需扫描大索引，且结尾 Step 9 VACUUM 可直接经 VM 跳过未改页。
    if (opts.clearsUnloggedData) {
      const preAggVacStartMs = Date.now();
      const preAggTables: ReadonlyArray<{ name: ManagedPatentDataTable; sql: Prisma.Sql }> = [
        {
          name: 'assignee_dict',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.assignee_dict`,
        },
        {
          name: 'publication',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.publication`,
        },
        {
          name: 'publication_assignee',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.publication_assignee`,
        },
        {
          name: 'publication_inventor',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.publication_inventor`,
        },
        {
          name: 'benchmark_anchor',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.benchmark_anchor`,
        },
        {
          name: 'citation_edge',
          sql: Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0, ANALYZE) patent.citation_edge`,
        },
      ];
      for (let i = 0; i < preAggTables.length; i += 1) {
        const item = preAggTables[i]!;
        const t0 = Date.now();
        await advisoryLock.vacuum(item.sql);
        await refreshSyncRunHeartbeat(db, activeSyncId);
        lastHeartbeatMs = Date.now();
        emitLoadProgress({
          syncRunId: activeSyncId,
          step: 'pre_agg_vacuum_analyze',
          tableName: item.name,
          completed: i + 1,
          total: preAggTables.length,
          durationSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
        });
      }
      stepDurationsMs.pre_agg_vacuum_analyze = Date.now() - preAggVacStartMs;
    }

    // 7. 必修 4 第 5 点 + M4 修复（跨同族/跨文献自然人无序词集合补标）：
    //    集合式单遍扫描全部 2～8 词（实词 2～6 词）及 2～5 字非 ASCII、无法定后缀的疑似个人主体（彻底消除逐页循环全表扫描），
    //    核对其与本件或同族任一发明人词集合是否相同（忽略顺序，含 Unihan 跨文字拼音/假名比对），命中则统一升级为 natural_person。
    //    S1：在 Step 7 事务运行期间通过独立短连接逐阶段刷新 heartbeat_at 并输出进度日志（不动咨询锁连接，单连接池亦不死锁）。
    const step7StartMs = Date.now();
    const bulkAggTxOpts: WriterTransactionOptions = {
      timeoutMs: 2_400_000,
      singleWorker: true,
    };

    const step7HbBaseUrl = extractDatasourceUrlFromPrisma(db, opts.lockDatabaseUrl);
    let step7HbClient: PrismaClient | null = null;
    const ensureStep7HbClient = async (): Promise<PrismaClient | null> => {
      if (step7HbClient) return step7HbClient;
      if (!step7HbBaseUrl) return null;
      const ClientCtor = db.constructor as new (args: { datasourceUrl: string }) => PrismaClient;
      const client = new ClientCtor({
        datasourceUrl: buildSingleConnectionLockUrl(step7HbBaseUrl),
      });
      await client.$connect();
      step7HbClient = client;
      return client;
    };

    let step7Scan: NaturalPersonPromotionScanStats;
    try {
      step7Scan = await findNaturalPersonCandidatesToPromote(db, bulkAggTxOpts, {
        onStageProgress: async (progress) => {
          emitLoadProgress({
            syncRunId: activeSyncId,
            step: 'promote_natural_persons',
            phaseDone: false,
            substep: progress.substep,
            candidatesScanned: progress.candidatesScanned,
            eligibleCandidates: progress.eligibleCandidates,
            directPubsCount: progress.directPubsCount,
            targetFamiliesCount: progress.targetFamiliesCount,
            neededPubsCount: progress.neededPubsCount,
            inventorPairsScanned: progress.inventorPairsScanned,
            promotedCount: progress.promotedCount,
            elapsedSec: progress.elapsedSec,
            nodeRssMb: Math.round(process.memoryUsage().rss / 1_048_576),
          });
          const isMajorStage =
            progress.substep !== 'candidates_loaded' &&
            progress.substep !== 'cursor_direct_scan' &&
            progress.substep !== 'cursor_family_scan';
          const now = Date.now();
          if (isMajorStage || now - lastHeartbeatMs >= HEARTBEAT_MIN_INTERVAL_MS) {
            const hbClient = await ensureStep7HbClient();
            if (hbClient) {
              await runAsPatentImportWriter(
                hbClient,
                async (hbTx) => {
                  await hbTx.$executeRaw(Prisma.sql`
                    UPDATE patent.sync_run
                    SET heartbeat_at = clock_timestamp()
                    WHERE id = ${activeSyncId}::uuid
                  `);
                },
                { timeoutMs: 30_000 },
              );
              lastHeartbeatMs = Date.now();
            }
          }
        },
      });
    } finally {
      if (step7HbClient) {
        await (step7HbClient as PrismaClient).$disconnect().catch(() => undefined);
      }
    }

    const promotedNaturalPersonIds = step7Scan.promotedIds;
    for (const id of promotedNaturalPersonIds) {
      dictKnownStrongNaturalPersonIds.add(id);
      demotedNameOnlyNaturalPersonIds.delete(BigInt(id));
    }
    await refreshSyncRunHeartbeat(db, activeSyncId);
    lastHeartbeatMs = Date.now();

    await runAsPatentImportWriter(
      db,
      async (tx) => {
        if (promotedNaturalPersonIds.size > 0) {
          const promotedArr = [...promotedNaturalPersonIds];
          for (let i = 0; i < promotedArr.length; i += STEP7_CANDIDATE_INSERT_CHUNK) {
            const slice = promotedArr.slice(i, i + STEP7_CANDIDATE_INSERT_CHUNK);
            await tx.$executeRaw(Prisma.sql`
              UPDATE patent.assignee_dict
              SET entity_kind = 'natural_person',
                  is_natural_person = true,
                  is_shell_candidate = false,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ANY(${slice}::bigint[])
            `);
          }
        }

        // 确保全表自然人标记四处严格同步一致（S2：以真实冲突数 pubActualConflicts === 0 判定，
        // 避免 Bloom 假阳性导致生产上不触发；使用数据库内修改 CTE，不把公开号数组拉回 Node 内存）
        if (opts.clearsUnloggedData && pubActualConflicts === 0) {
          await tx.$executeRaw(Prisma.sql`
            WITH flipped AS (
              UPDATE patent.publication_assignee pa
              SET is_natural_person = true
              FROM patent.assignee_dict d
              WHERE pa.assignee_dict_id = d.id
                AND d.is_natural_person = true
                AND pa.is_natural_person = false
              RETURNING pa.publication_number
            )
            UPDATE patent.publication p
            SET has_natural_person_assignee = true
            WHERE p.publication_number IN (SELECT publication_number FROM flipped)
              AND p.has_natural_person_assignee = false
          `);
        } else {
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
        }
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
    lastHeartbeatMs = Date.now();
    stepDurationsMs.promote_natural_persons = Date.now() - step7StartMs;
    emitLoadProgress({
      syncRunId: activeSyncId,
      step: 'promote_natural_persons',
      phaseDone: true,
      mode: 'set_based_temp_join',
      candidatesScanned: step7Scan.candidatesScanned,
      eligibleCandidates: step7Scan.eligibleCandidates,
      directPubsCount: step7Scan.directPubsCount,
      targetFamiliesCount: step7Scan.targetFamiliesCount,
      neededPubsCount: step7Scan.neededPubsCount,
      inventorPairsScanned: step7Scan.inventorPairsScanned,
      promotedCount: promotedNaturalPersonIds.size,
      durationSec: Number((stepDurationsMs.promote_natural_persons / 1000).toFixed(2)),
    });

    // 8a ～ 8d. 分段聚合 assignee_dict 全部指标（单次合并回写、每段独立提交与心跳）+ 全表双向确定性壳分类与三步穿透 + 带外心跳守护
    const step8StartMs = Date.now();
    const step8Res = await runStep8AssigneeDictAggregation({
      db,
      syncRunId: activeSyncId,
      recentMinDate,
      batchSize,
      lockDatabaseUrl: opts.lockDatabaseUrl,
      txOpts: bulkAggTxOpts,
      targetPaRowsPerChunk: opts.step8TargetPaRowsPerChunk,
      strongNaturalPersonIds: dictKnownStrongNaturalPersonIds,
      demotedNameOnlyNaturalPersonIds,
    });
    dictKnownStrongNaturalPersonIds.clear();
    demotedNameOnlyNaturalPersonIds.clear();
    const shellsPenetrated = step8Res.shellsPenetrated;
    const shellsUnresolved = step8Res.shellsUnresolved;
    lastHeartbeatMs = Date.now();
    Object.assign(stepDurationsMs, step8Res.substepDurationsMs);
    stepDurationsMs.aggregate_assignee_dict = Date.now() - step8StartMs;
    emitLoadProgress({
      syncRunId: activeSyncId,
      step: 'aggregate_assignee_dict',
      phaseDone: true,
      chunkCount: step8Res.chunkCount,
      shellsPenetrated,
      shellsUnresolved,
      shellsUpgraded: step8Res.shellsUpgraded,
      shellsDowngraded: step8Res.shellsDowngraded,
      stalePenetrationsCleared: step8Res.stalePenetrationsCleared,
      oobHeartbeatPulses: step8Res.oobHeartbeatPulses,
      maxChunkDurationSec: Number(((step8Res.substepDurationsMs.step8_chunk_agg_max ?? 0) / 1000).toFixed(2)),
      durationSec: Number((stepDurationsMs.aggregate_assignee_dict / 1000).toFixed(2)),
    });

    // 8e. 全量清空重灌模式下，先用 SKIP_LOCKED + PARALLEL 0（避免 PG16 并行 VACUUM 分配 >64MB /dev/shm DSM 段在默认 Docker 容器报 53100）
    //     回收 assignee_dict 多轮全表 UPDATE 死元组，再逐条恢复 Stage B 二级索引并刷新心跳
    if (opts.clearsUnloggedData) {
      const vacDictStartMs = Date.now();
      await advisoryLock.vacuum(Prisma.sql`VACUUM (FREEZE, SKIP_LOCKED, PARALLEL 0) patent.assignee_dict`);
      stepDurationsMs.vacuum_assignee_dict_pre_stage_b = Date.now() - vacDictStartMs;
      await refreshSyncRunHeartbeat(db, activeSyncId);
      lastHeartbeatMs = Date.now();
      if (stageBIndexes.length > 0) {
        const stageBStartMs = Date.now();
        await buildCapturedBulkIndexesStrict(
          db,
          stageBIndexes,
          activeSyncId,
          'build_stage_b_indexes',
        );
        stepDurationsMs.build_stage_b_indexes = Date.now() - stageBStartMs;
        lastHeartbeatMs = Date.now();
      }
    }

    // 9. 全量重灌先对剩余业务表做单线程 VACUUM（建立 Visibility Map 支撑覆盖索引仅索引扫描、避免恢复 autovacuum 后并发抢盘、
    //    并避免并行 VACUUM 撑爆 Docker 默认 64MB /dev/shm），再统一执行 ANALYZE，最后在发布哨兵前恢复 6 张表的 autovacuum 设置。
    const step9StartMs = Date.now();
    if (opts.clearsUnloggedData) {
      const vacTables: ReadonlyArray<{ name: ManagedPatentDataTable; sql: Prisma.Sql }> = [
        {
          name: 'publication',
          sql: Prisma.sql`VACUUM (SKIP_LOCKED, PARALLEL 0) patent.publication`,
        },
        {
          name: 'publication_assignee',
          sql: Prisma.sql`VACUUM (SKIP_LOCKED, PARALLEL 0) patent.publication_assignee`,
        },
        {
          name: 'publication_inventor',
          sql: Prisma.sql`VACUUM (SKIP_LOCKED, PARALLEL 0) patent.publication_inventor`,
        },
        {
          name: 'benchmark_anchor',
          sql: Prisma.sql`VACUUM (SKIP_LOCKED, PARALLEL 0) patent.benchmark_anchor`,
        },
        {
          name: 'citation_edge',
          sql: Prisma.sql`VACUUM (SKIP_LOCKED, PARALLEL 0) patent.citation_edge`,
        },
      ];
      for (let i = 0; i < vacTables.length; i += 1) {
        const item = vacTables[i]!;
        const t0 = Date.now();
        await advisoryLock.vacuum(item.sql);
        await refreshSyncRunHeartbeat(db, activeSyncId);
        lastHeartbeatMs = Date.now();
        emitLoadProgress({
          syncRunId: activeSyncId,
          step: 'vacuum_tables',
          tableName: item.name,
          completed: i + 1,
          total: vacTables.length,
          durationSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
        });
      }
    }

    const analyzeTables: ReadonlyArray<{ name: ManagedPatentDataTable; sql: Prisma.Sql }> = [
      { name: 'assignee_dict', sql: Prisma.sql`ANALYZE patent.assignee_dict` },
      { name: 'publication', sql: Prisma.sql`ANALYZE patent.publication` },
      { name: 'publication_assignee', sql: Prisma.sql`ANALYZE patent.publication_assignee` },
      { name: 'publication_inventor', sql: Prisma.sql`ANALYZE patent.publication_inventor` },
      { name: 'benchmark_anchor', sql: Prisma.sql`ANALYZE patent.benchmark_anchor` },
      { name: 'citation_edge', sql: Prisma.sql`ANALYZE patent.citation_edge` },
    ];
    for (let i = 0; i < analyzeTables.length; i += 1) {
      const item = analyzeTables[i]!;
      await runOwnerTableAnalyze(db, item.sql);
      if (i % 2 === 1 || i === analyzeTables.length - 1) {
        await refreshSyncRunHeartbeat(db, activeSyncId);
        lastHeartbeatMs = Date.now();
      }
    }
    stepDurationsMs.vacuum_and_analyze = Date.now() - step9StartMs;

    let corporateRecallRowsBuilt: number | undefined;
    if (opts.clearsUnloggedData && corporateRecallSchemaPresent) {
      const recallStartMs = Date.now();
      corporateRecallRowsBuilt = await rebuildCorporatePublicationRecallSlice({
        db,
        lockDatabaseUrl: opts.lockDatabaseUrl,
        activeSyncId,
        advisoryLock,
      });
      stepDurationsMs.build_corporate_recall_slice = Date.now() - recallStartMs;
      await refreshSyncRunHeartbeat(db, activeSyncId);
      lastHeartbeatMs = Date.now();
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'build_corporate_recall_slice',
        rowsBuilt: corporateRecallRowsBuilt,
        durationSec: Number((stepDurationsMs.build_corporate_recall_slice / 1000).toFixed(2)),
      });
    }

    if (opts.clearsUnloggedData) {
      const avRestoreStartMs = Date.now();
      await restoreAutovacuumSettingsStrict(db, targetAutovacuumSettings, 30);
      stepDurationsMs.restore_autovacuum = Date.now() - avRestoreStartMs;
      emitLoadProgress({
        syncRunId: activeSyncId,
        step: 'restore_autovacuum',
        restoredTables: targetAutovacuumSettings.map((t) => t.tablename),
        durationSec: Number((stepDurationsMs.restore_autovacuum / 1000).toFixed(2)),
      });
    }

    const countAndWatermarks = await runAsPatentImportWriter(
      db,
      async (tx) =>
        tx.$queryRaw<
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
        `),
      bulkAggTxOpts,
    );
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
      // 最终核对：清空式重建强制校验「按 pct 列过滤的完整基线 ∪ 其余捕获」全部存在、定义匹配且 indisvalid=true
      const expectedByName = new Map<string, CapturedSecondaryIndex>();
      if (opts.clearsUnloggedData) {
        for (const baseSpec of getFilteredBaselineSecondaryIndexes(pctNumberPresent)) {
          expectedByName.set(baseSpec.indexname, baseSpec);
        }
      }
      for (const capturedSpec of targetSecondaryIndexes) {
        expectedByName.set(capturedSpec.indexname, capturedSpec);
      }
      const actualValidSorted = liveSecondaryNow
        .filter((r) => r.indisvalid)
        .sort((a, b) => a.indexname.localeCompare(b.indexname));

      const mismatchReasons: string[] = [];
      const actualByName = new Map(actualValidSorted.map((s) => [s.indexname, s]));

      for (const [name, exp] of [...expectedByName.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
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
          `PATENT_IMPORT_INDEXES_INCOMPLETE: live valid secondary indexes do not match required baseline+captured set (${mismatchReasons.slice(0, 12).join(', ')})`,
        );
      }
    }

    // 发布哨兵前核对 6 张业务表及其 TOAST 表的 autovacuum 设置已完全恢复为启动时目标值
    if (opts.clearsUnloggedData || recoveredPriorAutovacuumInIncremental) {
      const liveAvNow = await fetchLiveAutovacuumSettings(db);
      const avMismatches = diffAutovacuumSettings(targetAutovacuumSettings, liveAvNow);
      if (avMismatches.length > 0) {
        throw new Error(
          `PATENT_IMPORT_AUTOVACUUM_NOT_RESTORED: live table autovacuum settings do not match captured set (${avMismatches.join(', ')})`,
        );
      }
    }

    const succeededNotes = opts.clearsUnloggedData
      ? formatSyncRunNotesWithManifests(baseNotes, {
          indexManifest: {
            version: 1,
            capturedFrom: resolvedIndexPlan.capturedFrom,
            restored: true,
            indexes: targetSecondaryIndexes,
          },
          autovacuumManifest: {
            version: 1,
            capturedFrom: resolvedAutovacuumPlan.capturedFrom,
            restored: true,
            tables: targetAutovacuumSettings,
          },
        })
      : recoveredPriorAutovacuumInIncremental
        ? formatSyncRunNotesWithManifests(baseNotes, {
            autovacuumManifest: {
              version: 1,
              capturedFrom: resolvedAutovacuumPlan.capturedFrom,
              restored: true,
              tables: targetAutovacuumSettings,
            },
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
          'PATENT_IMPORT_INCOMPLETE_TABLES: one or more of the 6 core data tables is empty; refusing to publish data_generation sentinel',
        );
      }

      // 接管后旧进程可能已退出，无法将自己记为失败。仅在新全量装载成功发布的
      // 同一事务中收口更早的清表任务，保留其用量和恢复信息，不触及抽取或研究同步。
      if (opts.clearsUnloggedData) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run AS prior
          SET status = 'FAILED', finished_at = GREATEST(clock_timestamp(), prior.started_at),
              heartbeat_at = GREATEST(clock_timestamp(), prior.started_at),
              error_detail = COALESCE(prior.error_detail, 'PATENT_IMPORT_SUPERSEDED: replaced by a completed full load')
          FROM patent.sync_run AS current_run
          WHERE current_run.id = ${activeSyncId}::uuid
            AND prior.id <> current_run.id
            AND prior.job_kind IN ('PARQUET_REBUILD', 'INITIAL_FULL')
            AND prior.clears_unlogged_data AND prior.status = 'REBUILDING'
            AND prior.target_scope = 'all' AND NOT prior.data_ready
        `);
      }
      await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
      if (opts.clearsUnloggedData && corporateRecallSchemaPresent) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.data_generation (
            singleton,
            sync_run_id,
            recall_ready_sync_run_id,
            recall_published_at,
            snapshot_tag,
            published_at
          )
          VALUES (
            true,
            ${activeSyncId}::uuid,
            ${activeSyncId}::uuid,
            clock_timestamp(),
            ${opts.snapshotTag},
            clock_timestamp()
          )
        `);
      } else {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO patent.data_generation (singleton, sync_run_id, snapshot_tag, published_at)
          VALUES (true, ${activeSyncId}::uuid, ${opts.snapshotTag}, clock_timestamp())
        `);
      }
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

    const totalDictLookups = dictCacheHits + dictCacheMisses;
    const perfMetrics: LoadSnapshotsPerfMetrics = {
      batchSize,
      edgeBatchSize,
      dictCacheMaxSize: maxDictCacheSize,
      dictCachePeakSize,
      dictCacheHits,
      dictCacheMisses,
      dictCacheHitRate:
        totalDictLookups > 0 ? Number((dictCacheHits / totalDictLookups).toFixed(6)) : 1,
      dictCacheEvictions,
      dictUpsertsSent,
      dictUpsertConflicts,
      dictUpsertConflictRate:
        dictUpsertsSent > 0 ? Number((dictUpsertConflicts / dictUpsertsSent).toFixed(6)) : 0,
      pubPureInsertRows,
      pubConflictFallbackRows,
      pubActualConflicts,
      paPureInsertRows,
      paConflictFallbackRows,
      invPureInsertRows,
      invConflictFallbackRows,
      benchPureInsertRows,
      benchConflictFallbackRows,
      edgePureInsertRows,
      edgeConflictFallbackRows,
      autovacuumPausedTables,
      presortEnabled: Boolean(presortTempDir),
      presortPeakDiskBytes,
      stepDurationsMs,
    };

    emitLoadProgress({
      syncRunId: activeSyncId,
      step: 'publish_sentinel',
      phaseDone: true,
      totalImportedRows,
      dictSize: assigneeDictCount,
      dictCacheHitRate: perfMetrics.dictCacheHitRate,
      dictUpsertConflictRate: perfMetrics.dictUpsertConflictRate,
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
      ...(corporateRecallRowsBuilt !== undefined ? { corporateRecallRowsBuilt } : {}),
      perfMetrics,
    };
  } catch (err) {
    const baseErrMsg = err instanceof Error ? err.message : String(err);
    const cleanupDiagParts: string[] = [];
    let failedNotes: string | undefined;

    // 一旦已失锁就退出整段恢复流程，旧任务只可更新自己的未完成账目。
    try {
      if (opts.clearsUnloggedData && !advisoryLock.fence.lost) {
        // M1 + S3 修复：
        //  1) 仅当本次 sync_run 仍是最新运行记录时才尝试 TRUNCATE，防止残留子进程清空后续新运行的数据；
        //  2) TRUNCATE 失败必须打结构化错误日志并记入诊断，绝不静默吞错；
        //  3) 二级索引与 autovacuum 设置逐项独立尽力恢复（单个失败记录后继续恢复后续项），未恢复清单写入日志与 sync_run.error_detail。
        try {
          await runAsPatentImportWriter(db, async (tx) => {
            await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '5s'`);
            await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = '60s'`);
            const latestCheck = await tx.$queryRaw<Array<{ is_latest: boolean }>>(Prisma.sql`
              SELECT (
                (SELECT s.id FROM patent.sync_run s WHERE s.clears_unlogged_data AND s.target_scope = 'all' ORDER BY s.started_at DESC LIMIT 1) = ${activeSyncId}::uuid
              ) AS is_latest
            `);
            if (latestCheck[0]?.is_latest) {
              await tx.$executeRaw(Prisma.sql`DELETE FROM patent.data_generation`);
              if (corporateRecallSchemaPresent) {
                await tx.$executeRaw(
                  Prisma.sql`TRUNCATE TABLE patent.corporate_publication_recall`,
                );
              }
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
          if (advisoryLock.fence.lost) throw truncErr;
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
        const indexManifestForFailure: DeferredIndexManifest =
          restoreFailures.length > 0
            ? {
                version: 1,
                capturedFrom: resolvedIndexPlan.capturedFrom,
                restored: false,
                indexes: targetSecondaryIndexes,
                unrestoredIndexes: restoreFailures.map((f) => f.name),
              }
            : {
                version: 1,
                capturedFrom: resolvedIndexPlan.capturedFrom,
                restored: true,
                indexes: targetSecondaryIndexes,
              };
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
        }

        const avRestoreFailures = await restoreAutovacuumSettingsBestEffort(
          db,
          targetAutovacuumSettings,
        );
        const avManifestForFailure: DeferredAutovacuumManifest =
          avRestoreFailures.length > 0
            ? {
                version: 1,
                capturedFrom: resolvedAutovacuumPlan.capturedFrom,
                restored: false,
                tables: targetAutovacuumSettings,
                unrestoredTables: avRestoreFailures.map((f) => f.tablename),
              }
            : {
                version: 1,
                capturedFrom: resolvedAutovacuumPlan.capturedFrom,
                restored: true,
                tables: targetAutovacuumSettings,
              };
        if (avRestoreFailures.length > 0) {
          const unrestoredTables = avRestoreFailures.map((f) => f.tablename);
          cleanupDiagParts.push(
            `UNRESTORED_AUTOVACUUM(${unrestoredTables.length}): ${unrestoredTables.join(',')}`,
          );
          console.error(
            JSON.stringify({
              event: 'PATENT_IMPORT_AUTOVACUUM_RESTORE_INCOMPLETE',
              syncRunId: activeSyncId,
              unrestoredCount: avRestoreFailures.length,
              unrestoredTables,
              failures: avRestoreFailures,
            }),
          );
        }

        failedNotes = formatSyncRunNotesWithManifests(baseNotes, {
          indexManifest: indexManifestForFailure,
          autovacuumManifest: avManifestForFailure,
        });
      }
      if (!advisoryLock.fence.lost && corporateRecallSchemaPresent && canManageDdl) {
        await ensureCorporateRecallIndexes(db, 5).catch((recallIdxErr) => {
          if (patentImportFenceStorage.getStore()?.lost) throw recallIdxErr;
          const recallIdxMsg = (
            recallIdxErr instanceof Error ? recallIdxErr.message : String(recallIdxErr)
          ).slice(0, 240);
          cleanupDiagParts.push(`CLEANUP_RECALL_INDEX_RESTORE_FAILED: ${recallIdxMsg}`);
        });
      }
    } catch (cleanupError) {
      if (!advisoryLock.fence.lost) throw cleanupError;
    }

    const normalizedBaseErr = baseErrMsg.replace(/\s+/gu, ' ').trim();
    const combinedErrDetail = [normalizedBaseErr, ...cleanupDiagParts].join('; ').slice(0, 1_500);
    await runAsPatentImportWriter(db, async (tx) => {
      if (opts.clearsUnloggedData && !advisoryLock.fence.lost && (await probePatentImportFence(tx))) {
        const latestCheck = await tx.$queryRaw<Array<{ is_latest: boolean }>>(Prisma.sql`
          SELECT (
            (SELECT s.id FROM patent.sync_run s WHERE s.clears_unlogged_data AND s.target_scope = 'all' ORDER BY s.started_at DESC LIMIT 1) = ${activeSyncId}::uuid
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
          WHERE id = ${activeSyncId}::uuid AND status IN ('RUNNING', 'REBUILDING')
        `);
      } else {
        await tx.$executeRaw(Prisma.sql`
          UPDATE patent.sync_run
          SET status = 'FAILED',
              error_detail = ${combinedErrDetail},
              heartbeat_at = clock_timestamp(),
              finished_at = clock_timestamp()
          WHERE id = ${activeSyncId}::uuid AND status IN ('RUNNING', 'REBUILDING')
        `);
      }
    }, { ownRowOnly: true }).catch((updateErr) => {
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
  };
  return heldLock
    ? loadWithLock(heldLock)
    : withPatentImportAdvisoryLock(db, opts.lockDatabaseUrl, loadWithLock);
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
