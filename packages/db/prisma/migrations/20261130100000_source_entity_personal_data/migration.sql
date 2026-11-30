BEGIN;
SET LOCAL lock_timeout = '5s';

-- Freeze legacy writers through the zero-row check and constraint installation.
-- There is no backfill path for legacy plaintext, free text or derived Raw receipts.
LOCK TABLE public.source_entity, public.source_entity_change, public.raw_source_record
  IN SHARE ROW EXCLUSIVE MODE;
DO $gate$
DECLARE
  entities bigint;
  events bigint;
  raw_rows bigint;
BEGIN
  SELECT count(*) INTO entities FROM public.source_entity;
  SELECT count(*) INTO events FROM public.source_entity_change;
  SELECT count(*) INTO raw_rows FROM public.raw_source_record
    WHERE source_entity_id IS NOT NULL OR external_id LIKE 'monitored:%';
  IF entities + events + raw_rows <> 0 THEN
    RAISE EXCEPTION 'SOURCE_ENTITY_LEGACY_ROWS entities=% events=% raw=%', entities, events, raw_rows;
  END IF;
END;
$gate$;

CREATE FUNCTION public.source_entity_company_text_v1(value text, max_length integer)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT length(value) BETWEEN 1 AND max_length
    AND value !~ '[@[:cntrl:]]|[+][0-9][0-9 ()-]{5,}'
$$;

