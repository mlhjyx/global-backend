BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- Take the trigger lock before acquiring any lock that a running purge may need.
LOCK TABLE public.discovery_run IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $admission_locks$
BEGIN
  IF pg_catalog.to_regclass('public.discovery_admission_rejection') IS NOT NULL THEN
    LOCK TABLE public.discovery_admission_rejection IN ACCESS EXCLUSIVE MODE NOWAIT;
  ELSE
    LOCK TABLE public.discovery_plan_confirmation IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  END IF;
END
$admission_locks$;

CREATE TABLE IF NOT EXISTS public.discovery_admission_rejection (
 workspace_id uuid NOT NULL, plan_id uuid NOT NULL, icp_id uuid NOT NULL, confirmation_id uuid NOT NULL,
 attempt_id uuid NOT NULL, requested_by text NOT NULL CHECK(length(requested_by)>0),
 task_ref jsonb NOT NULL CHECK((
   jsonb_typeof(task_ref)='object' AND task_ref - 'taskId' - 'taskRunId' = '{}'::jsonb
   AND jsonb_typeof(task_ref->'taskId')='string' AND jsonb_typeof(task_ref->'taskRunId')='string'
   AND task_ref->>'taskId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AND task_ref->>'taskRunId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 ) IS TRUE),
 details jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(details)='object'),
 request_sha256 text NOT NULL CHECK(request_sha256 ~ '^[0-9a-f]{64}$'),
 code text NOT NULL CHECK(code ~ '^[A-Z][A-Z0-9_]{1,79}$'), decided_at timestamptz(3) NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,plan_id,attempt_id),
 CONSTRAINT rejection_confirmation_fk FOREIGN KEY(workspace_id,plan_id,icp_id,confirmation_id)
 REFERENCES public.discovery_plan_confirmation(workspace_id,plan_id,icp_id,id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE public.discovery_admission_rejection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovery_admission_rejection FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rejection_tenant ON public.discovery_admission_rejection;
CREATE POLICY rejection_tenant ON public.discovery_admission_rejection TO app_user
  USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
REVOKE ALL ON public.discovery_admission_rejection
  FROM PUBLIC, app_user, discovery_materialization_fact_reader, execution_budget_platform_writer,
       runtime_api, runtime_worker, runtime_outbox_relay, runtime_outbox_relay_worker,
       runtime_memory_outbox_reader, runtime_customer_worker_ops, runtime_sanctions_refresh;

-- Fail closed on unexpected default or existing grants before restoring the app_user allowlist.
DO $roles$
DECLARE
  target oid := 'public.discovery_admission_rejection'::regclass;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) AS acl
    WHERE relation.oid = target AND acl.grantee <> relation.relowner
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_attribute AS attribute ON attribute.attrelid = relation.oid
    CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
    WHERE relation.oid = target AND acl.grantee <> relation.relowner
  ) THEN
    RAISE EXCEPTION 'REJECTION_UNEXPECTED_TABLE_ACL';
  END IF;
END
$roles$;
GRANT SELECT, INSERT ON public.discovery_admission_rejection TO app_user;


CREATE OR REPLACE TRIGGER freeze_admission_rejection BEFORE UPDATE OR DELETE ON public.discovery_admission_rejection
  FOR EACH ROW EXECUTE FUNCTION public.freeze_plan_confirmation();

-- Use the same plan lock for accepted and rejected attempts, including legacy v4 inserts.
CREATE OR REPLACE FUNCTION public.check_discovery_attempt_outcome() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM id FROM public.discovery_query_plan WHERE workspace_id=NEW.workspace_id AND id=NEW.plan_id FOR UPDATE;
  IF TG_TABLE_NAME='discovery_run' THEN
    IF EXISTS (SELECT FROM public.discovery_admission_rejection WHERE workspace_id=NEW.workspace_id
        AND plan_id=NEW.plan_id AND attempt_id=NEW.execution_attempt_id) THEN
      RAISE EXCEPTION 'ATTEMPT_ALREADY_REJECTED' USING ERRCODE='23505';
    END IF;
  ELSIF EXISTS (SELECT FROM public.discovery_run WHERE workspace_id=NEW.workspace_id
      AND plan_id=NEW.plan_id AND execution_attempt_id=NEW.attempt_id) THEN
    RAISE EXCEPTION 'ATTEMPT_ALREADY_ADMITTED' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.check_discovery_attempt_outcome() FROM PUBLIC;
