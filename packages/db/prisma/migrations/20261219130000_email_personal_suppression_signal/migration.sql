BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.email_personal_suppression_signal (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  suppression_id uuid NOT NULL,
  signal_type varchar(32) NOT NULL,
  source_kind varchar(32) NOT NULL,
  source_event_id uuid,
  actor_id varchar(256),
  occurred_at timestamp(3) NOT NULL,
  revoked_at timestamp(3),
  revoked_by varchar(256),
  revoke_command_id uuid,
  CONSTRAINT email_signal_suppression_fk FOREIGN KEY (workspace_id, suppression_id)
    REFERENCES public.suppression_record (workspace_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT email_signal_source_check CHECK (
    (source_kind = 'legacy_suppression_record' AND signal_type = 'recipient_request'
      AND source_event_id IS NULL AND id = suppression_id)
    OR (
      (actor_id IS NOT NULL AND btrim(actor_id) <> '') AND (
        (source_kind = 'user' AND signal_type = 'recipient_request')
        OR (source_kind = 'service' AND signal_type IN ('unsubscribe_link', 'unsubscribe', 'complaint'))
        OR (source_kind = 'smtp_transport' AND signal_type IN ('complaint', 'hard_bounce') AND source_event_id IS NOT NULL)
      )
    )
  ),
  CONSTRAINT email_signal_revocation_check CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revoke_command_id IS NULL)
    OR (signal_type = 'recipient_request' AND revoked_at IS NOT NULL
      AND revoked_by IS NOT NULL AND btrim(revoked_by) <> ''
      AND (revoke_command_id IS NOT NULL OR source_kind = 'legacy_suppression_record'))
  )
);

CREATE INDEX email_signal_parent_idx ON public.email_personal_suppression_signal (workspace_id, suppression_id);
CREATE UNIQUE INDEX email_signal_source_event_key ON public.email_personal_suppression_signal
  (workspace_id, source_kind, source_event_id) WHERE source_event_id IS NOT NULL;
CREATE UNIQUE INDEX email_signal_active_preference_key ON public.email_personal_suppression_signal
  (workspace_id, suppression_id) WHERE signal_type = 'recipient_request' AND revoked_at IS NULL;
CREATE UNIQUE INDEX email_signal_unkeyed_irrevocable_key ON public.email_personal_suppression_signal
  (workspace_id, suppression_id, signal_type) WHERE source_event_id IS NULL AND signal_type <> 'recipient_request';
CREATE UNIQUE INDEX email_signal_revoke_command_key ON public.email_personal_suppression_signal
  (workspace_id, revoke_command_id) WHERE revoke_command_id IS NOT NULL;

ALTER TABLE public.email_personal_suppression_signal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_personal_suppression_signal FORCE ROW LEVEL SECURITY;
CREATE POLICY email_personal_signal_tenant ON public.email_personal_suppression_signal TO app_user
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.email_personal_suppression_signal
  FROM PUBLIC, app_user, execution_budget_platform_writer, discovery_materialization_fact_reader,
       runtime_api, runtime_worker, runtime_outbox_relay,
       runtime_outbox_relay_worker, runtime_memory_outbox_reader, runtime_customer_worker_ops, runtime_sanctions_refresh;
DO $roles$
DECLARE
  target oid := 'public.email_personal_suppression_signal'::regclass;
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
    RAISE EXCEPTION 'EMAIL_SIGNAL_UNEXPECTED_TABLE_ACL';
  END IF;
END
$roles$;
GRANT SELECT, INSERT ON TABLE public.email_personal_suppression_signal TO app_user;
GRANT UPDATE (revoked_at, revoked_by, revoke_command_id) ON TABLE public.email_personal_suppression_signal TO app_user;

