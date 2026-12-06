import { Injectable, Logger } from '@nestjs/common';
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
  matchCanonicalCompanyToPatentAssignees,
  type AssigneeCandidateForMatch,
  type CandidateCompanyForPatentMatch,
  type PatentCompanyMatchOutcome,
  type RepresentativePatentItem,
} from './patent-company-matcher';
import {
  normalizePatentAssignee,
  type InventorCountryCount,
  type PatentEntityKind,
  type ShellPenetrationMethod,
} from './patent-name-normalizer';

export type PatentSubsetAvailability =
  | 'ready'
  | 'rebuilding'
  | 'truncated_after_crash'
  | 'empty_uninitialized'
  | 'degraded_query_error';

export interface PatentSubsetAvailabilitySnapshot {
  readonly availability: PatentSubsetAvailability;
  readonly staleRebuildAlert: boolean;
  readonly checkedAtIso: string;
}

export interface DownstreamOemRecallInput {
  readonly targetCountries: ReadonlyArray<string>;
  readonly downstreamCpcPrefixes: ReadonlyArray<string>;
  readonly partKeywords?: ReadonlyArray<string>;
  readonly upstreamCompetitorCpcPrefixes?: ReadonlyArray<string>;
  readonly minDate?: number;
  readonly limit?: number;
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
  }>;
}

export interface BenchmarkBrandPoolInput {
  readonly brandNames: ReadonlyArray<string>;
  readonly brandCountries?: ReadonlyArray<string>;
  readonly cpcPrefixes?: ReadonlyArray<string>;
  readonly limitPublications?: number;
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
const ALERT_COOLDOWN_MS = 60_000;
const MAX_CANDIDATE_MATCH_FETCH = 40;
const MAX_REP_PATENTS_PER_CANDIDATE = 5;
const MAX_CITATIONS_PER_BUYER = 20;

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
  const normPrefixes = normalizeQueryPrefixList(upstreamPrefixes);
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

/**
 * P0 专利本地子集只读查询服务（严格绑定主 `PrismaService` 即 `app_user` 连接，100% 参数化 `Prisma.sql`）。
 *
 * 实现《P0 专利本地子集与名称归一技术规格》§6.2 全部 5 项能力，并强制执行 §6.3 哨兵 + 30 分钟心跳四态平稳降级及全错误兜底。
 */
@Injectable()
export class PatentSubsetQueryService {
  private readonly logger = new Logger(PatentSubsetQueryService.name);
  private cachedAvailability: {
    expiresAt: number;
    snapshot: PatentSubsetAvailabilitySnapshot;
  } | null = null;
  private lastTruncatedAlertAt = 0;
  private lastStaleAlertAt = 0;
  private lastDegradedErrorAlertAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  clearAvailabilityCache(): void {
    this.cachedAvailability = null;
  }

  private logRateLimitedQueryError(opName: string, err: unknown): void {
    const now = Date.now();
    if (now - this.lastDegradedErrorAlertAt >= ALERT_COOLDOWN_MS) {
      this.lastDegradedErrorAlertAt = now;
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      this.logger.warn(
        `PATENT_SUBSET_QUERY_DEGRADED: operation=${opName} failed safely and degraded without blocking caller; reason=${errMsg}`,
      );
    }
  }

