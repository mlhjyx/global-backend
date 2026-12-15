import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  describeCpcCodesWithOfficialTitles,
  lookupOfficialCpcTitle,
  type CpcClassificationLabel,
} from './cpc-official-catalog.generated';
import { normalizeQueryPrefixList } from './cpc-prefix-utils';
import {
  PATENT_CC_BY_ATTRIBUTION,
  extractCompanyPatentEvidenceInputs,
  matchCanonicalCompanyToPatentAssignees,
  validateCorporateDomain,
  type AssigneeCandidateForMatch,
  type CandidateCompanyForPatentMatch,
  type PatentCompanyMatchOutcome,
  type RepresentativePatentItem,
} from './patent-company-matcher';
import {
  isNonCorporateAssigneeCandidate,
  normalizePatentAssignee,
  type InventorCountryCount,
  type PatentEntityKind,
  type ShellPenetrationMethod,
} from './patent-name-normalizer';
import { warmupCjkReadingsIndex } from './patent-cjk-readings';
import { warmupRorNonCompanyIndex } from './patent-ror-index';

export type PatentSubsetAvailability =
  | 'ready'
  | 'rebuilding'
  // 兼容旧状态名。有导入历史但核心表为空或无有效哨兵，无法据此推断原因。
  | 'truncated_after_crash'
  | 'empty_uninitialized'
  | 'degraded_query_error';

/**
 * PR #1334（commit 10e3f4a48021d5b661421f7465707b6889ae4a7f，合入时间 2026-12-07T09:58:23Z / 17:58:23+08:00）
 * 修复了 `patent-name-normalizer.ts` 中日文假名浊音符与韩文音节的 NFD 归一化行为。
 * 若当前有效 `data_generation` 对应的 `patent.sync_run` 启动时间早于本截点，说明字典键仍按旧规则计算，
 * 读侧自动启用假名/韩文候选封顶待核验保护；当生产库按新代码完成全量重建后，`started_at >= 本截点`，保护自动失效。
 */
export const NORMALIZER_KANA_HANGUL_FIX_CUTOFF_ISO = '2026-12-07T09:58:23Z';
const NORMALIZER_KANA_HANGUL_FIX_CUTOFF_DATE = new Date(NORMALIZER_KANA_HANGUL_FIX_CUTOFF_ISO);

/**
 * M6：按能力分档的只读语句超时（`SET LOCAL statement_timeout`）与 Prisma 交互事务超时上限。
 * - 能力 4 / 能力 5：秒级上限（5s / 10s），既覆盖机械盘冷读 1–4s 波动（修复 Prisma 默认 5s 交互事务提前断开），又防止长时间占连接；
 * - 能力 1 / 能力 2 / 能力 3：25–30s 硬上限，超时一律捕获并降级返回，绝不卡死连接池。
 */
export interface PatentQueryTimeoutSpec {
  readonly statementMs: number;
  readonly txTimeoutMs: number;
  readonly maxWaitMs: number;
}

export const PATENT_QUERY_TIMEOUTS_MS: Readonly<{
  readonly availability: PatentQueryTimeoutSpec;
  readonly downstreamRecall: PatentQueryTimeoutSpec;
  readonly benchmarkBrandPool: PatentQueryTimeoutSpec;
  readonly forwardCitationBuyers: PatentQueryTimeoutSpec;
  readonly assigneePenetration: PatentQueryTimeoutSpec;
  readonly companyMatch: PatentQueryTimeoutSpec;
}> = {
  availability: { statementMs: 3_000, txTimeoutMs: 5_000, maxWaitMs: 3_000 },
  downstreamRecall: { statementMs: 30_000, txTimeoutMs: 35_000, maxWaitMs: 5_000 },
  benchmarkBrandPool: { statementMs: 25_000, txTimeoutMs: 30_000, maxWaitMs: 5_000 },
  forwardCitationBuyers: { statementMs: 30_000, txTimeoutMs: 35_000, maxWaitMs: 5_000 },
  assigneePenetration: { statementMs: 5_000, txTimeoutMs: 8_000, maxWaitMs: 5_000 },
  companyMatch: { statementMs: 10_000, txTimeoutMs: 13_000, maxWaitMs: 5_000 },
};

export interface PatentSubsetAvailabilitySnapshot {
  readonly availability: PatentSubsetAvailability;
  readonly staleRebuildAlert: boolean;
  /** 仅表示抽查证实至少一条关联，不能证明整批研究数据的代次或完整性。 */
  readonly researchReady: boolean;
  readonly researchEvidence: 'linked' | 'blocked' | 'unknown';
  /** `#1311` 扩展表 `patent.publication_research` 是否存在；缺失时不阻断主子集可用性（S7） */
  readonly researchTableExists: boolean;
  /** 按目标国物理聚簇的企业召回窄切片表是否已与当前 `data_generation` 同代有效就绪；未就绪时无损回退基表查询 */
  readonly corporateRecallReady: boolean;
  /** 当前有效 `data_generation.sync_run_id`；未就绪时为 null */
  readonly syncRunId: string | null;
  /** 当前有效 `data_generation` 对应 `sync_run` 的构建启动时间（UTC ISO）；未就绪时为 null */
  readonly dictionaryBuiltAtIso: string | null;
  /** 字典构建版本是否早于 #1334（2026-12-07T09:58:23Z）；全量重建后自动变为 false */
  readonly legacyKanaHangulDict: boolean;
  readonly checkedAtIso: string;
}

export interface DownstreamOemRecallInput {
  readonly targetCountries: ReadonlyArray<string>;
  readonly downstreamCpcPrefixes: ReadonlyArray<string>;
  readonly partKeywords?: ReadonlyArray<string>;
  readonly upstreamCompetitorCpcPrefixes?: ReadonlyArray<string>;
  readonly minDate?: number;
  readonly limit?: number;
  /** 可选收紧单次查询语句超时（毫秒，不能超过默认上限 30_000ms） */
  readonly statementTimeoutMs?: number;
}

// 各分类命中量悬殊，按实际参数规划。仅在当前只读事务增加位图预读，保留实例更高设置。
async function configurePatentBitmapRead(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT set_config('plan_cache_mode', 'force_custom_plan', true),
           set_config('effective_io_concurrency', GREATEST(current_setting('effective_io_concurrency')::int, 256)::text, true)
  `);
}

async function configurePatentNarrowRecallRead(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT set_config('plan_cache_mode', 'force_custom_plan', true),
           set_config('effective_io_concurrency', GREATEST(current_setting('effective_io_concurrency')::int, 256)::text, true),
           set_config('lock_timeout', '2000ms', true)
  `);
}

interface DownstreamRecallRow {
  assignee_id: bigint;
  name_norm: string;
  raw_name_variants: string[];
  effective_country: string;
  entity_kind: PatentEntityKind;
  total_pub_count: number;
  a1_pub_count: number;
  top_cpc_codes: string[];
  primary_cpc_prefix_counts: unknown;
  matched_pub_count: number;
  matched_family_count: number;
  reps_truncated?: boolean;
  rep_pubs: unknown;
}

export interface DownstreamOemCandidateItem {
  readonly assigneeDictId: number;
  readonly assigneeName: string;
  readonly nameNorm: string;
  readonly effectiveCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly matchedPatentCount: number;
  readonly matchedFamilyCount: number;
  readonly a1Ratio: number;
  readonly upstreamPrimaryRatio: number;
  readonly topCpcCodes: string[];
  readonly topCpcSubclasses: CpcClassificationLabel[];
  readonly representativePublicationsTruncated: boolean;
  readonly representativePublications: Array<{
    readonly publicationNumber: string;
    readonly title: string | null;
    readonly filingDate: number | null;
    readonly publicationDate: number | null;
    readonly googlePatentsUrl: string;
    readonly primaryCpc: string | null;
    readonly primaryCpcSubclassTitle: string | null;
    readonly entityStatus: string | null;
    readonly pctNumber: string | null;
    readonly researchTopTerms: string[];
    readonly researchSimilarPubNumbers: string[];
  }>;
}

export interface BenchmarkBrandPoolInput {
  readonly brandNames: ReadonlyArray<string>;
  readonly brandCountries?: ReadonlyArray<string>;
  readonly cpcPrefixes?: ReadonlyArray<string>;
  readonly limitPublications?: number;
  /** 可选收紧单次查询语句超时（毫秒，不能超过默认上限 25_000ms） */
  readonly statementTimeoutMs?: number;
}

export interface BenchmarkBrandPoolResult {
  readonly availability: PatentSubsetAvailability;
  readonly truncated: boolean;
  readonly assigneeDictIds: number[];
  readonly matchedAssignees: Array<{
    readonly id: number;
    readonly nameNorm: string;
    readonly resolvedCountry: string;
    readonly rawName: string;
  }>;
  readonly publicationNumbers: string[];
  readonly familyIds: string[];
}

export interface ForwardCitationBuyerInput {
  readonly citedPublicationNumbers: ReadonlyArray<string>;
  readonly citingMinDate?: number;
  readonly targetCountries?: ReadonlyArray<string>;
  readonly excludeAssigneeDictIds?: ReadonlyArray<number>;
  readonly limit?: number;
  /** 可选收紧单次查询语句超时（毫秒，不能超过默认上限 30_000ms） */
  readonly statementTimeoutMs?: number;
}

export interface CitationPairDetail {
  readonly citingPub: string;
  readonly citedPub: string;
  readonly citationOrigin: 'applicant' | 'examiner' | 'unknown';
  readonly rawCategory: string;
  readonly rawType: string;
  readonly citingTitle: string | null;
  readonly citingPublicationDate: number | null;
  readonly citingPrimaryCpc: string | null;
  readonly citingCpcSubclassTitle: string | null;
  readonly citingEntityStatus: string | null;
  readonly citingPctNumber: string | null;
  readonly citingResearchTopTerms: string[];
}

export interface ForwardCitationBuyerItem {
  readonly assigneeDictId: number;
  readonly assigneeName: string;
  readonly nameNorm: string;
  readonly effectiveCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly applicantCitationCount: number;
  readonly examinerCitationCount: number;
  readonly unknownCitationCount: number;
  readonly citationsTruncated: boolean;
  readonly citations: CitationPairDetail[];
}

export interface AssigneePenetrationLookupInput {
  readonly assigneeDictId?: number;
  readonly assigneeName?: string;
  readonly country?: string;
  /** 可选收紧单次查询语句超时（毫秒，不能超过默认上限 5_000ms） */
  readonly statementTimeoutMs?: number;
}

export interface CompanyPatentMatchQueryOptions {
  /** 可选收紧单次查询语句超时（毫秒，不能超过默认上限 10_000ms） */
  readonly statementTimeoutMs?: number;
}

export interface AssigneePenetrationDetail {
  readonly id: number;
  readonly nameNorm: string;
  readonly resolvedCountry: string;
  readonly entityKind: PatentEntityKind;
  readonly isNaturalPerson: boolean;
  readonly legalFormCode: string | null;
  readonly rawNameVariants: string[];
  readonly topCpcCodes: string[];
  readonly topCpcSubclasses: CpcClassificationLabel[];
  readonly isShellCandidate: boolean;
  readonly shellUnresolved: boolean;
  readonly shellPenetrationMethod: ShellPenetrationMethod | null;
  readonly inferredOperatingCountry: string | null;
  readonly secondaryOperatingCountry: string | null;
  readonly operatingAssignee: {
    readonly id: number;
    readonly nameNorm: string;
    readonly resolvedCountry: string;
    readonly rawName: string;
  } | null;
  readonly coAssignees: Array<{
    readonly id: number;
    readonly nameNorm: string;
    readonly resolvedCountry: string;
    readonly rawName: string;
  }>;
  readonly inventorCountries: InventorCountryCount[];
  readonly matchedRegistry: {
    readonly jurisdiction: string | null;
    readonly entityName: string | null;
    readonly city: string | null;
  } | null;
}

const AVAILABILITY_TTL_MS = 5_000;
const RESEARCH_PROBE_LIMIT = 64;

// 研究补数没有指向主表代次的外键。补数中或失败时不能透传部分写入的结果。
// 在业务 SQL 内重复检查，避免旧缓存跨过研究任务启动或失败。
const researchSyncBlocked = Prisma.sql`COALESCE((
  SELECT status <> 'SUCCEEDED' OR finished_at IS NULL OR imported_row_count < 1 FROM patent.sync_run
  WHERE job_kind = 'RESEARCH_SYNC'
  ORDER BY started_at DESC, id DESC LIMIT 1
), false)`;

// 研究行必须落在最近一次成功同步的写入时段内。单纯同号且比主文献新，不能排除
// 未登记写入或上次同步遗留的行。每次业务查询独立读取账目，不借用可用性缓存。
const researchSyncWindow = Prisma.sql`(
  SELECT CASE WHEN status = 'SUCCEEDED' AND finished_at >= started_at
      AND imported_row_count > 0 AND target_scope = 'publication_research'
    THEN tstzrange(started_at, finished_at, '[]') END
  FROM patent.sync_run WHERE job_kind = 'RESEARCH_SYNC'
  ORDER BY started_at DESC, id DESC LIMIT 1
)`;
const ALERT_COOLDOWN_MS = 60_000;
const MAX_CANDIDATE_MATCH_FETCH = 40;
const MAX_REP_PATENTS_PER_CANDIDATE = 5;
const MAX_CITATIONS_PER_BUYER = 20;
const MIN_TRGM_PROBE_LENGTH = 3;
const MIN_STATEMENT_TIMEOUT_MS = 50;

const COUNTRY_ALIASES: Readonly<Record<string, string>> = {
  UK: 'GB',
  EL: 'GR',
};

