BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.record_discovery_query_operation_ack_v2(p_operation_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o public.execution_operation%ROWTYPE;
  v_workspace uuid := public.current_workspace_id();
  v_consumer constant text := 'DiscoveryActivities.executeQuery';
  v_aggregate constant text := 'DiscoveryRun';
  v_domain_key text;
  v_revision constant text := encode(public.digest('1', 'sha256'), 'hex');
  v_ack_id text;
BEGIN
  IF session_user <> 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none' OR v_workspace IS NULL THEN
    RAISE EXCEPTION 'EXECUTION_OPERATION_ACK_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT op.* INTO STRICT o
  FROM public.execution_operation op
  JOIN public.discovery_run run ON run.workspace_id = op.workspace_id AND run.id = op.subject_id
  WHERE op.workspace_id = v_workspace AND op.id = p_operation_id
    AND run.execution_contract_version = 4 AND run.status = 'RUNNING'
    AND op.producer = 'discovery.execute_query' AND op.attempt_id = run.id
    AND op.state = 'SUCCEEDED' AND op.result_schema = 'discovery-query-receipt/v1'
    AND op.result_json->'receipt'->>'queryKey' = op.operation_key
    AND op.request_sha256 = op.operation_key;

  v_domain_key := encode(public.digest(o.subject_id::text || ':' || o.operation_key, 'sha256'), 'hex');
  v_ack_id := encode(public.digest(
    concat_ws(':','domain-ack/v2',v_workspace,o.id,v_consumer,v_aggregate,v_domain_key,v_revision,o.result_digest), 'sha256'
  ), 'hex');
  INSERT INTO public.execution_domain_ack (
    operation_contract_version, ack_id, operation_id, operation_key, scope_key, consumer, domain_aggregate_type,
    domain_ack_key, domain_revision, result_strategy, result_schema, result_digest, ack_json
  ) VALUES (
    2, v_ack_id, o.id, o.operation_key, v_workspace::text, v_consumer, v_aggregate, v_domain_key, v_revision,
    'typed_projection', o.result_schema, o.result_digest,
    jsonb_build_object('schemaVersion','domain-ack/v2','ackId',v_ack_id,'scopeKey',v_workspace::text,
      'operationId',o.id,'operationKey',o.operation_key,'consumer',v_consumer,'domainAggregateType',v_aggregate,
      'domainAckKey',v_domain_key,'domainRevision',v_revision,'resultSchema',o.result_schema,
      'resultStrategy','typed_projection','resultDigest',o.result_digest)
  );
  RETURN v_ack_id;
END $$;
REVOKE ALL ON FUNCTION public.record_discovery_query_operation_ack_v2(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_discovery_query_operation_ack_v2(uuid) TO app_user;

CREATE FUNCTION public.attest_customer_discovery_query_coverage_v1(p_workspace_id uuid, p_run_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.discovery_run run
    WHERE run.workspace_id = p_workspace_id AND run.id = p_run_id AND run.execution_contract_version = 4
      AND run.status = 'RUNNING' AND p_workspace_id = public.current_workspace_id()
      AND NOT EXISTS (
        SELECT 1
        FROM generate_series(0, jsonb_array_length(run.execution_plan_queries) - 1) AS planned(ordinal)
        WHERE NOT EXISTS (
          SELECT 1 FROM public.execution_operation op
          JOIN public.execution_domain_ack ack
            ON ack.operation_workspace_id = op.workspace_id AND ack.operation_id = op.id
            AND ack.operation_key = op.operation_key AND ack.result_digest = op.result_digest
            AND ack.result_schema = op.result_schema AND ack.consumer = 'DiscoveryActivities.executeQuery'
            AND ack.domain_aggregate_type = 'DiscoveryRun'
            AND ack.domain_ack_key = encode(public.digest(run.id::text || ':' || op.operation_key, 'sha256'), 'hex')
          WHERE op.workspace_id = p_workspace_id AND op.subject_id = p_run_id AND op.attempt_id = p_run_id
            AND op.producer = 'discovery.execute_query' AND op.state = 'SUCCEEDED'
            AND op.result_schema = 'discovery-query-receipt/v1'
            AND op.result_json->'receipt'->>'queryOrdinal' = planned.ordinal::text
        )
      )
  );
$$;
REVOKE ALL ON FUNCTION public.attest_customer_discovery_query_coverage_v1(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.attest_customer_discovery_query_coverage_v1(uuid, uuid) TO app_user;

COMMIT;