  async checkAvailability(options?: {
    bypassCache?: boolean;
  }): Promise<PatentSubsetAvailabilitySnapshot> {
    const now = Date.now();
    if (
      !options?.bypassCache &&
      this.cachedAvailability &&
      this.cachedAvailability.expiresAt > now
    ) {
      return this.cachedAvailability.snapshot;
    }

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{ state: string; stale_alert: boolean }>
      >(Prisma.sql`
        WITH latest_ready_run AS (
          SELECT id, started_at, finished_at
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
            r.finished_at AS ready_finished_at,
            r.started_at AS ready_started_at
          FROM patent.data_generation g
          JOIN latest_ready_run r ON r.id = g.sync_run_id
          WHERE g.singleton = true
        ),
        all_unlogged_data_nonempty AS (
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
            AND (SELECT ok FROM all_unlogged_data_nonempty)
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
          EXISTS (SELECT 1 FROM stale_active_run) AS stale_alert
      `);

      const rawState = rows[0]?.state;
      const availability: PatentSubsetAvailability =
        rawState === 'ready' ||
        rawState === 'rebuilding' ||
        rawState === 'truncated_after_crash'
          ? rawState
          : 'empty_uninitialized';
      const staleRebuildAlert = rows[0]?.stale_alert === true;

      if (staleRebuildAlert && now - this.lastStaleAlertAt >= ALERT_COOLDOWN_MS) {
        this.lastStaleAlertAt = now;
        this.logger.warn(
          'PATENT_SUBSET_REBUILD_STALE: active patent.sync_run newer than sentinel exceeded 30m heartbeat threshold',
        );
      }
      if (
        availability === 'truncated_after_crash' &&
        now - this.lastTruncatedAlertAt >= ALERT_COOLDOWN_MS
      ) {
        this.lastTruncatedAlertAt = now;
        this.logger.warn(
          'PATENT_SUBSET_TRUNCATED_AFTER_CRASH: UNLOGGED patent tables or sentinel missing while sync_run history exists; run rebuild-patent-subset.mts',
        );
      }

      const snapshot: PatentSubsetAvailabilitySnapshot = {
        availability,
        staleRebuildAlert,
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
        checkedAtIso: new Date(now).toISOString(),
      };
      this.cachedAvailability = {
        expiresAt: now + AVAILABILITY_TTL_MS,
        snapshot,
      };
      return snapshot;
    }
  }

