-- psql -X -v ON_ERROR_STOP=1 -v run_id=<uuid> -f scripts/metrics/discovery-run-calls.sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '20s';

WITH target AS (
  SELECT id, workspace_id, stats, execution_plan_queries
  FROM discovery_run
  WHERE id = :'run_id'::uuid
), events AS (
  SELECT e.type, e.payload
  FROM target t JOIN run_event e ON e.run_id = t.id AND e.workspace_id = t.workspace_id
  WHERE e.type IN ('company_enrichment_observed', 'company_domain_lookup_completed')
), batches AS (
  SELECT payload
  FROM events
  WHERE type = 'company_enrichment_observed'
    AND payload->>'stage' = 'acquisition_calls'
    AND payload->>'version' = '1'
), samples AS (
  SELECT sample->>'kind' AS kind, sample->>'phase' AS phase, sample->>'provider' AS provider,
         sample->>'outcome' AS outcome,
         CASE WHEN jsonb_typeof(sample->'count') = 'number' THEN (sample->>'count')::bigint END AS count, sample->>'timeoutReason' AS timeout_reason,
         CASE WHEN jsonb_typeof(sample->'elapsedMs') = 'number'
              THEN (sample->>'elapsedMs')::double precision END AS elapsed_ms
  FROM batches
  CROSS JOIN LATERAL jsonb_array_elements(payload->'samples') s(sample)
), search AS (
  SELECT kind, provider, count(*) AS calls, count(elapsed_ms) AS timed_samples,
         count(*) FILTER (WHERE outcome = 'results') AS with_results,
         count(*) FILTER (WHERE outcome = 'empty') AS empty,
         count(*) FILTER (WHERE outcome IN ('error', 'timeout')) AS errors,
         count(*) FILTER (WHERE outcome IN ('unknown', 'cancelled')) AS unknown_or_cancelled,
         round(count(*) FILTER (WHERE outcome = 'results')::numeric / count(*), 4) AS result_rate,
         round(percentile_cont(0.50) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p50_ms,
         round(percentile_cont(0.95) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p95_ms
  FROM samples WHERE kind IN ('search', 'search_engine')
  GROUP BY kind, provider
), cache AS (
  SELECT count(*) FILTER (WHERE outcome = 'hit') AS hits,
         count(*) FILTER (WHERE outcome = 'miss') AS misses,
         count(*) FILTER (WHERE outcome NOT IN ('hit', 'miss')) AS other,
         round(count(*) FILTER (WHERE outcome = 'hit')::numeric /
           nullif(count(*) FILTER (WHERE outcome IN ('hit', 'miss')), 0), 4) AS row_hit_rate
  FROM samples WHERE kind = 'cache' AND provider = 'url_content_cache'
), cache_use AS (
  SELECT provider, count(*) AS decisions, count(*) FILTER (WHERE outcome = 'hit') AS served,
         round(count(*) FILTER (WHERE outcome = 'hit')::numeric / count(*), 4) AS served_rate
  FROM samples WHERE kind = 'cache_use' GROUP BY provider
), vendor_search AS (
  SELECT phase, provider, sum(count) AS reported_search_actions
  FROM samples WHERE kind = 'vendor_search' GROUP BY phase, provider
), domain_waits AS (
  SELECT (payload->'ms'->>'brokerQueue')::double precision +
         (payload->'ms'->>'adapterQueue')::double precision AS elapsed_ms
  FROM events
  WHERE type = 'company_domain_lookup_completed'
    AND jsonb_typeof(payload->'ms'->'brokerQueue') = 'number'
    AND jsonb_typeof(payload->'ms'->'adapterQueue') = 'number'
), domain_wait AS (
  SELECT count(elapsed_ms) AS lookups,
         round(percentile_cont(0.50) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p50_ms,
         round(percentile_cont(0.95) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p95_ms
  FROM domain_waits
), timings AS (
  SELECT phase, kind, count(*) AS observations, count(elapsed_ms) AS timed_samples,
         count(*) FILTER (WHERE outcome = 'timeout') AS timeouts,
         round(percentile_cont(0.50) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p50_ms,
         round(percentile_cont(0.95) WITHIN GROUP (ORDER BY elapsed_ms)::numeric, 1) AS p95_ms
  FROM samples WHERE kind IN ('queue', 'fetch', 'render', 'model', 'model_wire')
  GROUP BY phase, kind
), render AS (
  SELECT count(*) AS calls, count(*) FILTER (WHERE outcome = 'timeout') AS timeouts,
         count(*) FILTER (WHERE outcome = 'unknown') AS unknown
  FROM samples WHERE kind = 'render'
), timeouts AS (
  SELECT phase, timeout_reason AS reason, count(*) AS observations
  FROM samples WHERE timeout_reason IS NOT NULL GROUP BY phase, timeout_reason
), legacy_yields AS (
  SELECT t.id AS run_id, t.workspace_id, u.meta->>'queryOrdinal' AS ordinal, p.item AS item
  FROM target t
  JOIN usage_ledger u ON u.workspace_id = t.workspace_id AND u.ref_id = t.id::text
    AND u.resource_type = 'provider_call' AND u.ref_type = 'discovery_run'
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(u.meta->'providerYields') = 'array'
         THEN u.meta->'providerYields' ELSE '[]'::jsonb END
  ) p(item)
  WHERE u.meta->>'queryOrdinal' ~ '^[0-9]{1,5}$'
), lineage AS (
  SELECT a.workspace_id, a.run_id, a.query_ordinal, a.canonical_company_id
  FROM target t JOIN discovery_source_company_attribution a
    ON a.workspace_id = t.workspace_id AND a.run_id = t.id
  UNION
  SELECT a.workspace_id, a.run_id, a.query_ordinal, a.canonical_company_id
  FROM target t JOIN discovery_company_materialization_outcome a
    ON a.workspace_id = t.workspace_id AND a.run_id = t.id
  WHERE a.canonical_company_id IS NOT NULL
  UNION
  SELECT y.workspace_id, y.run_id, y.ordinal::integer, i.canonical_id
  FROM legacy_yields y
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(y.item->'acceptedRawRecordIds') = 'array'
         THEN y.item->'acceptedRawRecordIds' ELSE '[]'::jsonb END
  ) raw(id)
  JOIN identity_link i ON i.workspace_id = y.workspace_id AND i.canonical_type = 'company'
    AND i.raw_record_id = CASE WHEN raw.id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN raw.id::uuid END
), qualified AS (
  SELECT count(DISTINCT l.query_ordinal) AS linked_queries, count(DISTINCT j.id) AS linked_companies
  FROM lineage l
  LEFT JOIN discovery_company_job original
    ON original.workspace_id = l.workspace_id AND original.run_id = l.run_id
    AND original.canonical_company_id = l.canonical_company_id
  JOIN discovery_company_job j
    ON j.workspace_id = l.workspace_id AND j.run_id = l.run_id
    AND j.canonical_company_id = coalesce(
      substring(original.last_error_code from '^L1_REGISTRY_REBOUND:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$')::uuid,
      l.canonical_company_id
    )
  WHERE j.stage = 'done' AND j.verdict_deep = 'match'
), query_counts AS (
  SELECT count(*) FILTER (WHERE payload->>'phase' = 'l0') AS l0_observation_batches,
         count(DISTINCT payload->>'queryOrdinal') FILTER (WHERE payload->>'phase' = 'l0') AS observed_queries,
         coalesce(sum((payload->>'dropped')::bigint), 0) AS dropped_samples,
         count(*) AS batches
  FROM batches
), planned AS (
  SELECT COALESCE(
    CASE WHEN (stats->>'queriesTotal') ~ '^[0-9]{1,5}$' THEN (stats->>'queriesTotal')::integer END,
    CASE WHEN jsonb_typeof(execution_plan_queries) = 'array' THEN jsonb_array_length(execution_plan_queries) END
  ) AS planned_queries
  FROM target
)
SELECT jsonb_build_object(
  'run_id', :'run_id'::uuid,
  'found', EXISTS (SELECT 1 FROM target),
  'coverage', (SELECT to_jsonb(query_counts) FROM query_counts),
  'search', COALESCE((SELECT jsonb_agg(to_jsonb(search) ORDER BY kind, provider) FROM search), '[]'::jsonb),
  'vendor_search', COALESCE((SELECT jsonb_agg(to_jsonb(vendor_search) ORDER BY phase, provider) FROM vendor_search), '[]'::jsonb),
  'url_cache', (SELECT to_jsonb(cache) FROM cache),
  'url_cache_use', COALESCE((SELECT jsonb_agg(to_jsonb(cache_use) ORDER BY provider) FROM cache_use), '[]'::jsonb),
  'domain_lookup_queue', (SELECT to_jsonb(domain_wait) FROM domain_wait),
  'render', (SELECT to_jsonb(render) FROM render),
  'stage_timings', COALESCE((SELECT jsonb_agg(to_jsonb(timings) ORDER BY phase, kind) FROM timings), '[]'::jsonb),
  'timeouts', COALESCE((SELECT jsonb_agg(to_jsonb(timeouts) ORDER BY phase, reason) FROM timeouts), '[]'::jsonb),
  'qualified_company_linkage', (
    SELECT to_jsonb(qualified) || to_jsonb(planned) ||
           jsonb_build_object('share_of_planned_queries', round(linked_queries::numeric / nullif(planned_queries, 0), 4))
    FROM planned CROSS JOIN qualified
  )
);
ROLLBACK;
