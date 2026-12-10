-- A23: Tenant-scoped blind-index binding table for personal-data projections in
-- `discovery_v3_operation.result`, guarded `SECURITY DEFINER` per-person redaction
-- helpers (preserving runtime immutability for `app_user`), `directory_card_detail`
-- per-person contact scrubbing, and explicit `purge_workspace_tenant_data_v1` coverage.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.discovery_v3_operation_pii_ref (
  workspace_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  subject_kind varchar(24) NOT NULL
    CONSTRAINT discovery_v3_operation_pii_ref_kind_check
      CHECK (subject_kind IN ('email', 'phone', 'person_name', 'handle')),
  blind_key varchar(128) NOT NULL
    CONSTRAINT discovery_v3_operation_pii_ref_blind_key_check
      CHECK (blind_key ~ '^bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT discovery_v3_operation_pii_ref_pkey
    PRIMARY KEY (workspace_id, operation_id, subject_kind, blind_key),
  CONSTRAINT discovery_v3_operation_pii_ref_operation_fkey
    FOREIGN KEY (workspace_id, operation_id)
    REFERENCES public.discovery_v3_operation(workspace_id, id)
    ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE INDEX discovery_v3_operation_pii_ref_lookup_idx
  ON public.discovery_v3_operation_pii_ref (workspace_id, subject_kind, blind_key);

ALTER TABLE public.discovery_v3_operation_pii_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovery_v3_operation_pii_ref FORCE ROW LEVEL SECURITY;
CREATE POLICY discovery_v3_operation_pii_ref_workspace
  ON public.discovery_v3_operation_pii_ref
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());

REVOKE ALL ON TABLE public.discovery_v3_operation_pii_ref FROM PUBLIC, app_user;
GRANT SELECT, INSERT, DELETE ON TABLE public.discovery_v3_operation_pii_ref TO app_user;

-- The logical result SHA remains immutable. The bounded ciphertext can be larger
-- than its validated plaintext because AES-GCM output is stored as base64.
ALTER TABLE public.discovery_v3_operation
  DROP CONSTRAINT discovery_v3_operation_result_check,
  ADD CONSTRAINT discovery_v3_operation_result_check CHECK (
    octet_length(result::text) <= 131072
    OR (result #>> '{data,piiEncoding}' = 'enc:v2'
        AND result #>> '{data,purpose}' = 'DiscoveryV3Operation.result'
        AND octet_length(result::text) <= 176128)
  ) NOT VALID;

-- Allow controlled owner-only / SECURITY DEFINER rewrite of `result`
-- strictly for A23 PII encryption backfill/rollback and per-person redaction while
-- keeping every receipt, status, ack, cost, and identity column immutable.
CREATE OR REPLACE FUNCTION public.freeze_discovery_v3_operation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_pii_rewrite_op text := current_setting('app.discovery_v3_operation_pii_rewrite_id', true);
BEGIN
  IF (OLD.id, OLD.workspace_id, OLD.run_id, OLD.step, OLD.kind, OLD.ordinal, OLD.request_sha256,
      OLD.claim_proof_sha256, OLD.provider, OLD.action, OLD.method, OLD.claimed_at, OLD.deadline)
     IS DISTINCT FROM
     (NEW.id, NEW.workspace_id, NEW.run_id, NEW.step, NEW.kind, NEW.ordinal, NEW.request_sha256,
      NEW.claim_proof_sha256, NEW.provider, NEW.action, NEW.method, NEW.claimed_at, NEW.deadline)
     OR (OLD.status <> NEW.status AND OLD.status <> 'IN_FLIGHT'
         AND NOT (OLD.status = 'UNKNOWN' AND NEW.status IN ('SUCCEEDED', 'FAILED') AND NEW.recovered_at IS NOT NULL))
     OR (OLD.finished_at IS NOT NULL AND OLD.finished_at IS DISTINCT FROM NEW.finished_at)
     OR (OLD.receipt_sha256 IS NOT NULL AND OLD.receipt_sha256 IS DISTINCT FROM NEW.receipt_sha256)
     OR (OLD.recovered_at IS NOT NULL AND
         (OLD.recovered_at, OLD.recovery_receipt_sha256) IS DISTINCT FROM (NEW.recovered_at, NEW.recovery_receipt_sha256))
     OR (
       OLD.result_sha256 IS NOT NULL
       AND (OLD.result, OLD.result_sha256) IS DISTINCT FROM (NEW.result, NEW.result_sha256)
       AND NOT (
         v_pii_rewrite_op IS NOT DISTINCT FROM OLD.id::text
         AND current_user = 'global'
         AND NEW.status = 'SUCCEEDED'
         AND NEW.result IS NOT NULL
         AND NEW.result_sha256 IS NOT NULL
         AND NEW.result->>'schema' IS NOT DISTINCT FROM OLD.result->>'schema'
         AND NEW.result->>'kind' IS NOT DISTINCT FROM OLD.result->>'kind'
         AND NEW.result_sha256 = OLD.result_sha256
       )
     )
     OR (OLD.ack IS NOT NULL AND OLD.ack IS DISTINCT FROM NEW.ack)
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

-- Runtime per-person erasure / blocking / unsubscribe redactor for app_user.
CREATE FUNCTION public.redact_discovery_v3_operation_pii_v1(
  p_operation_id uuid,
  p_result jsonb,
  p_expected_result_digest text,
  p_retained_refs jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.current_workspace_id();
  v_row public.discovery_v3_operation%ROWTYPE;
  v_schema text;
  v_ref jsonb;
  v_kind text;
  v_blind_key text;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
     OR current_setting('role', true) IS DISTINCT FROM 'none'
     OR v_ws IS NULL
     OR p_operation_id IS NULL
     OR p_result IS NULL
     OR p_expected_result_digest IS NULL
     OR p_expected_result_digest !~ '^[0-9a-f]{64}$'
     OR p_retained_refs IS NULL
     OR jsonb_typeof(p_retained_refs) <> 'array'
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_REDACT_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row
  FROM public.discovery_v3_operation
  WHERE id = p_operation_id AND workspace_id = v_ws
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_row.result->>'digest' IS DISTINCT FROM p_expected_result_digest THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_RESULT_CHANGED' USING ERRCODE = '40001';
  END IF;

  v_schema := v_row.result->>'schema';
  IF v_row.status <> 'SUCCEEDED'
     OR v_schema IS NULL
     OR v_schema NOT IN (
       'contact-decision-makers/v1',
       'discovery-extract-directory-members/v1',
       'discovery-extract-page-person-contacts/v1',
       'social-search/v1',
       'social-search-serper/v1',
       'social-search-exa-people/v1',
       'social-fetch/v1',
       'discovery-v3-repair-draft/v1'
     )
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_SCHEMA_FORBIDDEN' USING ERRCODE = '23514';
  END IF;

  IF p_result->>'schema' IS DISTINCT FROM v_schema
     OR p_result->>'kind' IS DISTINCT FROM (v_row.result->>'kind')
     OR p_result->>'schemaVersion' IS DISTINCT FROM 'generic-operation-projection/v1'
     OR (p_result - ARRAY['schemaVersion', 'kind', 'schema', 'data', 'digest']) <> '{}'::jsonb
     OR COALESCE(p_result->>'digest', '') !~ '^[0-9a-f]{64}$'
     OR octet_length(p_result::text) > 176128
     OR jsonb_array_length(p_retained_refs) > 4096
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_RESULT_INVALID' USING ERRCODE = '23514';
  END IF;

  IF p_result#>>'{data,piiEncoding}' IS DISTINCT FROM 'enc:v2'
     OR p_result#>>'{data,purpose}' IS DISTINCT FROM 'DiscoveryV3Operation.result'
     OR p_result#>>'{data,resultSha256}' IS DISTINCT FROM v_row.result_sha256
     OR ((p_result->'data') - ARRAY['ciphertext', 'ciphertextChunks', 'piiEncoding', 'purpose', 'resultSha256', 'redactedCount']) <> '{}'::jsonb
     OR ((p_result->'data') ? 'ciphertext') = ((p_result->'data') ? 'ciphertextChunks')
     OR COALESCE(
       p_result#>>'{data,ciphertext}',
       (SELECT string_agg(chunk.value, '' ORDER BY chunk.position)
        FROM jsonb_array_elements_text(COALESCE(p_result#>'{data,ciphertextChunks}', '[]'::jsonb))
          WITH ORDINALITY AS chunk(value, position)),
       ''
     ) !~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$'
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_UNSEALED' USING ERRCODE = '23514';
  END IF;

  PERFORM set_config('app.discovery_v3_operation_pii_rewrite_id', p_operation_id::text, true);
  BEGIN
    UPDATE public.discovery_v3_operation
    SET result = p_result
    WHERE id = p_operation_id AND workspace_id = v_ws;
    PERFORM set_config('app.discovery_v3_operation_pii_rewrite_id', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.discovery_v3_operation_pii_rewrite_id', '', true);
    RAISE;
  END;

  DELETE FROM public.discovery_v3_operation_pii_ref
  WHERE workspace_id = v_ws AND operation_id = p_operation_id;

  FOR v_ref IN SELECT value FROM jsonb_array_elements(p_retained_refs)
  LOOP
    v_kind := v_ref->>'subjectKind';
    v_blind_key := v_ref->>'blindKey';
    IF v_kind NOT IN ('email', 'phone', 'person_name', 'handle')
       OR v_blind_key IS NULL
       OR v_blind_key !~ '^bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64}$'
    THEN
      RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_REF_INVALID' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.discovery_v3_operation_pii_ref
      (workspace_id, operation_id, subject_kind, blind_key)
    VALUES
      (v_ws, p_operation_id, v_kind, v_blind_key)
    ON CONFLICT DO NOTHING;
  END LOOP;

  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.redact_discovery_v3_operation_pii_v1(uuid, jsonb, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redact_discovery_v3_operation_pii_v1(uuid, jsonb, text, jsonb) TO app_user;

-- Allow controlled SECURITY DEFINER per-person scrubbing on `directory_card_detail`.
CREATE OR REPLACE FUNCTION public.guard_directory_card_detail_update_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scrub_raw text := current_setting('app.directory_card_detail_pii_scrub_raw_id', true);
BEGIN
  IF v_scrub_raw = OLD.raw_record_id::text AND current_user = 'global' THEN
    IF (to_jsonb(NEW) - ARRAY['contacts_ciphertext', 'contact_count', 'channel_count', 'detail_digest'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['contacts_ciphertext', 'contact_count', 'channel_count', 'detail_digest'])
       OR NEW.detail_digest IS DISTINCT FROM public.directory_card_detail_digest_v1(
         NEW.card_key, NEW.detail_url, NEW.address_json, NEW.contacts_ciphertext,
         NEW.contact_count::integer, NEW.channel_count::integer
       )
    THEN
      RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.materialized_at IS NOT NULL OR NEW.materialized_at IS NULL
    OR (to_jsonb(NEW) - 'materialized_at') IS DISTINCT FROM (to_jsonb(OLD) - 'materialized_at')
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  NEW.materialized_at := greatest(statement_timestamp(), OLD.created_at);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_directory_card_detail_update_v1() FROM PUBLIC, app_user;

CREATE FUNCTION public.scrub_directory_card_detail_contacts_v1(
  p_raw_record_id uuid,
  p_contacts_ciphertext text,
  p_contact_count integer,
  p_channel_count integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ws uuid := public.current_workspace_id();
  v_row public.directory_card_detail%ROWTYPE;
  v_next_digest char(64);
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
     OR current_setting('role', true) IS DISTINCT FROM 'none'
     OR v_ws IS NULL
     OR p_raw_record_id IS NULL
     OR p_contact_count IS NULL OR p_contact_count NOT BETWEEN 0 AND 50
     OR p_channel_count IS NULL OR p_channel_count NOT BETWEEN 0 AND 50
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_SCRUB_DENIED' USING ERRCODE = '42501';
  END IF;

  IF (p_contacts_ciphertext IS NULL) <> (p_contact_count = 0 AND p_channel_count = 0) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_SCRUB_INVALID' USING ERRCODE = '23514';
  END IF;

  IF p_contacts_ciphertext IS NOT NULL AND (
    octet_length(p_contacts_ciphertext) > 65536
    OR p_contacts_ciphertext !~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$'
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_SCRUB_INVALID' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_row
  FROM public.directory_card_detail
  WHERE workspace_id = v_ws AND raw_record_id = p_raw_record_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_contacts_ciphertext IS NULL AND v_row.detail_url IS NULL AND v_row.address_json IS NULL THEN
    DELETE FROM public.directory_card_detail
    WHERE workspace_id = v_ws AND raw_record_id = p_raw_record_id;
    RETURN true;
  END IF;

  v_next_digest := public.directory_card_detail_digest_v1(
    v_row.card_key,
    v_row.detail_url,
    v_row.address_json,
    p_contacts_ciphertext,
    p_contact_count,
    p_channel_count
  );

  PERFORM set_config('app.directory_card_detail_pii_scrub_raw_id', p_raw_record_id::text, true);
  BEGIN
    UPDATE public.directory_card_detail
    SET contacts_ciphertext = p_contacts_ciphertext,
        contact_count = p_contact_count::smallint,
        channel_count = p_channel_count::smallint,
        detail_digest = v_next_digest
    WHERE workspace_id = v_ws AND raw_record_id = p_raw_record_id;
    PERFORM set_config('app.directory_card_detail_pii_scrub_raw_id', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.directory_card_detail_pii_scrub_raw_id', '', true);
    RAISE;
  END;

  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.scrub_directory_card_detail_contacts_v1(uuid, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.scrub_directory_card_detail_contacts_v1(uuid, text, integer, integer) TO app_user;

-- Explicitly purge and count `discovery_v3_operation` and all child tables before
-- `discovery_run` would silently cascade them in `purge_workspace_tenant_data_v1`.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."discovery_run" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PURGE_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public.discovery_v3_operation_pii_ref WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_operation_pii_ref', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_raw_link WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_raw_link', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_manufacturer_evidence WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_manufacturer_evidence', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_artifact_promotion WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_artifact_promotion', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_gateway_probe WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_gateway_probe', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_cost_revision WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_cost_revision', v_rows);
  END IF;

  DELETE FROM public.discovery_v3_operation WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('discovery_v3_operation', v_rows);
  END IF;
$steps$ || anchor);
END
$migration$;

-- Self-check: tenant RLS, FORCE RLS, and exact app_user privileges.
DO $selfcheck$
DECLARE
  table_oid oid := 'public.discovery_v3_operation_pii_ref'::regclass;
  rls_enabled boolean;
  rls_forced boolean;
  policy_count integer;
BEGIN
  SELECT relrowsecurity, relforcerowsecurity
    INTO rls_enabled, rls_forced
    FROM pg_class WHERE oid = table_oid;
  SELECT count(*) INTO policy_count
    FROM pg_policy WHERE polrelid = table_oid;
  IF NOT rls_enabled OR NOT rls_forced OR policy_count < 1 THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_REF_RLS_INVALID';
  END IF;
  IF NOT has_table_privilege('app_user', table_oid, 'SELECT')
     OR NOT has_table_privilege('app_user', table_oid, 'INSERT')
     OR NOT has_table_privilege('app_user', table_oid, 'DELETE')
     OR has_table_privilege('app_user', table_oid, 'UPDATE')
     OR NOT has_function_privilege('app_user', 'public.redact_discovery_v3_operation_pii_v1(uuid, jsonb, text, jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('app_user', 'public.scrub_directory_card_detail_contacts_v1(uuid, text, integer, integer)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.guard_directory_card_detail_update_v1()', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_PII_REF_GRANTS_INVALID';
  END IF;
END
$selfcheck$;

COMMIT;
