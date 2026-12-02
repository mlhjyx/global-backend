import type { Prisma } from '@prisma/client';

/**
 * The current materializer does not produce governed materialization outcomes.
 * Resolve its committed company links back to the query that inserted each raw
 * row. The insert and the canonical/identity writes share one transaction.
 */
export async function recordLegacySourceAttribution(
  tx: Prisma.TransactionClient,
  scope: { workspaceId: string; runId: string },
  companyIds: readonly string[],
  createdCompanyIds: readonly string[],
): Promise<void> {
  if (!companyIds.length) return;
  await tx.$executeRaw`
    WITH raw_origin AS (
      SELECT u.meta->>'queryKey' AS query_key, (u.meta->>'queryOrdinal')::int AS query_ordinal,
        part->>'providerKey' AS provider_key, ids.raw_id, (ids.ordinality - 1)::int AS record_index
      FROM public.usage_ledger u
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(u.meta->'providerYields') = 'array'
          THEN u.meta->'providerYields' ELSE '[]'::jsonb END
      ) part
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(part->'acceptedRawRecordIds') = 'array'
          THEN part->'acceptedRawRecordIds' ELSE '[]'::jsonb END
      ) WITH ORDINALITY ids(raw_id, ordinality)
      WHERE u.workspace_id = ${scope.workspaceId}::uuid
        AND u.resource_type = 'provider_call'
        AND u.ref_type = 'discovery_run'
        AND u.ref_id = ${scope.runId}
        AND u.meta->>'queryKey' ~ '^[a-f0-9]{64}$'
        AND u.meta->>'queryOrdinal' ~ '^[0-9]{1,8}$'
    ), first_source AS (
      SELECT DISTINCT ON (l.canonical_id) l.canonical_id, o.provider_key, o.query_key, o.query_ordinal, o.record_index
      FROM public.identity_link l
      JOIN raw_origin o ON l.raw_record_id::text = o.raw_id
      WHERE l.workspace_id = ${scope.workspaceId}::uuid AND l.canonical_type = 'company'
        AND l.canonical_id = ANY(${companyIds}::uuid[])
      ORDER BY l.canonical_id, o.query_ordinal, o.record_index, o.provider_key
    )
    INSERT INTO public.discovery_source_company_attribution
      (workspace_id, run_id, canonical_company_id, provider_key, query_key, query_ordinal, record_index, created_company)
    SELECT ${scope.workspaceId}::uuid, ${scope.runId}::uuid, canonical_id, provider_key, query_key,
      query_ordinal, record_index, canonical_id = ANY(${createdCompanyIds}::uuid[])
    FROM first_source
    ON CONFLICT (workspace_id, run_id, canonical_company_id) DO NOTHING
  `;
}
