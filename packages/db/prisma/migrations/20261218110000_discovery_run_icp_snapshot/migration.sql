BEGIN;
SET LOCAL lock_timeout = '5s';
-- Expand only. The confirmation FK and admission writer follow separately.
ALTER TABLE public.discovery_run
  ADD COLUMN IF NOT EXISTS icp_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS icp_snapshot_version integer,
  ADD COLUMN IF NOT EXISTS confirmation_id uuid;

-- TX1 may already be committed when validation times out. Reuse the existing
-- constraint without dropping its protection or resetting its validation state.
DO $snapshot$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.discovery_run'::regclass
      AND conname = 'discovery_run_icp_snapshot_check' AND contype = 'c'
  ) THEN
    ALTER TABLE public.discovery_run ADD CONSTRAINT discovery_run_icp_snapshot_check CHECK (
    (icp_snapshot IS NULL AND icp_snapshot_version IS NULL AND confirmation_id IS NULL)
    OR (execution_contract_version = 4 AND icp_snapshot_version = 1 AND confirmation_id IS NOT NULL
      AND jsonb_typeof(icp_snapshot) = 'object'
      AND icp_snapshot @> jsonb_build_object(
        'schemaVersion', 1, 'workspaceId', workspace_id, 'runId', id,
        'planId', plan_id, 'icpId', icp_id, 'confirmationId', confirmation_id)
      AND jsonb_typeof(icp_snapshot->'executionScopeDigest') = 'string'
      AND icp_snapshot->>'executionScopeDigest' ~ '^[0-9a-f]{64}$'
    ) IS TRUE
  ) NOT VALID;
  END IF;
END
$snapshot$;

-- Keep the existing command trigger intact, including its v4 request semantics.
CREATE OR REPLACE FUNCTION public.freeze_run_icp_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (OLD.icp_snapshot_version, OLD.confirmation_id, OLD.icp_snapshot)
     IS DISTINCT FROM (NEW.icp_snapshot_version, NEW.confirmation_id, NEW.icp_snapshot) THEN
    RAISE EXCEPTION 'RUN_ICP_SNAPSHOT_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.freeze_run_icp_snapshot() FROM PUBLIC;
CREATE OR REPLACE TRIGGER freeze_run_icp_snapshot BEFORE UPDATE ON public.discovery_run
  FOR EACH ROW EXECUTE FUNCTION public.freeze_run_icp_snapshot();
COMMIT;

-- Release the expansion lock before scanning existing rows.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.discovery_run VALIDATE CONSTRAINT discovery_run_icp_snapshot_check;
COMMIT;
