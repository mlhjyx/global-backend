/**
 * source_yield_ledger 的生产写入（获客 vNext W3 边际产出会计）。
 *
 * 写入点：流式与非流式的 finalize activities —— run 终结的同一事务
 * 内、DiscoveryRunCompleted 事件之前调用 writeSourceYieldLedger(tx, …)，只在
 * 「本次调用真正完成了状态迁移」的分支执行（alreadyRecorded 重试路径不再写）。
 *
 * 口径（逐 (run, provider, query) 一行）：
 *   - record_count：优先使用本次查询记录在 usage_ledger 的供应商产出数，
 *     历史数据回退到 discovery_query_operation_attempt 的供应商自报产出；
 *   - cost_microusd：优先使用供应商明细。历史查询费用只有在单供应商时
 *     才归属给该供应商，无法归属记 0；
 *   - new_qualified_count：「本 run 新发现且判定合格」的公司数。新发现 =
 *     受治理物化的 CREATED 或旧版物化的 created_company（公司在本 run 首次进入
 *     本 workspace）；合格 = 非流式 judgment_record 的 FIT，或流式本 run 已完成的 L1 match。同一公司出现在多条查询/多个源时，按 (query_ordinal,
 *     record_index, provider) 归给它**最早**的那条产出，避免重复计数——这样
 *     「每源每美元新增合格公司」的分母（成本）与分子（唯一公司数）都无重复。
 *
 * 幂等：唯一键 (workspace_id, run_id, provider_key, query_key)，ON CONFLICT DO
 * NOTHING —— finalize 重试不会写第二行。
 */
import { Prisma } from "@prisma/client";

export interface SourceYieldLedgerScope {
  readonly workspaceId: string;
  readonly runId: string;
  readonly streaming?: boolean;
}

/** finalizeRun 传入工作空间事务客户端。 */
type RawExecutor = Pick<Prisma.TransactionClient, "$executeRaw">;

/**
 * 为一个 run 写入账本行；返回实际插入的行数（重复执行时为 0）。
 * 必须在已设置 app.current_workspace_id 的事务内（或 owner 连接）调用。
 */
export async function writeSourceYieldLedger(
  db: RawExecutor,
  scope: SourceYieldLedgerScope,
): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    WITH query_usage AS (
      SELECT workspace_id, meta, cost_usd
      FROM usage_ledger
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND resource_type = 'provider_call'
        AND ref_type = 'discovery_run'
        AND ref_id = ${scope.runId}
        AND meta->>'queryKey' ~ '^[a-f0-9]{64}$'
    ), provider_usage AS (
      SELECT u.workspace_id, u.meta->>'queryKey' AS query_key,
        part->>'providerKey' AS provider_key,
        SUM((part->>'recordCount')::bigint)::bigint AS record_count,
        SUM((part->>'costCents')::bigint * 10000)::bigint AS cost_microusd
      FROM query_usage u
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(u.meta->'providerYields') = 'array'
          THEN u.meta->'providerYields' ELSE '[]'::jsonb END
      ) part
      WHERE part->>'providerKey' ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
        AND part->>'recordCount' ~ '^[0-9]{1,10}$'
        AND part->>'costCents' ~ '^[0-9]{1,10}$'
      GROUP BY u.workspace_id, u.meta->>'queryKey', part->>'providerKey'
    ), legacy_cost AS (
      SELECT workspace_id, meta->>'queryKey' AS query_key,
        meta->'providers'->>0 AS provider_key,
        SUM(ROUND(cost_usd::numeric * 1000000))::bigint AS cost_microusd
      FROM query_usage
      WHERE CASE WHEN jsonb_typeof(meta->'providers') = 'array'
          THEN jsonb_array_length(meta->'providers') = 1 ELSE FALSE END
        AND cost_usd BETWEEN 0 AND 10000000
      GROUP BY workspace_id, meta->>'queryKey', meta->'providers'->>0
    ), per_provider AS (
      SELECT workspace_id, ${scope.runId}::uuid AS run_id, provider_key, query_key,
        record_count, cost_microusd
      FROM provider_usage
      UNION ALL
      SELECT a.workspace_id, a.run_id, a.provider_key, a.query_key,
        SUM(a.provider_record_count)::bigint AS record_count,
        COALESCE(MAX(c.cost_microusd), 0)::bigint AS cost_microusd
      FROM discovery_query_operation_attempt a
      LEFT JOIN legacy_cost c
        ON c.workspace_id = a.workspace_id AND c.query_key = a.query_key AND c.provider_key = a.provider_key
      WHERE a.workspace_id = ${scope.workspaceId}::uuid
        AND a.run_id = ${scope.runId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM provider_usage p
          WHERE p.workspace_id = a.workspace_id AND p.query_key = a.query_key AND p.provider_key = a.provider_key
        )
      GROUP BY a.workspace_id, a.run_id, a.provider_key, a.query_key
    ), created_company AS (
      SELECT workspace_id, run_id, canonical_company_id, provider_key, query_key, query_ordinal, record_index
      FROM discovery_company_materialization_outcome
      WHERE workspace_id = ${scope.workspaceId}::uuid AND run_id = ${scope.runId}::uuid
        AND outcome = 'CANONICALIZED' AND mutation_class = 'CREATED' AND canonical_company_id IS NOT NULL
      UNION ALL
      SELECT workspace_id, run_id, canonical_company_id, provider_key, query_key, query_ordinal, record_index
      FROM discovery_source_company_attribution
      WHERE workspace_id = ${scope.workspaceId}::uuid AND run_id = ${scope.runId}::uuid AND created_company
    ), qualified_company AS (
      SELECT DISTINCT ON (c.canonical_company_id) c.provider_key, c.query_key
      FROM created_company c
      WHERE CASE WHEN ${scope.streaming === true} THEN EXISTS (
        SELECT 1 FROM discovery_company_job job
        WHERE job.workspace_id = c.workspace_id AND job.run_id = c.run_id
          AND job.canonical_company_id = c.canonical_company_id AND job.stage = 'done' AND job.verdict_deep = 'match'
      ) ELSE EXISTS (
        SELECT 1 FROM judgment_record j
        WHERE j.workspace_id = c.workspace_id AND j.run_id = c.run_id
          AND j.canonical_company_id = c.canonical_company_id AND j.verdict = 'FIT'
      ) END
      ORDER BY c.canonical_company_id, c.query_ordinal, c.record_index, c.provider_key
    ), new_qualified AS (
      SELECT provider_key, query_key, COUNT(*)::bigint AS n
      FROM qualified_company
      GROUP BY provider_key, query_key
    )
    INSERT INTO source_yield_ledger
      (workspace_id, run_id, provider_key, query_key, record_count, new_qualified_count, cost_microusd)
    SELECT
      p.workspace_id,
      p.run_id,
      p.provider_key,
      p.query_key,
      p.record_count,
      COALESCE(q.n, 0),
      p.cost_microusd
    FROM per_provider p
    LEFT JOIN new_qualified q
      ON q.provider_key = p.provider_key AND q.query_key = p.query_key
    ON CONFLICT (workspace_id, run_id, provider_key, query_key) DO NOTHING
  `);
}
