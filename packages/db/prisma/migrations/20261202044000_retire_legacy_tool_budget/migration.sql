BEGIN;
SET LOCAL lock_timeout = '5s';

-- Preserve the historical IDs, rows and every foreign key within the
-- surviving business schema. Only detach the references to the old ledger.
ALTER TABLE public.generic_operation_artifact
  DROP CONSTRAINT generic_operation_artifact_authority_scope_fkey RESTRICT,
  DROP CONSTRAINT generic_operation_artifact_operation_scope_fkey RESTRICT;
ALTER TABLE public.execution_domain_ack
  DROP CONSTRAINT execution_domain_ack_account_fkey RESTRICT,
  DROP CONSTRAINT execution_domain_ack_authority_fkey RESTRICT,
  DROP CONSTRAINT execution_domain_ack_legacy_operation_fkey RESTRICT;
ALTER TABLE public.tool_operation_subject
  DROP CONSTRAINT tool_operation_subject_account_fkey RESTRICT,
  DROP CONSTRAINT tool_operation_subject_authority_fkey RESTRICT,
  DROP CONSTRAINT tool_operation_subject_operation_fkey RESTRICT;
ALTER TABLE public.governed_subject_relation
  DROP CONSTRAINT governed_subject_relation_account_fkey RESTRICT,
  DROP CONSTRAINT governed_subject_relation_authority_fkey RESTRICT,
  DROP CONSTRAINT governed_subject_relation_operation_fkey RESTRICT;
ALTER TABLE public.discovery_query_operation_attempt
  DROP CONSTRAINT discovery_query_operation_attempt_operation_fkey RESTRICT;
ALTER TABLE public.manufacturer_network_evidence
  DROP CONSTRAINT manufacturer_network_evidence_search_operation_id_fkey RESTRICT;
ALTER TABLE public.manufacturer_network_probe
  DROP CONSTRAINT manufacturer_network_probe_authority_id_fkey RESTRICT;
ALTER TABLE public.contact_enrichment_execution
  DROP CONSTRAINT contact_enrichment_execution_account_scope_fkey RESTRICT,
  DROP CONSTRAINT contact_enrichment_execution_authority_scope_fkey RESTRICT;
ALTER TABLE public.contact_enrichment_execution_step
  DROP CONSTRAINT contact_enrichment_execution_step_operation_scope_fkey RESTRICT;

-- Replace only the three retired DELETEs and their counters in the audited
-- purge routine. Its owner, grants, checkpoint and other deletions are retained.
DO $retire_budget_purge_statements$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  target record;
  obsolete text;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('tool_budget_operation', '"scope_key" = p_workspace_id::text'),
      ('tool_budget_account', '"scope_key" = p_workspace_id::text'),
      ('execution_budget_authority', '"workspace_id" = p_workspace_id OR "scope_key" = p_workspace_id::text')
    ) AS tables(table_name, workspace_filter)
  LOOP
    obsolete := format($sql$  DELETE FROM public."%s" WHERE %s;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object(%L, v_rows); END IF;
$sql$, target.table_name, target.workspace_filter, target.table_name);
    IF position(obsolete IN definition) = 0 THEN
      RAISE EXCEPTION 'Unexpected workspace purge statement for %', target.table_name;
    END IF;
    definition := replace(definition, obsolete, '');
  END LOOP;
  EXECUTE definition;
END
$retire_budget_purge_statements$;