function normalizeQueryCountryCode(raw?: string | null): string | null {
  const upper = (raw ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return null;
  return COUNTRY_ALIASES[upper] ?? upper;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function toGooglePatentsUrl(publicationNumber: string): string {
  const clean = publicationNumber.replace(/[^A-Za-z0-9]/gu, '');
  return `https://patents.google.com/patent/${encodeURIComponent(clean)}`;
}

function isMissingSchemaOrTableError(err: unknown): boolean {
  const metaCode = (err as { meta?: { code?: string }; code?: string })?.meta?.code;
  const topCode = (err as { code?: string })?.code;
  const msg = String((err as { message?: string })?.message ?? err);
  return (
    metaCode === '42P01' ||
    metaCode === '3F000' ||
    topCode === '42P01' ||
    topCode === '3F000' ||
    /relation "patent\.[^"]+" does not exist/iu.test(msg) ||
    /schema "patent" does not exist/iu.test(msg)
  );
}

function isStatementTimeoutError(err: unknown): boolean {
  const metaCode = (err as { meta?: { code?: string }; code?: string })?.meta?.code;
  const topCode = (err as { code?: string })?.code;
  const msg = String((err as { message?: string })?.message ?? err);
  return (
    metaCode === '57014' ||
    topCode === '57014' ||
    topCode === 'P2028' ||
    /canceling statement due to statement timeout/iu.test(msg) ||
    /transaction already closed/iu.test(msg) ||
    /expired transaction/iu.test(msg)
  );
}

function isLockNotAvailableError(err: unknown): boolean {
  const metaCode = (err as { meta?: { code?: string }; code?: string })?.meta?.code;
  const topCode = (err as { code?: string })?.code;
  const msg = String((err as { message?: string })?.message ?? err);
  return (
    metaCode === '55P03' ||
    topCode === '55P03' ||
    /canceling statement due to lock timeout/iu.test(msg) ||
    /could not obtain lock on relation/iu.test(msg)
  );
}

const KEYWORD_DIRECT_PK_PROBE_THRESHOLD = 64;
const SLICE_BITMAP_FTS_THRESHOLD = 12_288;

function buildSimpleTsQueryString(keywords: ReadonlyArray<string>): string | null {
  const sanitizedGroups: string[] = [];
  for (const phrase of keywords) {
    const words = phrase
      .normalize('NFKC')
      .toLowerCase()
      .split(/[^a-z0-9\p{L}\p{N}]+/gu)
      .filter((w) => w.length >= 2);
    if (words.length > 0) {
      sanitizedGroups.push(words.length === 1 ? words[0]! : `(${words.join(' & ')})`);
    }
  }
  return sanitizedGroups.length > 0 ? sanitizedGroups.join(' | ') : null;
}

/**
 * S10：按前缀层级去重（若祖先前缀如 `H02K` 已在列表内，自动剔除其子前缀如 `H02K1`），防止重复累加高估上游同行占比。
 */
function deduplicateHierarchicalPrefixes(prefixes: ReadonlyArray<string>): string[] {
  const sorted = [...new Set(prefixes)].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const kept: string[] = [];
  for (const p of sorted) {
    if (!kept.some((ancestor) => p.startsWith(ancestor))) {
      kept.push(p);
    }
  }
  return kept;
}

function computeUpstreamPrimaryRatio(
  primaryPrefixCountsJson: unknown,
  totalPubCount: number,
  upstreamPrefixes: ReadonlyArray<string>,
): number {
  if (!totalPubCount || totalPubCount <= 0 || upstreamPrefixes.length === 0) return 0;
  if (!primaryPrefixCountsJson || typeof primaryPrefixCountsJson !== 'object') return 0;
  const map = primaryPrefixCountsJson as Record<string, unknown>;
  let maxHit = 0;
  let sumDisjoint = 0;
  const normPrefixes = deduplicateHierarchicalPrefixes(normalizeQueryPrefixList(upstreamPrefixes));
  for (const p of normPrefixes) {
    const val = Number(map[p] ?? 0);
    if (Number.isFinite(val) && val > 0) {
      if (val > maxHit) maxHit = val;
      sumDisjoint += val;
    }
  }
  const boundedHits = Math.min(totalPubCount, Math.max(maxHit, sumDisjoint));
  return Number((boundedHits / totalPubCount).toFixed(4));
}

function resolveEffectiveStatementTimeoutMs(
  spec: PatentQueryTimeoutSpec,
  overrideMs?: number,
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.max(MIN_STATEMENT_TIMEOUT_MS, Math.min(spec.statementMs, Math.floor(overrideMs)));
  }
  return spec.statementMs;
}

/**
 * P0 专利本地子集只读查询服务（严格绑定主 `PrismaService` 即 `app_user` 连接，100% 参数化 `Prisma.sql`）。
 *
 * 调用约定（M6）：
 *  - 本服务全部查询方法仅供 Temporal activity 等后台异步路径调用，禁止接入在线 HTTP 请求同步链路；
 *  - 全部查询均在显式只读事务中执行（`SET LOCAL TRANSACTION READ ONLY` + 分档 `SET LOCAL statement_timeout`
 *    + 匹配的 Prisma 交互事务超时上限），事务提交或回滚后连接状态自动复原，不污染连接池；
 *  - 超时或异常一律捕获并平稳降级（`degraded_query_error` / `SKIPPED_SUBSET_UNAVAILABLE`），绝不向外抛错或长期占用连接。
 */
