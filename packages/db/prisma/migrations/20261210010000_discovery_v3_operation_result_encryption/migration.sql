-- Permit bounded encrypted operation results and reversible owner-only format conversion.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Preserve the original plain JSON limit while allowing base64 ciphertext expansion.
ALTER TABLE public.discovery_v3_operation
  DROP CONSTRAINT discovery_v3_operation_result_check,
  ADD CONSTRAINT discovery_v3_operation_result_check CHECK (
    result IS NULL
    OR octet_length(result::text) <= 131072
    OR (
      result #>> '{data,piiEncoding}' = 'enc:v2'
      AND result #>> '{data,purpose}' = 'DiscoveryV3Operation.result'
      AND octet_length(result::text) <= 176128
    ) IS TRUE
  ) NOT VALID;

CREATE OR REPLACE FUNCTION public.freeze_discovery_v3_operation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_rewrite_id text := current_setting('app.discovery_v3_operation_pii_rewrite_id', true);
  v_old_sealed boolean := (OLD.result #>> '{data,piiEncoding}' = 'enc:v2'
    AND OLD.result #>> '{data,purpose}' = 'DiscoveryV3Operation.result') IS TRUE;
  v_new_sealed boolean := (NEW.result #>> '{data,piiEncoding}' = 'enc:v2'
    AND NEW.result #>> '{data,purpose}' = 'DiscoveryV3Operation.result') IS TRUE;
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
         v_rewrite_id IS NOT DISTINCT FROM OLD.id::text
         AND current_user = session_user
         AND current_user <> 'app_user'
         AND current_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID)
         AND public.current_workspace_id() IS NOT DISTINCT FROM OLD.workspace_id
         AND OLD.status = 'SUCCEEDED'
         AND v_old_sealed <> v_new_sealed
         AND NEW.result->>'schemaVersion' IS NOT DISTINCT FROM OLD.result->>'schemaVersion'
         AND NEW.result->>'schema' IS NOT DISTINCT FROM OLD.result->>'schema'
         AND NEW.result->>'kind' IS NOT DISTINCT FROM OLD.result->>'kind'
         AND COALESCE(OLD.result #>> '{data,resultSha256}', OLD.result->>'digest')
             IS NOT DISTINCT FROM OLD.result_sha256
         AND COALESCE(NEW.result #>> '{data,resultSha256}', NEW.result->>'digest')
             IS NOT DISTINCT FROM OLD.result_sha256
         AND (to_jsonb(NEW) - 'result') = (to_jsonb(OLD) - 'result')
       )
     )
     OR (OLD.ack IS NOT NULL AND OLD.ack IS DISTINCT FROM NEW.ack)
  THEN
    RAISE EXCEPTION 'DISCOVERY_V3_OPERATION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

COMMIT;
