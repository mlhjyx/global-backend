import { Prisma } from '@prisma/client';
import { targetCountryCodes } from './search-localization';

type MarketScope = {
  run_id: string;
  ordinals: number[];
  whole: boolean;
};

/**
 * Receipts number the stable priority sort used by loadPlanQueries. Reconstruct
 * that order from the frozen plan, returning only market fields. A query that
 * spans markets cannot be prorated into one of them from an aggregate count.
 */
export async function sourceYieldMarkets(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  workspaceId: string,
  icpId: string | null,
  windowDays: number,
  countries: readonly string[],
): Promise<MarketScope[] | null> {
  if (!countries.length) return null;
  const rows = await db.$queryRaw<Array<{ run_id: string; markets: Record<string, unknown>[] }>>(Prisma.sql`
    SELECT dr.id AS run_id, jsonb_agg(jsonb_build_object(
        'country', q.item->'filters'->'country',
        'iso_country', q.item->'filters'->'iso_country',
        'buyer_country', q.item->'filters'->'buyer_country',
        'region', q.item->'filters'->'region'
      ) ORDER BY CASE WHEN jsonb_typeof(q.item->'priority') = 'number'
          THEN (q.item->>'priority')::numeric ELSE 99 END, q.pos) AS markets
    FROM discovery_run dr
    LEFT JOIN discovery_query_plan p ON p.workspace_id = dr.workspace_id AND p.id = dr.plan_id
    CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(dr.execution_plan_queries) = 'array' THEN dr.execution_plan_queries
      WHEN jsonb_typeof(dr.v3_plan_queries) = 'array' THEN dr.v3_plan_queries
      WHEN jsonb_typeof(p.queries) = 'array' THEN p.queries ELSE '[]'::jsonb END)
      WITH ORDINALITY AS q(item, pos)
    WHERE dr.workspace_id = ${workspaceId}::uuid AND (${icpId}::uuid IS NULL OR dr.icp_id = ${icpId}::uuid)
      AND dr.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
    GROUP BY dr.id
  `);
  const selected: MarketScope[] = [];
  for (const { run_id, markets } of rows) {
    const ordinals: number[] = [];
    markets.forEach((filters, index) => {
      const codes = targetCountryCodes({ filters });
      if (codes.length && codes.every(code => countries.includes(code.toUpperCase()))) ordinals.push(index);
    });
    if (ordinals.length) selected.push({ run_id, ordinals, whole: ordinals.length === markets.length });
  }
  return selected;
}

/** An older run without query receipts is attributable only if all of its
 * queries are in scope. Do not infer its market from today's editable ICP. */
export function marketRunJoin(selection: MarketScope[] | null): Prisma.Sql {
  return selection === null ? Prisma.empty : Prisma.sql`
    JOIN jsonb_to_recordset(${JSON.stringify(selection)}::jsonb)
      AS selected(run_id uuid, ordinals int[], whole boolean) ON selected.run_id = dr.id
  `;
}
