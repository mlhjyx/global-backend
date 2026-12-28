BEGIN;
SET LOCAL lock_timeout = '5s';

-- The preview resolver lost its callers when the Engine site builder retired.
DROP FUNCTION IF EXISTS public.resolve_site_preview_release(text);

-- The live purge steps, checkpoint, and caller boundary are carried forward.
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
  legacy_site_table TEXT;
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

  -- Advisory locks do not refresh a fixed transaction snapshot.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_PURGE_READ_COMMITTED_REQUIRED' USING ERRCODE = '25000';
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




  -- Group B: Optional legacy Site Builder cleanup (leaves -> site)
  FOREACH legacy_site_table IN ARRAY ARRAY[
    'brand_profile_claim_bridge',
    'brand_profile_evidence_ref',
    'brand_profile',
    'site_evidence_source_snapshot',
    'site_release',
    'site_build_task_attempt',
    'site_build_run',
    'kb_chunk',
    'kb_document',
    'asset_variant',
    'asset',
    'site_version',
    'site'
  ]
  LOOP
    IF to_regclass(format('public.%I', legacy_site_table)) IS NULL THEN
      CONTINUE;
    END IF;

    IF legacy_site_table = 'asset_variant' THEN
      -- Variants can reference other variants: delete leaves before parents.
      v_rows := 0;
      LOOP
        EXECUTE $sql$
          DELETE FROM public."asset_variant" av
          WHERE av."workspace_id" = $1
            AND NOT EXISTS (
              SELECT 1 FROM public."asset_variant" child
              WHERE child."source_variant_id" = av."id"
            )
        $sql$ USING p_workspace_id;
        GET DIAGNOSTICS v_rows2 = ROW_COUNT;
        EXIT WHEN v_rows2 = 0;
        v_rows := v_rows + v_rows2;
      END LOOP;
    ELSE
      IF legacy_site_table = 'site_version' AND to_regclass('public.site') IS NOT NULL THEN
        EXECUTE 'UPDATE public."site" SET "active_version_id" = NULL
                 WHERE "workspace_id" = $1 AND "active_version_id" IS NOT NULL'
          USING p_workspace_id;
      END IF;
      EXECUTE format('DELETE FROM public.%I WHERE "workspace_id" = $1', legacy_site_table)
        USING p_workspace_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
    END IF;

    IF v_rows > 0 THEN
      v_counts := v_counts || jsonb_build_object(legacy_site_table, v_rows);
    END IF;
  END LOOP;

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

  DELETE FROM public.email_personal_suppression_signal WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('email_personal_suppression_signal', v_rows); END IF;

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