-- Legacy v1 receipts can replay an existing immutable ACK. Creating a new
-- ACK from a retired receipt would lack the original settlement as evidence.
-- Current query and market ACK writers continue to use execution_operation.
CREATE OR REPLACE FUNCTION public.apply_execution_domain_ack_v1(
  p_scope_key text, p_operation_id uuid, p_consumer text,
  p_domain_aggregate_type text, p_domain_ack_key text, p_domain_revision text
)
RETURNS TABLE(status text, ack_json jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.assert_execution_domain_ack_scope_v1(p_scope_key);
  IF p_operation_id IS NULL
    OR NOT COALESCE(p_consumer ~ '^[A-Za-z0-9:._/-]{1,200}$', false)
    OR NOT COALESCE(p_domain_aggregate_type ~ '^[A-Za-z0-9:._/-]{1,200}$', false)
    OR NOT COALESCE(p_domain_ack_key ~ '^[0-9a-f]{64}$', false)
    OR NOT COALESCE(p_domain_revision ~ '^[0-9a-f]{64}$', false)
  THEN
    RAISE EXCEPTION 'DOMAIN_ACK_INVALID' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY
    SELECT 'REPLAYED'::text, existing.ack_json
    FROM public.execution_domain_ack existing
    WHERE existing.operation_contract_version = 1
      AND existing.scope_key = p_scope_key
      AND existing.operation_id = p_operation_id
      AND existing.consumer = p_consumer
      AND existing.domain_aggregate_type = p_domain_aggregate_type
      AND existing.domain_ack_key = p_domain_ack_key
      AND existing.domain_revision = p_domain_revision
    FOR SHARE OF existing;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DOMAIN_ACK_LEDGER_MISMATCH' USING ERRCODE = 'P0001';
  END IF;
END;
$$;

-- Keep the deferred personal-artifact subject check used by the v3 writer.
-- v3 attaches its tenant/operation and validates the requested subject in
-- its own append/bind routines. Legacy artifact manifests are read-only.
CREATE OR REPLACE FUNCTION public.enforce_generic_operation_artifact_personal_subject_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  current_artifact public.generic_operation_artifact%ROWTYPE;
BEGIN
  SELECT artifact.* INTO current_artifact
  FROM public.generic_operation_artifact artifact
  WHERE artifact.scope_key = NEW.scope_key AND artifact.id = NEW.id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF current_artifact.execution_contract_version = 2 THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_LEGACY_WRITE_RETIRED' USING ERRCODE = 'P0001';
  END IF;
  IF current_artifact.privacy_class = 'PERSONAL_DATA' AND NOT EXISTS (
    SELECT 1 FROM public.generic_operation_artifact_subject subject
    WHERE subject.scope_key = current_artifact.scope_key
      AND subject.artifact_id = current_artifact.id
      AND subject.workspace_id IS NOT DISTINCT FROM current_artifact.workspace_id
  ) THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- Retire ledger-only RPCs, including the superseded query lineage and
-- company materialization routines. Dropping the routines removes their grants.
DROP FUNCTION
  public._discovery_company_materialization_assert_caller_v1(uuid),
  public._discovery_company_materialization_confidence_v1(text,boolean),
  public._discovery_company_materialization_identity_v1(jsonb,boolean,boolean),
  public._discovery_company_materialization_integer_v1(text,integer,integer,boolean),
  public._discovery_company_materialization_json_keys_exact_v1(jsonb,text[]),
  public._discovery_company_materialization_lock_raw_fact_v1(uuid,uuid),
  public._discovery_company_materialization_timestamp_v1(text,boolean),
  public._discovery_company_materialization_uuid_v1(text,boolean),
  public._governed_relation_assert_caller_v1(uuid),
  public._governed_relation_assert_operation_v1(uuid,uuid,uuid,uuid,integer,char,char),
  public._governed_relation_lock_operation_v1(uuid,uuid,uuid,uuid,integer,char,char),
  public._governed_relation_lock_snapshot_dsr_v1(uuid,uuid,jsonb),
  public._governed_relation_path_snapshot_v1(uuid,uuid,uuid,varchar,uuid,varchar,varchar,uuid,jsonb),
  public.admit_discovery_company_materialization_v1(jsonb),
  public.admit_manufacturer_network_probe_v1(uuid,uuid,uuid,uuid,text,text),
  public.append_discovery_company_materialization_batch_v1(jsonb),
  public.append_discovery_query_lineage_v1(jsonb),
  public.append_discovery_query_lineage_v2(jsonb),
  public.append_generic_operation_artifact_internal_v1(text,uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz),
  public.append_generic_operation_artifact_internal_v2(text,uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz,smallint,boolean,text,text,text,boolean),
  public.append_platform_generic_operation_artifact_v1(uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz),
  public.append_platform_generic_operation_artifact_v2(uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz,smallint,boolean,text,text,text,boolean),
  public.append_workspace_generic_operation_artifact_v1(uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz),
  public.append_workspace_generic_operation_artifact_v2(uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz,smallint,boolean,text,text,text,boolean),
  public.append_workspace_generic_operation_artifact_v3(uuid,uuid,uuid,uuid,text,text,text,bigint,text,text,text,timestamptz,timestamptz,smallint,boolean,text,text,text,boolean,text,uuid),
  public.append_workspace_governed_child_relation_v1(uuid,uuid,uuid,uuid,integer,char,char,varchar,uuid,varchar,varchar,uuid,uuid,varchar,uuid,varchar,varchar,uuid,varchar,varchar,varchar,uuid,char,char),
  public.assert_discovery_query_authorization_v1(uuid,uuid,uuid,text,integer,char),
  public.assert_discovery_query_lineage_caller_v1(uuid),
  public.assert_generic_operation_artifact_manifest_v2(text,uuid,uuid,jsonb),
  public.attest_authorized_tool_budget_v1(text,uuid,text),
  public.attest_discovery_query_authorization_v1(uuid,uuid,text,char),
  public.attest_discovery_query_lineage_v1(jsonb),
  public.attest_discovery_query_lineage_v2(jsonb),
  public.attest_workspace_governed_child_relation_v1(uuid,uuid,uuid,uuid,integer,char,char,varchar,uuid,varchar,varchar,uuid,uuid,varchar,uuid,varchar,varchar,uuid,varchar,varchar,varchar,uuid,char,char),
  public.close_tool_budget(text,text,boolean),
  public.close_tool_budget_microusd_v1(text,text,boolean),
  public.commit_manufacturer_network_evidence_v1(uuid,uuid,uuid,uuid,uuid,jsonb),
  public.consume_workspace_execution_authority(text,text,uuid,text,text,execution_budget_purpose,uuid,text,text,text,text,text,bigint,timestamptz,timestamptz,timestamptz),
  public.discovery_query_lineage_ack_exact_v1(uuid,uuid,char,text,uuid,uuid,text,char,char,char,boolean),
  public.execution_budget_authority_campaign_remaining_microusd(bigint,bigint,bigint),
  public.execution_budget_authority_time_state(timestamptz,timestamptz,timestamptz,timestamptz),
  public.execution_receipt_store_facts_v1(text,uuid,jsonb,text,boolean),
  public.finalize_discovery_company_materialization_query_v1(jsonb),
  public.finalize_discovery_company_materialization_run_v1(jsonb),
  public.ingest_and_admit_platform_channel_crawl_run_v1(text,text,uuid,text,text,execution_budget_purpose,text,text,text,text,text,text,text,bigint,bigint,bigint,timestamptz,timestamptz,timestamptz,execution_budget_purpose,text,text,text,text,text),
  public.inspect_discovery_company_materialization_v1(jsonb),
  public.list_workspaces_with_unresolved_tool_budget_v1(integer,integer,uuid),
  public.load_tool_budget_result_unknown_artifact_v2(text,uuid,uuid),
  public.load_tool_budget_result_unknown_artifact_v3(text,uuid,uuid),
  public.load_tool_budget_result_unknown_artifact_v4(text,uuid,uuid,text,uuid),
  public.load_tool_budget_result_unknown_artifact_v5(text,uuid,uuid,text,uuid),
  public.lock_contact_enrichment_account_v1(uuid,uuid,text),
  public.lock_contact_enrichment_authority_v1(uuid,uuid),
  public.lock_contact_enrichment_operation_v1(uuid,uuid,integer,text),
  public.lock_discovery_company_materialization_batch_facts_v1(jsonb),
  public.lock_execution_domain_ack_authority_first_v1(text,uuid),
  public.mark_tool_budget_result_unknown_v1(text,uuid),
  public.mark_tool_budget_result_unknown_v2(text,uuid,jsonb),
  public.mark_tool_budget_result_unknown_v3(text,uuid,jsonb,smallint,boolean,text,text,text,boolean),
  public.mark_tool_budget_result_unknown_v4(text,uuid,jsonb,smallint,boolean,text,text,text,boolean,text,uuid),
  public.mark_tool_budget_result_unknown_v5(text,uuid,jsonb,smallint,boolean,text,text,text,boolean,text,uuid),
  public.open_authorized_tool_budget_v1(text,uuid,text,boolean),
  public.open_tool_budget(text,uuid,text,boolean),
  public.reconcile_stale_tool_budget_operations_v1(uuid,integer,integer),
  public.reconcile_stale_tool_budget_operations_v2(uuid,integer,integer),
  public.release_tool_budget(text,uuid),
  public.release_tool_budget_microusd_v1(text,uuid),
  public.reserve_tool_budget(text,text,text,bigint),
  public.reserve_tool_budget_microusd_v1(text,text,text,bigint),
  public.reserve_tool_budget_microusd_with_receipt_v1(text,text,text,bigint),
  public.reserve_tool_budget_with_receipt_v1(text,text,text,bigint),
  public.settle_tool_budget(text,uuid,bigint,text,text,text,jsonb,jsonb,text),
  public.settle_tool_budget_artifact_manifest_v2(text,uuid,bigint,jsonb),
  public.settle_tool_budget_artifact_manifest_v3(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean),
  public.settle_tool_budget_artifact_manifest_v4(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,text,uuid),
  public.settle_tool_budget_artifact_manifest_with_receipt_v1(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,jsonb,text),
  public.settle_tool_budget_artifact_manifest_with_receipt_v2(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,jsonb,text,text,uuid),
  public.settle_tool_budget_artifact_manifest_with_receipt_v3(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,jsonb,text,text,uuid,text),
  public.settle_tool_budget_artifact_manifest_with_receipt_v4(text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,jsonb,text,text,uuid,text),
  public.settle_tool_budget_artifact_reference_v1(text,uuid,bigint,jsonb),
  public.settle_tool_budget_microusd_v1(text,uuid,bigint,text,text,text,jsonb),
  public.settle_tool_budget_microusd_with_receipt_v1(text,uuid,bigint,text,text,text,jsonb,jsonb,text),
  public.settle_tool_budget_with_receipt_v1(text,uuid,bigint,text,text,text,jsonb,jsonb,text),
  public.settle_unknown_tool_budget_operations_v1(uuid,integer,integer),
  public.tool_budget_status(text,text),
  public.tool_budget_status_microusd_v1(text,text),
  public.tool_budget_unbound_cap_microusd_v1(uuid,text)
RESTRICT;

-- DROP TABLE removes policies and grants owned by the three retired tables.
DROP TABLE
  public.tool_budget_operation,
  public.tool_budget_account,
  public.execution_budget_authority
RESTRICT;

-- These trigger routines belonged to the three retired tables.
DROP FUNCTION
  public.enforce_tool_budget_expected_artifact_subject_v1(),
  public.enforce_tool_budget_operation_expected_facts_v1(),
  public.guard_tool_budget_expected_artifact_v2(),
  public.guard_tool_budget_operation_amount_unit_v1(),
  public.guard_tool_budget_unresolved_generation_v1(),
  public.reset_tool_budget_microusd_generation_v1(),
  public.touch_tool_budget_operation_unresolved_since_v1()
RESTRICT;

DROP TYPE
  public.tool_budget_operation_status,
  public.execution_budget_authority_kind,
  public.execution_budget_purpose
RESTRICT;

COMMIT;