CREATE FUNCTION public.source_entity_cleaned_valid_v1(kind text, data jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  key text;
  value jsonb;
  item jsonb;
  blind_pattern constant text := '^bi:v2:platform-contact:[0-9a-f]{64}$';
BEGIN
  IF jsonb_typeof(data) <> 'object' THEN RETURN false; END IF;
  FOR key, value IN SELECT * FROM jsonb_each(data) LOOP
    IF kind = 'company' THEN
      CASE key
        WHEN 'products' THEN
          IF jsonb_typeof(value) <> 'array' OR jsonb_array_length(value) > 20 THEN RETURN false; END IF;
          FOR item IN SELECT * FROM jsonb_array_elements(value) LOOP
            IF jsonb_typeof(item) <> 'string' OR NOT public.source_entity_company_text_v1(item #>> '{}', 256)
            THEN RETURN false; END IF;
          END LOOP;
        WHEN 'stand', 'hall', 'source_fair', 'source_kind' THEN
          IF jsonb_typeof(value) <> 'string' OR NOT public.source_entity_company_text_v1(value #>> '{}', 128)
          THEN RETURN false; END IF;
        WHEN 'hiring' THEN
          IF jsonb_typeof(value) <> 'boolean' THEN RETURN false; END IF;
        ELSE RETURN false;
      END CASE;
    ELSIF kind = 'web_page' THEN
      CASE key
        WHEN 'kind' THEN
          IF jsonb_typeof(value) <> 'string' OR (value #>> '{}') NOT IN ('careers','products','sourcing','news','generic') THEN RETURN false; END IF;
        WHEN 'hiring' THEN
          IF jsonb_typeof(value) <> 'object' OR value - ARRAY['open_roles','has_buying_role'] <> '{}'::jsonb
            OR jsonb_typeof(value->'open_roles') IS DISTINCT FROM 'number'
            OR jsonb_typeof(value->'has_buying_role') IS DISTINCT FROM 'boolean' THEN RETURN false; END IF;
        WHEN 'products', 'product_links', 'news_items' THEN
          IF jsonb_typeof(value) <> 'array' OR jsonb_array_length(value) > 60 THEN RETURN false; END IF;
          FOR item IN SELECT * FROM jsonb_array_elements(value) LOOP
            IF jsonb_typeof(item) <> 'string' OR (item #>> '{}') !~ blind_pattern THEN RETURN false; END IF;
          END LOOP;
        WHEN 'textDigest' THEN
          IF jsonb_typeof(value) <> 'string' OR (value #>> '{}') !~ blind_pattern THEN RETURN false; END IF;
        WHEN 'sourcing' THEN
          IF jsonb_typeof(value) <> 'array' OR jsonb_array_length(value) > 20 THEN RETURN false; END IF;
          FOR item IN SELECT * FROM jsonb_array_elements(value) LOOP
            IF jsonb_typeof(item) <> 'string' OR (item #>> '{}') NOT IN ('become_a_supplier','supplier_program','rfq','rfp_tender','seeking_suppliers') THEN RETURN false; END IF;
          END LOOP;
        ELSE RETURN false;
      END CASE;
    ELSE RETURN false;
    END IF;
  END LOOP;
  RETURN kind = 'company' OR (kind = 'web_page' AND data ? 'kind');
END;
$$;

ALTER TABLE public.source_entity ADD CONSTRAINT source_entity_company_snapshot_v1 CHECK (
  public.source_entity_cleaned_valid_v1(entity_kind, cleaned)
  AND public.source_entity_company_text_v1(name, 256)
  AND (country IS NULL OR public.source_entity_company_text_v1(country, 128))
  AND (domain IS NULL OR domain ~ '^[a-zA-Z0-9.-]+$')
  AND ((entity_kind = 'company' AND external_id ~ '^[A-Za-z0-9_-]{1,128}$')
    OR (entity_kind = 'web_page' AND external_id ~ '^bi:v2:platform-contact:[0-9a-f]{64}$'))
  AND content_hash ~ '^[0-9a-f]{64}$'
) NOT VALID;
ALTER TABLE public.source_entity VALIDATE CONSTRAINT source_entity_company_snapshot_v1;

ALTER TABLE public.source_entity_change ADD COLUMN expires_at timestamptz(3);
CREATE FUNCTION public.source_entity_change_detail_valid_v1(data jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  part jsonb;
  key text;
  value jsonb;
  item jsonb;
BEGIN
  IF data IS NULL OR data = 'null'::jsonb THEN RETURN true; END IF;
  IF jsonb_typeof(data) <> 'object'
    OR data - ARRAY['page_kind','revived','strength','baseline','evidence'] <> '{}'::jsonb
    OR jsonb_typeof(data->'page_kind') IS DISTINCT FROM 'string'
    OR data->>'page_kind' NOT IN ('careers','products','sourcing','news','generic')
    OR (data ? 'revived' AND jsonb_typeof(data->'revived') <> 'boolean')
    OR (data ? 'strength' AND jsonb_typeof(data->'strength') <> 'number')
  THEN RETURN false; END IF;
  FOREACH part IN ARRAY ARRAY[data->'baseline', data->'evidence'] LOOP
    IF part IS NULL THEN CONTINUE; END IF;
    IF jsonb_typeof(part) <> 'object' THEN RETURN false; END IF;
    FOR key, value IN SELECT * FROM jsonb_each(part) LOOP
      IF key IN ('hiring','products','news','from','to','added','new_count') AND jsonb_typeof(value) = 'number' THEN
        CONTINUE;
      ELSIF key = 'has_buying_role' AND jsonb_typeof(value) = 'boolean' THEN
        CONTINUE;
      ELSIF key IN ('opened_terms','all_terms','sourcing') AND jsonb_typeof(value) = 'array' THEN
        FOR item IN SELECT * FROM jsonb_array_elements(value) LOOP
          IF jsonb_typeof(item) <> 'string' OR (item #>> '{}') NOT IN
            ('become_a_supplier','supplier_program','rfq','rfp_tender','seeking_suppliers')
          THEN RETURN false; END IF;
        END LOOP;
      ELSE RETURN false;
      END IF;
    END LOOP;
  END LOOP;
  RETURN true;
END;
$$;
ALTER TABLE public.source_entity_change ADD CONSTRAINT source_entity_change_minimization_v1 CHECK (
  expires_at IS NOT NULL AND expires_at > created_at
  AND change_type IN ('ADDED','REMOVED','UPDATED','PRODUCTS_CHANGED','CONTACT_CHANGED',
    'SOURCING_OPENED','HIRING_UP','HIRING_DOWN','NEW_PRODUCTS','NEWS_POSTED','PAGE_CHANGED')
  AND external_id ~ '^([A-Za-z0-9_-]{1,128}|bi:v2:platform-contact:[0-9a-f]{64})$'
  AND public.source_entity_change_detail_valid_v1(detail)
) NOT VALID;
ALTER TABLE public.source_entity_change VALIDATE CONSTRAINT source_entity_change_minimization_v1;
ALTER TABLE public.source_entity_change ALTER COLUMN expires_at SET NOT NULL;
CREATE INDEX source_entity_change_expires_at_idx ON public.source_entity_change (expires_at);

-- The public snapshot can be read by app_user. Contact data lives in a separate,
-- private table so generic Prisma selects cannot bring it to a tenant projection.
CREATE TABLE public.source_entity_contact (
  source_entity_id uuid PRIMARY KEY REFERENCES public.source_entity(id) ON DELETE CASCADE,
  ciphertext text NOT NULL,
  fingerprint text NOT NULL,
  erasure_keys text[] NOT NULL,
  observed_at timestamptz(3) NOT NULL,
  expires_at timestamptz(3) NOT NULL
);
ALTER TABLE public.source_entity_contact ADD CONSTRAINT source_entity_contact_format_v1 CHECK (
  ciphertext ~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$'
  AND fingerprint ~ '^bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64}$'
  AND cardinality(erasure_keys) BETWEEN 1 AND 3
  AND expires_at > observed_at
) NOT VALID;
ALTER TABLE public.source_entity_contact VALIDATE CONSTRAINT source_entity_contact_format_v1;
CREATE INDEX source_entity_contact_erasure_keys_idx ON public.source_entity_contact USING gin (erasure_keys);
CREATE INDEX source_entity_contact_expires_at_idx ON public.source_entity_contact (expires_at);

CREATE TABLE public.platform_contact_tombstone (
  blind_key text PRIMARY KEY CHECK (blind_key ~ '^bi:v2:platform-contact:[0-9a-f]{64}$')
);
CREATE TABLE public.platform_contact_erasure_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  commitment text NOT NULL CHECK (commitment ~ '^bi:v2:platform-contact:[0-9a-f]{64}$')
);
REVOKE ALL ON public.source_entity_contact, public.platform_contact_tombstone,
  public.platform_contact_erasure_key FROM PUBLIC, app_user, execution_budget_platform_writer;
GRANT SELECT ON TABLE "source_entity_contact" TO execution_budget_platform_writer;
ALTER TABLE public.platform_contact_tombstone ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_contact_erasure_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_entity_contact ENABLE ROW LEVEL SECURITY;
CREATE POLICY source_entity_contact_unexpired ON public.source_entity_contact
  FOR SELECT TO execution_budget_platform_writer USING (expires_at > statement_timestamp());

-- All pools must take this transaction lock before taking any private contact
-- row lock. A fresh snapshot after the lock is required to observe a concurrent DSR.
CREATE FUNCTION public.lock_platform_contact_erasure_v1()
RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'PLATFORM_CONTACT_READ_COMMITTED_REQUIRED';
  END IF;
  PERFORM pg_advisory_xact_lock(1574115493, 1);
END;
$$;
REVOKE ALL ON FUNCTION public.lock_platform_contact_erasure_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_platform_contact_erasure_v1() TO execution_budget_platform_writer;

CREATE FUNCTION public.assert_platform_contact_keys_v1(keys text[], proof text)
RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE pattern constant text := '^bi:v2:platform-contact:[0-9a-f]{64}$';
BEGIN
  IF cardinality(keys) IS NULL OR cardinality(keys) NOT BETWEEN 1 AND 256
    OR proof IS NULL OR proof !~ pattern
    OR EXISTS (SELECT FROM unnest(keys) k WHERE k IS NULL OR k !~ pattern)
  THEN RAISE EXCEPTION 'PLATFORM_CONTACT_BLIND_KEYS_INVALID' USING ERRCODE = '23514';
  END IF;
  PERFORM public.lock_platform_contact_erasure_v1();
  INSERT INTO public.platform_contact_erasure_key(commitment) VALUES (proof)
    ON CONFLICT (singleton) DO NOTHING;
  IF NOT EXISTS (SELECT FROM public.platform_contact_erasure_key WHERE commitment = proof) THEN
    RAISE EXCEPTION 'PLATFORM_CONTACT_ERASURE_KEY_MISMATCH' USING ERRCODE = '23514';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_platform_contact_keys_v1(text[],text) FROM PUBLIC;

CREATE FUNCTION public.platform_contact_write_allowed_v1(keys text[], proof text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  PERFORM public.assert_platform_contact_keys_v1(keys, proof);
  RETURN NOT EXISTS (SELECT FROM public.platform_contact_tombstone WHERE blind_key = ANY(keys));
END;
$$;
REVOKE ALL ON FUNCTION public.platform_contact_write_allowed_v1(text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_contact_write_allowed_v1(text[],text) TO execution_budget_platform_writer;

CREATE FUNCTION public.put_source_entity_contact_v1(
  entity_id uuid, payload text, digest text, keys text[],
  seen_at timestamptz, deadline timestamptz, proof text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT public.platform_contact_write_allowed_v1(keys, proof) THEN RETURN false; END IF;
  IF NOT EXISTS (
    SELECT FROM public.source_entity e
    JOIN public.monitored_source s ON s.id = e.source_id
    WHERE e.id = entity_id AND e.entity_kind = 'company' AND s.provider_key = 'trade_fair'
  ) THEN RAISE EXCEPTION 'SOURCE_ENTITY_CONTACT_ORIGIN_INVALID' USING ERRCODE = '23514';
  END IF;
  IF deadline <= statement_timestamp() THEN RETURN false; END IF;
  INSERT INTO public.source_entity_contact
    (source_entity_id, ciphertext, fingerprint, erasure_keys, observed_at, expires_at)
    VALUES (entity_id, payload, digest, keys, seen_at, deadline)
  ON CONFLICT (source_entity_id) DO UPDATE SET
    ciphertext = EXCLUDED.ciphertext, fingerprint = EXCLUDED.fingerprint,
    erasure_keys = EXCLUDED.erasure_keys, observed_at = EXCLUDED.observed_at,
    expires_at = EXCLUDED.expires_at
  WHERE source_entity_contact.observed_at <= EXCLUDED.observed_at;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.put_source_entity_contact_v1(uuid,text,text,text[],timestamptz,timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.put_source_entity_contact_v1(uuid,text,text,text[],timestamptz,timestamptz,text)
  TO execution_budget_platform_writer;

-- No count, match or row identity crosses this boundary. Pool-specific scrub
-- operations are installed here by later migrations, under the same lock.
CREATE FUNCTION public.erase_platform_contacts_v1(keys text[], proof text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user <> 'app_user' OR coalesce(current_setting('app.current_workspace_id', true), '')
    !~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
  THEN RAISE EXCEPTION 'PLATFORM_CONTACT_DSR_SCOPE_INVALID' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_platform_contact_keys_v1(keys, proof);
  INSERT INTO public.platform_contact_tombstone(blind_key)
    SELECT DISTINCT k FROM unnest(keys) k ON CONFLICT DO NOTHING;
  DELETE FROM public.source_entity_contact WHERE erasure_keys && keys;
END;
$$;
REVOKE ALL ON FUNCTION public.erase_platform_contacts_v1(text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.erase_platform_contacts_v1(text[],text) TO app_user;

CREATE FUNCTION public.sweep_source_entity_retention_v1(batch_size integer)
RETURNS TABLE(contacts integer, events integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 1000
  THEN RAISE EXCEPTION 'SOURCE_ENTITY_RETENTION_BATCH_INVALID' USING ERRCODE = '22023'; END IF;
  PERFORM public.lock_platform_contact_erasure_v1();
  DELETE FROM public.source_entity_contact WHERE source_entity_id IN (
    SELECT c.source_entity_id FROM public.source_entity_contact c
    WHERE c.expires_at <= statement_timestamp()
    ORDER BY c.expires_at, c.source_entity_id LIMIT batch_size
  );
  GET DIAGNOSTICS contacts = ROW_COUNT;
  DELETE FROM public.source_entity_change WHERE id IN (
    SELECT c.id FROM public.source_entity_change c
    WHERE c.expires_at <= statement_timestamp()
    ORDER BY c.expires_at, c.id LIMIT batch_size
  );
  GET DIAGNOSTICS events = ROW_COUNT;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.sweep_source_entity_retention_v1(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sweep_source_entity_retention_v1(integer) TO execution_budget_platform_writer;

-- Run as the database owner after importing the latest tombstones into a
-- restored database, with all application writers fenced.
CREATE FUNCTION public.reapply_platform_contact_tombstones_v1(batch_size integer)
RETURNS integer LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE removed integer;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 1000
  THEN RAISE EXCEPTION 'PLATFORM_CONTACT_RESTORE_BATCH_INVALID' USING ERRCODE = '22023'; END IF;
  PERFORM public.lock_platform_contact_erasure_v1();
  DELETE FROM public.source_entity_contact WHERE source_entity_id IN (
    SELECT c.source_entity_id FROM public.source_entity_contact c
    WHERE EXISTS (SELECT FROM unnest(c.erasure_keys) k
      JOIN public.platform_contact_tombstone t ON t.blind_key = k)
    ORDER BY c.source_entity_id LIMIT batch_size
  );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION public.reapply_platform_contact_tombstones_v1(integer) FROM PUBLIC;

-- The opaque, fixed-shape digest is allowed to contain runs of digits. The
-- writer below recomputes it from the bound company observation.
DO $raw_schema$
DECLARE
  definition text := pg_get_functiondef('public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)'::regprocedure);
  prior text := $old$AND NOT public.raw_source_text_contact_safe_v2(external_id))$old$;
  replacement text := $new$AND NOT (p_provider_key = 'trade_fair' AND p_payload ? 'monitoredSource'
          AND external_id ~ '^monitored:[0-9a-f]{64}$')
        AND NOT public.raw_source_text_contact_safe_v2(external_id))$new$;
BEGIN
  IF length(definition) - length(replace(definition, prior, '')) <> length(prior) THEN
    RAISE EXCEPTION 'RAW_SOURCE_MONITORED_SCHEMA_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, prior, replacement);
END;
$raw_schema$;

-- Retain the Raw v2 SHA-256 wire shape and existing immutable replay checks.
-- Only a company observation made by the new parser may cross that boundary.
DO $raw_writer$
DECLARE
  definition text := pg_get_functiondef('public.write_raw_source_record_v2_legacy(jsonb)'::regprocedure);
  prior text := $old$WHERE entity."id"=command_source_entity_id$old$;
  replacement text := $new$WHERE entity."id"=command_source_entity_id
      AND entity."entity_kind"='company'
      AND observed_fetch."parser_version"='acquisition/company-v2'$new$;
  identity_prior text := $old$OR command_content_hash IS DISTINCT FROM monitored_row.entity_content_hash$old$;
  identity_replacement text := $new$OR command_content_hash IS DISTINCT FROM monitored_row.entity_content_hash
      OR command_payload->>'license' IS DISTINCT FROM 'SOURCE_SPECIFIC_RESTRICTED'
      OR command_external_id IS DISTINCT FROM 'monitored:' || (
        SELECT encode(sha256(string_agg(convert_to(part, 'UTF8'), decode('00','hex') ORDER BY pos)), 'hex')
        FROM unnest(ARRAY[
          'monitored-observation/v2', monitored_row.source_id::text, monitored_row.entity_id::text,
          monitored_row.fetch_id::text, monitored_row.entity_content_hash, monitored_row.parser_version,
          command_source_url, 'SOURCE_SPECIFIC_RESTRICTED'
        ]) WITH ORDINALITY AS identity_parts(part, pos)
      )$new$;
  run_prior text := $old$IF command_run_id IS NOT NULL THEN
    PERFORM 1 FROM public.discovery_run run$old$;
  run_replacement text := $new$IF command_run_id IS NOT NULL THEN
    IF command_payload ? 'monitoredSource' THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_SOURCE_BINDING_INVALID' USING ERRCODE='23503';
    END IF;
    PERFORM 1 FROM public.discovery_run run$new$;
BEGIN
  IF length(definition) - length(replace(definition, prior, '')) <> length(prior)
    OR length(definition) - length(replace(definition, identity_prior, '')) <> length(identity_prior)
    OR length(definition) - length(replace(definition, run_prior, '')) <> length(run_prior)
  THEN RAISE EXCEPTION 'RAW_SOURCE_MONITORED_COMPANY_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(replace(replace(definition, prior, replacement),
    identity_prior, identity_replacement), run_prior, run_replacement);
END;
$raw_writer$;

COMMIT;