@Injectable()
export class PatentSubsetQueryService implements OnModuleInit {
  private readonly logger = new Logger(PatentSubsetQueryService.name);
  private readonly pendingDownstreamReads = new Map<string, Promise<DownstreamRecallRow[]>>();
  private pendingAvailabilityCheck: Promise<PatentSubsetAvailabilitySnapshot> | null = null;
  private cachedAvailability: {
    expiresAt: number;
    snapshot: PatentSubsetAvailabilitySnapshot;
  } | null = null;
  // 命中后复查该键，未命中则继续扫描下一小段，最后回绕。游标不授予读取权限。
  private researchProbeStart = '';
  private lastTruncatedAlertAt = 0;
  private lastStaleAlertAt = 0;
  private lastRecallSliceInactiveAlertAt = 0;
  private lastDegradedErrorAlertAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    const ror = warmupRorNonCompanyIndex();
    const cjk = warmupCjkReadingsIndex();
    this.logger.log(
      `Preloaded patent lexicons: ROR (${ror.entryCount} entries, ${ror.durationMs}ms), Unihan CJK readings (${cjk.entryCount} entries, ${cjk.durationMs}ms)`,
    );
  }

  clearAvailabilityCache(): void {
    this.cachedAvailability = null;
    this.pendingAvailabilityCheck = null;
    this.pendingDownstreamReads.clear();
  }

  private logRateLimitedQueryError(opName: string, err: unknown): void {
    const now = Date.now();
    if (now - this.lastDegradedErrorAlertAt >= ALERT_COOLDOWN_MS) {
      this.lastDegradedErrorAlertAt = now;
      const timedOut = isStatementTimeoutError(err);
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      this.logger.warn(
        `${timedOut ? 'PATENT_SUBSET_QUERY_TIMEOUT' : 'PATENT_SUBSET_QUERY_DEGRADED'}: operation=${opName} failed safely and degraded without blocking caller; timedOut=${timedOut}; reason=${errMsg}`,
      );
    }
  }

  private async runReadOnlyTx<T>(
    spec: PatentQueryTimeoutSpec,
    overrideStatementMs: number | undefined,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    extraLocalSetup?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<T> {
    if (typeof this.prisma.$transaction !== 'function') {
      return fn(this.prisma as unknown as Prisma.TransactionClient);
    }
    const statementMs = resolveEffectiveStatementTimeoutMs(spec, overrideStatementMs);
    const txTimeoutMs = Math.max(spec.txTimeoutMs, statementMs + 3_000);
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`SET LOCAL TRANSACTION READ ONLY`);
        await tx.$queryRaw(
          Prisma.sql`SELECT set_config('statement_timeout', ${`${statementMs}ms`}, true)`,
        );
        if (extraLocalSetup) {
          await extraLocalSetup(tx);
        }
        return fn(tx);
      },
      {
        // 可用性和研究抽查分两条 SQL，必须读取同一个快照。
        isolationLevel: spec === PATENT_QUERY_TIMEOUTS_MS.availability ? 'RepeatableRead' : undefined,
        maxWait: spec.maxWaitMs,
        timeout: txTimeoutMs,
      },
    );
  }

  async checkAvailability(options?: {
    bypassCache?: boolean;
    statementTimeoutMs?: number;
  }): Promise<PatentSubsetAvailabilitySnapshot> {
    const shareableDefaultCall = !options?.bypassCache && options?.statementTimeoutMs === undefined;
    const now = Date.now();
    if (
      !options?.bypassCache &&
      this.cachedAvailability &&
      this.cachedAvailability.expiresAt > now
    ) {
      return this.cachedAvailability.snapshot;
    }
    if (shareableDefaultCall && this.pendingAvailabilityCheck) {
      return this.pendingAvailabilityCheck;
    }
    // 可用性刷新后，新调用不能复用刷新前开始的研究证据读取。
    if (this.cachedAvailability || options?.bypassCache) this.clearAvailabilityCache();

    const runCheck = () => this.executeCheckAvailability(options);
    if (!shareableDefaultCall) {
      return runCheck();
    }
    const started = runCheck();
    this.pendingAvailabilityCheck = started;
    try {
      return await started;
    } finally {
      if (this.pendingAvailabilityCheck === started) {
        this.pendingAvailabilityCheck = null;
      }
    }
  }

  private async executeCheckAvailability(options?: {
    bypassCache?: boolean;
    statementTimeoutMs?: number;
  }): Promise<PatentSubsetAvailabilitySnapshot> {
    const now = Date.now();
    try {
      const result = await this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.availability,
        options?.statementTimeoutMs,
        async (tx) => {
          // 主状态查询不直接引用扩展表或新列，改用目录元数据与 to_jsonb 探测（S7：未应用增量迁移或置 NULL 回退时不加表锁、不拖垮主子集）
          const rows = await tx.$queryRaw<
            Array<{
              state: string;
              stale_alert: boolean;
              research_table_exists?: boolean;
              research_sync_blocking?: boolean;
              corporate_recall_schema_present?: boolean;
              corporate_recall_indexes_valid?: boolean;
              corporate_recall_gen_matched?: boolean;
              active_sync_run_id?: string | null;
              dict_built_at?: Date | string | null;
              legacy_kana_hangul_dict?: boolean;
            }>
          >(Prisma.sql`
            WITH latest_ready_run AS (
              SELECT id, started_at, finished_at, snapshot_tag
              FROM patent.sync_run
              WHERE status = 'SUCCEEDED' AND data_ready = true
              ORDER BY finished_at DESC NULLS LAST, started_at DESC
              LIMIT 1
            ),
            active_fresh_rebuild AS (
              SELECT id
              FROM patent.sync_run
              WHERE status IN ('RUNNING', 'REBUILDING')
                AND clears_unlogged_data = true
                AND heartbeat_at >= clock_timestamp() - interval '30 minutes'
              ORDER BY started_at DESC
              LIMIT 1
            ),
            valid_sentinel AS (
              SELECT
                g.sync_run_id,
                g.published_at,
                (to_jsonb(g)->>'recall_ready_sync_run_id') AS recall_ready_sync_run_id_text,
                NULLIF(to_jsonb(g)->>'recall_published_at', '')::timestamptz AS recall_published_at,
                r.finished_at AS ready_finished_at,
                r.started_at AS ready_started_at
              FROM patent.data_generation g
              JOIN latest_ready_run r ON r.id = g.sync_run_id
              WHERE g.singleton = true
                AND g.snapshot_tag = r.snapshot_tag
                AND btrim(g.snapshot_tag) <> ''
                AND r.finished_at IS NOT NULL
            ),
            all_core_tables_nonempty AS (
              SELECT (
                EXISTS (SELECT 1 FROM patent.publication LIMIT 1)
                AND EXISTS (SELECT 1 FROM patent.publication_assignee LIMIT 1)
                AND EXISTS (SELECT 1 FROM patent.publication_inventor LIMIT 1)
                AND EXISTS (SELECT 1 FROM patent.assignee_dict LIMIT 1)
                AND EXISTS (SELECT 1 FROM patent.citation_edge LIMIT 1)
                AND EXISTS (SELECT 1 FROM patent.benchmark_anchor LIMIT 1)
              ) AS ok
            ),
            is_currently_ready AS (
              SELECT (
                NOT EXISTS (SELECT 1 FROM active_fresh_rebuild)
                AND EXISTS (SELECT 1 FROM valid_sentinel)
                AND (SELECT ok FROM all_core_tables_nonempty)
              ) AS ready_ok
            ),
            stale_active_run AS (
              SELECT s.id
              FROM patent.sync_run s
              WHERE s.status IN ('RUNNING', 'REBUILDING')
                AND s.heartbeat_at < clock_timestamp() - interval '30 minutes'
                AND (
                  NOT (SELECT ready_ok FROM is_currently_ready)
                  OR s.started_at > (
                    SELECT COALESCE(vs.published_at, vs.ready_finished_at, vs.ready_started_at)
                    FROM valid_sentinel vs
                    LIMIT 1
                  )
                )
              ORDER BY s.started_at DESC
              LIMIT 1
            ),
            prior_history AS (
              SELECT 1 AS has_prior
              FROM patent.sync_run
              WHERE data_ready = true OR clears_unlogged_data = true
              LIMIT 1
            )
            SELECT
              CASE
                WHEN EXISTS (SELECT 1 FROM active_fresh_rebuild) THEN 'rebuilding'
                WHEN (SELECT ready_ok FROM is_currently_ready) THEN 'ready'
                WHEN EXISTS (SELECT 1 FROM prior_history) THEN 'truncated_after_crash'
                ELSE 'empty_uninitialized'
              END AS state,
              EXISTS (SELECT 1 FROM stale_active_run) AS stale_alert,
              (to_regclass('patent.publication_research') IS NOT NULL) AS research_table_exists,
              ${researchSyncBlocked} AS research_sync_blocking,
              (
                to_regclass('patent.corporate_publication_recall') IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM pg_attribute a
                  WHERE a.attrelid = to_regclass('patent.data_generation')
                    AND a.attname = 'recall_ready_sync_run_id'
                    AND NOT a.attisdropped
                )
              ) AS corporate_recall_schema_present,
              (
                to_regclass('patent.corporate_publication_recall') IS NOT NULL
                AND (
                  SELECT COUNT(*)::int
                  FROM pg_index ix
                  JOIN pg_class i ON i.oid = ix.indexrelid
                  WHERE ix.indrelid = to_regclass('patent.corporate_publication_recall')
                    AND ix.indisvalid
                    AND i.relname IN (
                      'corporate_publication_recall_country_idx',
                      'corporate_publication_recall_prefixes_gin_idx'
                    )
                ) = 2
              ) AS corporate_recall_indexes_valid,
              COALESCE(
                (
                  SELECT
                    vs.recall_ready_sync_run_id_text IS NOT NULL
                    AND vs.recall_ready_sync_run_id_text = vs.sync_run_id::text
                    AND NOT EXISTS (
                      SELECT 1
                      FROM patent.sync_run mr
                      WHERE mr.id <> vs.sync_run_id
                        AND mr.job_kind = 'MONTHLY_INCREMENTAL'
                        AND mr.status IN ('RUNNING', 'FAILED')
                        AND mr.heartbeat_at > COALESCE(vs.recall_published_at, vs.published_at)
                    )
                  FROM valid_sentinel vs
                  LIMIT 1
                ),
                false
              ) AS corporate_recall_gen_matched,
              (SELECT vs.sync_run_id::text FROM valid_sentinel vs LIMIT 1) AS active_sync_run_id,
              (
                SELECT COALESCE(vs.ready_started_at, vs.ready_finished_at, vs.published_at)
                FROM valid_sentinel vs
                LIMIT 1
              ) AS dict_built_at,
              COALESCE(
                (
                  SELECT COALESCE(vs.ready_started_at, vs.ready_finished_at, vs.published_at)
                    < ${NORMALIZER_KANA_HANGUL_FIX_CUTOFF_DATE}
                  FROM valid_sentinel vs
                  LIMIT 1
                ),
                false
              ) AS legacy_kana_hangul_dict
          `);

          const row = rows[0];
          const rawState = row?.state;
          const availability: PatentSubsetAvailability =
            rawState === 'ready' ||
            rawState === 'rebuilding' ||
            rawState === 'truncated_after_crash'
              ? rawState
              : 'empty_uninitialized';
          const researchTableExists = row?.research_table_exists === true;
          const researchSyncBlocking = row?.research_sync_blocking === true;
          const corporateRecallSchemaPresent = row?.corporate_recall_schema_present === true;
          const corporateRecallIndexesValid = row?.corporate_recall_indexes_valid === true;
          const corporateRecallGenMatched = row?.corporate_recall_gen_matched === true;
          const syncRunId =
            availability === 'ready' && typeof row?.active_sync_run_id === 'string' && row.active_sync_run_id
              ? row.active_sync_run_id
              : null;

          // 锁隔离（P0-3）：仅当首条查询已确认代次匹配且两个索引均有效时，才对 corporate_publication_recall 做单行存在性探测；
          // recall_ready_sync_run_id 为 NULL（未回填、离线刷新中或运维回退）时绝不引用该表，避免维护排他锁阻塞任何专利能力。
          let corporateRecallReady = false;
          if (
            availability === 'ready' &&
            corporateRecallSchemaPresent &&
            corporateRecallGenMatched &&
            corporateRecallIndexesValid
          ) {
            const recallProbe = await tx.$queryRaw<Array<{ ok: boolean }>>(
              Prisma.sql`
                SELECT EXISTS (
                  SELECT 1 FROM patent.corporate_publication_recall LIMIT 1
                ) AS ok
              `,
            );
            corporateRecallReady = recallProbe[0]?.ok === true;
          }

          let researchEvidence: PatentSubsetAvailabilitySnapshot['researchEvidence'] =
            researchSyncBlocking ? 'blocked' : 'unknown';
          if (availability === 'ready' && researchTableExists && !researchSyncBlocking) {
            // 先按研究主键限量，再一次性位图预读主表对应行，避免 64 次 LATERAL 单线程随机点查在冷机械盘触发 3s 超时。
            // 增量只刷新发生变化的主表行，故用文献自身的 synced_at，不用整库发布时间。
            const sample = await tx.$queryRaw<Array<{ publication_number: string; linked: boolean }>>(
              Prisma.sql`
                WITH r AS MATERIALIZED (
                  SELECT publication_number, synced_at FROM patent.publication_research
                  WHERE publication_number >= ${this.researchProbeStart}
                  ORDER BY publication_number LIMIT ${RESEARCH_PROBE_LIMIT}
                ),
                r_ids AS MATERIALIZED (
                  SELECT
                    ids[1:(cardinality(ids) / 2)] AS lo_ids,
                    ids[(cardinality(ids) / 2) + 1:2147483647] AS hi_ids
                  FROM (
                    SELECT ARRAY(SELECT publication_number FROM r ORDER BY publication_number) AS ids
                    OFFSET 0
                  ) s
                ),
                p AS MATERIALIZED (
                  SELECT publication_number, synced_at FROM patent.publication
                  WHERE publication_number = ANY((SELECT lo_ids FROM r_ids)::text[])
                     OR publication_number = ANY((SELECT hi_ids FROM r_ids)::text[])
                )
                SELECT r.publication_number, COALESCE(p.synced_at <= r.synced_at AND r.synced_at <@ ${researchSyncWindow}, false) AS linked
                FROM r
                LEFT JOIN p ON p.publication_number = r.publication_number
                ORDER BY r.publication_number
              `,
            );
            const linked = sample.find((item) => item.linked);
            this.researchProbeStart =
              linked?.publication_number ??
              (sample.length === RESEARCH_PROBE_LIMIT ? sample[sample.length - 1]!.publication_number : '');
            if (linked) researchEvidence = 'linked';
          }

          const rawBuiltAt = row?.dict_built_at ?? null;
          const dictionaryBuiltAtIso =
            rawBuiltAt instanceof Date
              ? rawBuiltAt.toISOString()
              : typeof rawBuiltAt === 'string' && rawBuiltAt
                ? new Date(rawBuiltAt).toISOString()
                : null;

          return {
            availability,
            staleRebuildAlert: row?.stale_alert === true,
            researchTableExists,
            researchReady: researchEvidence === 'linked',
            researchEvidence,
            corporateRecallReady,
            corporateRecallSliceInactiveAlert:
              availability === 'ready' &&
              corporateRecallSchemaPresent &&
              (!corporateRecallGenMatched || !corporateRecallIndexesValid),
            syncRunId,
            dictionaryBuiltAtIso,
            legacyKanaHangulDict: availability === 'ready' && row?.legacy_kana_hangul_dict === true,
          };
        },
        configurePatentBitmapRead,
      );

      if (result.staleRebuildAlert && now - this.lastStaleAlertAt >= ALERT_COOLDOWN_MS) {
        this.lastStaleAlertAt = now;
        this.logger.warn(
          'PATENT_SUBSET_REBUILD_STALE: active patent.sync_run newer than sentinel exceeded 30m heartbeat threshold',
        );
      }
      if (
        result.corporateRecallSliceInactiveAlert &&
        now - this.lastRecallSliceInactiveAlertAt >= ALERT_COOLDOWN_MS
      ) {
        this.lastRecallSliceInactiveAlertAt = now;
        this.logger.warn(
          'PATENT_CORPORATE_RECALL_SLICE_INACTIVE: corporate_publication_recall is unpopulated, rolled back, or stale relative to data_generation; serving base-table fallback until rebuild-patent-subset.mts --refresh-recall-slice-only completes',
        );
      }
      if (
        result.availability === 'truncated_after_crash' &&
        now - this.lastTruncatedAlertAt >= ALERT_COOLDOWN_MS
      ) {
        this.lastTruncatedAlertAt = now;
        this.logger.warn(
          'PATENT_SUBSET_TRUNCATED_AFTER_CRASH: core patent table empty or valid generation sentinel missing despite sync_run history; run rebuild-patent-subset.mts',
        );
      }

      const { corporateRecallSliceInactiveAlert: _ignoredInactiveAlert, ...snapshotFields } = result;
      const snapshot: PatentSubsetAvailabilitySnapshot = {
        ...snapshotFields,
        checkedAtIso: new Date(now).toISOString(),
      };
      this.cachedAvailability = {
        expiresAt: now + AVAILABILITY_TTL_MS,
        snapshot,
      };
      return snapshot;
    } catch (err) {
      if (isMissingSchemaOrTableError(err)) {
        this.logger.warn(
          'PATENT_SUBSET_SCHEMA_MISSING: patent schema/table absent; degrading to empty_uninitialized',
        );
        const snapshot: PatentSubsetAvailabilitySnapshot = {
          availability: 'empty_uninitialized',
          staleRebuildAlert: false,
          researchReady: false,
          researchEvidence: 'unknown',
          researchTableExists: false,
          corporateRecallReady: false,
          syncRunId: null,
          dictionaryBuiltAtIso: null,
          legacyKanaHangulDict: false,
          checkedAtIso: new Date(now).toISOString(),
        };
        this.cachedAvailability = {
          expiresAt: now + AVAILABILITY_TTL_MS,
          snapshot,
        };
        return snapshot;
      }

      this.logRateLimitedQueryError('checkAvailability', err);
      const snapshot: PatentSubsetAvailabilitySnapshot = {
        availability: 'degraded_query_error',
        staleRebuildAlert: false,
        researchReady: false,
        researchEvidence: 'unknown',
        researchTableExists: false,
        corporateRecallReady: false,
        syncRunId: null,
        dictionaryBuiltAtIso: null,
        legacyKanaHangulDict: false,
        checkedAtIso: new Date(now).toISOString(),
      };
      this.cachedAvailability = {
        expiresAt: now + AVAILABILITY_TTL_MS,
        snapshot,
      };
      return snapshot;
    }
  }

  /** 仅合并本实例正在执行的同条件读取，不跨查询完成时间复用结果或错误。 */
  private async readDownstreamRows(
    key: string,
    read: () => Promise<DownstreamRecallRow[]>,
  ): Promise<DownstreamRecallRow[]> {
    const pending = this.pendingDownstreamReads.get(key);
    if (pending) return structuredClone(await pending);

    const started = read();
    this.pendingDownstreamReads.set(key, started);
    try {
      return await started;
    } finally {
      if (this.pendingDownstreamReads.get(key) === started) this.pendingDownstreamReads.delete(key);
    }
  }

  /**
   * §6.2 能力 1：下游整机分类 + 零件关键词召回（先按分类前缀与关键词一次筛出文献，再套国家、主体与日期条件聚合排序 LIMIT；
   * 代表专利从同一命中集合按申请日/公开日取前 5 件，不再按企业回扫主表，研究行按主键查这些代表专利）。
   * 调用约定：仅限 Temporal activity 等异步路径调用；默认语句超时 30s，超时平稳降级。
   */
  async recallDownstreamOemCandidates(input: DownstreamOemRecallInput): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly truncated: boolean;
    readonly items: DownstreamOemCandidateItem[];
  }> {
    return this.executeRecallDownstreamOemCandidates(input, false);
  }

  private async executeRecallDownstreamOemCandidates(
    input: DownstreamOemRecallInput,
    forceBaseFallback: boolean,
  ): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly truncated: boolean;
    readonly items: DownstreamOemCandidateItem[];
  }> {
    const state = await this.checkAvailability(
      forceBaseFallback ? { bypassCache: true } : undefined,
    );
    if (state.availability !== 'ready') {
      return { availability: state.availability, truncated: false, items: [] };
    }

    const countries = [
      ...new Set(
        input.targetCountries
          .map((c) => normalizeQueryCountryCode(c))
          .filter((c): c is string => Boolean(c)),
      ),
    ];
    const downstreamPrefixes = normalizeQueryPrefixList(input.downstreamCpcPrefixes);
    if (countries.length === 0 || downstreamPrefixes.length === 0) {
      return { availability: 'ready', truncated: false, items: [] };
    }

    const minDate =
      input.minDate && input.minDate >= 18000101 ? Math.floor(input.minDate) : 20220101;
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
    // S4：为读侧非企业复核预留缓冲条数，避免过滤后返回少于 limit 却误报 truncated=true
    const fetchLimit = Math.min(limit + 25, 250);
    const tsQuery = buildSimpleTsQueryString(input.partKeywords ?? []);
    const useNarrowSlice = state.corporateRecallReady && !forceBaseFallback;

    const keywordClause = tsQuery
      ? Prisma.sql`AND to_tsvector('simple'::regconfig, coalesce(p.title_text, '') || ' ' || coalesce(p.title_original_text, '') || ' ' || coalesce(p.abstract_snippet, '')) @@ to_tsquery('simple'::regconfig, ${tsQuery})`
      : Prisma.empty;

    const researchFieldsSql = state.researchTableExists
      ? Prisma.sql`
          'research_top_terms', COALESCE(pr2.top_terms, '{}'::text[]),
          'research_similar_pubs', COALESCE(pr2.similar_pub_numbers, '{}'::text[])
        `
      : Prisma.sql`
          'research_top_terms', '{}'::text[],
          'research_similar_pubs', '{}'::text[]
        `;
    const hasDirectPubTid = Boolean(tsQuery) || !useNarrowSlice;
    const repPubIdsCteSql =
      !hasDirectPubTid || state.researchTableExists
        ? Prisma.sql`
            rep_pub_ids AS MATERIALIZED (
              SELECT
                ids[1:(cardinality(ids) / 2)] AS lo_ids,
                ids[(cardinality(ids) / 2) + 1:2147483647] AS hi_ids
              FROM (
                SELECT ARRAY(
                  SELECT DISTINCT r.publication_number
                  FROM rep_rows r
                  WHERE r.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE}
                  ORDER BY r.publication_number
                ) AS ids
                OFFSET 0
              ) s
            ),
          `
        : Prisma.empty;
    // 代表文献会跨候选重复，且第 6 篇（rn = 6）仅用于标记截断、不在返回列表中展示。
    // 仅对实际展示的前 5 篇（rn <= 5）按公开号去重并排序，拆为上下两半驱动 BitmapOr -> Bitmap Heap Scan，
    // 使主键索引页连续扫描后再按物理块号递增结合 effective_io_concurrency 异步预读堆页，消除索引与大堆表间来回同步寻道及第 6 篇无用随机读。
    // 只对研究行与文献元数据去重，原候选计数、截断布尔标记及每家的代表文献顺序不变。
    const researchRowsSql = state.researchTableExists
      ? Prisma.sql`
          rep_research AS MATERIALIZED (
            SELECT pr.publication_number, pr.top_terms, pr.similar_pub_numbers, pr.synced_at
            FROM patent.publication_research pr
            WHERE (
              pr.publication_number = ANY((SELECT lo_ids FROM rep_pub_ids)::text[])
              OR pr.publication_number = ANY((SELECT hi_ids FROM rep_pub_ids)::text[])
            )
              AND pr.synced_at <@ ${researchSyncWindow}
          ),
        `
      : Prisma.empty;
    const researchJoinSql = state.researchTableExists
      ? Prisma.sql`
          LEFT JOIN rep_research pr2
            ON sub.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE}
           AND pr2.publication_number = sub.publication_number
           AND pr2.synced_at >= pm.synced_at
        `
      : Prisma.empty;

    // 查询内代次围栏（P1-1）：在 5s 可用性缓存窗口内若发生置 NULL 回退、窄片 TRUNCATE、代次切换或旧版增量脚本并发，
    // 单查询内立即短路窄片扫描并吐出 -1 哨兵行，触发清缓存与基表回退重查，杜绝静默假零结果或过期切片透传。
    const recallFenceCteSql = useNarrowSlice
      ? Prisma.sql`
          recall_fence AS MATERIALIZED (
            SELECT (
              EXISTS (
                SELECT 1
                FROM patent.data_generation g
                JOIN patent.sync_run sr ON sr.id = g.sync_run_id
                WHERE g.singleton = true
                  AND g.recall_ready_sync_run_id IS NOT NULL
                  AND g.recall_ready_sync_run_id = g.sync_run_id
                  AND (${state.syncRunId}::uuid IS NULL OR g.sync_run_id = ${state.syncRunId}::uuid)
                  AND sr.status = 'SUCCEEDED'
                  AND sr.data_ready = true
                  AND sr.finished_at IS NOT NULL
                  AND g.snapshot_tag = sr.snapshot_tag
                  AND NOT EXISTS (
                    SELECT 1
                    FROM patent.sync_run ar
                    WHERE ar.status IN ('RUNNING', 'REBUILDING')
                      AND ar.clears_unlogged_data = true
                      AND ar.heartbeat_at >= clock_timestamp() - interval '30 minutes'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM patent.sync_run mr
                    WHERE mr.id <> g.sync_run_id
                      AND mr.job_kind = 'MONTHLY_INCREMENTAL'
                      AND mr.status IN ('RUNNING', 'FAILED')
                      AND mr.heartbeat_at > COALESCE(
                        NULLIF(to_jsonb(g)->>'recall_published_at', '')::timestamptz,
                        g.published_at
                      )
                  )
              )
              AND EXISTS (SELECT 1 FROM patent.corporate_publication_recall LIMIT 1)
              AND (
                SELECT COUNT(*)::int
                FROM pg_index ix
                JOIN pg_class i ON i.oid = ix.indexrelid
                WHERE ix.indrelid = to_regclass('patent.corporate_publication_recall')
                  AND ix.indisvalid
                  AND i.relname IN (
                    'corporate_publication_recall_country_idx',
                    'corporate_publication_recall_prefixes_gin_idx'
                  )
              ) = 2
            ) AS fence_ok
          ),
        `
      : Prisma.empty;

    // 1) 无关键词 + 窄片就绪：直接并行扫目标国物理聚簇区段（OFFSET 0 保持无 SubLink 并行扫描，外层 One-Time Filter 守住围栏）。
    // 2) 含关键词（按双侧选择率自适应走更低 I/O 路径）：
    //    - 先经惰性物化流 fts_stream + fts_probe 仅拉取至多 65 行（无顶层 ORDER BY，避免拉满全库宽表堆页；同时杜绝 LIMIT 诱发主表 Seq Scan）：
    //      * 高选择性或零命中关键词（<= 64 篇）：直接按有序主键点查 publication_assignee -> assignee_dict，窄片 0 块读取（保持 CE-5）；
    //    - 宽泛关键词（> 64 篇，如 seal）：先顺序扫目标国窄片 slice_hits（与并发同国无关键词查询共享 shared_buffers）：
    //      * 目标国窄片去重文献 <= 12,288 篇（如 DE_F16J / LU_B60）：走 BitmapAnd(BitmapOr(publication_pkey), title_abstract_fts_gin)
    //        在内存先对窄片文献位图与已热 FTS GIN 位图求交，仅回表预读最终同时满足目标国窄片与全文匹配的百余至千级堆页，
    //        避免跨全库读取上万块非目标国/超期宽表堆页并消除混合并发下的随机读磁头饥饿；
    //      * 超大跨国宽类窄片（> 12,288 篇）：无缝续读已初始化的 fts_stream 与已物化 slice_hits 做 Hash Join，零重复扫索引或窄片。
    // 3) 全部路径统一将标题、主分类、状态等宽展示列推迟至最终 Top-N 实际展示代表文献（rn <= 5）一次性读取，并在最终复核主体准入与目标国。
    const pubHitsCteSql = useNarrowSlice
      ? tsQuery
        ? Prisma.sql`
            ${recallFenceCteSql}
            fts_stream AS MATERIALIZED (
              SELECT
                p.publication_number,
                p.ctid AS pub_tid,
                COALESCE(NULLIF(btrim(p.family_id), ''), p.publication_number) AS family_key,
                COALESCE(
                  p.filing_date >= ${minDate}
                  OR (p.filing_date IS NULL AND p.publication_date >= ${minDate}),
                  false
                ) AS pub_date_ok
              FROM patent.publication p
              WHERE (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
                ${keywordClause}
                AND (SELECT fence_ok FROM recall_fence)
            ),
            fts_probe AS MATERIALIZED (
              SELECT
                f.publication_number,
                f.pub_tid,
                f.family_key,
                f.pub_date_ok
              FROM fts_stream f
              WHERE (SELECT fence_ok FROM recall_fence)
              LIMIT ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD + 1}
            ),
            slice_hits AS MATERIALIZED (
              SELECT
                rs.assignee_dict_id,
                rs.recent_pub_count,
                rs.filing_date,
                rs.publication_date,
                rs.publication_number,
                rs.family_key,
                rs.pub_date_ok
              FROM (
                SELECT
                  r.assignee_dict_id,
                  r.recent_pub_count,
                  r.pa_filing_date AS filing_date,
                  r.pa_publication_date AS publication_date,
                  r.publication_number,
                  r.family_key,
                  COALESCE(
                    r.pub_filing_date >= ${minDate}
                    OR (r.pub_filing_date IS NULL AND r.pub_publication_date >= ${minDate}),
                    false
                  ) AS pub_date_ok
                FROM patent.corporate_publication_recall r
                WHERE r.effective_country = ANY(${countries}::text[])
                  AND r.all_prefixes && ${downstreamPrefixes}::text[]
                  AND (r.pa_filing_date >= ${minDate} OR (r.pa_filing_date IS NULL AND r.pa_publication_date >= ${minDate}))
                OFFSET 0
              ) rs
              WHERE (SELECT fence_ok FROM recall_fence)
                AND EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
            ),
            slice_pub_ids AS MATERIALIZED (
              SELECT
                (cardinality(ids) > 0 AND cardinality(ids) <= ${SLICE_BITMAP_FTS_THRESHOLD}) AS use_slice_fts,
                (cardinality(ids) > ${SLICE_BITMAP_FTS_THRESHOLD}) AS use_full_fts,
                CASE
                  WHEN cardinality(ids) > 0 AND cardinality(ids) <= ${SLICE_BITMAP_FTS_THRESHOLD}
                  THEN ids[1:(cardinality(ids) / 2)]
                  ELSE '{}'::text[]
                END AS lo_ids,
                CASE
                  WHEN cardinality(ids) > 0 AND cardinality(ids) <= ${SLICE_BITMAP_FTS_THRESHOLD}
                  THEN ids[(cardinality(ids) / 2) + 1:2147483647]
                  ELSE '{}'::text[]
                END AS hi_ids,
                '0'::text AS impossible_hi,
                ''::text AS impossible_lo
              FROM (
                SELECT ARRAY(
                  SELECT DISTINCT r.publication_number
                  FROM slice_hits r
                  ORDER BY r.publication_number
                  LIMIT ${SLICE_BITMAP_FTS_THRESHOLD + 1}
                ) AS ids
                OFFSET 0
              ) s
            ),
            slice_fts_pub_hits AS MATERIALIZED (
              SELECT
                s.publication_number,
                s.pub_tid
              FROM (
                SELECT
                  p.publication_number,
                  p.ctid AS pub_tid
                FROM patent.publication p
                WHERE (
                  p.publication_number = ANY((SELECT lo_ids FROM slice_pub_ids)::text[])
                  OR p.publication_number = ANY((SELECT hi_ids FROM slice_pub_ids)::text[])
                  OR (
                    p.publication_number > (SELECT impossible_hi FROM slice_pub_ids)
                    AND p.publication_number < (SELECT impossible_lo FROM slice_pub_ids)
                  )
                )
                  ${keywordClause}
                OFFSET 0
              ) s
              WHERE (SELECT fence_ok FROM recall_fence)
                AND EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (SELECT use_slice_fts FROM slice_pub_ids)
            ),
            pub_hits AS MATERIALIZED (
              SELECT
                pa.assignee_dict_id,
                d.recent_pub_count,
                pa.filing_date,
                pa.publication_date,
                f.publication_number,
                f.pub_tid,
                f.family_key,
                f.pub_date_ok
              FROM (
                SELECT *
                FROM fts_probe
                ORDER BY publication_number
                LIMIT ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD}
              ) f
              JOIN patent.publication_assignee pa
                ON pa.publication_number = f.publication_number
              JOIN patent.assignee_dict d
                ON d.id = pa.assignee_dict_id
              WHERE (SELECT fence_ok FROM recall_fence)
                AND NOT EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (pa.filing_date >= ${minDate} OR (pa.filing_date IS NULL AND pa.publication_date >= ${minDate}))
                AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
                AND d.entity_kind IN ('corporate', 'ip_holding_shell')
                AND d.is_natural_person = false
                AND d.shell_unresolved = false
              UNION ALL
              SELECT
                rs.assignee_dict_id,
                rs.recent_pub_count,
                rs.filing_date,
                rs.publication_date,
                rs.publication_number,
                f.pub_tid,
                rs.family_key,
                rs.pub_date_ok
              FROM slice_hits rs
              JOIN slice_fts_pub_hits f
                ON f.publication_number = rs.publication_number
              WHERE (SELECT fence_ok FROM recall_fence)
                AND EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (SELECT use_slice_fts FROM slice_pub_ids)
              UNION ALL
              SELECT
                rs.assignee_dict_id,
                rs.recent_pub_count,
                rs.filing_date,
                rs.publication_date,
                rs.publication_number,
                f.pub_tid,
                rs.family_key,
                rs.pub_date_ok
              FROM slice_hits rs
              JOIN fts_stream f
                ON f.publication_number = rs.publication_number
              WHERE (SELECT fence_ok FROM recall_fence)
                AND EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (SELECT use_full_fts FROM slice_pub_ids)
            )
          `
        : Prisma.sql`
            ${recallFenceCteSql}
            pub_hits AS MATERIALIZED (
              SELECT
                rs.assignee_dict_id,
                rs.recent_pub_count,
                rs.filing_date,
                rs.publication_date,
                rs.publication_number,
                rs.family_key,
                rs.pub_date_ok
              FROM (
                SELECT
                  r.assignee_dict_id,
                  r.recent_pub_count,
                  r.pa_filing_date AS filing_date,
                  r.pa_publication_date AS publication_date,
                  r.publication_number,
                  r.family_key,
                  COALESCE(
                    r.pub_filing_date >= ${minDate}
                    OR (r.pub_filing_date IS NULL AND r.pub_publication_date >= ${minDate}),
                    false
                  ) AS pub_date_ok
                FROM patent.corporate_publication_recall r
                WHERE r.effective_country = ANY(${countries}::text[])
                  AND r.all_prefixes && ${downstreamPrefixes}::text[]
                  AND (r.pa_filing_date >= ${minDate} OR (r.pa_filing_date IS NULL AND r.pa_publication_date >= ${minDate}))
                OFFSET 0
              ) rs
              WHERE (SELECT fence_ok FROM recall_fence)
            )
          `
      : tsQuery
        ? Prisma.sql`
            fts_stream AS MATERIALIZED (
              SELECT
                p.publication_number,
                p.ctid AS pub_tid,
                COALESCE(NULLIF(btrim(p.family_id), ''), p.publication_number) AS family_key,
                COALESCE(
                  p.filing_date >= ${minDate}
                  OR (p.filing_date IS NULL AND p.publication_date >= ${minDate}),
                  false
                ) AS pub_date_ok
              FROM patent.publication p
              WHERE (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
                ${keywordClause}
            ),
            fts_probe AS MATERIALIZED (
              SELECT
                f.publication_number,
                f.pub_tid,
                f.family_key,
                f.pub_date_ok
              FROM fts_stream f
              LIMIT ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD + 1}
            ),
            eligible_assignees AS MATERIALIZED (
              SELECT
                d.id,
                d.recent_pub_count
              FROM patent.assignee_dict d
              WHERE EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
                AND d.entity_kind IN ('corporate', 'ip_holding_shell')
                AND d.is_natural_person = false
                AND d.shell_unresolved = false
            ),
            pub_hits AS MATERIALIZED (
              SELECT
                pa.assignee_dict_id,
                d.recent_pub_count,
                pa.filing_date,
                pa.publication_date,
                f.publication_number,
                f.pub_tid,
                f.family_key,
                f.pub_date_ok
              FROM (
                SELECT *
                FROM fts_probe
                ORDER BY publication_number
                LIMIT ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD}
              ) f
              JOIN patent.publication_assignee pa
                ON pa.publication_number = f.publication_number
              JOIN patent.assignee_dict d
                ON d.id = pa.assignee_dict_id
              WHERE NOT EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (pa.filing_date >= ${minDate} OR (pa.filing_date IS NULL AND pa.publication_date >= ${minDate}))
                AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
                AND d.entity_kind IN ('corporate', 'ip_holding_shell')
                AND d.is_natural_person = false
                AND d.shell_unresolved = false
              UNION ALL
              SELECT
                pa.assignee_dict_id,
                ea.recent_pub_count,
                pa.filing_date,
                pa.publication_date,
                f.publication_number,
                f.pub_tid,
                f.family_key,
                f.pub_date_ok
              FROM (SELECT * FROM fts_stream ORDER BY publication_number) f
              JOIN patent.publication_assignee pa
                ON pa.publication_number = f.publication_number
              JOIN eligible_assignees ea
                ON ea.id = pa.assignee_dict_id + 0
              WHERE EXISTS (SELECT 1 FROM fts_probe OFFSET ${KEYWORD_DIRECT_PK_PROBE_THRESHOLD} LIMIT 1)
                AND (pa.filing_date >= ${minDate} OR (pa.filing_date IS NULL AND pa.publication_date >= ${minDate}))
            )
          `
        : Prisma.sql`
            eligible_assignees AS MATERIALIZED (
              SELECT
                d.id,
                d.recent_pub_count
              FROM patent.assignee_dict d
              WHERE COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
                AND d.entity_kind IN ('corporate', 'ip_holding_shell')
                AND d.is_natural_person = false
                AND d.shell_unresolved = false
            ),
            raw_pub_hits AS MATERIALIZED (
              SELECT
                s.publication_number,
                s.pub_tid,
                s.family_key,
                s.pub_date_ok
              FROM (
                SELECT
                  p.publication_number,
                  p.ctid AS pub_tid,
                  COALESCE(NULLIF(btrim(p.family_id), ''), p.publication_number) AS family_key,
                  COALESCE(
                    p.filing_date >= ${minDate}
                    OR (p.filing_date IS NULL AND p.publication_date >= ${minDate}),
                    false
                  ) AS pub_date_ok
                FROM patent.publication p
                WHERE (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
                OFFSET 0
              ) s
              WHERE EXISTS (SELECT 1 FROM eligible_assignees LIMIT 1)
            ),
            pub_hits AS MATERIALIZED (
              SELECT
                pa.assignee_dict_id,
                ea.recent_pub_count,
                pa.filing_date,
                pa.publication_date,
                h.publication_number,
                h.pub_tid,
                h.family_key,
                h.pub_date_ok
              FROM raw_pub_hits h
              JOIN patent.publication_assignee pa
                ON pa.publication_number = h.publication_number
              JOIN eligible_assignees ea
                ON ea.id = pa.assignee_dict_id + 0
              WHERE (pa.filing_date >= ${minDate} OR (pa.filing_date IS NULL AND pa.publication_date >= ${minDate}))
            )
          `;

    const repRowPubTidSelectSql = hasDirectPubTid ? Prisma.sql`m.pub_tid,` : Prisma.empty;
    const repPubMetaWhereSql = hasDirectPubTid
      ? Prisma.sql`p.ctid = ANY(ARRAY(SELECT DISTINCT r.pub_tid FROM rep_rows r WHERE r.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE} ORDER BY r.pub_tid))`
      : Prisma.sql`
          p.publication_number = ANY((SELECT lo_ids FROM rep_pub_ids)::text[])
          OR p.publication_number = ANY((SELECT hi_ids FROM rep_pub_ids)::text[])
        `;

    const finalFenceFilterSql = useNarrowSlice
      ? Prisma.sql`AND (SELECT fence_ok FROM recall_fence)`
      : Prisma.empty;
    const fenceStaleUnionSql = useNarrowSlice
      ? Prisma.sql`
          UNION ALL
          SELECT
            -1::bigint AS assignee_id,
            ''::text AS name_norm,
            '{}'::text[] AS raw_name_variants,
            ''::text AS effective_country,
            'corporate'::text AS entity_kind,
            0::int AS total_pub_count,
            0::int AS a1_pub_count,
            '{}'::text[] AS top_cpc_codes,
            '{}'::jsonb AS primary_cpc_prefix_counts,
            0::int AS matched_pub_count,
            0::int AS matched_family_count,
            false AS reps_truncated,
            '[]'::jsonb AS rep_pubs
          WHERE NOT (SELECT fence_ok FROM recall_fence)
        `
      : Prisma.empty;

    try {
      const timeoutMs = resolveEffectiveStatementTimeoutMs(
        PATENT_QUERY_TIMEOUTS_MS.downstreamRecall, input.statementTimeoutMs,
      );
      // 共享的只有公共专利原始行。同行占比等调用方派生字段在各自的映射阶段计算。
      const key = JSON.stringify([
        state.syncRunId, state.dictionaryBuiltAtIso, useNarrowSlice, state.researchTableExists, state.researchEvidence,
        [...countries].sort(), [...downstreamPrefixes].sort(), minDate, fetchLimit, tsQuery, timeoutMs,
      ]);
      const rows = await this.readDownstreamRows(key, () => this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.downstreamRecall,
        timeoutMs,
        (tx) =>
          tx.$queryRaw<DownstreamRecallRow[]>(Prisma.sql`
            WITH ${pubHitsCteSql},
            top_candidates AS (
              SELECT
                m.assignee_dict_id AS assignee_id,
                m.recent_pub_count,
                (COUNT(DISTINCT m.publication_number) FILTER (WHERE m.pub_date_ok))::int AS matched_pub_count,
                (COUNT(DISTINCT m.family_key) FILTER (WHERE m.pub_date_ok))::int AS matched_family_count
              FROM pub_hits m
              GROUP BY m.assignee_dict_id, m.recent_pub_count
              HAVING bool_or(m.pub_date_ok)
              ORDER BY matched_family_count DESC, matched_pub_count DESC, m.recent_pub_count DESC, m.assignee_dict_id ASC
              LIMIT ${fetchLimit}
            ),
            rep_rows AS (
              -- 代表专利：每家候选按关联表申请日、公开日、公开号倒序取前 6 条（第 6 条只用于判断截断）。
              SELECT ranked.*
              FROM (
                SELECT
                  m.assignee_dict_id,
                  m.publication_number,
                  ${repRowPubTidSelectSql}
                  m.filing_date,
                  m.publication_date,
                  row_number() OVER (
                    PARTITION BY m.assignee_dict_id
                    ORDER BY m.filing_date DESC NULLS LAST, m.publication_date DESC NULLS LAST, m.publication_number DESC
                  ) AS rn
                FROM pub_hits m
                WHERE m.assignee_dict_id IN (SELECT tc.assignee_id FROM top_candidates tc)
              ) ranked
              WHERE ranked.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE + 1}
            ),
            ${repPubIdsCteSql}
            rep_pub_meta AS MATERIALIZED (
              SELECT
                p.publication_number,
                p.synced_at,
                p.title_text,
                COALESCE(p.primary_cpc_codes[1], p.cpc_codes[1]) AS primary_cpc,
                p.entity_status,
                p.pct_number
              FROM patent.publication p
              WHERE ${repPubMetaWhereSql}
            ),
            ${researchRowsSql}
            reps AS (
              SELECT
                sub.assignee_dict_id AS assignee_id,
                bool_or(sub.rn > ${MAX_REP_PATENTS_PER_CANDIDATE}) AS reps_truncated,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'publication_number', sub.publication_number,
                      'title_text', pm.title_text,
                      'filing_date', sub.filing_date,
                      'publication_date', sub.publication_date,
                      'primary_cpc', pm.primary_cpc,
                      'entity_status', pm.entity_status,
                      'pct_number', pm.pct_number,
                      ${researchFieldsSql}
                    )
                    ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
                  ) FILTER (WHERE sub.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE}),
                  '[]'::jsonb
                ) AS rep_pubs
              FROM rep_rows sub
              LEFT JOIN rep_pub_meta pm
                ON sub.rn <= ${MAX_REP_PATENTS_PER_CANDIDATE}
               AND pm.publication_number = sub.publication_number
              ${researchJoinSql}
              WHERE sub.rn > ${MAX_REP_PATENTS_PER_CANDIDATE} OR pm.publication_number IS NOT NULL
              GROUP BY sub.assignee_dict_id
            ),
            rep_assignee_ids AS MATERIALIZED (
              SELECT
                ids[1:(cardinality(ids) / 2)] AS lo_ids,
                ids[(cardinality(ids) / 2) + 1:2147483647] AS hi_ids
              FROM (
                SELECT ARRAY(
                  SELECT tc.assignee_id
                  FROM top_candidates tc
                  ORDER BY tc.assignee_id
                ) AS ids
                OFFSET 0
              ) s
            ),
            rep_assignees AS MATERIALIZED (
              SELECT
                d.id,
                d.name_norm,
                d.raw_name_variants,
                COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
                d.entity_kind,
                d.total_pub_count,
                d.a1_pub_count,
                d.top_cpc_codes,
                d.primary_cpc_prefix_counts,
                d.is_natural_person,
                d.shell_unresolved
              FROM patent.assignee_dict d
              WHERE d.id = ANY((SELECT lo_ids FROM rep_assignee_ids)::bigint[])
                 OR d.id = ANY((SELECT hi_ids FROM rep_assignee_ids)::bigint[])
            ),
            qualified_results AS (
              SELECT
                d.id AS assignee_id,
                d.name_norm,
                d.raw_name_variants,
                d.effective_country,
                d.entity_kind,
                d.total_pub_count,
                d.a1_pub_count,
                d.top_cpc_codes,
                d.primary_cpc_prefix_counts,
                tc.matched_pub_count,
                tc.matched_family_count,
                COALESCE(reps.reps_truncated, false) AS reps_truncated,
                COALESCE(reps.rep_pubs, '[]'::jsonb) AS rep_pubs
              FROM top_candidates tc
              JOIN rep_assignees d ON d.id = tc.assignee_id
              LEFT JOIN reps ON reps.assignee_id = tc.assignee_id
              WHERE d.entity_kind IN ('corporate', 'ip_holding_shell')
                AND d.is_natural_person = false
                AND d.shell_unresolved = false
                AND d.effective_country = ANY(${countries}::text[])
                ${finalFenceFilterSql}
              ORDER BY tc.matched_family_count DESC, tc.matched_pub_count DESC, tc.recent_pub_count DESC, tc.assignee_id ASC
            )
            SELECT * FROM qualified_results
            ${fenceStaleUnionSql}
          `),
        useNarrowSlice ? configurePatentNarrowRecallRead : configurePatentBitmapRead,
      ));

      if (useNarrowSlice && rows.some((r) => BigInt(r.assignee_id) < 0n)) {
        if (this.cachedAvailability?.snapshot.corporateRecallReady) {
          this.clearAvailabilityCache();
        }
        return this.executeRecallDownstreamOemCandidates(input, true);
      }

      const filteredRows = rows.filter(
        (r) =>
          !isNonCorporateAssigneeCandidate(
            r.name_norm,
            r.raw_name_variants,
            r.effective_country,
            undefined,
            r.total_pub_count,
          ).isNonCorporate,
      );
      const truncated = filteredRows.length > limit || (rows.length >= fetchLimit && filteredRows.length === limit);
      const visibleRows = filteredRows.slice(0, limit);
      const upstreamPrefixes = input.upstreamCompetitorCpcPrefixes ?? [];

      const items: DownstreamOemCandidateItem[] = visibleRows.map((r) => {
        const repsAll = Array.isArray(r.rep_pubs) ? r.rep_pubs : [];
        const repsTruncated = Boolean(r.reps_truncated) || repsAll.length > MAX_REP_PATENTS_PER_CANDIDATE;
        const repsSliced = repsAll.slice(0, MAX_REP_PATENTS_PER_CANDIDATE);
        const representativePublications = repsSliced.map(
          (item: Record<string, unknown>) => {
            const pubNo = String(item.publication_number ?? '');
            const primaryCpc =
              typeof item.primary_cpc === 'string' && item.primary_cpc
                ? item.primary_cpc
                : null;
            return {
              publicationNumber: pubNo,
              title: typeof item.title_text === 'string' ? item.title_text : null,
              filingDate: typeof item.filing_date === 'number' ? item.filing_date : null,
              publicationDate:
                typeof item.publication_date === 'number' ? item.publication_date : null,
              googlePatentsUrl: toGooglePatentsUrl(pubNo),
              primaryCpc,
              primaryCpcSubclassTitle: primaryCpc
                ? (lookupOfficialCpcTitle(primaryCpc)?.titleFull ?? null)
                : null,
              entityStatus:
                typeof item.entity_status === 'string' && item.entity_status
                  ? item.entity_status
                  : null,
              pctNumber:
                typeof item.pct_number === 'string' && item.pct_number
                  ? item.pct_number
                  : null,
              researchTopTerms: toStringArray(item.research_top_terms),
              researchSimilarPubNumbers: toStringArray(item.research_similar_pubs),
            };
          },
        );

        const a1Ratio =
          r.total_pub_count > 0
            ? Number(Math.min(1, r.a1_pub_count / r.total_pub_count).toFixed(4))
            : 0;
        const topCpcCodes = (r.top_cpc_codes ?? []).slice(0, 12);

        return {
          assigneeDictId: Number(r.assignee_id),
          assigneeName: r.raw_name_variants[0] ?? r.name_norm,
          nameNorm: r.name_norm,
          effectiveCountry: r.effective_country,
          entityKind: r.entity_kind,
          matchedPatentCount: r.matched_pub_count,
          matchedFamilyCount: r.matched_family_count,
          a1Ratio,
          upstreamPrimaryRatio: computeUpstreamPrimaryRatio(
            r.primary_cpc_prefix_counts,
            r.total_pub_count,
            upstreamPrefixes,
          ),
          topCpcCodes,
          topCpcSubclasses: describeCpcCodesWithOfficialTitles(topCpcCodes, 8),
          representativePublicationsTruncated: repsTruncated,
          representativePublications,
        };
      });

      return { availability: 'ready', truncated, items };
    } catch (err) {
      if (useNarrowSlice && isLockNotAvailableError(err)) {
        if (this.cachedAvailability?.snapshot.corporateRecallReady) {
          this.clearAvailabilityCache();
        }
        return this.executeRecallDownstreamOemCandidates(input, true);
      }
      this.logRateLimitedQueryError('recallDownstreamOemCandidates', err);
      return { availability: 'degraded_query_error', truncated: false, items: [] };
    }
  }

  /**
   * §6.2 能力 2：标杆零部件品牌专利池定位（联合近 5 年主表与 2017–2021 benchmark_anchor）。
   * 调用约定：仅限 Temporal activity 等异步路径调用；默认语句超时 25s，超时平稳降级。
   */
  async locateBenchmarkBrandPool(
    input: BenchmarkBrandPoolInput,
  ): Promise<BenchmarkBrandPoolResult> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return {
        availability: state.availability,
        truncated: false,
        assigneeDictIds: [],
        matchedAssignees: [],
        publicationNumbers: [],
        familyIds: [],
      };
    }

    const normalizedBrands = input.brandNames
      .map((b) => b.trim())
      .filter(Boolean)
      .map((b) => normalizePatentAssignee(b));
    if (normalizedBrands.length === 0) {
      return {
        availability: 'ready',
        truncated: false,
        assigneeDictIds: [],
        matchedAssignees: [],
        publicationNumbers: [],
        familyIds: [],
      };
    }

    const norms = [
      ...new Set(
        normalizedBrands.flatMap((b) => [
          b.nameNorm,
          ...(b.nameNormAsciiFold ? [b.nameNormAsciiFold] : []),
          ...b.aliasNorms,
        ]),
      ),
    ];
    const stems = [...new Set(normalizedBrands.map((b) => b.groupBrandStem))];
    const countries = [
      ...new Set(
        (input.brandCountries ?? [])
          .map((c) => normalizeQueryCountryCode(c))
          .filter((c): c is string => Boolean(c)),
      ),
    ];

    const countryFilter =
      countries.length > 0
        ? Prisma.sql`AND (d.resolved_country = ANY(${countries}::text[]) OR d.inferred_operating_country = ANY(${countries}::text[]))`
        : Prisma.empty;
    const cpcPrefixes = normalizeQueryPrefixList(input.cpcPrefixes ?? []);
    const maxPubs = Math.min(
      Math.max(Math.floor(input.limitPublications ?? 5_000), 1),
      25_000,
    );

    try {
      return await this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.benchmarkBrandPool,
        input.statementTimeoutMs,
        async (tx) => {
          const assigneeRows = await tx.$queryRaw<
            Array<{
              id: bigint;
              name_norm: string;
              resolved_country: string;
              raw_name_variants: string[];
            }>
          >(Prisma.sql`
            SELECT d.id, d.name_norm, d.resolved_country, d.raw_name_variants
            FROM patent.assignee_dict d
            WHERE d.is_natural_person = false
              AND d.entity_kind IN ('corporate', 'ip_holding_shell')
              AND (
                d.name_norm = ANY(${norms}::text[])
                OR d.name_norm_ascii_fold = ANY(${norms}::text[])
                OR d.group_brand_stem = ANY(${stems}::text[])
              )
              ${countryFilter}
            ORDER BY
              CASE WHEN d.name_norm = ANY(${norms}::text[]) OR d.name_norm_ascii_fold = ANY(${norms}::text[]) THEN 0 ELSE 1 END ASC,
              d.total_pub_count DESC,
              d.id ASC
            LIMIT 101
          `);

          let truncated = assigneeRows.length > 100;
          const visibleAssignees = truncated ? assigneeRows.slice(0, 100) : assigneeRows;
          const assigneeIds = visibleAssignees.map((r) => Number(r.id));
          const assigneeBigInts = visibleAssignees.map((r) => r.id);

          const pubSet = new Set<string>();
          const famSet = new Set<string>();

          if (assigneeBigInts.length > 0) {
            // 先去重标杆的公开号。限制分类时独立筛选文献，避免对每条关联随机回查主表。
            // 未限制分类时保留按主键查文献的路径，不物化全部文献。
            const publications = cpcPrefixes.length > 0
              ? Prisma.sql`(
                  SELECT publication_number, family_id FROM patent.publication
                  WHERE cpc_prefixes && ${cpcPrefixes}::text[] OR ipc_prefixes && ${cpcPrefixes}::text[]
                  OFFSET 0
                )`
              : Prisma.sql`patent.publication`;
            const mainPubs = await tx.$queryRaw<
              Array<{ publication_number: string; family_id: string | null }>
            >(Prisma.sql`
              WITH selected AS MATERIALIZED (
                SELECT DISTINCT publication_number
                FROM patent.publication_assignee
                WHERE assignee_dict_id = ANY(${assigneeBigInts}::bigint[])
              )
              SELECT p.publication_number, p.family_id
              FROM selected JOIN ${publications} p USING (publication_number)
              ORDER BY p.publication_number DESC
              LIMIT ${maxPubs + 1}
            `);
            if (mainPubs.length > maxPubs) truncated = true;
            for (const row of mainPubs.slice(0, maxPubs)) {
              pubSet.add(row.publication_number);
              if (row.family_id) famSet.add(row.family_id);
            }
          }

          const cpcAnchorFilter =
            cpcPrefixes.length > 0
              ? Prisma.sql`AND ba.cpc_prefixes && ${cpcPrefixes}::text[]`
              : Prisma.empty;

          const anchorClause =
            assigneeBigInts.length > 0
              ? Prisma.sql`(ba.assignee_norms && ${norms}::text[] OR ba.assignee_dict_ids && ${assigneeBigInts}::bigint[])`
              : Prisma.sql`(ba.assignee_norms && ${norms}::text[])`;

          const anchorPubs = await tx.$queryRaw<
            Array<{ publication_number: string; family_id: string | null }>
          >(Prisma.sql`
            SELECT ba.publication_number, ba.family_id
            FROM patent.benchmark_anchor ba
            WHERE ${anchorClause}
              ${cpcAnchorFilter}
            ORDER BY ba.publication_number DESC
            LIMIT ${maxPubs + 1}
          `);
          if (anchorPubs.length > maxPubs) truncated = true;
          for (const row of anchorPubs.slice(0, maxPubs)) {
            pubSet.add(row.publication_number);
            if (row.family_id) famSet.add(row.family_id);
          }

          return {
            availability: 'ready',
            truncated,
            assigneeDictIds: assigneeIds,
            matchedAssignees: visibleAssignees.map((r) => ({
              id: Number(r.id),
              nameNorm: r.name_norm,
              resolvedCountry: r.resolved_country,
              rawName: r.raw_name_variants[0] ?? r.name_norm,
            })),
            publicationNumbers: [...pubSet],
            familyIds: [...famSet],
          };
        },
        cpcPrefixes.length ? configurePatentBitmapRead : undefined,
      );
    } catch (err) {
      this.logRateLimitedQueryError('locateBenchmarkBrandPool', err);
      return {
        availability: 'degraded_query_error',
        truncated: false,
        assigneeDictIds: [],
        matchedAssignees: [],
        publicationNumbers: [],
        familyIds: [],
      };
    }
  }

  /**
   * §6.2 能力 3：前向引证反查与引证来源分列计数。
   * 调用约定：仅限 Temporal activity 等异步路径调用；默认语句超时 30s，超时平稳降级。
   */
  async findForwardCitationBuyers(input: ForwardCitationBuyerInput): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly truncated: boolean;
    readonly items: ForwardCitationBuyerItem[];
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return { availability: state.availability, truncated: false, items: [] };
    }

    const citedPubs = input.citedPublicationNumbers
      .map((p) => p.trim())
      .filter(Boolean);
    if (citedPubs.length === 0) {
      return { availability: 'ready', truncated: false, items: [] };
    }

    const minDate =
      input.citingMinDate && input.citingMinDate >= 18000101
        ? Math.floor(input.citingMinDate)
        : 20230101;
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
    // S4：为读侧非企业复核预留缓冲条数，避免过滤后返回少于 limit 却误报 truncated=true
    const fetchLimit = Math.min(limit + 25, 250);
    const countries = [
      ...new Set(
        (input.targetCountries ?? [])
          .map((c) => normalizeQueryCountryCode(c))
          .filter((c): c is string => Boolean(c)),
      ),
    ];

    try {
      // S9：过滤非法/非整数 ID 并在 try 内转换 BigInt，严禁向调用方抛 RangeError
      const excludeIds = (input.excludeAssigneeDictIds ?? [])
        .filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
        .map((id) => BigInt(id));

      const countryClause =
        countries.length > 0
          ? Prisma.sql`AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])`
          : Prisma.empty;
      const excludeClause =
        excludeIds.length > 0
          ? Prisma.sql`AND NOT (d.id = ANY(${excludeIds}::bigint[]))`
          : Prisma.empty;

      const citingResearchFieldSql = state.researchTableExists
        ? Prisma.sql`'citingResearchTopTerms', COALESCE(pr.top_terms, '{}'::text[])`
        : Prisma.sql`'citingResearchTopTerms', '{}'::text[]`;
      const citingResearchJoinSql = state.researchTableExists
        ? Prisma.sql`
            LEFT JOIN patent.publication_research pr
              ON pr.publication_number = p.publication_number
             AND pr.synced_at >= p.synced_at AND pr.synced_at <@ ${researchSyncWindow}
          `
        : Prisma.empty;

      const buyerRows = await this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.forwardCitationBuyers,
        input.statementTimeoutMs,
        (tx) =>
          tx.$queryRaw<
            Array<{
              assignee_id: bigint;
              name_norm: string;
              raw_name_variants: string[];
              effective_country: string;
              entity_kind: PatentEntityKind;
              total_pub_count: number;
              applicant_cnt: number;
              examiner_cnt: number;
              unknown_cnt: number;
              citation_details: unknown;
            }>
          >(Prisma.sql`
            WITH cited_targets AS (
              SELECT DISTINCT pub_no
              FROM unnest(${citedPubs}::text[]) AS t(pub_no)
            ),
            raw_edges AS MATERIALIZED (
              SELECT
                ce.citing_publication_number,
                ce.cited_publication_number,
                ce.citation_origin,
                ce.citing_publication_date
              FROM cited_targets ct
              JOIN patent.citation_edge ce
                ON ce.cited_publication_number = ct.pub_no
               AND ce.citing_publication_date >= ${minDate}
            ),
            distinct_citing AS (
              SELECT DISTINCT citing_publication_number
              FROM raw_edges
            ),
            eligible_citing_assignees AS (
              SELECT dc.citing_publication_number, pa.assignee_dict_id
              FROM distinct_citing dc
              JOIN LATERAL (
                SELECT pa_inner.assignee_dict_id
                FROM patent.publication_assignee pa_inner
                WHERE pa_inner.publication_number = dc.citing_publication_number
                ORDER BY pa_inner.assignee_seq ASC
                LIMIT 500
              ) pa ON true
              JOIN LATERAL (
                SELECT d.id
                FROM patent.assignee_dict d
                WHERE d.id = pa.assignee_dict_id
                  AND d.entity_kind IN ('corporate', 'ip_holding_shell')
                  AND d.is_natural_person = false
                  AND d.shell_unresolved = false
                  ${countryClause}
                  ${excludeClause}
                LIMIT 1
              ) d_match ON true
            ),
            matched_edges AS (
              SELECT DISTINCT ON (eca.assignee_dict_id, re.citing_publication_number, re.cited_publication_number)
                eca.assignee_dict_id,
                re.citing_publication_number,
                re.cited_publication_number,
                re.citation_origin,
                re.citing_publication_date
              FROM raw_edges re
              JOIN eligible_citing_assignees eca
                ON eca.citing_publication_number = re.citing_publication_number
              ORDER BY eca.assignee_dict_id, re.citing_publication_number, re.cited_publication_number
            ),
            buyer_counts AS (
              SELECT
                me.assignee_dict_id,
                COUNT(*) FILTER (WHERE me.citation_origin = 'applicant')::int AS applicant_cnt,
                COUNT(*) FILTER (WHERE me.citation_origin = 'examiner')::int AS examiner_cnt,
                COUNT(*) FILTER (WHERE me.citation_origin NOT IN ('applicant', 'examiner'))::int AS unknown_cnt
              FROM matched_edges me
              GROUP BY me.assignee_dict_id
              ORDER BY applicant_cnt DESC, examiner_cnt DESC, unknown_cnt DESC, me.assignee_dict_id ASC
              LIMIT ${fetchLimit}
            ),
            top_edge_details AS (
              SELECT
                ranked.assignee_dict_id,
                jsonb_agg(
                  jsonb_build_object(
                    'citingPub', ranked.citing_publication_number,
                    'citedPub', ranked.cited_publication_number,
                    'citationOrigin', ranked.citation_origin,
                    'rawCategory', COALESCE(ce_meta.raw_category, ''),
                    'rawType', COALESCE(ce_meta.raw_type, ''),
                    'citingTitle', p.title_text,
                    'citingPublicationDate', ranked.citing_publication_date,
                    'citingPrimaryCpc', COALESCE(p.primary_cpc_codes[1], p.cpc_codes[1]),
                    'citingEntityStatus', p.entity_status,
                    'citingPctNumber', p.pct_number,
                    ${citingResearchFieldSql}
                  )
                  ORDER BY
                    ranked.origin_rank ASC,
                    ranked.citing_publication_date DESC NULLS LAST,
                    ranked.citing_publication_number DESC
                ) AS citation_details
              FROM (
                SELECT
                  me.assignee_dict_id,
                  me.citing_publication_number,
                  me.cited_publication_number,
                  me.citation_origin,
                  me.citing_publication_date,
                  CASE me.citation_origin WHEN 'applicant' THEN 0 WHEN 'examiner' THEN 1 ELSE 2 END AS origin_rank,
                  ROW_NUMBER() OVER (
                    PARTITION BY me.assignee_dict_id
                    ORDER BY
                      CASE me.citation_origin WHEN 'applicant' THEN 0 WHEN 'examiner' THEN 1 ELSE 2 END ASC,
                      me.citing_publication_date DESC NULLS LAST,
                      me.citing_publication_number DESC
                  ) AS rn
                FROM matched_edges me
                JOIN buyer_counts bc ON bc.assignee_dict_id = me.assignee_dict_id
              ) ranked
              LEFT JOIN patent.citation_edge ce_meta
                ON ce_meta.citing_publication_number = ranked.citing_publication_number
               AND ce_meta.cited_publication_number = ranked.cited_publication_number
              LEFT JOIN patent.publication p
                ON p.publication_number = ranked.citing_publication_number
              ${citingResearchJoinSql}
              WHERE ranked.rn <= ${MAX_CITATIONS_PER_BUYER + 1}
              GROUP BY ranked.assignee_dict_id
            )
            SELECT
              d.id AS assignee_id,
              d.name_norm,
              d.raw_name_variants,
              COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
              d.entity_kind,
              d.total_pub_count,
              bc.applicant_cnt,
              bc.examiner_cnt,
              bc.unknown_cnt,
              COALESCE(ted.citation_details, '[]'::jsonb) AS citation_details
            FROM buyer_counts bc
            JOIN patent.assignee_dict d ON d.id = bc.assignee_dict_id
            LEFT JOIN top_edge_details ted ON ted.assignee_dict_id = bc.assignee_dict_id
            ORDER BY bc.applicant_cnt DESC, bc.examiner_cnt DESC, bc.unknown_cnt DESC, d.id ASC
          `),
      );

      const filteredBuyers = buyerRows.filter(
        (r) =>
          !isNonCorporateAssigneeCandidate(
            r.name_norm,
            r.raw_name_variants,
            r.effective_country,
            undefined,
            r.total_pub_count,
          ).isNonCorporate,
      );
      const truncated =
        filteredBuyers.length > limit || (buyerRows.length >= fetchLimit && filteredBuyers.length === limit);
      const visibleBuyers = filteredBuyers.slice(0, limit);

      const items: ForwardCitationBuyerItem[] = visibleBuyers.map((r) => {
        const rawDetails = Array.isArray(r.citation_details) ? r.citation_details : [];
        const citationsTruncated = rawDetails.length > MAX_CITATIONS_PER_BUYER;
        const citations: CitationPairDetail[] = rawDetails
          .slice(0, MAX_CITATIONS_PER_BUYER)
          .map((d: Record<string, unknown>) => {
            const citingPrimaryCpc =
              typeof d.citingPrimaryCpc === 'string' && d.citingPrimaryCpc
                ? d.citingPrimaryCpc
                : null;
            return {
              citingPub: String(d.citingPub ?? ''),
              citedPub: String(d.citedPub ?? ''),
              citationOrigin:
                d.citationOrigin === 'applicant' || d.citationOrigin === 'examiner'
                  ? d.citationOrigin
                  : 'unknown',
              rawCategory: String(d.rawCategory ?? ''),
              rawType: String(d.rawType ?? ''),
              citingTitle: typeof d.citingTitle === 'string' ? d.citingTitle : null,
              citingPublicationDate:
                typeof d.citingPublicationDate === 'number'
                  ? d.citingPublicationDate
                  : null,
              citingPrimaryCpc,
              citingCpcSubclassTitle: citingPrimaryCpc
                ? (lookupOfficialCpcTitle(citingPrimaryCpc)?.titleFull ?? null)
                : null,
              citingEntityStatus:
                typeof d.citingEntityStatus === 'string' && d.citingEntityStatus
                  ? d.citingEntityStatus
                  : null,
              citingPctNumber:
                typeof d.citingPctNumber === 'string' && d.citingPctNumber
                  ? d.citingPctNumber
                  : null,
              citingResearchTopTerms: toStringArray(d.citingResearchTopTerms),
            };
          });

        return {
          assigneeDictId: Number(r.assignee_id),
          assigneeName: r.raw_name_variants[0] ?? r.name_norm,
          nameNorm: r.name_norm,
          effectiveCountry: r.effective_country ?? '',
          entityKind: r.entity_kind,
          applicantCitationCount: r.applicant_cnt,
          examinerCitationCount: r.examiner_cnt,
          unknownCitationCount: r.unknown_cnt,
          citationsTruncated,
          citations,
        };
      });

      return { availability: 'ready', truncated, items };
    } catch (err) {
      this.logRateLimitedQueryError('findForwardCitationBuyers', err);
      return { availability: 'degraded_query_error', truncated: false, items: [] };
    }
  }

  /**
   * §6.2 能力 4：申请人主体性质与控股壳公司穿透详情。
   * 调用约定：仅限后台异步路径调用；默认语句超时 5s，超时平稳降级。
   */
  async getAssigneePenetrationDetail(
    input: AssigneePenetrationLookupInput,
  ): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly detail: AssigneePenetrationDetail | null;
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return { availability: state.availability, detail: null };
    }

    let whereClause: Prisma.Sql | null = null;
    if (typeof input.assigneeDictId === 'number' && Number.isSafeInteger(input.assigneeDictId)) {
      whereClause = Prisma.sql`d.id = ${BigInt(input.assigneeDictId)}`;
    } else if (input.assigneeName?.trim()) {
      const normalizedCountry = normalizeQueryCountryCode(input.country);
      const norm = normalizePatentAssignee(input.assigneeName, {
        countryCode: normalizedCountry ?? input.country,
      });
      const lookupKeys = [
        ...new Set([
          norm.nameNorm,
          ...(norm.nameNormAsciiFold ? [norm.nameNormAsciiFold] : []),
        ]),
      ];
      if (norm.resolvedCountry) {
        whereClause = Prisma.sql`(
          (d.name_norm = ANY(${lookupKeys}::text[]) AND d.resolved_country = ${norm.resolvedCountry})
          OR (d.name_norm_ascii_fold = ANY(${lookupKeys}::text[]) AND d.resolved_country = ${norm.resolvedCountry})
        )`;
      } else {
        whereClause = Prisma.sql`(d.name_norm = ANY(${lookupKeys}::text[]) OR d.name_norm_ascii_fold = ANY(${lookupKeys}::text[]))`;
      }
    }
    if (!whereClause) {
      return { availability: 'ready', detail: null };
    }

    const finalWhereClause = whereClause;

    try {
      return await this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.assigneePenetration,
        input.statementTimeoutMs,
        async (tx) => {
          const rows = await tx.$queryRaw<
            Array<{
              id: bigint;
              name_norm: string;
              resolved_country: string;
              entity_kind: PatentEntityKind;
              is_natural_person: boolean;
              legal_form_code: string | null;
              raw_name_variants: string[];
              top_cpc_codes: string[];
              is_shell_candidate: boolean;
              shell_unresolved: boolean;
              shell_penetration_method: ShellPenetrationMethod | null;
              inferred_operating_country: string | null;
              secondary_operating_country: string | null;
              operating_assignee_dict_id: bigint | null;
              co_assignee_dict_ids: bigint[];
              inventor_countries: unknown;
              matched_registry_jurisdiction: string | null;
              matched_registry_entity_name: string | null;
              matched_registry_city: string | null;
            }>
          >(Prisma.sql`
            SELECT
              d.id,
              d.name_norm,
              d.resolved_country,
              d.entity_kind,
              d.is_natural_person,
              d.legal_form_code,
              d.raw_name_variants,
              d.top_cpc_codes,
              d.is_shell_candidate,
              d.shell_unresolved,
              d.shell_penetration_method,
              d.inferred_operating_country,
              d.secondary_operating_country,
              d.operating_assignee_dict_id,
              d.co_assignee_dict_ids,
              d.inventor_countries,
              d.matched_registry_jurisdiction,
              d.matched_registry_entity_name,
              d.matched_registry_city
            FROM patent.assignee_dict d
            WHERE ${finalWhereClause}
            ORDER BY d.total_pub_count DESC, d.id ASC
            LIMIT 1
          `);

          const row = rows[0];
          if (!row) {
            return { availability: 'ready', detail: null };
          }

          const relatedIds: bigint[] = [
            ...(row.operating_assignee_dict_id ? [row.operating_assignee_dict_id] : []),
            ...(row.co_assignee_dict_ids ?? []),
          ];

          const relatedMap = new Map<
            number,
            { id: number; nameNorm: string; resolvedCountry: string; rawName: string }
          >();
          if (relatedIds.length > 0) {
            const relRows = await tx.$queryRaw<
              Array<{
                id: bigint;
                name_norm: string;
                resolved_country: string;
                raw_name_variants: string[];
              }>
            >(Prisma.sql`
              SELECT id, name_norm, resolved_country, raw_name_variants
              FROM patent.assignee_dict
              WHERE id = ANY(${relatedIds}::bigint[])
            `);
            for (const r of relRows) {
              relatedMap.set(Number(r.id), {
                id: Number(r.id),
                nameNorm: r.name_norm,
                resolvedCountry: r.resolved_country,
                rawName: r.raw_name_variants[0] ?? r.name_norm,
              });
            }
          }

          const invCountries: InventorCountryCount[] = Array.isArray(row.inventor_countries)
            ? (row.inventor_countries as InventorCountryCount[])
            : [];

          return {
            availability: 'ready',
            detail: {
              id: Number(row.id),
              nameNorm: row.name_norm,
              resolvedCountry: row.resolved_country,
              entityKind: row.entity_kind,
              isNaturalPerson: row.is_natural_person,
              legalFormCode: row.legal_form_code,
              rawNameVariants: row.raw_name_variants,
              topCpcCodes: (row.top_cpc_codes ?? []).slice(0, 12),
              topCpcSubclasses: describeCpcCodesWithOfficialTitles(
                row.top_cpc_codes ?? [],
                12,
              ),
              isShellCandidate: row.is_shell_candidate,
              shellUnresolved: row.shell_unresolved,
              shellPenetrationMethod: row.shell_penetration_method,
              inferredOperatingCountry: row.inferred_operating_country,
              secondaryOperatingCountry: row.secondary_operating_country,
              operatingAssignee: row.operating_assignee_dict_id
                ? (relatedMap.get(Number(row.operating_assignee_dict_id)) ?? null)
                : null,
              coAssignees: (row.co_assignee_dict_ids ?? [])
                .map((cid) => relatedMap.get(Number(cid)))
                .filter((x): x is NonNullable<typeof x> => Boolean(x)),
              inventorCountries: invCountries,
              matchedRegistry:
                row.matched_registry_jurisdiction ||
                row.matched_registry_entity_name ||
                row.matched_registry_city
                  ? {
                      jurisdiction: row.matched_registry_jurisdiction,
                      entityName: row.matched_registry_entity_name,
                      city: row.matched_registry_city,
                    }
                  : null,
            },
          };
        },
      );
    } catch (err) {
      this.logRateLimitedQueryError('getAssigneePenetrationDetail', err);
      return { availability: 'degraded_query_error', detail: null };
    }
  }

  /**
   * §6.2 能力 5：已知候选公司三要素匹配与判定技术证据包生成。
   * 调用约定：仅限 Temporal activity 等后台异步路径调用；默认语句超时 10s（事务上限 13s），超时平稳降级为 SKIPPED_SUBSET_UNAVAILABLE。
   * 候选检索优先排序精确名称与同国候选（S6），带出代表专利标题与摘要片段（B1 路径 ②），并透传 #1334 字典版本保护标志。
   */
  async matchCompanyAndBuildEvidence(
    company: CandidateCompanyForPatentMatch,
    options?: CompanyPatentMatchQueryOptions,
  ): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly truncated: boolean;
    readonly representativePatentsTruncated: boolean;
    readonly outcome: PatentCompanyMatchOutcome;
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return {
        availability: state.availability,
        truncated: false,
        representativePatentsTruncated: false,
        outcome: {
          status: 'SKIPPED_SUBSET_UNAVAILABLE',
          matchedAssigneeId: null,
          matchedApplicantName: null,
          nameScore: 0,
          margin: 0,
          resolvedCompanyCountry: normalizeQueryCountryCode(company.country),
          matchedAssigneeCountries: [],
          techOverlapDomains: [],
          nonCorporateCandidateCount: 0,
          reason: `本地专利子集当前不可用（availability=${state.availability}），跳过匹配且不判企业无专利`,
          evidenceSource: null,
        },
      };
    }

    const extractedInputs = extractCompanyPatentEvidenceInputs(company);
    // M4：召回阶段可附带未核验别名探针供待核验提示，但 matcher 绝不给未核验别名授予 exactIdentity
    const queryNames = [
      ...new Set([
        company.name,
        ...extractedInputs.verifiedLegalNames,
        ...extractedInputs.unverifiedAliasNames,
      ]),
    ]
      .map((n) => n.trim())
      .filter(Boolean);
    if (queryNames.length === 0) {
      return {
        availability: 'ready',
        truncated: false,
        representativePatentsTruncated: false,
        outcome: matchCanonicalCompanyToPatentAssignees(company, []),
      };
    }

    const preferredCountry =
      normalizeQueryCountryCode(company.country) ??
      validateCorporateDomain(company.domain).inferredCountry;

    const normalizedList = queryNames.map((n) =>
      normalizePatentAssignee(n, { countryCode: preferredCountry ?? company.country }),
    );
    const exactNorms = [
      ...new Set(
        normalizedList.flatMap((n) => [
          n.nameNorm,
          ...(n.nameNormAsciiFold ? [n.nameNormAsciiFold] : []),
          ...n.aliasNorms,
        ]),
      ),
    ];
    const stems = [...new Set(normalizedList.map((n) => n.groupBrandStem))];
    // 候选召回同时使用去掉法定后缀后的归一名（nameNorm）、去地域/控股词干（groupBrandStem）与变音折叠名（nameNormAsciiFold），
    // 避免带长后缀原名（如 `Azbil Corporation`）在 trigram Top-N 中被含 `corporation` 的噪音行挤占。
    const trgmProbes = [
      ...new Set(
        normalizedList.flatMap((n) => [
          n.nameNorm,
          n.groupBrandStem,
          ...(n.nameNormAsciiFold ? [n.nameNormAsciiFold] : []),
        ]),
      ),
    ]
      .filter((probe) => probe.length >= MIN_TRGM_PROBE_LENGTH)
      .slice(0, 4);
    const allowTrgm = trgmProbes.length > 0;
    const fetchLimit = MAX_CANDIDATE_MATCH_FETCH + 1;

    // S6 + 2026-12-08：P2 候选召回优先保留主国别命中，其次保留第二研发国命中与无国别 EP/WO 候选，防止异国同名行挤出待核验壳候选；P1 主动寻源不查 secondary_operating_country
    const countryRankSql = preferredCountry
      ? Prisma.sql`CASE WHEN d.resolved_country = ${preferredCountry} OR d.inferred_operating_country = ${preferredCountry} THEN 0 WHEN d.secondary_operating_country = ${preferredCountry} OR d.resolved_country = '' THEN 1 ELSE 2 END`
      : Prisma.sql`0`;

    const fuzzyBranchSql = allowTrgm
      ? Prisma.join(
          trgmProbes.map(
            (probe) => Prisma.sql`
              UNION ALL
              SELECT id, match_tier, country_rank, total_pub_count
              FROM (
                SELECT
                  d.id,
                  2 AS match_tier,
                  ${countryRankSql} AS country_rank,
                  d.total_pub_count
                FROM patent.assignee_dict d
                WHERE d.name_norm % ${probe}
                ORDER BY
                  CASE WHEN public.similarity(d.name_norm, ${probe}) >= 0.85 THEN 0 ELSE 1 END ASC,
                  country_rank ASC,
                  public.similarity(d.name_norm, ${probe}) DESC,
                  d.total_pub_count DESC,
                  d.id ASC
                LIMIT ${fetchLimit}
              ) trgm_top
            `,
          ),
          '\n',
        )
      : Prisma.empty;

    const researchFieldsSql = state.researchTableExists
      ? Prisma.sql`
          'research_top_terms', COALESCE(pr.top_terms, '{}'::text[]),
          'research_similar_pubs', COALESCE(pr.similar_pub_numbers, '{}'::text[])
        `
      : Prisma.sql`
          'research_top_terms', '{}'::text[],
          'research_similar_pubs', '{}'::text[]
        `;
    const researchJoinSql = state.researchTableExists
      ? Prisma.sql`
          LEFT JOIN patent.publication_research pr
            ON pr.publication_number = sub.publication_number
           AND pr.synced_at >= sub.synced_at AND pr.synced_at <@ ${researchSyncWindow}
        `
      : Prisma.empty;

    const candidateMatchSql = Prisma.sql`
      WITH exact_and_stem AS (
        SELECT
          d.id,
          CASE
            WHEN d.name_norm = ANY(${exactNorms}::text[])
              OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[]) THEN 0
            ELSE 1
          END AS match_tier,
          ${countryRankSql} AS country_rank,
          d.total_pub_count
        FROM patent.assignee_dict d
        WHERE d.name_norm = ANY(${exactNorms}::text[])
           OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[])
           OR d.group_brand_stem = ANY(${stems}::text[])
        ORDER BY match_tier ASC, country_rank ASC, d.total_pub_count DESC, d.id ASC
        LIMIT ${fetchLimit}
      ),
      merged_ids AS (
        SELECT
          id,
          MIN(match_tier) AS match_tier,
          MIN(country_rank) AS country_rank,
          MAX(total_pub_count) AS total_pub_count
        FROM (
          SELECT id, match_tier, country_rank, total_pub_count FROM exact_and_stem
          ${fuzzyBranchSql}
        ) combined
        GROUP BY id
        ORDER BY MIN(match_tier) ASC, MIN(country_rank) ASC, MAX(total_pub_count) DESC, id ASC
        LIMIT ${fetchLimit}
      )
      SELECT
        d.id,
        d.name_norm,
        d.name_norm_ascii_fold,
        d.group_brand_stem,
        d.resolved_country,
        d.has_legal_form,
        d.entity_kind,
        d.is_natural_person,
        d.raw_name_variants,
        d.inferred_operating_country,
        d.secondary_operating_country,
        d.operating_assignee_dict_id,
        d.shell_penetration_method,
        d.shell_unresolved,
        d.total_pub_count,
        d.family_count,
        d.recent_pub_count,
        d.latest_filing_date,
        d.top_cpc_codes,
        d.top_ipc_codes,
        d.primary_cpc_prefix_counts,
        COALESCE(reps.rep_pubs, '[]'::jsonb) AS rep_pubs
      FROM merged_ids m
      JOIN patent.assignee_dict d ON d.id = m.id
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'publication_number', sub.publication_number,
            'title_text', sub.title_text,
            'abstract_snippet', sub.abstract_snippet,
            'filing_date', sub.filing_date,
            'publication_date', sub.publication_date,
            'primary_cpc', sub.primary_cpc,
            'entity_status', sub.entity_status,
            'pct_number', sub.pct_number,
            ${researchFieldsSql}
          )
          ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
        ) AS rep_pubs
        FROM (
          SELECT
            p.publication_number,
            p.synced_at,
            p.title_text,
            p.abstract_snippet,
            pa.filing_date,
            pa.publication_date,
            COALESCE(p.primary_cpc_codes[1], p.cpc_codes[1]) AS primary_cpc,
            p.entity_status,
            p.pct_number
          FROM patent.publication_assignee pa
          JOIN patent.publication p ON p.publication_number = pa.publication_number
          WHERE pa.assignee_dict_id = d.id
          ORDER BY pa.filing_date DESC NULLS LAST, pa.publication_date DESC NULLS LAST
          LIMIT ${MAX_REP_PATENTS_PER_CANDIDATE + 1}
        ) sub
        ${researchJoinSql}
      ) reps ON true
      ORDER BY m.match_tier ASC, m.country_rank ASC, m.total_pub_count DESC, m.id ASC
    `;

    type CandidateMatchRow = {
      id: bigint;
      name_norm: string;
      name_norm_ascii_fold: string | null;
      group_brand_stem: string;
      resolved_country: string;
      has_legal_form: boolean;
      entity_kind: PatentEntityKind;
      is_natural_person: boolean;
      raw_name_variants: string[];
      inferred_operating_country: string | null;
      secondary_operating_country: string | null;
      operating_assignee_dict_id: bigint | null;
      shell_penetration_method: ShellPenetrationMethod | null;
      shell_unresolved: boolean;
      total_pub_count: number;
      family_count: number;
      recent_pub_count: number;
      latest_filing_date: number | null;
      top_cpc_codes: string[];
      top_ipc_codes: string[];
      primary_cpc_prefix_counts: unknown;
      rep_pubs: unknown;
    };

    try {
      const dictRows = await this.runReadOnlyTx(
        PATENT_QUERY_TIMEOUTS_MS.companyMatch,
        options?.statementTimeoutMs,
        (tx) => tx.$queryRaw<CandidateMatchRow[]>(candidateMatchSql),
        allowTrgm
          ? async (tx) => {
              await tx.$executeRaw(Prisma.sql`SET LOCAL pg_trgm.similarity_threshold = 0.72`);
            }
          : undefined,
      );

      const truncated = dictRows.length > MAX_CANDIDATE_MATCH_FETCH;
      const visibleDictRows = truncated
        ? dictRows.slice(0, MAX_CANDIDATE_MATCH_FETCH)
        : dictRows;

      if (visibleDictRows.length === 0) {
        return {
          availability: 'ready',
          truncated: false,
          representativePatentsTruncated: false,
          outcome: matchCanonicalCompanyToPatentAssignees(company, []),
        };
      }

      const repTruncatedById = new Map<number, boolean>();
      const candidates: AssigneeCandidateForMatch[] = visibleDictRows.map((r) => {
        const id = Number(r.id);
        const rawReps = Array.isArray(r.rep_pubs) ? r.rep_pubs : [];
        repTruncatedById.set(id, rawReps.length > MAX_REP_PATENTS_PER_CANDIDATE);
        const representativePatents: RepresentativePatentItem[] = rawReps
          .slice(0, MAX_REP_PATENTS_PER_CANDIDATE)
          .map((item: Record<string, unknown>) => {
            const pubNo = String(item.publication_number ?? '');
            const primaryCpc =
              typeof item.primary_cpc === 'string' && item.primary_cpc
                ? item.primary_cpc
                : null;
            const researchTopTerms = toStringArray(item.research_top_terms);
            const researchSimilarPubNumbers = toStringArray(item.research_similar_pubs);
            return {
              publicationNumber: pubNo,
              title: typeof item.title_text === 'string' ? item.title_text : null,
              abstractSnippet:
                typeof item.abstract_snippet === 'string' && item.abstract_snippet
                  ? item.abstract_snippet
                  : null,
              filingDate: typeof item.filing_date === 'number' ? item.filing_date : null,
              publicationDate:
                typeof item.publication_date === 'number' ? item.publication_date : null,
              googlePatentsUrl: toGooglePatentsUrl(pubNo),
              primaryCpc,
              primaryCpcSubclassTitle: primaryCpc
                ? (lookupOfficialCpcTitle(primaryCpc)?.titleFull ?? null)
                : null,
              entityStatus:
                typeof item.entity_status === 'string' && item.entity_status
                  ? item.entity_status
                  : null,
              pctNumber:
                typeof item.pct_number === 'string' && item.pct_number
                  ? item.pct_number
                  : null,
              ...(researchTopTerms.length > 0 ? { researchTopTerms } : {}),
              ...(researchSimilarPubNumbers.length > 0 ? { researchSimilarPubNumbers } : {}),
            };
          });

        const prefixMap =
          r.primary_cpc_prefix_counts && typeof r.primary_cpc_prefix_counts === 'object'
            ? (r.primary_cpc_prefix_counts as Record<string, number>)
            : undefined;

        return {
          id,
          nameNorm: r.name_norm,
          nameNormAsciiFold: r.name_norm_ascii_fold,
          groupBrandStem: r.group_brand_stem,
          resolvedCountry: r.resolved_country,
          hasLegalForm: r.has_legal_form,
          entityKind: r.entity_kind,
          isNaturalPerson: r.is_natural_person,
          rawNameVariants: r.raw_name_variants,
          inferredOperatingCountry: r.inferred_operating_country,
          secondaryOperatingCountry: r.secondary_operating_country,
          operatingAssigneeDictId: r.operating_assignee_dict_id
            ? Number(r.operating_assignee_dict_id)
            : null,
          shellPenetrationMethod: r.shell_penetration_method ?? null,
          shellUnresolved: r.shell_unresolved,
          totalPubCount: r.total_pub_count,
          familyCount: r.family_count,
          recentPubCount: r.recent_pub_count,
          latestFilingDate: r.latest_filing_date,
          topCpcCodes: r.top_cpc_codes,
          topIpcCodes: r.top_ipc_codes,
          primaryCpcPrefixCounts: prefixMap,
          representativePatents,
        };
      });

      const outcome = matchCanonicalCompanyToPatentAssignees(company, candidates, {
        legacyKanaHangulDict: state.legacyKanaHangulDict,
        candidatesTruncated: truncated,
      });
      const representativePatentsTruncated =
        outcome.matchedAssigneeId !== null
          ? (repTruncatedById.get(outcome.matchedAssigneeId) ?? false)
          : false;

      return {
        availability: 'ready',
        truncated,
        representativePatentsTruncated,
        outcome,
      };
    } catch (err) {
      this.logRateLimitedQueryError('matchCompanyAndBuildEvidence', err);
      const timedOut = isStatementTimeoutError(err);
      return {
        availability: 'degraded_query_error',
        truncated: false,
        representativePatentsTruncated: false,
        outcome: {
          status: 'SKIPPED_SUBSET_UNAVAILABLE',
          matchedAssigneeId: null,
          matchedApplicantName: null,
          nameScore: 0,
          margin: 0,
          resolvedCompanyCountry: preferredCountry,
          matchedAssigneeCountries: [],
          techOverlapDomains: [],
          nonCorporateCandidateCount: 0,
          reason: timedOut
            ? '本地专利查询超时，已安全降级跳过'
            : '本地专利查询执行异常，已安全降级跳过',
          evidenceSource: null,
        },
      };
    }
  }

  getAttributionText(): string {
    return PATENT_CC_BY_ATTRIBUTION;
  }
}
