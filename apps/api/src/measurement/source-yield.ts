/**
 * GET /metrics/source-yield（获客 vNext W3 + R01）：按日/周聚合 source_yield_ledger 的
 * 源边际产出——记录数、新增合格数、来源人工采纳数（manualAdoptedCount）及既有成本列。
 *
 * 口径：
 *   - 账本行由 finalizeRun 在 run 终结时写入（见 evaluation/source-yield-ledger.ts），
 *   - 桶 = computed_at（账本行计算时间）按 UTC 日/ISO 周截断（周桶=周一，与
 *     metric_rollup_weekly 同口径）；
 *   - manualAdoptedCount：仅在桶内全部账本行均具备归属证据（discovery_source_company_attribution
 *     或 discovery_company_materialization_outcome，或 0 记录且 0 合格）时返回精确整数；
 *     历史未记录归属的 run 返回 null（未知不记 0）。同一线索按全历史最早可归属 run 计一次，
 *     忽略重复归因行，并受 `to` 截止时间约束，避免跨时窗或未来采纳串入；
 *   - 原成本统计退役决定继续：不新增任何每采纳成本或新金额字段，仅保持既有字段兼容。
 */
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PROVIDER_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const GRANULARITIES = ["day", "week"] as const;
/** 与 controller 的 page.has_more 判定共用：省略 limit 时同样按 100 截断。 */
export const SOURCE_YIELD_DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

export type SourceYieldGranularity = (typeof GRANULARITIES)[number];

export interface SourceYieldBucket {
  bucket: string;
  providerKey: string;
  recordCount: number;
  newQualifiedCount: number;
  manualAdoptedCount: number | null;
  costMicrousd: number;
  costPerNewQualifiedUsd: number | null;
}

export class SourceYieldInputError extends Error {}

/** 单桶派生值（纯函数）：保留既有零产出语义，manualAdoptedCount 未知保持 null。 */
export function shapeSourceYieldBucket(row: {
  bucket: string;
  providerKey: string;
  recordCount: number;
  newQualifiedCount: number;
  manualAdoptedCount?: number | null;
  costMicrousd: number;
}): SourceYieldBucket {
  return {
    bucket: row.bucket,
    providerKey: row.providerKey,
    recordCount: row.recordCount,
    newQualifiedCount: row.newQualifiedCount,
    manualAdoptedCount: row.manualAdoptedCount ?? null,
    costMicrousd: row.costMicrousd,
    costPerNewQualifiedUsd:
      row.newQualifiedCount <= 0
        ? null
        : Math.round((row.costMicrousd / 1e6 / row.newQualifiedCount) * 1e6) / 1e6,
  };
}

@Injectable()
export class SourceYieldService {
  constructor(private readonly prisma: PrismaService) {}

  async byPeriod(input: {
    workspaceId: string;
    from?: string;
    to?: string;
    granularity?: string;
    providerKey?: string;
    limit?: number;
  }): Promise<SourceYieldBucket[]> {
    const granularity = (input.granularity ?? "week") as SourceYieldGranularity;
    if (!GRANULARITIES.includes(granularity)) {
      throw new SourceYieldInputError("granularity 必须是 day 或 week");
    }
    if (input.from !== undefined && !DAY.test(input.from)) {
      throw new SourceYieldInputError("from 必须是 YYYY-MM-DD");
    }
    if (input.to !== undefined && !DAY.test(input.to)) {
      throw new SourceYieldInputError("to 必须是 YYYY-MM-DD");
    }
    if (input.providerKey !== undefined && !PROVIDER_KEY.test(input.providerKey)) {
      throw new SourceYieldInputError("providerKey 格式不合法");
    }
    const limit = input.limit ?? SOURCE_YIELD_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new SourceYieldInputError(`limit 必须是 1..${MAX_LIMIT} 的整数`);
    }
    const from = input.from ? new Date(`${input.from}T00:00:00.000Z`) : null;
    const to = input.to ? new Date(`${input.to}T23:59:59.999Z`) : null;

