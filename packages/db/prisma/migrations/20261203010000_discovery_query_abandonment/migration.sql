BEGIN;
SET LOCAL lock_timeout = '5s';

-- The existing trigger allows only IN_FLIGHT -> terminal, and makes terminal rows immutable.
ALTER TABLE public.execution_operation DROP CONSTRAINT execution_operation_shape,
  ADD CONSTRAINT execution_operation_shape CHECK (
    request_sha256 ~ '^[0-9a-f]{64}$'
    AND (state IN ('IN_FLIGHT', 'SUCCEEDED', 'FAILED', 'UNKNOWN') OR
      (state = 'ABANDONED' AND producer = 'discovery.execute_query'
       AND subject_id = attempt_id AND operation_key = request_sha256))
    AND ((state = 'SUCCEEDED' AND
      result_schema IS NOT NULL AND result_digest IS NOT NULL
      AND result_digest ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(result_json) = 'object'
      AND result_json->>'schema' IS NOT DISTINCT FROM result_schema
      AND result_json->>'digest' IS NOT DISTINCT FROM result_digest)
      OR (state <> 'SUCCEEDED' AND num_nonnulls(result_schema, result_digest, result_json) = 0))
  ) NOT VALID;
ALTER TABLE public.execution_operation VALIDATE CONSTRAINT execution_operation_shape;

-- The activity derives ordered keys from the admitted, frozen plan. Return one proof per
-- ordinal (including a missing claim); only the original receipt plus its v2 ACK is success.
CREATE FUNCTION public.read_customer_discovery_query_coverage_v2(
  p_workspace_id uuid, p_run_id uuid, p_keys text[]
) RETURNS TABLE(ordinal integer, outcome text, digest text, result jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT (planned.n - 1)::integer,
    CASE
      WHEN op.state = 'ABANDONED' THEN 'ABANDONED'
      WHEN op.state = 'SUCCEEDED' AND op.result_schema = 'discovery-query-receipt/v1'
        AND op.result_json->'receipt'->>'queryOrdinal' = (planned.n - 1)::text
        AND op.result_json->'receipt'->>'queryKey' = planned.key
        AND op.result_json->'receipt' = run.stats->'perQuery'->planned.key
        AND EXISTS (
          SELECT 1 FROM public.execution_domain_ack ack
          WHERE ack.operation_workspace_id = op.workspace_id AND ack.operation_id = op.id
            AND ack.operation_key = op.operation_key AND ack.result_digest = op.result_digest
            AND ack.result_schema = op.result_schema AND ack.consumer = 'DiscoveryActivities.executeQuery'
            AND ack.domain_aggregate_type = 'DiscoveryRun'
            AND ack.domain_ack_key = encode(public.digest(run.id::text || ':' || op.operation_key, 'sha256'), 'hex')
        ) THEN 'ACKED'
      ELSE 'INCOMPLETE'
    END, op.result_digest::text, op.result_json
  FROM public.discovery_run run
  CROSS JOIN unnest(p_keys) WITH ORDINALITY AS planned(key, n)
  LEFT JOIN public.execution_operation op ON op.workspace_id = run.workspace_id
    AND op.subject_id = run.id AND op.attempt_id = run.id AND op.producer = 'discovery.execute_query'
    AND op.operation_key = planned.key AND op.request_sha256 = planned.key
  WHERE run.id = p_run_id AND run.workspace_id = p_workspace_id
    AND run.workspace_id = public.current_workspace_id() AND run.execution_contract_version = 4
    AND run.status = 'RUNNING' AND jsonb_array_length(run.execution_plan_queries) = cardinality(p_keys)
    AND cardinality(p_keys) = (SELECT count(DISTINCT k) FROM unnest(p_keys) AS keys(k))
  ORDER BY planned.n
$$;
REVOKE ALL ON FUNCTION public.read_customer_discovery_query_coverage_v2(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_customer_discovery_query_coverage_v2(uuid, uuid, text[]) TO app_user;
COMMIT;