-- Row triggers can already hold row locks. Never wait for the workspace policy
-- lock here: a purge or a service holding it could be waiting for that row.
CREATE FUNCTION public.assert_email_signal_write_available(p_workspace_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $guard$
BEGIN
  IF p_workspace_id IS NULL OR p_workspace_id IS DISTINCT FROM public.current_workspace_id() THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_WORKSPACE_UNAVAILABLE' USING ERRCODE = '23514';
  END IF;

  -- The reads below must see commits made before we acquired the lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_READ_COMMITTED_REQUIRED' USING ERRCODE = '25000';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:' || p_workspace_id::text, 0)) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_POLICY_LOCK_BUSY' USING ERRCODE = '40001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.workspace WHERE id = p_workspace_id) OR EXISTS (
    SELECT 1 FROM public.workspace_purge_receipt r
    LEFT JOIN public.workspace_purge_db_checkpoint c ON c.receipt_id = r.id
    WHERE r.workspace_id = p_workspace_id
      AND (r.status IN ('RUNNING', 'COMPLETED') OR c.receipt_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_WORKSPACE_UNAVAILABLE' USING ERRCODE = '23514';
  END IF;
END
$guard$;
REVOKE ALL ON FUNCTION public.assert_email_signal_write_available(uuid) FROM PUBLIC, app_user;

CREATE FUNCTION public.guard_email_personal_suppression_signal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $guard$
DECLARE
  parent public.suppression_record%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.workspace_purge_fence_active_v1(OLD.workspace_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'EMAIL_SIGNAL_PURGE_FENCE_REQUIRED' USING ERRCODE = '23514';
  END IF;

  PERFORM public.assert_email_signal_write_available(NEW.workspace_id);

  IF TG_OP = 'UPDATE' THEN
    IF OLD.signal_type = 'recipient_request'
      AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoke_command_id IS NOT NULL
      AND (to_jsonb(NEW) - ARRAY['revoked_at','revoked_by','revoke_command_id'])
        = (to_jsonb(OLD) - ARRAY['revoked_at','revoked_by','revoke_command_id']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'EMAIL_SIGNAL_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  -- The policy lock serializes this check with email parent updates.
  SELECT * INTO parent FROM public.suppression_record
  WHERE workspace_id = NEW.workspace_id AND id = NEW.suppression_id;
  IF NOT FOUND OR parent.type <> 'email' OR (NEW.revoked_at IS NULL AND parent.revoked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_PARENT_REQUIRED' USING ERRCODE = '23514';
  END IF;
  IF NEW.source_kind = 'legacy_suppression_record' THEN
    IF parent.protection_class <> 'PREFERENCE'
      OR lower(btrim(parent.reason)) IS DISTINCT FROM 'recipient_request'
      OR (NEW.actor_id, NEW.occurred_at, NEW.revoked_at, NEW.revoked_by)
         IS DISTINCT FROM (parent.actor_id, parent.updated_at, parent.revoked_at, parent.revoked_by)
      OR NEW.revoke_command_id IS NOT NULL THEN
      RAISE EXCEPTION 'EMAIL_SIGNAL_LEGACY_FACT_MISMATCH' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_MUST_START_ACTIVE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.guard_email_personal_suppression_signal() FROM PUBLIC, app_user;
CREATE TRIGGER guard_email_personal_suppression_signal
  BEFORE INSERT OR UPDATE OR DELETE ON public.email_personal_suppression_signal
  FOR EACH ROW EXECUTE FUNCTION public.guard_email_personal_suppression_signal();

CREATE FUNCTION public.preserve_email_suppression_signals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $guard$
BEGIN
  PERFORM public.assert_email_signal_write_available(NEW.workspace_id);
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW.revoked_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.email_personal_suppression_signal
    WHERE workspace_id = OLD.workspace_id AND suppression_id = OLD.id AND revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_ACTIVE' USING ERRCODE = '23514';
  END IF;
  IF OLD.revoked_at IS NULL AND OLD.protection_class = 'PREFERENCE'
    AND lower(btrim(OLD.reason)) = 'recipient_request'
    AND (NEW.reason, NEW.protection_class) IS DISTINCT FROM (OLD.reason, OLD.protection_class)
    AND NOT EXISTS (
      SELECT 1 FROM public.email_personal_suppression_signal
      WHERE workspace_id = OLD.workspace_id AND suppression_id = OLD.id
        AND signal_type = 'recipient_request' AND revoked_at IS NULL
    ) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_PREFERENCE_MUST_BE_PRESERVED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.preserve_email_suppression_signals() FROM PUBLIC, app_user;
CREATE TRIGGER preserve_email_suppression_signals BEFORE INSERT OR UPDATE ON public.suppression_record
  FOR EACH ROW WHEN (NEW.type = 'email') EXECUTE FUNCTION public.preserve_email_suppression_signals();

-- The 2E replay fixes the complete stored body, including the checkpoint and
-- both discovery deletes. Compare the body separately from catalog properties
-- so deparser formatting and environment-specific object OIDs are immaterial.
DO $bind$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    JOIN pg_catalog.pg_proc fence ON fence.oid = 'public.workspace_purge_fence_active_v1(uuid)'::regprocedure
    WHERE p.oid = 'public.purge_workspace_tenant_data_v1(uuid)'::regprocedure
      AND encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') =
          'c5c96205baa4431fd380bb9b149776af077f3f177cfdd4929343180e3cbdcdde'
      AND l.lanname = 'plpgsql'
      AND p.prokind = 'f' AND p.provolatile = 'v' AND p.proparallel = 'u'
      AND p.prosecdef AND NOT p.proisstrict AND NOT p.proleakproof
      AND p.proconfig = ARRAY['search_path=pg_catalog, public, pg_temp']
      AND p.procost = 100 AND p.prorows = 1000 AND p.prosupport = 0
      AND p.proretset AND p.prorettype = 'record'::regtype
      AND p.proallargtypes = ARRAY['uuid'::regtype, 'jsonb'::regtype, 'jsonb'::regtype]::oid[]
      AND p.proargmodes = ARRAY['i', 't', 't']::pg_catalog."char"[]
      AND p.proargnames = ARRAY['p_workspace_id', 'db_rows_deleted', 'personal_objects_to_erase']
      AND p.pronargdefaults = 0
      AND p.proowner = fence.proowner
      AND cardinality(p.proacl) = 2
      AND p.proacl @> ARRAY[
        makeaclitem(p.proowner, p.proowner, 'EXECUTE', false),
        makeaclitem('app_user'::regrole, p.proowner, 'EXECUTE', false)
      ]
  ) THEN
    RAISE EXCEPTION 'EMAIL_SIGNAL_PURGE_TARGET_MISMATCH';
  END IF;
END
$bind$;

-- Preserve the verified predecessor and add only the isolation check and child delete.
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

COMMIT;