    const rows = await this.prisma.withWorkspace(input.workspaceId, (tx) =>
      tx.$queryRaw<
        Array<{
          bucket: string;
          provider_key: string;
          record_count: bigint;
          new_qualified_count: bigint;
          manual_adopted_count: bigint | null;
          cost_microusd: bigint;
        }>
      >(Prisma.sql`
        WITH ledger_rows AS (
          SELECT
            l.workspace_id,
            l.run_id,
            l.provider_key,
            l.query_key,
            to_char(date_trunc(${granularity}::text, l.computed_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
            l.record_count,
            l.new_qualified_count,
            l.cost_microusd,
            (
              (l.record_count = 0 AND l.new_qualified_count = 0)
              OR EXISTS (
                SELECT 1
                FROM discovery_source_company_attribution sa
                WHERE sa.workspace_id = l.workspace_id
                  AND sa.run_id = l.run_id
                  AND sa.provider_key = l.provider_key
                  AND sa.query_key = l.query_key
                  AND (${to}::timestamptz IS NULL OR sa.created_at <= ${to}::timestamptz)
              )
              OR EXISTS (
                SELECT 1
                FROM discovery_company_materialization_outcome mo
                WHERE mo.workspace_id = l.workspace_id
                  AND mo.run_id = l.run_id
                  AND mo.provider_key = l.provider_key
                  AND mo.query_key = l.query_key
                  AND (${to}::timestamptz IS NULL OR mo.created_at <= ${to}::timestamptz)
              )
            ) AS attribution_known
          FROM source_yield_ledger l
          WHERE l.workspace_id = ${input.workspaceId}::uuid
            AND (${from}::timestamptz IS NULL OR l.computed_at >= ${from}::timestamptz)
            AND (${to}::timestamptz IS NULL OR l.computed_at <= ${to}::timestamptz)
            AND (${input.providerKey ?? null}::text IS NULL OR l.provider_key = ${input.providerKey ?? null}::text)
        ),
        latest_decision AS (
          SELECT DISTINCT ON (d.workspace_id, d.lead_id)
            d.workspace_id,
            d.lead_id,
            d.action
          FROM lead_decision d
          WHERE d.workspace_id = ${input.workspaceId}::uuid
            AND (${to}::timestamptz IS NULL OR (d.created_at AT TIME ZONE 'UTC') <= ${to}::timestamptz)
          ORDER BY d.workspace_id, d.lead_id, d.created_at DESC, d.id DESC
        ),
        accepted AS (
          SELECT
            ld.workspace_id,
            ld.icp_id,
            ld.canonical_company_id,
            MIN(d.created_at) AS first_accepted_at
          FROM lead ld
          JOIN latest_decision latest
            ON latest.workspace_id = ld.workspace_id
           AND latest.lead_id = ld.id
           AND latest.action = 'accept'
          JOIN lead_decision d
            ON d.workspace_id = ld.workspace_id
           AND d.lead_id = ld.id
           AND d.action = 'accept'
           AND (${to}::timestamptz IS NULL OR (d.created_at AT TIME ZONE 'UTC') <= ${to}::timestamptz)
          WHERE ld.workspace_id = ${input.workspaceId}::uuid
            -- 显式截止只统计当时的人工裁决。当前状态没有历史，后续拒绝不能改写此前的采纳。
            -- 未指定截止的实时口径仍要求线索当前有效，不能用历史采纳恢复当前资格。
            AND (${to}::timestamptz IS NOT NULL OR ld.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED'))
          GROUP BY ld.workspace_id, ld.icp_id, ld.canonical_company_id
        ),
        first_source AS (
          SELECT a.workspace_id, source.run_id, source.provider_key, source.query_key
          FROM accepted a
          CROSS JOIN LATERAL (
            SELECT s.run_id, s.provider_key, s.query_key
            FROM (
              SELECT workspace_id, run_id, provider_key, query_key, query_ordinal, record_index, created_at
              FROM discovery_source_company_attribution
              WHERE workspace_id = a.workspace_id
                AND canonical_company_id = a.canonical_company_id
              UNION ALL
              SELECT workspace_id, run_id, provider_key, query_key, query_ordinal, record_index, created_at
              FROM discovery_company_materialization_outcome
              WHERE workspace_id = a.workspace_id
                AND canonical_company_id = a.canonical_company_id
                AND outcome = 'CANONICALIZED'
            ) s
            JOIN discovery_run r
              ON r.workspace_id = s.workspace_id
             AND r.id = s.run_id
             AND r.icp_id = a.icp_id
            JOIN source_yield_ledger y
              ON y.workspace_id = s.workspace_id
             AND y.run_id = s.run_id
             AND y.provider_key = s.provider_key
             AND y.query_key = s.query_key
             AND (${to}::timestamptz IS NULL OR y.computed_at <= ${to}::timestamptz)
            WHERE s.created_at <= (a.first_accepted_at AT TIME ZONE 'UTC')
            ORDER BY r.created_at, s.query_ordinal, s.record_index, s.provider_key, s.run_id
            LIMIT 1
          ) source
        ),
        adopted_counts AS (
          SELECT workspace_id, run_id, provider_key, query_key, COUNT(*)::bigint AS adopted_count
          FROM first_source
          GROUP BY workspace_id, run_id, provider_key, query_key
        )
        SELECT
          l.bucket,
          l.provider_key,
          COALESCE(SUM(l.record_count), 0)::bigint AS record_count,
          COALESCE(SUM(l.new_qualified_count), 0)::bigint AS new_qualified_count,
          CASE
            WHEN BOOL_AND(l.attribution_known) THEN COALESCE(SUM(ac.adopted_count), 0)::bigint
            ELSE NULL::bigint
          END AS manual_adopted_count,
          COALESCE(SUM(l.cost_microusd), 0)::bigint AS cost_microusd
        FROM ledger_rows l
        LEFT JOIN adopted_counts ac
          ON ac.workspace_id = l.workspace_id
         AND ac.run_id = l.run_id
         AND ac.provider_key = l.provider_key
         AND ac.query_key = l.query_key
        GROUP BY 1, 2
        ORDER BY 1 DESC, 2 ASC
        LIMIT ${limit}
      `),
    );

    return rows.map((row) =>
      shapeSourceYieldBucket({
        bucket: row.bucket,
        providerKey: row.provider_key,
        recordCount: Number(row.record_count),
        newQualifiedCount: Number(row.new_qualified_count),
        manualAdoptedCount:
          row.manual_adopted_count === null ? null : Number(row.manual_adopted_count),
        costMicrousd: Number(row.cost_microusd),
      }),
    );
  }
}