-- Preserve the object and workflow targets for legacy workspaces until the
-- site tables retire. Each optional query binds the validated workspace ID.
CREATE OR REPLACE FUNCTION public.snapshot_workspace_purge_targets_v1(p_workspace_id uuid)
 RETURNS TABLE(workflow_ids text[], site_ids uuid[], legacy_release_prefixes text[], export_object_keys text[])
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_wf_ids TEXT[];
  v_site_ids UUID[] := ARRAY[]::UUID[];
  v_release_prefixes TEXT[] := ARRAY[]::TEXT[];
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

  SELECT COALESCE(ARRAY_AGG(DISTINCT wf_id), ARRAY[]::TEXT[]) INTO v_wf_ids
  FROM (
    SELECT 'understanding-' || cp."id"::text AS wf_id
      FROM public."company_profile" cp WHERE cp."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'ws:' || p_workspace_id::text || ':understanding:' || oe.event_id::text
      FROM public.outbox_event oe
      WHERE oe.workspace_id = p_workspace_id AND oe.event_type = 'CompanyProfileCreated'
        AND oe.schema_version = 4
    UNION ALL
    SELECT 'discovery-' || dr."id"::text
      FROM public."discovery_run" dr WHERE dr."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'qualify-' || icp."id"::text
      FROM public."icp_definition" icp WHERE icp."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'deletion-' || dreq."id"::text
      FROM public."deletion_request" dreq WHERE dreq."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'personal-artifact-cleanup-' || dreq."id"::text
      FROM public."deletion_request" dreq WHERE dreq."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'seller-document-' || sd."id"::text
      FROM public."seller_document" sd WHERE sd."workspace_id" = p_workspace_id
    UNION ALL
    SELECT oe."id"::text
      FROM public."outbox_event" oe
      WHERE oe."workspace_id" = p_workspace_id
        AND oe."event_type" = 'AssetObjectCleanupRequested'
  ) t
  WHERE wf_id IS NOT NULL AND char_length(trim(wf_id)) > 0;

  IF to_regclass('public.site_build_run') IS NOT NULL THEN
    EXECUTE $sql$
      SELECT COALESCE(ARRAY_AGG(DISTINCT wf_id), ARRAY[]::TEXT[])
      FROM (
        SELECT unnest($2::text[]) AS wf_id
        UNION ALL
        SELECT unnest(ARRAY['site-demo-' || sbr."id"::text,
                            'site-refurbish-' || sbr."id"::text,
                            sbr."temporal_workflow_id"])
        FROM public."site_build_run" sbr
        WHERE sbr."workspace_id" = $1
      ) workflows
      WHERE wf_id IS NOT NULL AND char_length(trim(wf_id)) > 0
    $sql$ INTO v_wf_ids USING p_workspace_id, v_wf_ids;
  END IF;

  IF to_regclass('public.site') IS NOT NULL THEN
    EXECUTE 'SELECT COALESCE(ARRAY_AGG("id"), ARRAY[]::UUID[])
             FROM public."site" WHERE "workspace_id" = $1'
      INTO v_site_ids USING p_workspace_id;
  END IF;

  IF to_regclass('public.site_release') IS NOT NULL THEN
    EXECUTE $sql$
      SELECT COALESCE(ARRAY_AGG(DISTINCT "artifact_prefix"), ARRAY[]::TEXT[])
      FROM public."site_release" WHERE "workspace_id" = $1 AND "artifact_prefix" LIKE 'sites/%'
    $sql$ INTO v_release_prefixes USING p_workspace_id;
  END IF;

  RETURN QUERY SELECT v_wf_ids, v_site_ids, v_release_prefixes, ARRAY[]::TEXT[];
END
$function$;

