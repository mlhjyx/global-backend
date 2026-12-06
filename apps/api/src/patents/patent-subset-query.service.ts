import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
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
  | 'empty_uninitialized';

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
  readonly representativePublications: Array<{
    readonly publicationNumber: string;
    readonly title: string | null;
    readonly filingDate: number | null;
    readonly googlePatentsUrl: string;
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
 * 实现《P0 专利本地子集与名称归一技术规格》§6.2 全部 5 项能力，并强制执行 §6.3 哨兵 + 30 分钟心跳四态平稳降级。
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

  constructor(private readonly prisma: PrismaService) {}

  clearAvailabilityCache(): void {
    this.cachedAvailability = null;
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
          SELECT id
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
        stale_active_run AS (
          SELECT id
          FROM patent.sync_run
          WHERE status IN ('RUNNING', 'REBUILDING')
            AND heartbeat_at < clock_timestamp() - interval '30 minutes'
          ORDER BY started_at DESC
          LIMIT 1
        ),
        prior_history AS (
          SELECT 1 AS has_prior
          FROM patent.sync_run
          WHERE data_ready = true OR clears_unlogged_data = true
          LIMIT 1
        ),
        valid_sentinel AS (
          SELECT g.sync_run_id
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
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM active_fresh_rebuild) THEN 'rebuilding'
            WHEN EXISTS (SELECT 1 FROM valid_sentinel) AND (SELECT ok FROM all_unlogged_data_nonempty) THEN 'ready'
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
          'PATENT_SUBSET_REBUILD_STALE: active patent.sync_run heartbeat exceeded 30m threshold; degrading queries safely until Parquet rebuild completes',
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
      throw err;
    }
  }

  /** §6.2 能力 1：下游整机分类 + 零件关键词召回（自动排除高校与自然人，返回 upstreamPrimaryRatio） */
  async recallDownstreamOemCandidates(input: DownstreamOemRecallInput): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly items: DownstreamOemCandidateItem[];
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return { availability: state.availability, items: [] };
    }

    const countries = input.targetCountries
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c));
    const downstreamPrefixes = normalizeQueryPrefixList(input.downstreamCpcPrefixes);
    if (countries.length === 0 || downstreamPrefixes.length === 0) {
      return { availability: 'ready', items: [] };
    }

    const minDate = input.minDate && input.minDate >= 18000101 ? Math.floor(input.minDate) : 20220101;
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
    const tsQuery = buildSimpleTsQueryString(input.partKeywords ?? []);

    const keywordClause = tsQuery
      ? Prisma.sql`AND to_tsvector('simple'::regconfig, coalesce(p.title_text, '') || ' ' || coalesce(p.title_original_text, '') || ' ' || coalesce(p.abstract_snippet, '')) @@ to_tsquery('simple'::regconfig, ${tsQuery})`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<
      Array<{
        assignee_id: bigint;
        name_norm: string;
        raw_name_variants: string[];
        effective_country: string;
        entity_kind: PatentEntityKind;
        total_pub_count: number;
        a1_pub_count: number;
        primary_cpc_prefix_counts: unknown;
        matched_pub_count: number;
        matched_family_count: number;
        rep_pubs: unknown;
      }>
    >(Prisma.sql`
      WITH matched_pubs AS (
        SELECT
          pa.assignee_dict_id,
          p.publication_number,
          COALESCE(NULLIF(p.family_id, ''), p.publication_number) AS fam_key,
          p.title_text,
          p.filing_date,
          p.publication_date
        FROM patent.publication p
        JOIN patent.publication_assignee pa
          ON pa.publication_number = p.publication_number
        WHERE (p.cpc_prefixes && ${downstreamPrefixes}::text[] OR p.ipc_prefixes && ${downstreamPrefixes}::text[])
          AND COALESCE(p.filing_date, p.publication_date, 0) >= ${minDate}
          ${keywordClause}
      ),
      grouped AS (
        SELECT
          mp.assignee_dict_id,
          count(DISTINCT mp.publication_number)::int AS matched_pub_count,
          count(DISTINCT mp.fam_key)::int AS matched_family_count,
          (
            SELECT jsonb_agg(sub)
            FROM (
              SELECT DISTINCT ON (m2.publication_number)
                m2.publication_number,
                m2.title_text,
                m2.filing_date
              FROM matched_pubs m2
              WHERE m2.assignee_dict_id = mp.assignee_dict_id
              ORDER BY m2.publication_number, m2.filing_date DESC NULLS LAST
              LIMIT 5
            ) sub
          ) AS rep_pubs
        FROM matched_pubs mp
        GROUP BY mp.assignee_dict_id
      )
      SELECT
        d.id AS assignee_id,
        d.name_norm,
        d.raw_name_variants,
        COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
        d.entity_kind,
        d.total_pub_count,
        d.a1_pub_count,
        d.primary_cpc_prefix_counts,
        g.matched_pub_count,
        g.matched_family_count,
        g.rep_pubs
      FROM grouped g
      JOIN patent.assignee_dict d ON d.id = g.assignee_dict_id
      WHERE d.entity_kind IN ('corporate', 'ip_holding_shell')
        AND d.is_natural_person = false
        AND d.shell_unresolved = false
        AND COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) = ANY(${countries}::text[])
      ORDER BY g.matched_family_count DESC, g.matched_pub_count DESC, d.recent_pub_count DESC
      LIMIT ${limit}
    `);

    const upstreamPrefixes = input.upstreamCompetitorCpcPrefixes ?? [];
    const items: DownstreamOemCandidateItem[] = rows.map((r) => {
      const repsRaw = Array.isArray(r.rep_pubs) ? r.rep_pubs : [];
      const representativePublications = repsRaw.map((item: Record<string, unknown>) => {
        const pubNo = String(item.publication_number ?? '');
        return {
          publicationNumber: pubNo,
          title: typeof item.title_text === 'string' ? item.title_text : null,
          filingDate: typeof item.filing_date === 'number' ? item.filing_date : null,
          googlePatentsUrl: toGooglePatentsUrl(pubNo),
        };
      });

      const a1Ratio =
        r.total_pub_count > 0
          ? Number(Math.min(1, r.a1_pub_count / r.total_pub_count).toFixed(4))
          : 0;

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
        representativePublications,
      };
    });

    return { availability: 'ready', items };
  }

  /** §6.2 能力 2：标杆零部件品牌专利池定位（联合近 5 年主表与 2017–2021 benchmark_anchor） */
  async locateBenchmarkBrandPool(
    input: BenchmarkBrandPoolInput,
  ): Promise<BenchmarkBrandPoolResult> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return {
        availability: state.availability,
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
      ORDER BY d.total_pub_count DESC
      LIMIT 100
    `);

    const assigneeIds = assigneeRows.map((r) => Number(r.id));
    const assigneeBigInts = assigneeRows.map((r) => r.id);
    const cpcPrefixes = normalizeQueryPrefixList(input.cpcPrefixes ?? []);
    const maxPubs = Math.min(Math.max(Math.floor(input.limitPublications ?? 5_000), 1), 25_000);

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
        LIMIT ${maxPubs}
      `);
      for (const row of mainPubs) {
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
      LIMIT ${maxPubs}
    `);
    for (const row of anchorPubs) {
      pubSet.add(row.publication_number);
      if (row.family_id) famSet.add(row.family_id);
    }

    return {
      availability: 'ready',
      assigneeDictIds: assigneeIds,
      matchedAssignees: assigneeRows.map((r) => ({
        id: Number(r.id),
        nameNorm: r.name_norm,
        resolvedCountry: r.resolved_country,
        rawName: r.raw_name_variants[0] ?? r.name_norm,
      })),
      publicationNumbers: [...pubSet],
      familyIds: [...famSet],
    };
  }

  /** §6.2 能力 3：前向引证反查与引证来源分列计数（命中 citation_edge_forward_cover_idx） */
  async findForwardCitationBuyers(input: ForwardCitationBuyerInput): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly items: ForwardCitationBuyerItem[];
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return { availability: state.availability, items: [] };
    }

    const citedPubs = input.citedPublicationNumbers
      .map((p) => p.trim())
      .filter(Boolean);
    if (citedPubs.length === 0) {
      return { availability: 'ready', items: [] };
    }

    const minDate =
      input.citingMinDate && input.citingMinDate >= 18000101
        ? Math.floor(input.citingMinDate)
        : 20230101;
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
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

    const edgeRows = await this.prisma.$queryRaw<
      Array<{
        assignee_id: bigint;
        name_norm: string;
        raw_name_variants: string[];
        effective_country: string;
        entity_kind: PatentEntityKind;
        citing_publication_number: string;
        cited_publication_number: string;
        citation_origin: 'applicant' | 'examiner' | 'unknown';
        raw_category: string;
        raw_type: string;
        citing_title: string | null;
        citing_publication_date: number | null;
      }>
    >(Prisma.sql`
      SELECT
        d.id AS assignee_id,
        d.name_norm,
        d.raw_name_variants,
        COALESCE(d.inferred_operating_country, NULLIF(d.resolved_country, '')) AS effective_country,
        d.entity_kind,
        ce.citing_publication_number,
        ce.cited_publication_number,
        ce.citation_origin,
        ce.raw_category,
        ce.raw_type,
        p.title_text AS citing_title,
        ce.citing_publication_date
      FROM patent.citation_edge ce
      JOIN patent.publication_assignee pa
        ON pa.publication_number = ce.citing_publication_number
      JOIN patent.assignee_dict d
        ON d.id = pa.assignee_dict_id
      LEFT JOIN patent.publication p
        ON p.publication_number = ce.citing_publication_number
      WHERE ce.cited_publication_number = ANY(${citedPubs}::text[])
        AND COALESCE(ce.citing_publication_date, 0) >= ${minDate}
        AND d.entity_kind IN ('corporate', 'ip_holding_shell')
        AND d.is_natural_person = false
        AND d.shell_unresolved = false
        ${countryClause}
        ${excludeClause}
      ORDER BY ce.citing_publication_date DESC NULLS LAST
      LIMIT 5000
    `);

    const byAssignee = new Map<
      number,
      {
        assigneeDictId: number;
        assigneeName: string;
        nameNorm: string;
        effectiveCountry: string;
        entityKind: PatentEntityKind;
        applicantCitationCount: number;
        examinerCitationCount: number;
        unknownCitationCount: number;
        seenPairs: Set<string>;
        citations: CitationPairDetail[];
      }
    >();

    for (const r of edgeRows) {
      const id = Number(r.assignee_id);
      let bucket = byAssignee.get(id);
      if (!bucket) {
        bucket = {
          assigneeDictId: id,
          assigneeName: r.raw_name_variants[0] ?? r.name_norm,
          nameNorm: r.name_norm,
          effectiveCountry: r.effective_country ?? '',
          entityKind: r.entity_kind,
          applicantCitationCount: 0,
          examinerCitationCount: 0,
          unknownCitationCount: 0,
          seenPairs: new Set<string>(),
          citations: [],
        };
        byAssignee.set(id, bucket);
      }
      const pairKey = `${r.citing_publication_number}::${r.cited_publication_number}`;
      if (bucket.seenPairs.has(pairKey)) continue;
      bucket.seenPairs.add(pairKey);

      if (r.citation_origin === 'applicant') bucket.applicantCitationCount += 1;
      else if (r.citation_origin === 'examiner') bucket.examinerCitationCount += 1;
      else bucket.unknownCitationCount += 1;

      if (bucket.citations.length < 20) {
        bucket.citations.push({
          citingPub: r.citing_publication_number,
          citedPub: r.cited_publication_number,
          citationOrigin: r.citation_origin,
          rawCategory: r.raw_category,
          rawType: r.raw_type,
          citingTitle: r.citing_title,
          citingPublicationDate: r.citing_publication_date,
        });
      }
    }

    const items = [...byAssignee.values()]
      .sort(
        (a, b) =>
          b.applicantCitationCount - a.applicantCitationCount ||
          b.examinerCitationCount - a.examinerCitationCount ||
          b.unknownCitationCount - a.unknownCitationCount,
      )
      .slice(0, limit)
      .map(({ seenPairs: _seen, ...rest }) => rest);

    return { availability: 'ready', items };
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

    const rows = await this.prisma.$queryRaw<
      Array<{
        id: bigint;
        name_norm: string;
        resolved_country: string;
        entity_kind: PatentEntityKind;
        is_natural_person: boolean;
        legal_form_code: string | null;
        raw_name_variants: string[];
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
      ORDER BY d.total_pub_count DESC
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
  }

  /** §6.2 能力 5：已知候选公司三要素匹配与判定技术证据包生成（非 READY 时返回 SKIPPED_SUBSET_UNAVAILABLE） */
  async matchCompanyAndBuildEvidence(
    company: CandidateCompanyForPatentMatch,
  ): Promise<{
    readonly availability: PatentSubsetAvailability;
    readonly outcome: PatentCompanyMatchOutcome;
  }> {
    const state = await this.checkAvailability();
    if (state.availability !== 'ready') {
      return {
        availability: state.availability,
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

    const dictRows = await this.prisma.$queryRaw<
      Array<{
        id: bigint;
        name_norm: string;
        name_norm_ascii_fold: string | null;
        group_brand_stem: string;
        resolved_country: string;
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
      }>
    >(Prisma.sql`
      SELECT
        d.id,
        d.name_norm,
        d.name_norm_ascii_fold,
        d.group_brand_stem,
        d.resolved_country,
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
        d.top_ipc_codes
      FROM patent.assignee_dict d
      WHERE d.name_norm = ANY(${exactNorms}::text[])
         OR d.name_norm_ascii_fold = ANY(${exactNorms}::text[])
         OR d.group_brand_stem = ANY(${stems}::text[])
         OR d.name_norm % ${primaryProbe}
      ORDER BY d.total_pub_count DESC
      LIMIT 40
    `);

    if (dictRows.length === 0) {
      return {
        availability: 'ready',
        outcome: matchCanonicalCompanyToPatentAssignees(company, []),
      };
    }

    const candidateIds = dictRows.map((r) => r.id);
    const repPubRows = await this.prisma.$queryRaw<
      Array<{
        assignee_dict_id: bigint;
        publication_number: string;
        title_text: string | null;
        filing_date: number | null;
        publication_date: number | null;
      }>
    >(Prisma.sql`
      SELECT
        pa.assignee_dict_id,
        p.publication_number,
        p.title_text,
        p.filing_date,
        p.publication_date
      FROM patent.publication_assignee pa
      JOIN patent.publication p ON p.publication_number = pa.publication_number
      WHERE pa.assignee_dict_id = ANY(${candidateIds}::bigint[])
      ORDER BY pa.assignee_dict_id, pa.filing_date DESC NULLS LAST, pa.publication_date DESC NULLS LAST
      LIMIT 200
    `);

    const repsByAssignee = new Map<number, RepresentativePatentItem[]>();
    for (const r of repPubRows) {
      const aid = Number(r.assignee_dict_id);
      const arr = repsByAssignee.get(aid) ?? [];
      if (arr.length < 5) {
        arr.push({
          publicationNumber: r.publication_number,
          title: r.title_text,
          filingDate: r.filing_date,
          publicationDate: r.publication_date,
          googlePatentsUrl: toGooglePatentsUrl(r.publication_number),
        });
        repsByAssignee.set(aid, arr);
      }
    }

    const candidates: AssigneeCandidateForMatch[] = dictRows.map((r) => ({
      id: Number(r.id),
      nameNorm: r.name_norm,
      nameNormAsciiFold: r.name_norm_ascii_fold,
      groupBrandStem: r.group_brand_stem,
      resolvedCountry: r.resolved_country,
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
      representativePatents: repsByAssignee.get(Number(r.id)) ?? [],
    }));

    return {
      availability: 'ready',
      outcome: matchCanonicalCompanyToPatentAssignees(company, candidates),
    };
  }

  getAttributionText(): string {
    return PATENT_CC_BY_ATTRIBUTION;
  }
}
