BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.discovery_run
  ADD COLUMN execution_attempt_id uuid,
  ADD COLUMN execution_request_sha256 varchar(64),
  ADD COLUMN execution_requested_by varchar(256),
  ADD COLUMN execution_expires_at timestamptz(3),
  ADD COLUMN execution_plan_queries jsonb,
  DROP CONSTRAINT discovery_run_execution_contract_check;

ALTER TABLE public.discovery_run
  ADD CONSTRAINT discovery_run_execution_contract_check CHECK (
    (execution_contract_version IN (2, 4) AND v3_attempt_id IS NULL AND v3_request_sha256 IS NULL
      AND v3_requested_by IS NULL AND v3_first_admission IS NULL AND v3_task_queue IS NULL AND v3_manufacturer_revision IS NULL
      AND v3_admitted_at IS NULL AND v3_dispatch_expires_at IS NULL AND v3_worker_accepted_at IS NULL)
    OR
    (execution_contract_version = 3 AND v3_attempt_id IS NOT NULL AND v3_request_sha256 IS NOT NULL
      AND v3_request_sha256 ~ '^[0-9a-f]{64}$' AND v3_requested_by IS NOT NULL
      AND v3_first_admission IS NOT NULL AND v3_task_queue IS NOT NULL AND length(v3_task_queue) > 0
      AND (v3_manufacturer_revision IS NULL OR v3_manufacturer_revision IN ('manufacturer-network/v1', 'manufacturer-network/v2'))
      AND v3_admitted_at IS NOT NULL AND v3_dispatch_expires_at IS NOT NULL
      AND v3_dispatch_expires_at = v3_admitted_at + interval '180 minutes'
      AND (v3_worker_accepted_at IS NULL OR v3_worker_accepted_at < v3_dispatch_expires_at))
  ) NOT VALID,
  ADD CONSTRAINT discovery_run_customer_command_check CHECK (
    (execution_contract_version = 4
      AND execution_attempt_id IS NOT NULL
      AND execution_request_sha256 IS NOT NULL AND execution_request_sha256 ~ '^[0-9a-f]{64}$'
      AND execution_requested_by IS NOT NULL AND length(execution_requested_by) > 0
      AND execution_expires_at IS NOT NULL
      AND execution_plan_queries IS NOT NULL AND jsonb_typeof(execution_plan_queries) = 'array')
    OR (execution_contract_version <> 4 AND execution_attempt_id IS NULL
      AND execution_request_sha256 IS NULL AND execution_requested_by IS NULL
      AND execution_expires_at IS NULL AND execution_plan_queries IS NULL)
  ) NOT VALID;

ALTER TABLE public.discovery_run VALIDATE CONSTRAINT discovery_run_execution_contract_check;
ALTER TABLE public.discovery_run VALIDATE CONSTRAINT discovery_run_customer_command_check;
CREATE UNIQUE INDEX discovery_run_execution_attempt_key
  ON public.discovery_run (workspace_id, plan_id, execution_attempt_id);

CREATE FUNCTION public.freeze_discovery_customer_command()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.execution_contract_version = 4 AND
    (OLD.id, OLD.workspace_id, OLD.plan_id, OLD.icp_id, OLD.task_ref, OLD.execution_attempt_id,
     OLD.execution_request_sha256, OLD.execution_requested_by, OLD.execution_expires_at, OLD.execution_plan_queries)
    IS DISTINCT FROM
    (NEW.id, NEW.workspace_id, NEW.plan_id, NEW.icp_id, NEW.task_ref, NEW.execution_attempt_id,
     NEW.execution_request_sha256, NEW.execution_requested_by, NEW.execution_expires_at, NEW.execution_plan_queries)
  THEN
    RAISE EXCEPTION 'DISCOVERY_CUSTOMER_COMMAND_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER freeze_discovery_customer_command BEFORE UPDATE ON public.discovery_run
  FOR EACH ROW EXECUTE FUNCTION public.freeze_discovery_customer_command();

CREATE FUNCTION public.attest_discovery_customer_outbox(p_event_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT pg_has_role(session_user, 'runtime_outbox_relay_worker', 'MEMBER')
    OR current_setting('role', true) IS DISTINCT FROM 'none'
  THEN
    RAISE EXCEPTION 'DISCOVERY_CUSTOMER_OUTBOX_ATTEST_DENIED' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.outbox_event AS event
    JOIN public.discovery_run AS run
      ON run.workspace_id = event.workspace_id AND run.id::text = event.aggregate_id
    WHERE event.event_id = p_event_id
      AND event.event_type = 'DiscoveryRunRequested' AND event.schema_version = 4
      AND event.aggregate_type = 'DiscoveryRun' AND run.execution_contract_version = 4
      AND run.status = 'RUNNING' AND run.execution_expires_at > statement_timestamp()
      AND event.payload->>'workspaceId' = run.workspace_id::text
      AND event.payload->>'runId' = run.id::text
      AND event.payload->>'planId' = run.plan_id::text
      AND event.payload->>'icpId' = run.icp_id::text
      AND event.payload->>'attemptId' = run.execution_attempt_id::text
      AND event.payload->>'requestSha256' = run.execution_request_sha256
      AND event.payload->>'expiresAt' = to_char(run.execution_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END
$$;
REVOKE ALL ON FUNCTION public.attest_discovery_customer_outbox(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.attest_discovery_customer_outbox(uuid) TO runtime_outbox_relay_worker;

CREATE OR REPLACE FUNCTION public.list_stale_discovery_runs_v1(
  p_stale_after_ms double precision,
  p_limit integer
)
RETURNS TABLE(workspace_id uuid, run_id uuid, plan_id uuid, icp_id uuid, created_at timestamp(3))
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
    OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_stale_after_ms IS NULL OR p_stale_after_ms < 0 OR p_stale_after_ms > 604800000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
  THEN
    RAISE EXCEPTION 'DISCOVERY_STALE_RUN_LIST_DENIED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT run.workspace_id, run.id, run.plan_id, run.icp_id, run.created_at
  FROM public.discovery_run AS run
  WHERE (run.execution_contract_version IN (2, 4) AND run.status = 'RUNNING'
    AND run.created_at < (statement_timestamp() AT TIME ZONE 'UTC') - make_interval(secs => p_stale_after_ms / 1000.0))
  OR (run.execution_contract_version = 3 AND (
    (run.status = 'QUEUED' AND run.v3_dispatch_expires_at <= statement_timestamp() + interval '10 minutes')
    OR (run.status = 'RUNNING' AND run.created_at <= (statement_timestamp() AT TIME ZONE 'UTC') - interval '215 minutes')
  ))
  ORDER BY run.created_at LIMIT p_limit;
END
$$;

COMMIT;