CREATE OR REPLACE TRIGGER check_run_attempt BEFORE INSERT ON public.discovery_run
  FOR EACH ROW WHEN (NEW.execution_attempt_id IS NOT NULL) EXECUTE FUNCTION public.check_discovery_attempt_outcome();
CREATE OR REPLACE TRIGGER check_rejected_attempt BEFORE INSERT ON public.discovery_admission_rejection
  FOR EACH ROW EXECUTE FUNCTION public.check_discovery_attempt_outcome();
-- The pre-step and already-applied definitions are the only supported inputs.
-- Keep the deparsed definition identical to the original forward migration.
DO $purge_version$
DECLARE
  definition_sha256 text := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure), 'UTF8'
  )), 'hex');
BEGIN
  -- pg_get_functiondef omits ownership and EXECUTE grants.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_proc fence ON fence.oid = 'public.workspace_purge_fence_active_v1(uuid)'::regprocedure
    WHERE p.oid = 'public.purge_workspace_tenant_data_v1(uuid)'::regprocedure
      AND p.proowner = fence.proowner
      AND pg_catalog.cardinality(p.proacl) = 2
      AND p.proacl @> ARRAY[
        pg_catalog.makeaclitem(p.proowner, p.proowner, 'EXECUTE', false),
        pg_catalog.makeaclitem('app_user'::regrole, p.proowner, 'EXECUTE', false)
      ]
  ) OR definition_sha256 NOT IN (
    '976ebad3f8f70ae3e27779a2b8307d5c5158a7c714e929a6678fc9d57138495e',
    '9532b848df3a91f8d2d374d3eae4c18f9d66a84629c25c5acffcee9f1e1fb346'
  ) THEN
    RAISE EXCEPTION 'REJECTION_PURGE_TARGET_MISMATCH';
  END IF;
END
$purge_version$;