  /**
   * §6.2 能力 1：下游整机分类 + 零件关键词召回（先按国别/主体性质过滤，聚合排序 LIMIT 后再 LATERAL 按申请日/公开日取前 5 件代表专利）。
   */
  async recallDownstreamOemCandidates(input: DownstreamOemRecallInput): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly truncated: boolean;
    readonly items: DownstreamOemCandidateItem[];
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return { availability: state.availability, truncated: false, items: [] };
    }

    const countries = input.targetCountries
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c));
    const downstreamPrefixes = normalizeQueryPrefixList(input.downstreamCpcPrefixes);
    if (countries.length === 0 || downstreamPrefixes.length === 0) {
      return { availability: 'ready', truncated: false, items: [] };
    }

    const minDate =
      input.minDate && input.minDate >= 18000101 ? Math.floor(input.minDate) : 20220101;
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
    const fetchLimit = limit + 1;
    const tsQuery = buildSimpleTsQueryString(input.partKeywords ?? []);

    const keywordClauseMain = tsQuery
      ? Prisma.sql`AND to_tsvector('simple'::regconfig, coalesce(p.title_text, '') || ' ' || coalesce(p.title_original_text, '') || ' ' || coalesce(p.abstract_snippet, '')) @@ to_tsquery('simple'::regconfig, ${tsQuery})`
      : Prisma.empty;
    const keywordClauseLateral = tsQuery
      ? Prisma.sql`AND to_tsvector('simple'::regconfig, coalesce(p2.title_text, '') || ' ' || coalesce(p2.title_original_text, '') || ' ' || coalesce(p2.abstract_snippet, '')) @@ to_tsquery('simple'::regconfig, ${tsQuery})`
      : Prisma.empty;

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{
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
          rep_pubs: unknown;
        }>
      >(Prisma.sql`
        WITH eligible_assignees AS (
          SELECT
            d.id,
            d.name_norm,
            d.raw_name_variants,
            COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
            d.entity_kind,
            d.total_pub_count,
            d.recent_pub_count,
            d.a1_pub_count,
            d.top_cpc_codes,
            d.primary_cpc_prefix_counts
          FROM patent.assignee_dict d
          WHERE COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
            AND d.entity_kind IN ('corporate', 'ip_holding_shell')
            AND d.is_natural_person = false
            AND d.shell_unresolved = false
        ),
        ranked_assignees AS (
          SELECT
            pa.assignee_dict_id,
            COUNT(DISTINCT p.publication_number)::int AS matched_pub_count,
            COUNT(DISTINCT COALESCE(NULLIF(p.family_id, ''), p.publication_number))::int AS matched_family_count
          FROM eligible_assignees ea
          JOIN patent.publication_assignee pa
            ON pa.assignee_dict_id = ea.id
          JOIN patent.publication p
            ON p.publication_number = pa.publication_number
          WHERE COALESCE(pa.filing_date, pa.publication_date, 0) >= ${minDate}
            AND (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
            ${keywordClauseMain}
          GROUP BY pa.assignee_dict_id
        ),
        top_candidates AS (
          SELECT
            ea.id AS assignee_id,
            ea.name_norm,
            ea.raw_name_variants,
            ea.effective_country,
            ea.entity_kind,
            ea.total_pub_count,
            ea.recent_pub_count,
            ea.a1_pub_count,
            ea.top_cpc_codes,
            ea.primary_cpc_prefix_counts,
            ra.matched_pub_count,
            ra.matched_family_count
          FROM ranked_assignees ra
          JOIN eligible_assignees ea ON ea.id = ra.assignee_dict_id
          ORDER BY ra.matched_family_count DESC, ra.matched_pub_count DESC, ea.recent_pub_count DESC, ea.id ASC
          LIMIT ${fetchLimit}
        )
        SELECT
          tc.assignee_id,
          tc.name_norm,
          tc.raw_name_variants,
          tc.effective_country,
          tc.entity_kind,
          tc.total_pub_count,
          tc.a1_pub_count,
          tc.top_cpc_codes,
          tc.primary_cpc_prefix_counts,
          tc.matched_pub_count,
          tc.matched_family_count,
          COALESCE(reps.rep_pubs, '[]'::jsonb) AS rep_pubs
        FROM top_candidates tc
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(
            jsonb_build_object(
              'publication_number', sub.publication_number,
              'title_text', sub.title_text,
              'filing_date', sub.filing_date,
              'publication_date', sub.publication_date,
              'primary_cpc', sub.primary_cpc
            )
            ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
          ) AS rep_pubs
          FROM (
            SELECT
              p2.publication_number,
              p2.title_text,
              pa2.filing_date,
              pa2.publication_date,
              COALESCE(p2.primary_cpc_codes[1], p2.cpc_codes[1]) AS primary_cpc
            FROM patent.publication_assignee pa2
            JOIN patent.publication p2 ON p2.publication_number = pa2.publication_number
            WHERE pa2.assignee_dict_id = tc.assignee_id
              AND COALESCE(pa2.filing_date, pa2.publication_date, 0) >= ${minDate}
              AND (p2.cpc_prefixes && ${downstreamPrefixes}::text[] OR p2.ipc_prefixes && ${downstreamPrefixes}::text[])
              ${keywordClauseLateral}
            ORDER BY pa2.filing_date DESC NULLS LAST, pa2.publication_date DESC NULLS LAST, pa2.publication_number DESC
            LIMIT ${MAX_REP_PATENTS_PER_CANDIDATE + 1}
          ) sub
        ) reps ON true
        ORDER BY tc.matched_family_count DESC, tc.matched_pub_count DESC, tc.recent_pub_count DESC, tc.assignee_id ASC
      `);

      const truncated = rows.length > limit;
      const visibleRows = truncated ? rows.slice(0, limit) : rows;
      const upstreamPrefixes = input.upstreamCompetitorCpcPrefixes ?? [];

      const items: DownstreamOemCandidateItem[] = visibleRows.map((r) => {
        const repsAll = Array.isArray(r.rep_pubs) ? r.rep_pubs : [];
        const repsTruncated = repsAll.length > MAX_REP_PATENTS_PER_CANDIDATE;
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
      this.logRateLimitedQueryError('recallDownstreamOemCandidates', err);
      return { availability: 'degraded_query_error', truncated: false, items: [] };
    }
  }

  /** §6.2 能力 2：标杆零部件品牌专利池定位（联合近 5 年主表与 2017–2021 benchmark_anchor） */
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
    const countries = (input.brandCountries ?? [])
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c));

    const countryFilter =
      countries.length > 0
        ? Prisma.sql`AND (d.resolved_country = ANY(${countries}::text[]) OR d.inferred_operating_country = ANY(${countries}::text[]))`
        : Prisma.empty;

    try {
      const assigneeRows = await this.prisma.$queryRaw<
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
      const cpcPrefixes = normalizeQueryPrefixList(input.cpcPrefixes ?? []);
      const maxPubs = Math.min(
        Math.max(Math.floor(input.limitPublications ?? 5_000), 1),
        25_000,
      );

      const pubSet = new Set<string>();
      const famSet = new Set<string>();

      if (assigneeBigInts.length > 0) {
        const cpcPubFilter =
          cpcPrefixes.length > 0
            ? Prisma.sql`AND (p.cpc_prefixes && ${cpcPrefixes}::text[] OR p.ipc_prefixes && ${cpcPrefixes}::text[])`
            : Prisma.empty;

        const mainPubs = await this.prisma.$queryRaw<
          Array<{ publication_number: string; family_id: string | null }>
        >(Prisma.sql`
          SELECT DISTINCT p.publication_number, p.family_id
          FROM patent.publication_assignee pa
          JOIN patent.publication p ON p.publication_number = pa.publication_number
          WHERE pa.assignee_dict_id = ANY(${assigneeBigInts}::bigint[])
            ${cpcPubFilter}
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

      const anchorPubs = await this.prisma.$queryRaw<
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
   * 先在 SQL 层完成全量无截断分源聚合计数与排序，再对前 N 家企业单独 LATERAL 取代表引证对并标明截断状态。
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
    const fetchLimit = limit + 1;
    const countries = (input.targetCountries ?? [])
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c));
    const excludeIds = (input.excludeAssigneeDictIds ?? []).map((id) => BigInt(id));

    const countryClause =
      countries.length > 0
        ? Prisma.sql`AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])`
        : Prisma.empty;
    const excludeClause =
      excludeIds.length > 0
        ? Prisma.sql`AND NOT (d.id = ANY(${excludeIds}::bigint[]))`
        : Prisma.empty;

    try {
      const buyerRows = await this.prisma.$queryRaw<
        Array<{
          assignee_id: bigint;
          name_norm: string;
          raw_name_variants: string[];
          effective_country: string;
          entity_kind: PatentEntityKind;
          applicant_cnt: number;
          examiner_cnt: number;
          unknown_cnt: number;
          citation_details: unknown;
        }>
      >(Prisma.sql`
        WITH matched_edges AS (
          SELECT DISTINCT ON (pa.assignee_dict_id, ce.citing_publication_number, ce.cited_publication_number)
            pa.assignee_dict_id,
            ce.citing_publication_number,
            ce.cited_publication_number,
            ce.citation_origin,
            ce.raw_category,
            ce.raw_type,
            ce.citing_publication_date
          FROM patent.citation_edge ce
          JOIN patent.publication_assignee pa
            ON pa.publication_number = ce.citing_publication_number
          JOIN patent.assignee_dict d
            ON d.id = pa.assignee_dict_id
          WHERE ce.cited_publication_number = ANY(${citedPubs}::text[])
            AND COALESCE(ce.citing_publication_date, 0) >= ${minDate}
            AND d.entity_kind IN ('corporate', 'ip_holding_shell')
            AND d.is_natural_person = false
            AND d.shell_unresolved = false
            ${countryClause}
            ${excludeClause}
          ORDER BY pa.assignee_dict_id, ce.citing_publication_number, ce.cited_publication_number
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
        )
        SELECT
          d.id AS assignee_id,
          d.name_norm,
          d.raw_name_variants,
          COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
          d.entity_kind,
          bc.applicant_cnt,
          bc.examiner_cnt,
          bc.unknown_cnt,
          COALESCE(lat.citation_details, '[]'::jsonb) AS citation_details
        FROM buyer_counts bc
        JOIN patent.assignee_dict d ON d.id = bc.assignee_dict_id
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(
            jsonb_build_object(
              'citingPub', sub.citing_publication_number,
              'citedPub', sub.cited_publication_number,
              'citationOrigin', sub.citation_origin,
              'rawCategory', sub.raw_category,
              'rawType', sub.raw_type,
              'citingTitle', sub.citing_title,
              'citingPublicationDate', sub.citing_publication_date,
              'citingPrimaryCpc', sub.citing_primary_cpc
            )
            ORDER BY
              CASE sub.citation_origin WHEN 'applicant' THEN 0 WHEN 'examiner' THEN 1 ELSE 2 END ASC,
              sub.citing_publication_date DESC NULLS LAST,
              sub.citing_publication_number DESC
          ) AS citation_details
          FROM (
            SELECT
              me2.citing_publication_number,
              me2.cited_publication_number,
              me2.citation_origin,
              me2.raw_category,
              me2.raw_type,
              p.title_text AS citing_title,
              me2.citing_publication_date,
              COALESCE(p.primary_cpc_codes[1], p.cpc_codes[1]) AS citing_primary_cpc
            FROM matched_edges me2
            LEFT JOIN patent.publication p
              ON p.publication_number = me2.citing_publication_number
            WHERE me2.assignee_dict_id = bc.assignee_dict_id
            ORDER BY
              CASE me2.citation_origin WHEN 'applicant' THEN 0 WHEN 'examiner' THEN 1 ELSE 2 END ASC,
              me2.citing_publication_date DESC NULLS LAST,
              me2.citing_publication_number DESC
            LIMIT ${MAX_CITATIONS_PER_BUYER + 1}
          ) sub
        ) lat ON true
        ORDER BY bc.applicant_cnt DESC, bc.examiner_cnt DESC, bc.unknown_cnt DESC, d.id ASC
      `);

      const truncated = buyerRows.length > limit;
      const visibleBuyers = truncated ? buyerRows.slice(0, limit) : buyerRows;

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

  /** §6.2 能力 4：申请人主体性质与控股壳公司穿透详情 */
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
    if (typeof input.assigneeDictId === 'number' && Number.isFinite(input.assigneeDictId)) {
      whereClause = Prisma.sql`d.id = ${BigInt(Math.trunc(input.assigneeDictId))}`;
    } else if (input.assigneeName?.trim()) {
      const norm = normalizePatentAssignee(input.assigneeName, {
        countryCode: input.country,
      });
      if (norm.resolvedCountry) {
        whereClause = Prisma.sql`d.name_norm = ${norm.nameNorm} AND d.resolved_country = ${norm.resolvedCountry}`;
      } else {
        whereClause = Prisma.sql`d.name_norm = ${norm.nameNorm}`;
      }
    }
    if (!whereClause) {
      return { availability: 'ready', detail: null };
    }

    try {
      const rows = await this.prisma.$queryRaw<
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
        WHERE ${whereClause}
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
        const relRows = await this.prisma.$queryRaw<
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
    } catch (err) {
      this.logRateLimitedQueryError('getAssigneePenetrationDetail', err);
      return { availability: 'degraded_query_error', detail: null };
    }
  }

  /**
   * §6.2 能力 5：已知候选公司三要素匹配与判定技术证据包生成。
   * 候选检索优先排序精确名称命中（防精确同名中小企业被热门模糊词挤出），并对每位候选单独 LATERAL 取前 5 件代表专利。
   */
  async matchCompanyAndBuildEvidence(
    company: CandidateCompanyForPatentMatch,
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
          resolvedCompanyCountry: company.country?.trim().toUpperCase() || null,
          matchedAssigneeCountries: [],
          techOverlapDomains: [],
          nonCorporateCandidateCount: 0,
          reason: `本地专利子集当前不可用（availability=${state.availability}），跳过匹配且不判企业无专利`,
          evidenceSource: null,
        },
      };
    }

    const queryNames = [company.name, ...(company.legalNames ?? [])]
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

    const normalizedList = queryNames.map((n) =>
      normalizePatentAssignee(n, { countryCode: company.country }),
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
    const primaryProbe = normalizedList[0]!.nameNorm;
    const fetchLimit = MAX_CANDIDATE_MATCH_FETCH + 1;

    try {
      const dictRows = await this.prisma.$queryRaw<
        Array<{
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
          shell_unresolved: boolean;
          total_pub_count: number;
          family_count: number;
          recent_pub_count: number;
          latest_filing_date: number | null;
          top_cpc_codes: string[];
          top_ipc_codes: string[];
          primary_cpc_prefix_counts: unknown;
          rep_pubs: unknown;
        }>
      >(Prisma.sql`
        WITH candidate_pool AS (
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
            d.shell_unresolved,
            d.total_pub_count,
            d.family_count,
            d.recent_pub_count,
            d.latest_filing_date,
            d.top_cpc_codes,
            d.top_ipc_codes,
            d.primary_cpc_prefix_counts,
            CASE
              WHEN d.name_norm = ANY(${exactNorms}::text[])
                OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[]) THEN 0
              WHEN d.group_brand_stem = ANY(${stems}::text[]) THEN 1
              ELSE 2
            END AS match_tier
          FROM patent.assignee_dict d
          WHERE d.name_norm = ANY(${exactNorms}::text[])
             OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[])
             OR d.group_brand_stem = ANY(${stems}::text[])
             OR d.name_norm % ${primaryProbe}
          ORDER BY match_tier ASC, d.total_pub_count DESC, d.id ASC
          LIMIT ${fetchLimit}
        )
        SELECT
          cp.id,
          cp.name_norm,
          cp.name_norm_ascii_fold,
          cp.group_brand_stem,
          cp.resolved_country,
          cp.has_legal_form,
          cp.entity_kind,
          cp.is_natural_person,
          cp.raw_name_variants,
          cp.inferred_operating_country,
          cp.secondary_operating_country,
          cp.operating_assignee_dict_id,
          cp.shell_unresolved,
          cp.total_pub_count,
          cp.family_count,
          cp.recent_pub_count,
          cp.latest_filing_date,
          cp.top_cpc_codes,
          cp.top_ipc_codes,
          cp.primary_cpc_prefix_counts,
          COALESCE(reps.rep_pubs, '[]'::jsonb) AS rep_pubs
        FROM candidate_pool cp
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(
            jsonb_build_object(
              'publication_number', sub.publication_number,
              'title_text', sub.title_text,
              'filing_date', sub.filing_date,
              'publication_date', sub.publication_date,
              'primary_cpc', sub.primary_cpc
            )
            ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
          ) AS rep_pubs
          FROM (
            SELECT
              p.publication_number,
              p.title_text,
              pa.filing_date,
              pa.publication_date,
              COALESCE(p.primary_cpc_codes[1], p.cpc_codes[1]) AS primary_cpc
            FROM patent.publication_assignee pa
            JOIN patent.publication p ON p.publication_number = pa.publication_number
            WHERE pa.assignee_dict_id = cp.id
            ORDER BY pa.filing_date DESC NULLS LAST, pa.publication_date DESC NULLS LAST, pa.publication_number DESC
            LIMIT ${MAX_REP_PATENTS_PER_CANDIDATE + 1}
          ) sub
        ) reps ON true
        ORDER BY cp.match_tier ASC, cp.total_pub_count DESC, cp.id ASC
      `);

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

      const outcome = matchCanonicalCompanyToPatentAssignees(company, candidates);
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
          resolvedCompanyCountry: company.country?.trim().toUpperCase() || null,
          matchedAssigneeCountries: [],
          techOverlapDomains: [],
          nonCorporateCandidateCount: 0,
          reason: '本地专利查询执行异常，已安全降级跳过',
          evidenceSource: null,
        },
      };
    }
  }

  getAttributionText(): string {
    return PATENT_CC_BY_ATTRIBUTION;
  }
}
