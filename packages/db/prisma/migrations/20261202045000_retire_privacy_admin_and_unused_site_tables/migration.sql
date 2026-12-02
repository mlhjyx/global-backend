BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Retired cluster roles must be idle and own nothing. DROP ROLE below also
-- checks for unexpected grants or policy dependencies in any database.
DO $check_retired_roles$
DECLARE
  retired_role record;
BEGIN
  FOR retired_role IN
    SELECT oid, rolname
    FROM pg_roles
    WHERE rolname IN ('runtime_platform_worker', 'runtime_platform_worker_login', 'site_build_provider_wire')
  LOOP
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usesysid = retired_role.oid) THEN
      RAISE EXCEPTION 'Retired role % still has an active connection', retired_role.rolname
        USING ERRCODE = '55006';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_shdepend
      WHERE refclassid = 'pg_authid'::regclass
        AND refobjid = retired_role.oid
        AND deptype = 'o'
    ) THEN
      RAISE EXCEPTION 'Retired role % still owns objects', retired_role.rolname
        USING ERRCODE = '2BP01';
    END IF;
  END LOOP;
END
$check_retired_roles$;

-- Remove only the statements for dropped tables from the current purge
-- function, including versions updated by the preceding migrations.
DO $retire_purge_statements$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  table_name text;
  obsolete text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'data_export_job',
    'pack_enablement',
    'site_build_provider_readback_probe',
    'site_build_provider_readback_probe_observation',
    'site_build_provider_wire_attempt',
    'site_build_provider_wire_receipt',
    'site_build_step',
    'site_copy_bundle',
    'site_publishable_claim_snapshot',
    'site_publishable_claim_snapshot_item',
    'source_channel_enablement'
  ]
  LOOP
    obsolete := format($sql$  DELETE FROM public."%s" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object(%L, v_rows); END IF;
$sql$, table_name, table_name);
    IF position(obsolete IN definition) = 0 THEN
      RAISE EXCEPTION 'Unexpected workspace purge statement for %', table_name;
    END IF;
    definition := replace(definition, obsolete, '');
  END LOOP;
  EXECUTE definition;
END
$retire_purge_statements$;

-- Keep the snapshot result shape for existing workspace purge executions.
-- The storage activity still sweeps the workspace prefix in the original export bucket.
DO $retire_export_targets$
DECLARE
  definition text := pg_get_functiondef('public.snapshot_workspace_purge_targets_v1(uuid)'::regprocedure);
  obsolete_workflows text := $sql$    UNION ALL
    SELECT 'data-export-' || dej."id"::text
      FROM public."data_export_job" dej WHERE dej."workspace_id" = p_workspace_id
$sql$;
  obsolete_objects text := $sql$  SELECT COALESCE(ARRAY_AGG(DISTINCT dej."object_key"), ARRAY[]::TEXT[]) INTO v_export_keys
  FROM public."data_export_job" dej
  WHERE dej."workspace_id" = p_workspace_id
    AND dej."object_key" IS NOT NULL;
$sql$;
BEGIN
  IF position(obsolete_workflows IN definition) = 0 OR position(obsolete_objects IN definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected data export targets in workspace purge snapshot';
  END IF;
  definition := replace(definition, obsolete_workflows, '');
  definition := replace(definition, obsolete_objects, E'  v_export_keys := ARRAY[]::TEXT[];\n');
  EXECUTE definition;
END
$retire_export_targets$;

DROP FUNCTION
  public.claim_site_build_provider_readback_probe_v1(uuid, uuid, integer),
  public.finalize_site_build_provider_wire_from_receipt_v1(uuid, uuid),
  public.finalize_site_build_provider_wire_not_dispatched_v1(uuid, uuid),
  public.finalize_site_build_provider_wire_v1(uuid, uuid, varchar, varchar, varchar, varchar, varchar, timestamptz),
  public.record_site_build_provider_readback_probe_v1(uuid, uuid, varchar, integer, timestamptz),
  public.record_site_build_provider_wire_receipt_v1(uuid, uuid, varchar, varchar, varchar, integer, bigint, integer, integer, bigint, varchar, timestamptz)
RESTRICT;

DROP TABLE
  public.data_export_job,
  public.eval_receipt,
  public.pack_draft,
  public.pack_enablement,
  public.site_build_provider_readback_probe_observation,
  public.site_build_provider_readback_probe,
  public.site_build_provider_wire_receipt,
  public.site_build_provider_wire_attempt,
  public.site_build_step,
  public.site_copy_bundle,
  public.site_publishable_claim_snapshot_item,
  public.site_publishable_claim_snapshot,
  public.source_channel_enablement
RESTRICT;

DROP FUNCTION
  public.deny_site_build_provider_append_mutation(),
  public.guard_site_build_provider_wire_immutable(),
  public.reject_site_copy_bundle_update(),
  public.reject_site_publishable_claim_snapshot_update()
RESTRICT;

DO $revoke_retired_platform_lease$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'runtime_platform_worker') THEN
    REVOKE SELECT ON TABLE public.runtime_process_lease FROM runtime_platform_worker;
  END IF;
END
$revoke_retired_platform_lease$;

DROP ROLE IF EXISTS runtime_platform_worker_login;
DROP ROLE IF EXISTS runtime_platform_worker;
DROP ROLE IF EXISTS site_build_provider_wire;

COMMIT;
