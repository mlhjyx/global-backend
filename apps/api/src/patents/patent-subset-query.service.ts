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
  readonly researchReady: boolean;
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
const MIN_TRGM_PROBE_LENGTH = 3;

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
        Array<{ state: string; stale_alert: boolean; research_ready?: boolean }>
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
        active_fresh_research_sync AS (
          SELECT id
          FROM patent.sync_run
          WHERE job_kind = 'RESEARCH_SYNC'
            AND status = 'RUNNING'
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
        research_table_ready AS (
          SELECT (
            (SELECT ready_ok FROM is_currently_ready)
            AND NOT EXISTS (SELECT 1 FROM active_fresh_research_sync)
            AND EXISTS (SELECT 1 FROM patent.publication_research LIMIT 1)
          ) AS ok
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
          (SELECT ok FROM research_table_ready) AS research_ready
      `);

      const rawState = rows[0]?.state;
      const availability: PatentSubsetAvailability =
        rawState === 'ready' ||
        rawState === 'rebuilding' ||
        rawState === 'truncated_after_crash'
          ? rawState
          : 'empty_uninitialized';
      const staleRebuildAlert = rows[0]?.stale_alert === true;
      const researchReady = availability === 'ready' && rows[0]?.research_ready === true;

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
        researchReady,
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
        WITH top_candidates AS (
          SELECT
            pa.assignee_dict_id AS assignee_id,
            d.recent_pub_count,
            COUNT(DISTINCT p.publication_number)::int AS matched_pub_count,
            COUNT(DISTINCT COALESCE(NULLIF(p.family_id, ''), p.publication_number))::int AS matched_family_count
          FROM patent.publication p
          JOIN patent.publication_assignee pa
            ON pa.publication_number = p.publication_number
          JOIN patent.assignee_dict d
            ON d.id = pa.assignee_dict_id
          WHERE (p.filing_date >= ${minDate} OR (p.filing_date IS NULL AND p.publication_date >= ${minDate}))
            AND (pa.filing_date >= ${minDate} OR (pa.filing_date IS NULL AND pa.publication_date >= ${minDate}))
            AND (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
            ${keywordClauseMain}
            AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
            AND d.entity_kind IN ('corporate', 'ip_holding_shell')
            AND d.is_natural_person = false
            AND d.shell_unresolved = false
          GROUP BY pa.assignee_dict_id, d.recent_pub_count
          ORDER BY matched_family_count DESC, matched_pub_count DESC, d.recent_pub_count DESC, pa.assignee_dict_id ASC
          LIMIT ${fetchLimit}
        )
        SELECT
          d.id AS assignee_id,
          d.name_norm,
          d.raw_name_variants,
          COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
          d.entity_kind,
          d.total_pub_count,
          d.a1_pub_count,
          d.top_cpc_codes,
          d.primary_cpc_prefix_counts,
          tc.matched_pub_count,
          tc.matched_family_count,
          COALESCE(reps.rep_pubs, '[]'::jsonb) AS rep_pubs
        FROM top_candidates tc
        JOIN patent.assignee_dict d ON d.id = tc.assignee_id
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(
            jsonb_build_object(
              'publication_number', sub.publication_number,
              'title_text', sub.title_text,
              'filing_date', sub.filing_date,
              'publication_date', sub.publication_date,
              'primary_cpc', sub.primary_cpc,
              'entity_status', sub.entity_status,
              'pct_number', sub.pct_number,
              'research_top_terms', COALESCE(pr2.top_terms, '{}'::text[]),
              'research_similar_pubs', COALESCE(pr2.similar_pub_numbers, '{}'::text[])
            )
            ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
          ) AS rep_pubs
          FROM (
            SELECT
              p2.publication_number,
              p2.title_text,
              pa2.filing_date,
              pa2.publication_date,
              COALESCE(p2.primary_cpc_codes[1], p2.cpc_codes[1]) AS primary_cpc,
              p2.entity_status,
              p2.pct_number
            FROM patent.publication_assignee pa2
            JOIN patent.publication p2 ON p2.publication_number = pa2.publication_number
            WHERE pa2.assignee_dict_id = tc.assignee_id
              AND (pa2.filing_date >= ${minDate} OR (pa2.filing_date IS NULL AND pa2.publication_date >= ${minDate}))
              AND (p2.cpc_prefixes && ${downstreamPrefixes}::text[] OR p2.ipc_prefixes && ${downstreamPrefixes}::text[])
              ${keywordClauseLateral}
            ORDER BY pa2.filing_date DESC NULLS LAST, pa2.publication_date DESC NULLS LAST
            LIMIT ${MAX_REP_PATENTS_PER_CANDIDATE + 1}
          ) sub
          LEFT JOIN patent.publication_research pr2
            ON pr2.publication_number = sub.publication_number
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
                'citingResearchTopTerms', COALESCE(pr.top_terms, '{}'::text[])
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
          LEFT JOIN patent.publication_research pr
            ON pr.publication_number = ranked.citing_publication_number
          WHERE ranked.rn <= ${MAX_CITATIONS_PER_BUYER + 1}
          GROUP BY ranked.assignee_dict_id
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
          COALESCE(ted.citation_details, '[]'::jsonb) AS citation_details
        FROM buyer_counts bc
        JOIN patent.assignee_dict d ON d.id = bc.assignee_dict_id
        LEFT JOIN top_edge_details ted ON ted.assignee_dict_id = bc.assignee_dict_id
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
    const allowTrgm = primaryProbe.length >= MIN_TRGM_PROBE_LENGTH;
    const fetchLimit = MAX_CANDIDATE_MATCH_FETCH + 1;

    const fuzzyBranchSql = allowTrgm
      ? Prisma.sql`
          UNION ALL
          SELECT id, match_tier, total_pub_count
          FROM (
            SELECT
              d.id,
              2 AS match_tier,
              d.total_pub_count
            FROM patent.assignee_dict d
            WHERE d.name_norm % ${primaryProbe}
            ORDER BY public.similarity(d.name_norm, ${primaryProbe}) DESC, d.total_pub_count DESC, d.id ASC
            LIMIT ${fetchLimit}
          ) trgm_top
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
          d.total_pub_count
        FROM patent.assignee_dict d
        WHERE d.name_norm = ANY(${exactNorms}::text[])
           OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[])
           OR d.group_brand_stem = ANY(${stems}::text[])
        ORDER BY match_tier ASC, d.total_pub_count DESC, d.id ASC
        LIMIT ${fetchLimit}
      ),
      merged_ids AS (
        SELECT
          id,
          MIN(match_tier) AS match_tier,
          MAX(total_pub_count) AS total_pub_count
        FROM (
          SELECT id, match_tier, total_pub_count FROM exact_and_stem
          ${fuzzyBranchSql}
        ) combined
        GROUP BY id
        ORDER BY MIN(match_tier) ASC, MAX(total_pub_count) DESC, id ASC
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
            'filing_date', sub.filing_date,
            'publication_date', sub.publication_date,
            'primary_cpc', sub.primary_cpc,
            'entity_status', sub.entity_status,
            'pct_number', sub.pct_number,
            'research_top_terms', COALESCE(pr.top_terms, '{}'::text[]),
            'research_similar_pubs', COALESCE(pr.similar_pub_numbers, '{}'::text[])
          )
          ORDER BY sub.filing_date DESC NULLS LAST, sub.publication_date DESC NULLS LAST, sub.publication_number DESC
        ) AS rep_pubs
        FROM (
          SELECT
            p.publication_number,
            p.title_text,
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
        LEFT JOIN patent.publication_research pr
          ON pr.publication_number = sub.publication_number
      ) reps ON true
      ORDER BY m.match_tier ASC, m.total_pub_count DESC, m.id ASC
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
      const dictRows: CandidateMatchRow[] =
        allowTrgm && typeof this.prisma.$transaction === 'function'
          ? await this.prisma.$transaction(async (tx) => {
              await tx.$executeRaw(Prisma.sql`SET LOCAL TRANSACTION READ ONLY`);
              await tx.$executeRaw(Prisma.sql`SET LOCAL pg_trgm.similarity_threshold = 0.72`);
              return tx.$queryRaw<CandidateMatchRow[]>(candidateMatchSql);
            })
          : await this.prisma.$queryRaw<CandidateMatchRow[]>(candidateMatchSql);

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