-- The unbounded erase_seller_document_cleanup_targets_v1 was dropped by
-- 20261124030000_seller_document_cleanup_batch. Preserve the live batch RPC
-- and its frozen scope; the legacy bridge veto applies only while it exists.
CREATE OR REPLACE FUNCTION public.erase_seller_document_cleanup_batch_v1(p_workspace_id uuid, p_deletion_request_id uuid, p_phase text, p_after uuid, p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  req RECORD;
  v_company UUID;
  v_doc UUID;
  v_policy TEXT;
  v_claims UUID[];
  v_sources UUID[];
  v_batch UUID[];
  v_legacy_bridged_claim BOOLEAN;
  v_deleted INTEGER;
  v_next_phase TEXT;
  v_next_after UUID;
  c_chunks INTEGER := 0;
  c_claims INTEGER := 0;
  c_evidence INTEGER := 0;
  c_refs INTEGER := 0;
  c_sources INTEGER := 0;
BEGIN
  -- Caller boundary: tenant binding, app principal, no active SET ROLE, before
  -- any row is read or deleted.
  IF p_workspace_id IS NULL
     OR current_workspace_id() IS NULL
     OR p_workspace_id IS DISTINCT FROM current_workspace_id()
     OR session_user IS DISTINCT FROM 'app_user'
     OR COALESCE(current_setting('role', true), '') IS DISTINCT FROM 'none'
  THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;
  -- NULL phase must be rejected explicitly: NOT IN with NULL is unknown, which
  -- would otherwise fall through into the chunks branch and delete rows.
  IF p_phase IS NULL
     OR p_phase NOT IN ('claims', 'sources', 'chunks', 'done')
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 200
  THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO req FROM "deletion_request"
   WHERE "id" = p_deletion_request_id AND "workspace_id" = p_workspace_id
   FOR UPDATE;
  IF NOT FOUND OR req."subject_type" <> 'seller_document'
     OR req."status" NOT IN ('FROZEN', 'ERASING', 'FAILED') THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;
  -- Counts are committed with every batch, so they may only coexist with an
  -- in-progress cursor; a counted request without one is legacy or finished and
  -- must be completed, never erased again.
  IF req."stats" ? 'sellerDocumentCounts' THEN
    IF COALESCE(req."stats" -> 'sellerDocumentCursor' ->> 'phase', 'done') NOT IN ('claims', 'sources', 'chunks') THEN
      RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID' USING ERRCODE = '42501';
    END IF;
  END IF;
  v_doc := req."subject_id";
  v_company := (req."stats" ->> 'companyId')::uuid;
  v_policy := req."stats" ->> 'policyVersion';
  IF v_company IS NULL OR v_policy IS NULL OR v_policy <> 'seller-document-cleanup/v1' THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(array_agg(value::uuid), '{}') INTO v_claims
    FROM jsonb_array_elements_text(COALESCE(req."stats" -> 'claimIds', '[]'::jsonb)) value;
  SELECT COALESCE(array_agg(value::uuid), '{}') INTO v_sources
    FROM jsonb_array_elements_text(COALESCE(req."stats" -> 'knowledgeSourceIds', '[]'::jsonb)) value;

  -- Fixed order: company -> document -> claims/evidence/refs.
  PERFORM 1 FROM "company_profile"
   WHERE "id" = v_company AND "workspace_id" = p_workspace_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_COMPANY_MISSING' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM "seller_document"
   WHERE "id" = v_doc AND "workspace_id" = p_workspace_id AND "company_id" = v_company
     AND "deleted_at" IS NOT NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_DOCUMENT_MISSING' USING ERRCODE = '42501';
  END IF;

  IF p_phase = 'done' THEN
    v_next_phase := 'done';
    v_next_after := NULL;
  ELSIF p_phase = 'claims' THEN
    -- One bounded window of the frozen, id-sorted claim snapshot; the cursor is
    -- the last id of the window so a retry resumes after it even when every id
    -- in it fell out of the document scope.
    SELECT array_agg(id ORDER BY id) INTO v_batch
      FROM (
        SELECT id FROM unnest(v_claims) id
         WHERE p_after IS NULL OR id > p_after
         ORDER BY id
         LIMIT p_limit + 1
      ) batch_window;
    IF COALESCE(array_length(v_batch, 1), 0) > p_limit THEN
      v_batch := v_batch[1:p_limit];
      v_next_phase := 'claims';
      v_next_after := v_batch[p_limit];
    ELSE
      v_next_phase := 'sources';
      v_next_after := NULL;
    END IF;
    -- Only claims whose reference still points at this frozen document are in
    -- scope; a foreign claim id in the snapshot never widens the erasure.
    SELECT COALESCE(array_agg(DISTINCT ref."claim_id"), '{}') INTO v_batch
      FROM "claim_document_evidence" ref
     WHERE ref."workspace_id" = p_workspace_id
       AND ref."claim_id" = ANY(v_batch)
       AND (ref."document_id" = v_doc OR ref."source_document_id" = v_doc);
    IF to_regclass('public.brand_profile_claim_bridge') IS NOT NULL THEN
      EXECUTE $sql$
        SELECT EXISTS (
          SELECT 1 FROM public."brand_profile_claim_bridge"
          WHERE "workspace_id" = $1 AND "claim_id" = ANY($2)
        )
      $sql$ INTO v_legacy_bridged_claim USING p_workspace_id, v_batch;
      IF v_legacy_bridged_claim THEN
        RAISE EXCEPTION 'SELLER_DOCUMENT_CLEANUP_BRIDGED_CLAIM' USING ERRCODE = '42501';
      END IF;
    END IF;
    WITH deleted AS (
      DELETE FROM "claim_document_evidence"
       WHERE "workspace_id" = p_workspace_id AND "claim_id" = ANY(v_batch)
       RETURNING 1
    ) SELECT count(*) INTO v_deleted FROM deleted;
    c_refs := v_deleted;
    WITH deleted AS (
      DELETE FROM "evidence"
       WHERE "workspace_id" = p_workspace_id AND "claim_id" = ANY(v_batch)
       RETURNING 1
    ) SELECT count(*) INTO v_deleted FROM deleted;
    c_evidence := v_deleted;
    WITH deleted AS (
      DELETE FROM "claim"
       WHERE "workspace_id" = p_workspace_id AND "company_id" = v_company AND "id" = ANY(v_batch)
       RETURNING 1
    ) SELECT count(*) INTO v_deleted FROM deleted;
    c_claims := v_deleted;
  ELSIF p_phase = 'sources' THEN
    SELECT array_agg(id ORDER BY id) INTO v_batch
      FROM (
        SELECT id FROM unnest(v_sources) id
         WHERE p_after IS NULL OR id > p_after
         ORDER BY id
         LIMIT p_limit + 1
      ) batch_window;
    IF COALESCE(array_length(v_batch, 1), 0) > p_limit THEN
      v_batch := v_batch[1:p_limit];
      v_next_phase := 'sources';
      v_next_after := v_batch[p_limit];
    ELSE
      v_next_phase := 'chunks';
      v_next_after := NULL;
    END IF;
    WITH deleted AS (
      DELETE FROM "knowledge_source" source
       WHERE source."workspace_id" = p_workspace_id AND source."id" = ANY(v_batch)
         AND NOT EXISTS (SELECT 1 FROM "claim" c WHERE c."source_id" = source."id")
       RETURNING 1
    ) SELECT count(*) INTO v_deleted FROM deleted;
    c_sources := v_deleted;
  ELSE
    SELECT array_agg(id ORDER BY id) INTO v_batch
      FROM (
        SELECT id FROM "seller_document_chunk"
         WHERE "workspace_id" = p_workspace_id AND "document_id" = v_doc
           AND (p_after IS NULL OR id > p_after)
         ORDER BY id
         LIMIT p_limit + 1
      ) batch_window;
    IF COALESCE(array_length(v_batch, 1), 0) > p_limit THEN
      v_batch := v_batch[1:p_limit];
      v_next_phase := 'chunks';
      v_next_after := v_batch[p_limit];
    ELSE
      v_next_phase := 'done';
      v_next_after := NULL;
    END IF;
    WITH deleted AS (
      DELETE FROM "seller_document_chunk"
       WHERE "workspace_id" = p_workspace_id AND "id" = ANY(v_batch)
       RETURNING 1
    ) SELECT count(*) INTO v_deleted FROM deleted;
    c_chunks := v_deleted;
  END IF;

  RETURN jsonb_build_object(
    'phase', p_phase,
    'nextPhase', v_next_phase,
    'nextAfter', CASE WHEN v_next_after IS NULL THEN NULL ELSE v_next_after::text END,
    'done', v_next_phase = 'done',
    'chunksErased', c_chunks,
    'claimsErased', c_claims,
    'evidenceErased', c_evidence,
    'referencesErased', c_refs,
    'knowledgeSourcesErased', c_sources
  );
END;
$function$;

-- Both Claim triggers share this function. Preserve terminal identity,
-- document/human proofs and the deep-understanding supersede transition.
CREATE OR REPLACE FUNCTION public.reject_bridged_claim_identity_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  audit_changed BOOLEAN;
  approval_transition BOOLEAN;
  deep_supersede_transition BOOLEAN;
  document_claim BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" = 'APPROVED' THEN
      RAISE EXCEPTION 'new Claim approval must transition from NEEDS_REVIEW';
    END IF;
    RETURN NEW;
  END IF;

  audit_changed := ROW(
    NEW."verified_by", NEW."verified_at", NEW."verification_method",
    NEW."verification_proof"
  ) IS DISTINCT FROM ROW(
    OLD."verified_by", OLD."verified_at", OLD."verification_method",
    OLD."verification_proof"
  );
  approval_transition :=
    OLD."status" = 'NEEDS_REVIEW' AND NEW."status" = 'APPROVED';
  deep_supersede_transition :=
    OLD."status" = 'NEEDS_REVIEW'
    AND NEW."status" = 'EXPIRED'
    AND OLD."origin_key" IS NULL
    AND OLD."fact_key" IS NULL
    AND NEW."origin_key" IS NULL
    AND NEW."fact_key" IS NULL
    AND ROW(
      NEW."workspace_id", NEW."company_id", NEW."source_id",
      NEW."type", NEW."statement", NEW."confidence", NEW."valid_until"
    ) IS NOT DISTINCT FROM ROW(
      OLD."workspace_id", OLD."company_id", OLD."source_id",
      OLD."type", OLD."statement", OLD."confidence", OLD."valid_until"
    )
    AND OLD."verified_by" IS NULL
    AND OLD."verified_at" IS NULL
    AND OLD."verification_method" IS NULL
    AND OLD."verification_proof" IS NULL
    AND NEW."verified_by" IS NULL
    AND NEW."verified_at" IS NULL
    AND NEW."verification_method" = 'superseded_by_deep_understanding'
    AND NEW."verification_proof" IS NOT NULL
    AND jsonb_typeof(NEW."verification_proof") = 'object'
    AND jsonb_typeof(NEW."verification_proof" -> 'supersededAt') = 'string'
    AND jsonb_typeof(NEW."verification_proof" -> 'commandId') = 'string'
    AND jsonb_typeof(NEW."verification_proof" -> 'model') = 'string'
    AND NOT EXISTS (
      SELECT 1 FROM public."claim_document_evidence" evidence
      WHERE evidence."claim_id" = OLD."id"
        AND evidence."workspace_id" = OLD."workspace_id"
    );

  -- Every historical bridge required a fact key. Keep that identity frozen
  -- while allowing existing origin-only website draft repair.
  IF OLD."fact_key" IS NOT NULL OR OLD."status" IN ('APPROVED', 'REVOKED', 'EXPIRED') THEN
    IF ROW(
      NEW."workspace_id", NEW."company_id", NEW."source_id", NEW."origin_key",
      NEW."fact_key", NEW."type", NEW."statement", NEW."confidence", NEW."valid_until"
    ) IS DISTINCT FROM ROW(
      OLD."workspace_id", OLD."company_id", OLD."source_id", OLD."origin_key",
      OLD."fact_key", OLD."type", OLD."statement", OLD."confidence", OLD."valid_until"
    ) THEN
      RAISE EXCEPTION 'bridged or terminal Claim identity is immutable';
    END IF;
  END IF;

  IF NEW."status" = 'APPROVED'
    AND OLD."status" IS DISTINCT FROM 'APPROVED'
  THEN
    SELECT EXISTS (
      SELECT 1 FROM public."claim_document_evidence" evidence
      WHERE evidence."claim_id" = NEW."id"
        AND evidence."workspace_id" = NEW."workspace_id"
        AND evidence."company_id" = NEW."company_id"
    ) INTO document_claim;

    IF NEW."origin_key" IS NULL AND NEW."fact_key" IS NULL THEN
      IF document_claim THEN
        RAISE EXCEPTION 'document Claim approval requires its origin key';
      END IF;
    ELSIF NOT document_claim OR NEW."fact_key" IS NOT NULL THEN
      RAISE EXCEPTION 'origin-keyed Claim approval requires evidence from the retired Site pipeline';
    END IF;

    IF NOT COALESCE((
      approval_transition
      AND NEW."version" = OLD."version" + 1
      AND OLD."verified_by" IS NULL
      AND OLD."verified_at" IS NULL
      AND OLD."verification_method" IS NULL
      AND OLD."verification_proof" IS NULL
      AND NEW."verified_by" IS NOT NULL
      AND nullif(btrim(NEW."verified_by"), '') IS NOT NULL
      AND NEW."verified_at" IS NOT NULL
      AND NEW."verification_method" IS NOT NULL
      AND NEW."verification_method" = 'human_review'
      AND NEW."verification_proof" IS NOT NULL
      AND jsonb_typeof(NEW."verification_proof") = 'object'
      AND jsonb_typeof(NEW."verification_proof" -> 'action') = 'string'
      AND NEW."verification_proof" ->> 'action' = 'claim_approval'
      AND jsonb_typeof(NEW."verification_proof" -> 'proofVersion') = 'number'
      AND jsonb_typeof(NEW."verification_proof" -> 'approvedVersion') = 'number'
      AND NEW."verification_proof" -> 'approvedVersion' = to_jsonb(NEW."version")
    ), FALSE) THEN
      RAISE EXCEPTION 'Claim approval requires a complete human verification proof';
    END IF;

    IF document_claim THEN
      IF NOT COALESCE((
        NEW."verification_proof" -> 'proofVersion' = '4'::jsonb
        AND jsonb_typeof(NEW."verification_proof" -> 'documentReferenceId') = 'string'
        AND NEW."verification_proof" ->> 'documentReferenceId' = (
          SELECT evidence."id"::text FROM public."claim_document_evidence" evidence
          WHERE evidence."claim_id" = NEW."id" AND evidence."workspace_id" = NEW."workspace_id"
        )
        AND jsonb_typeof(NEW."verification_proof" -> 'bindingHash') = 'string'
        AND NEW."verification_proof" ->> 'bindingHash' ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(NEW."verification_proof" -> 'claimDigest') = 'string'
        AND NEW."verification_proof" ->> 'claimDigest' ~ '^[0-9a-f]{64}$'
      ), FALSE) THEN
        RAISE EXCEPTION 'Document Claim approval requires a complete v4 proof';
      END IF;
    ELSE
      IF NOT COALESCE((
        NEW."verification_proof" -> 'proofVersion' = '3'::jsonb
        AND jsonb_typeof(NEW."verification_proof" -> 'claimDigest') = 'string'
        AND NEW."verification_proof" ->> 'claimDigest' ~ '^[0-9a-f]{64}$'
      ), FALSE) THEN
        RAISE EXCEPTION 'Claim approval requires a complete v3 human verification proof';
      END IF;
    END IF;
  END IF;

  IF audit_changed AND NOT approval_transition AND NOT deep_supersede_transition THEN
    RAISE EXCEPTION 'Claim approval audit is immutable after initial approval';
  END IF;

  RETURN NEW;
END
$function$;

-- A fact-keyed Claim conservatively identifies legacy evidence without a
-- bridge lookup. Terminal Evidence remains immutable.
CREATE OR REPLACE FUNCTION public.reject_bridged_evidence_update()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF EXISTS (
      SELECT 1 FROM public."claim"
      WHERE "id" = OLD."claim_id"
        AND ("fact_key" IS NOT NULL OR "status" IN ('APPROVED', 'REVOKED', 'EXPIRED'))
    )
  THEN
    RAISE EXCEPTION 'bridged or terminal Evidence is immutable';
  END IF;
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION public.guard_workspace_delete_without_sites()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  has_legacy_sites BOOLEAN;
BEGIN
  -- The legacy site table has no workspace FK. Guard direct deletion until
  -- physical retirement so the purge workflow can capture object prefixes.
  IF pg_catalog.to_regclass('public.site') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public."site" WHERE "workspace_id" = $1)'
      INTO has_legacy_sites USING OLD."id";
    IF has_legacy_sites THEN
      RAISE EXCEPTION
        'Workspace deletion requires explicit Site/object cleanup before physical deletion'
        USING ERRCODE = '23503';
    END IF;
  END IF;

  RETURN OLD;
END
$function$;

COMMIT;