CREATE OR REPLACE FUNCTION public.purge_workspace_tenant_data_v1(p_workspace_id uuid)
 RETURNS TABLE(db_rows_deleted jsonb, personal_objects_to_erase jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_receipt_id uuid;
  v_nonce UUID;
  v_xid TEXT;
  v_pid INTEGER;
  v_counts JSONB := '{}'::jsonb;
  v_rows INTEGER;
  v_rows2 INTEGER;
  v_candidate_keys TEXT[];
  v_personal_objects JSONB := '[]'::jsonb;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
     OR current_user IS NOT DISTINCT FROM session_user
     OR current_setting('role', true) IS DISTINCT FROM 'none'
  THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_DENIED' USING ERRCODE = '42501';
  END IF;

  IF p_workspace_id IS NULL OR p_workspace_id IS DISTINCT FROM public.current_workspace_id() THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_WORKSPACE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT r.id INTO v_receipt_id
  FROM public.workspace_purge_receipt r
  WHERE r.workspace_id = p_workspace_id AND r.status = 'RUNNING'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_NOT_RUNNING' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT c.db_rows_deleted, c.personal_objects_to_erase
  FROM public.workspace_purge_db_checkpoint c
  WHERE c.receipt_id = v_receipt_id;
  IF FOUND THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('discovery-v3-artifact-workspace:' || p_workspace_id::text, 0));
  IF EXISTS (
    SELECT 1 FROM public.discovery_v3_artifact_promotion intent
    WHERE intent.workspace_id = p_workspace_id AND intent.object_version_id IS NULL
  ) THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_ARTIFACT_PROMOTION_UNRESOLVED' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:' || p_workspace_id::text, 0));

  DELETE FROM public.outreach_legacy_outcome_link WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('outreach_legacy_outcome_link',v_rows);
  END IF;
  DELETE FROM public.outreach_learning_repair WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('outreach_learning_repair',v_rows);
  END IF;
  DELETE FROM public.outreach_outcome_receipt WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outreach_outcome_receipt', v_rows); END IF;

  DELETE FROM public.outreach_erased_subject_ref WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outreach_erased_subject_ref', v_rows); END IF;

  v_nonce := gen_random_uuid();
  v_pid := pg_backend_pid();
  v_xid := pg_current_xact_id()::text;

  INSERT INTO public."workspace_purge_tx_fence" ("pid", "xid", "target_workspace_id", "nonce")
  VALUES (v_pid, v_xid, p_workspace_id, v_nonce)
  ON CONFLICT ("pid", "xid", "target_workspace_id") DO UPDATE
  SET "nonce" = EXCLUDED."nonce";

  PERFORM set_config('app.workspace_purge_nonce', v_nonce::text, true);

  -- Capture candidate operation artifact object keys before deleting generic_operation_artifact
  SELECT COALESCE(ARRAY_AGG(DISTINCT a."object_key"), ARRAY[]::TEXT[])
  INTO v_candidate_keys
  FROM public."generic_operation_artifact" a
  WHERE a."workspace_id" = p_workspace_id;

  -- Group A: Discovery materialization, raw source, governed subjects, artifacts, budgets
  DELETE FROM public."discovery_company_materialization_outcome" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_outcome', v_rows); END IF;

  DELETE FROM public."discovery_company_materialization_tx_fence" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_tx_fence', v_rows); END IF;

  DELETE FROM public."discovery_company_materialization_batch_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_batch_receipt', v_rows); END IF;

  DELETE FROM public."discovery_company_materialization_query_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_query_receipt', v_rows); END IF;

  DELETE FROM public."discovery_company_materialization_run_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_run_receipt', v_rows); END IF;

  DELETE FROM public."discovery_company_materialization_admission" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_materialization_admission', v_rows); END IF;

  DELETE FROM public."discovery_query_execution_outcome" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_query_execution_outcome', v_rows); END IF;

  DELETE FROM public."discovery_query_attempt_item" WHERE "workspace_id" = p_workspace_id AND "source_record_index" IS NOT NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  DELETE FROM public."discovery_query_attempt_item" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows2 = ROW_COUNT;
  v_rows := v_rows + v_rows2;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_query_attempt_item', v_rows); END IF;

  DELETE FROM public."discovery_query_operation_attempt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_query_operation_attempt', v_rows); END IF;

  DELETE FROM public."discovery_query_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_query_receipt', v_rows); END IF;

  DELETE FROM public."raw_source_governance_disposition" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('raw_source_governance_disposition', v_rows); END IF;

  DELETE FROM public."raw_source_field_evidence_cleanup_audit" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('raw_source_field_evidence_cleanup_audit', v_rows); END IF;

  DELETE FROM public."identity_link" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('identity_link', v_rows); END IF;

  DELETE FROM public."field_evidence" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('field_evidence', v_rows); END IF;

  DELETE FROM public.directory_card_detail WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('directory_card_detail', v_rows);
  END IF;
  DELETE FROM public.directory_scan_member WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_member', v_rows); END IF;
  DELETE FROM public.directory_scan_page WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_page', v_rows); END IF;
  DELETE FROM public.directory_scan_state WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_state', v_rows); END IF;
  DELETE FROM public."raw_source_record" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('raw_source_record', v_rows); END IF;

  DELETE FROM public."manufacturer_network_evidence" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('manufacturer_network_evidence', v_rows); END IF;

  DELETE FROM public."manufacturer_network_probe" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('manufacturer_network_probe', v_rows); END IF;

  DELETE FROM public."personal_artifact_cleanup_command" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('personal_artifact_cleanup_command', v_rows); END IF;

  DELETE FROM public."generic_operation_artifact_subject_tombstone_audit" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_subject_tombstone_audit', v_rows); END IF;

  DELETE FROM public."generic_operation_artifact_subject_tombstone" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_subject_tombstone', v_rows); END IF;

  DELETE FROM public."generic_operation_artifact_subject" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_subject', v_rows); END IF;

  DELETE FROM public."governed_subject_tombstone_audit" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('governed_subject_tombstone_audit', v_rows); END IF;

  DELETE FROM public."governed_subject_tombstone" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('governed_subject_tombstone', v_rows); END IF;

  DELETE FROM public."governed_subject_relation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('governed_subject_relation', v_rows); END IF;

  DELETE FROM public."tool_operation_subject" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('tool_operation_subject', v_rows); END IF;

  DELETE FROM public."governed_subject" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('governed_subject', v_rows); END IF;

  DELETE FROM public."generic_operation_artifact" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact', v_rows); END IF;

  -- Prune unreferenced tenant objects/versions previously used by this workspace
  IF COALESCE(array_length(v_candidate_keys, 1), 0) > 0 THEN
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_personal_objects
    FROM (
      SELECT jsonb_build_object(
        'objectKey', o."object_key",
        'sha256', o."sha256",
        'versionId', COALESCE(
          NULLIF(v."object_version_id", ''),
          NULLIF(o."object_version_id", ''),
          'null'
        ),
        'objectScope', CASE
          WHEN o."object_key" = generic_operation_artifact_key_v2(p_workspace_id::text, o."sha256", o."privacy_class")
            THEN 'workspace'
          WHEN o."object_key" LIKE ('generic-operation-results/v1/final/personal-data/ws/' || p_workspace_id::text || '/%')
            THEN 'workspace'
          ELSE 'legacy_global'
        END
      ) AS item
      FROM public."generic_operation_artifact_object" o
      LEFT JOIN public."generic_operation_artifact_object_version" v
        ON v."object_key" = o."object_key"
      WHERE o."object_key" = ANY(v_candidate_keys)
        AND NOT EXISTS (
          SELECT 1 FROM public."generic_operation_artifact" a
          WHERE a."object_key" = o."object_key"
        )
    ) sub;

    DELETE FROM public."generic_operation_artifact_object_version" v
    USING public."generic_operation_artifact_object" o
    WHERE v."object_key" = o."object_key"
      AND o."object_key" = ANY(v_candidate_keys)
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object_version', v_rows); END IF;

    DELETE FROM public."generic_operation_artifact_object" o
    WHERE o."object_key" = ANY(v_candidate_keys)
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object', v_rows); END IF;
  END IF;

  DELETE FROM public."contact_enrichment_execution_step" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_enrichment_execution_step', v_rows); END IF;

  DELETE FROM public."contact_enrichment_execution" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_enrichment_execution', v_rows); END IF;

  DELETE FROM public."execution_domain_ack" WHERE "scope_key" = p_workspace_id::text;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('execution_domain_ack', v_rows); END IF;


  DELETE FROM public."market_candidate_generation_head" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_generation_head', v_rows); END IF;

  UPDATE public."market_candidate_generation"
  SET "active_attempt_id" = NULL
  WHERE "workspace_id" = p_workspace_id AND "active_attempt_id" IS NOT NULL;

  DELETE FROM public."market_candidate_generation_attempt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_generation_attempt', v_rows); END IF;

  DELETE FROM public."market_candidate_generation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_generation', v_rows); END IF;

  DELETE FROM public."market_candidate_feedback" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_feedback', v_rows); END IF;

  DELETE FROM public."market_candidate_set" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_set', v_rows); END IF;

  DELETE FROM public."market_candidate_set_revision" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('market_candidate_set_revision', v_rows); END IF;




  -- Group B: Site Builder (leaves -> site)









  DELETE FROM public."brand_profile_claim_bridge" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('brand_profile_claim_bridge', v_rows); END IF;

  DELETE FROM public."brand_profile_evidence_ref" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('brand_profile_evidence_ref', v_rows); END IF;

  DELETE FROM public."brand_profile" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('brand_profile', v_rows); END IF;

  DELETE FROM public."site_evidence_source_snapshot" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site_evidence_source_snapshot', v_rows); END IF;

  DELETE FROM public."site_release" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site_release', v_rows); END IF;




  DELETE FROM public."site_build_task_attempt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site_build_task_attempt', v_rows); END IF;

  DELETE FROM public."site_build_run" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site_build_run', v_rows); END IF;

  DELETE FROM public."kb_chunk" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('kb_chunk', v_rows); END IF;

  DELETE FROM public."kb_document" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('kb_document', v_rows); END IF;

  v_rows := 0;
  LOOP
    DELETE FROM public."asset_variant" av
    WHERE av."workspace_id" = p_workspace_id
      AND NOT EXISTS (
        SELECT 1 FROM public."asset_variant" child
        WHERE child."source_variant_id" = av."id"
      );
    GET DIAGNOSTICS v_rows2 = ROW_COUNT;
    EXIT WHEN v_rows2 = 0;
    v_rows := v_rows + v_rows2;
  END LOOP;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('asset_variant', v_rows); END IF;

  DELETE FROM public."asset" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('asset', v_rows); END IF;

  UPDATE public."site" SET "active_version_id" = NULL
  WHERE "workspace_id" = p_workspace_id AND "active_version_id" IS NOT NULL;

  DELETE FROM public."site_version" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site_version', v_rows); END IF;

  DELETE FROM public."site" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('site', v_rows); END IF;

  -- Group C: Leads, Judgment, Evaluation, ICP, Discovery, Canonical Buyer/Contact, Compliance
  DELETE FROM public."lead_outreach_draft" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('lead_outreach_draft', v_rows); END IF;

  DELETE FROM public."lead_outcome" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('lead_outcome', v_rows); END IF;

  DELETE FROM public."lead_decision" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('lead_decision', v_rows); END IF;

  DELETE FROM public."lead" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('lead', v_rows); END IF;

  DELETE FROM public."judgment_golden_label" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('judgment_golden_label', v_rows); END IF;

  DELETE FROM public."judgment_review_task" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('judgment_review_task', v_rows); END IF;

  DELETE FROM public."judgment_record" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('judgment_record', v_rows); END IF;

  DELETE FROM public."evaluation_label" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('evaluation_label', v_rows); END IF;

  DELETE FROM public."evaluation_set" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('evaluation_set', v_rows); END IF;

  DELETE FROM public."gate_enrichment_task" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('gate_enrichment_task', v_rows); END IF;

  DELETE FROM public."hard_gate_result" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('hard_gate_result', v_rows); END IF;

  DELETE FROM public."sanctions_screening_result" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('sanctions_screening_result', v_rows); END IF;

  DELETE FROM public."domain_review_task" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('domain_review_task', v_rows); END IF;

  DELETE FROM public."company_domain_resolution" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_domain_resolution', v_rows); END IF;

  DELETE FROM public."company_signal" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_signal', v_rows); END IF;

  DELETE FROM public."company_legal_link" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_legal_link', v_rows); END IF;

  DELETE FROM public."legal_entity" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('legal_entity', v_rows); END IF;

  DELETE FROM public."company_channel_sighting" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_channel_sighting', v_rows); END IF;

  DELETE FROM public."company_contact_number" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('company_contact_number', v_rows);
  END IF;

  DELETE FROM public."company_contact_channel" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_contact_channel', v_rows); END IF;

  DELETE FROM public."company_contact_point" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_contact_point', v_rows); END IF;

  DELETE FROM public."contact_enrichment_attempt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_enrichment_attempt', v_rows); END IF;

  DELETE FROM public."contact_point_verification_event" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_point_verification_event', v_rows); END IF;

  DELETE FROM public."contact_point" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_point', v_rows); END IF;

  DELETE FROM public."canonical_contact" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('canonical_contact', v_rows); END IF;

  DELETE FROM public."canonical_company" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('canonical_company', v_rows); END IF;

  DELETE FROM public."contact_metrics_snapshot" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('contact_metrics_snapshot', v_rows); END IF;

  DELETE FROM public."discovery_company_job" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_company_job', v_rows); END IF;

  -- Preserve known versions from interrupted receipts in the existing storage manifest.
  SELECT coalesce(jsonb_agg(DISTINCT item), '[]'::jsonb) INTO v_personal_objects
  FROM (
    SELECT item FROM jsonb_array_elements(v_personal_objects) AS known(item)
    UNION ALL
    SELECT jsonb_build_object('objectKey', intent.object_key, 'sha256', intent.sha256,
      'versionId', intent.object_version_id, 'objectScope', 'workspace')
    FROM public.discovery_v3_artifact_promotion intent
    WHERE intent.workspace_id = p_workspace_id AND intent.object_version_id IS NOT NULL
  ) AS candidates;

  DELETE FROM public.directory_page_attempt WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('directory_page_attempt', v_rows);
  END IF;
  DELETE FROM public."discovery_run" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_run', v_rows); END IF;

  DELETE FROM public.discovery_admission_rejection WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_admission_rejection', v_rows); END IF;
  DELETE FROM public.discovery_plan_confirmation WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_plan_confirmation', v_rows); END IF;
  DELETE FROM public."discovery_query_plan" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('discovery_query_plan', v_rows); END IF;

  DELETE FROM public."icp_query_performance" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('icp_query_performance', v_rows); END IF;

  DELETE FROM public."icp_feedback" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('icp_feedback', v_rows); END IF;

  DELETE FROM public."icp_backtest" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('icp_backtest', v_rows); END IF;

  DELETE FROM public."qualification_rule" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('qualification_rule', v_rows); END IF;

  DELETE FROM public."buying_committee_role" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('buying_committee_role', v_rows); END IF;

  DELETE FROM public."persona" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('persona', v_rows); END IF;

  DELETE FROM public."icp_definition" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('icp_definition', v_rows); END IF;

  DELETE FROM public."deletion_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('deletion_receipt', v_rows); END IF;

  DELETE FROM public.deletion_binding_review WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows=ROW_COUNT;
  IF v_rows>0 THEN v_counts:=v_counts||jsonb_build_object('deletion_binding_review',v_rows); END IF;
  DELETE FROM public."deletion_request" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('deletion_request', v_rows); END IF;

  DELETE FROM public."suppression_decision" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('suppression_decision', v_rows); END IF;

  DELETE FROM public."suppression_record" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('suppression_record', v_rows); END IF;

  DELETE FROM public."article14_notice" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('article14_notice', v_rows); END IF;

  DELETE FROM public."personal_data_access_audit" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('personal_data_access_audit', v_rows); END IF;

  DELETE FROM public."lia_record" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('lia_record', v_rows); END IF;

  DELETE FROM public."policy_decision_log" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('policy_decision_log', v_rows); END IF;

  -- Group D: Seller Knowledge, Claims, CompanyProfile
  DELETE FROM public."claim_document_evidence" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('claim_document_evidence', v_rows); END IF;

  DELETE FROM public."knowledge_conflict" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('knowledge_conflict', v_rows); END IF;

  DELETE FROM public."citation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('citation', v_rows); END IF;

  DELETE FROM public."evidence" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('evidence', v_rows); END IF;

  DELETE FROM public."claim" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('claim', v_rows); END IF;

  DELETE FROM public."knowledge_source" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('knowledge_source', v_rows); END IF;

  DELETE FROM public."seller_document_chunk" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('seller_document_chunk', v_rows); END IF;

  DELETE FROM public."seller_document" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('seller_document', v_rows); END IF;

  DELETE FROM public."offering" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('offering', v_rows); END IF;

  DELETE FROM public."understanding_stage_run" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('understanding_stage_run', v_rows); END IF;

  DELETE FROM public."communication_daily_quota" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('communication_daily_quota', v_rows); END IF;
  DELETE FROM public."communication_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('communication_receipt', v_rows); END IF;
  DELETE FROM public."company_profile" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('company_profile', v_rows); END IF;

  -- Group E: Exports, AI/Skills/Packs, Cache, Metrics, Outbox, Channels, Misc

  DELETE FROM public."agent_decision_trace" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('agent_decision_trace', v_rows); END IF;

  DELETE FROM public."skill_resolution_snapshot" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('skill_resolution_snapshot', v_rows); END IF;

  DELETE FROM public."skill_enablement" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('skill_enablement', v_rows); END IF;

  DELETE FROM public."skill_version" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('skill_version', v_rows); END IF;

  DELETE FROM public."skill_package" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('skill_package', v_rows); END IF;


  DELETE FROM public."pack_activation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('pack_activation', v_rows); END IF;

  DELETE FROM public."strategy_resolution_snapshot" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('strategy_resolution_snapshot', v_rows); END IF;


  DELETE FROM public."source_yield_ledger" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('source_yield_ledger', v_rows); END IF;

  DELETE FROM public."coverage_estimate" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('coverage_estimate', v_rows); END IF;

  DELETE FROM public."imported_buyer" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('imported_buyer', v_rows); END IF;

  DELETE FROM public."mem_knowledge_stat" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('mem_knowledge_stat', v_rows); END IF;

  DELETE FROM public."mem_run_episode" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('mem_run_episode', v_rows); END IF;

  DELETE FROM public."run_event" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('run_event', v_rows); END IF;

  DELETE FROM public."run_shadow_diff" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('run_shadow_diff', v_rows); END IF;

  DELETE FROM public."url_content_cache" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('url_content_cache', v_rows); END IF;

  DELETE FROM public."llm_extraction_cache" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('llm_extraction_cache', v_rows); END IF;

  DELETE FROM public."ai_trace" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('ai_trace', v_rows); END IF;

  DELETE FROM public."usage_ledger" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('usage_ledger', v_rows); END IF;

  DELETE FROM public."idempotency_key" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('idempotency_key', v_rows); END IF;

  DELETE FROM public."outbox_delivery" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outbox_delivery', v_rows); END IF;

  DELETE FROM public."outbox_event" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outbox_event', v_rows); END IF;

  DELETE FROM public."metric_observation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('metric_observation', v_rows); END IF;

  DELETE FROM public."metric_rollup_daily" WHERE "stratum"->>'workspace_id' = p_workspace_id::text;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('metric_rollup_daily', v_rows); END IF;

  DELETE FROM public."metric_rollup_weekly" WHERE "stratum"->>'workspace_id' = p_workspace_id::text;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('metric_rollup_weekly', v_rows); END IF;

  -- Clear workspace provenance reference on shared platform source_channel_run rows
  UPDATE public."source_channel_run"
  SET "triggered_by_workspace_id" = NULL
  WHERE "triggered_by_workspace_id" = p_workspace_id;

  -- Group F: Root workspace
  DELETE FROM public."workspace" WHERE "id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('workspace', v_rows); END IF;

  -- Release transaction fence
  DELETE FROM public."workspace_purge_tx_fence"
  WHERE "pid" = v_pid
    AND "xid" = v_xid
    AND "target_workspace_id" = p_workspace_id;

  INSERT INTO public.workspace_purge_db_checkpoint(receipt_id, db_rows_deleted, personal_objects_to_erase)
  VALUES (v_receipt_id, v_counts, COALESCE(v_personal_objects, '[]'::jsonb));

  RETURN QUERY SELECT v_counts, COALESCE(v_personal_objects, '[]'::jsonb);
END
$function$;
-- Keep the exclusive lock close to COMMIT. A plan execution can hold a read lock
-- on confirmation while waiting to write a run, so the upgrade must not queue.
LOCK TABLE public.discovery_plan_confirmation IN ACCESS EXCLUSIVE MODE NOWAIT;
DO $version_state$
BEGIN
  IF NOT (
    SELECT count(*) = 1 AND coalesce(bool_or(
      (conname = 'discovery_plan_confirmation_digest_version_check'
        AND pg_catalog.pg_get_constraintdef(oid) = 'CHECK ((digest_version = 1))')
      OR (conname = 'confirmation_digest_version_v2_check'
        AND pg_catalog.pg_get_constraintdef(oid) IN (
          'CHECK ((digest_version = ANY (ARRAY[1, 2])))',
          'CHECK ((digest_version = ANY (ARRAY[1, 2]))) NOT VALID'))
    ), false)
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.discovery_plan_confirmation'::pg_catalog.regclass
      AND conname IN ('discovery_plan_confirmation_digest_version_check', 'confirmation_digest_version_v2_check')
  ) THEN
    RAISE EXCEPTION 'CONFIRMATION_DIGEST_CONSTRAINT_STATE_UNEXPECTED';
  END IF;
END
$version_state$;
-- v1 remains readable. v2 includes the ordered per-query source bindings.
DO $version$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.discovery_plan_confirmation'::pg_catalog.regclass
      AND conname = 'confirmation_digest_version_v2_check' AND contype = 'c'
  ) THEN
    ALTER TABLE public.discovery_plan_confirmation
      ADD CONSTRAINT confirmation_digest_version_v2_check CHECK (digest_version IN (1,2)) NOT VALID;
  END IF;
END
$version$;
ALTER TABLE public.discovery_plan_confirmation
  DROP CONSTRAINT IF EXISTS discovery_plan_confirmation_digest_version_check;
COMMIT;
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.discovery_plan_confirmation VALIDATE CONSTRAINT confirmation_digest_version_v2_check;
COMMIT;
