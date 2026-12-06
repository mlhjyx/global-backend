-- S6 ⑧ PR-1: storage contract for directory member contacts and full addresses.
-- Nothing writes these rows yet. The application flag DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED
-- (PR-2/PR-3) decides when executeQuery starts staging card details.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Structured address shared by the staging table and the canonical directory_address namespace.
-- Optional parts are omitted, not null. Only raw keeps line breaks.
CREATE FUNCTION public.directory_address_shape_valid_v1(p_value jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'object' THEN
    octet_length(p_value::text) <= 4096
    AND (p_value - ARRAY['raw','street','streetNumber','postalCode','city','region','country']) = '{}'::jsonb
    AND jsonb_typeof(p_value->'raw') = 'string'
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_each(p_value) AS part
      WHERE jsonb_typeof(part.value) <> 'string'
        OR octet_length(part.value #>> '{}') NOT BETWEEN 1 AND CASE part.key WHEN 'raw' THEN 1000 ELSE 300 END
        OR (part.value #>> '{}') <> btrim(part.value #>> '{}', E' \t\n\r')
        OR normalize(part.value #>> '{}', NFKC) <> (part.value #>> '{}')
        OR (part.value #>> '{}') ~ CASE part.key
          WHEN 'raw' THEN E'[\\x01-\\x09\\x0b-\\x1f\\x7f-\\x9f]'
          ELSE E'[\\x01-\\x1f\\x7f-\\x9f]' END
    )
    AND (NOT p_value ? 'country' OR p_value->>'country' ~ '^[A-Z]{2}$')
    AND (NOT p_value ? 'postalCode' OR p_value->>'postalCode' ~ '^[A-Za-z0-9][A-Za-z0-9 -]{0,15}$')
  ELSE false END
$$;

-- Canonical cleanup keeps the address only when no value carries a secret or credential.
CREATE FUNCTION public.directory_address_sanitized_v1(p_value jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN public.directory_address_shape_valid_v1(p_value) AND NOT EXISTS (
      SELECT 1 FROM jsonb_each_text(p_value) AS part
      WHERE NOT public.raw_source_text_secret_safe_v2(translate(part.value, E'\n', ' '))
    ) THEN p_value ELSE NULL END
$$;
REVOKE ALL ON FUNCTION public.directory_address_sanitized_v1(jsonb) FROM PUBLIC, app_user;

-- detail_url must stay on the listing host or one of its subdomains: https, no userinfo, port or fragment.
-- Always returns true or false (never NULL), whatever the inputs.
CREATE FUNCTION public.directory_detail_url_same_site_v1(p_detail text, p_page text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(octet_length(p_detail) BETWEEN 9 AND 2048
    AND p_detail !~ '[[:space:][:cntrl:]#]'
    AND hosts.page_base LIKE '%.%'
    AND (
      regexp_replace(hosts.detail_host, '^www\.', '') = hosts.page_base
      OR right(hosts.detail_host, length(hosts.page_base) + 1) = '.' || hosts.page_base
    ), false)
  FROM (
    SELECT substring(p_detail FROM '^https://([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?:/|\?|$)') AS detail_host,
      regexp_replace(lower(substring(p_page FROM '^https://([A-Za-z0-9.-]+)(?::443)?(?:/|\?|$)')), '^www\.', '') AS page_base
  ) AS hosts
$$;

-- detailDigest = sha256(canonical JSON [cardKey, detailUrl, address, contactsCiphertext, contactCount, channelCount]).
-- The database can recompute it without the PII keyring: contacts are compared as ciphertext.
CREATE FUNCTION public.directory_card_detail_digest_v1(
  p_card_key text, p_detail_url text, p_address jsonb, p_contacts text, p_contact_count integer, p_channel_count integer
) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
    p_card_key, p_detail_url, p_address, p_contacts, p_contact_count, p_channel_count
  )), 'sha256'), 'hex')
$$;
REVOKE ALL ON FUNCTION public.directory_card_detail_digest_v1(text, text, jsonb, text, integer, integer) FROM PUBLIC, app_user;

-- Projection cards may carry an optional 64-hex detailDigest; nothing else changes in the card shape.
CREATE FUNCTION public.directory_projection_detail_digests_valid_v1(p_evidence jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p_evidence->'projection'->'cards') = 'array' THEN NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_evidence->'projection'->'cards') AS card
    WHERE card ? 'detailDigest'
      AND (jsonb_typeof(card->'detailDigest') <> 'string' OR card->>'detailDigest' !~ '^[0-9a-f]{64}$')
  ) ELSE true END
$$;

CREATE TABLE public.directory_card_detail (
  workspace_id uuid NOT NULL,
  raw_record_id uuid NOT NULL,
  run_id uuid NOT NULL,
  directory_query_operation_id uuid NOT NULL,
  card_key varchar(64) NOT NULL,
  detail_url varchar(2048),
  address_json jsonb,
  contacts_ciphertext text,
  contact_count smallint NOT NULL DEFAULT 0,
  channel_count smallint NOT NULL DEFAULT 0,
  detail_digest char(64) NOT NULL,
  materialized_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3) NOT NULL,
  CONSTRAINT directory_card_detail_pkey PRIMARY KEY (workspace_id, raw_record_id),
  CONSTRAINT directory_card_detail_raw_fkey FOREIGN KEY (workspace_id, raw_record_id)
    REFERENCES public.raw_source_record (workspace_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT directory_card_detail_card_key_check CHECK (card_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT directory_card_detail_digest_check CHECK (detail_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT directory_card_detail_address_check CHECK (
    address_json IS NULL OR public.directory_address_shape_valid_v1(address_json)
  ),
  CONSTRAINT directory_card_detail_contacts_check CHECK (
    contact_count BETWEEN 0 AND 50 AND channel_count BETWEEN 0 AND 50
    AND (contacts_ciphertext IS NULL) = (contact_count = 0 AND channel_count = 0)
    AND (contacts_ciphertext IS NULL OR (
      octet_length(contacts_ciphertext) <= 65536
      AND contacts_ciphertext ~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$'
    ))
  ),
  CONSTRAINT directory_card_detail_content_check CHECK (num_nonnulls(detail_url, address_json, contacts_ciphertext) > 0),
  CONSTRAINT directory_card_detail_window_check CHECK (
    created_at <= statement_timestamp() + interval '1 minute'
    AND expires_at > created_at AND expires_at <= created_at + interval '336 hours'
    AND (materialized_at IS NULL OR materialized_at >= created_at)
  )
);
CREATE INDEX directory_card_detail_operation_idx
  ON public.directory_card_detail (workspace_id, run_id, directory_query_operation_id);
CREATE INDEX directory_card_detail_expires_idx ON public.directory_card_detail (expires_at);

ALTER TABLE public.directory_card_detail ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_card_detail FORCE ROW LEVEL SECURITY;
CREATE POLICY directory_card_detail_read ON public.directory_card_detail FOR SELECT
  USING (workspace_id = public.current_workspace_id() AND expires_at > statement_timestamp());
CREATE POLICY directory_card_detail_insert ON public.directory_card_detail FOR INSERT
  WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY directory_card_detail_materialize ON public.directory_card_detail FOR UPDATE
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
-- app_user has no DELETE grant; this policy only scopes the suppression trigger and purges.
CREATE POLICY directory_card_detail_delete ON public.directory_card_detail FOR DELETE
  USING (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.directory_card_detail FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON TABLE public.directory_card_detail TO app_user;
GRANT UPDATE (materialized_at) ON TABLE public.directory_card_detail TO app_user;

-- Rows can only be written inside the executeQuery transaction that inserted the same card's Raw.
CREATE FUNCTION public.bind_directory_card_detail_query_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  claim text := current_setting('app.directory_query_operation_id', true);
  page_url text;
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR coalesce(claim, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR NEW.materialized_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  IF NEW.directory_query_operation_id IS NOT NULL AND NEW.directory_query_operation_id <> claim::uuid THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM public.execution_operation operation
  WHERE operation.workspace_id = NEW.workspace_id AND operation.id = claim::uuid
    AND operation.producer = 'discovery.execute_query' AND operation.state = 'IN_FLIGHT'
    AND operation.subject_id = NEW.run_id AND operation.attempt_id = NEW.run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  SELECT raw.source_url INTO page_url FROM public.raw_source_record raw
  WHERE (raw.workspace_id, raw.id, raw.run_id) = (NEW.workspace_id, NEW.raw_record_id, NEW.run_id)
    AND raw.provider_key = 'directory' AND raw.parser_version = 'directory-listing/v1'
    AND raw.ingest_status = 'ACCEPTED' AND raw.directory_query_operation_id = claim::uuid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_RAW_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  -- address_json and detail_url are plaintext: no secrets, tokens or plain e-mail addresses.
  IF NEW.address_json IS NOT NULL AND public.directory_address_sanitized_v1(NEW.address_json) IS NULL THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_ADDRESS_UNSAFE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_url IS NOT NULL AND (
      NOT coalesce(public.raw_source_text_secret_safe_v2(NEW.detail_url), false)
      OR strpos(NEW.detail_url, '@') > 0
      OR NEW.detail_url ~* '%(25|40)'
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_URL_UNSAFE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_url IS NOT NULL
    AND NOT public.directory_detail_url_same_site_v1(NEW.detail_url, page_url)
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_URL_NOT_SAME_SITE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_digest IS DISTINCT FROM public.directory_card_detail_digest_v1(
      NEW.card_key, NEW.detail_url, NEW.address_json, NEW.contacts_ciphertext, NEW.contact_count, NEW.channel_count)
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_DIGEST_MISMATCH' USING ERRCODE = '23514';
  END IF;
  -- A card whose subject was already redacted as suppressed keeps no staged contact copy.
  IF EXISTS (
    SELECT 1 FROM public.directory_suppressed_result_link link
    WHERE (link.workspace_id, link.raw_record_id) = (NEW.workspace_id, NEW.raw_record_id)
  ) THEN
    RETURN NULL;
  END IF;
  NEW.directory_query_operation_id := claim::uuid;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_directory_card_detail_query_v1() FROM PUBLIC, app_user;
CREATE TRIGGER bind_directory_card_detail_query
  BEFORE INSERT ON public.directory_card_detail FOR EACH ROW
  EXECUTE FUNCTION public.bind_directory_card_detail_query_v1();

-- The only permitted change is the one-time materialization watermark.
CREATE FUNCTION public.guard_directory_card_detail_update_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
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
CREATE TRIGGER guard_directory_card_detail_update
  BEFORE UPDATE ON public.directory_card_detail FOR EACH ROW
  EXECUTE FUNCTION public.guard_directory_card_detail_update_v1();

-- Optional detailDigest on diagnostics and page projections (format only; equality is proven at ACK).
ALTER TABLE public.discovery_provider_result_item
  ADD CONSTRAINT discovery_provider_result_item_detail_digest_check CHECK (
    directory_evidence IS NULL OR NOT (directory_evidence ? 'detailDigest') OR (
      jsonb_typeof(directory_evidence->'detailDigest') = 'string'
      AND directory_evidence->>'detailDigest' ~ '^[0-9a-f]{64}$'
    )
  ) NOT VALID;
ALTER TABLE public.directory_page_attempt
  ADD CONSTRAINT directory_page_attempt_detail_digest_check CHECK (
    evidence IS NULL OR public.directory_projection_detail_digests_valid_v1(evidence)
  ) NOT VALID;

ALTER TABLE public.directory_suppressed_result_link
  ADD COLUMN detail_digest varchar(64),
  ADD CONSTRAINT directory_suppressed_result_link_detail_digest_check
    CHECK (detail_digest IS NULL OR detail_digest ~ '^[0-9a-f]{64}$') NOT VALID;

-- Suppressed subjects: keep the private detailDigest for ACK and drop any staged contact copy.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.bind_discovery_diagnostic_company_v1()'::regprocedure);
  column_anchor text := 'raw_record_id, company_id, card_key, card_digest)';
  value_anchor text := $old$NEW.directory_evidence->>'cardKey', NEW.directory_evidence->>'cardDigest'
      );$old$;
BEGIN
  IF length(definition) - length(replace(definition, column_anchor, '')) <> length(column_anchor)
     OR length(definition) - length(replace(definition, value_anchor, '')) <> length(value_anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_SUPPRESSION_TARGET_MISMATCH';
  END IF;
  definition := replace(definition, column_anchor, 'raw_record_id, company_id, card_key, card_digest, detail_digest)');
  definition := replace(definition, value_anchor, $new$NEW.directory_evidence->>'cardKey', NEW.directory_evidence->>'cardDigest',
        NEW.directory_evidence->>'detailDigest'
      );
      DELETE FROM public.directory_card_detail detail
      WHERE (detail.workspace_id, detail.raw_record_id) = (NEW.workspace_id, NEW.raw_record_id);$new$);
  EXECUTE definition;
END
$migration$;

-- Forward extension of the #1304 ACK. The cardDigest six-tuple checks stay untouched; this only
-- adds the card-detail rules after them.
CREATE FUNCTION public.attest_directory_card_detail_v1(
  p_workspace_id uuid, p_run_id uuid, p_operation_id uuid, p_query_ordinal integer, p_evidence jsonb, p_attempt uuid
) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_details integer;
BEGIN
  SELECT count(*) INTO v_details FROM public.directory_card_detail detail
  WHERE (detail.workspace_id, detail.run_id, detail.directory_query_operation_id) =
    (p_workspace_id, p_run_id, p_operation_id);

  -- Undeclared: no staged rows and no detail digests anywhere in this query.
  IF NOT (p_evidence ? 'detailVersion') THEN
    IF v_details > 0 OR p_evidence ? 'detailCount' OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
        AND (item.directory_evidence ? 'detailDigest' OR suppressed.detail_digest IS NOT NULL)
    ) OR EXISTS (
      SELECT 1 FROM public.directory_page_attempt p
      CROSS JOIN LATERAL jsonb_array_elements(p.evidence->'projection'->'cards') AS card
      WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
        (p_workspace_id, p_run_id, p_query_ordinal, p_attempt)
        AND card ? 'detailDigest'
    ) THEN
      RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_UNDECLARED' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;

  IF p_evidence->>'detailVersion' IS DISTINCT FROM '1'
    OR coalesce(p_evidence->>'detailCount', '') !~ '^[0-9]{1,4}$'
    OR (p_evidence->>'detailCount')::int <> v_details
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_EVIDENCE_INVALID' USING ERRCODE = '23514';
  END IF;

  -- Every staged row of this operation is the stored form of one inserted, deterministic card.
  IF EXISTS (
    SELECT 1 FROM public.directory_card_detail detail
    WHERE (detail.workspace_id, detail.run_id, detail.directory_query_operation_id) =
      (p_workspace_id, p_run_id, p_operation_id)
      AND (detail.detail_digest IS DISTINCT FROM public.directory_card_detail_digest_v1(
          detail.card_key, detail.detail_url, detail.address_json, detail.contacts_ciphertext,
          detail.contact_count, detail.channel_count)
        OR NOT EXISTS (
          SELECT 1 FROM public.discovery_provider_result_item item
          WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
            (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
            AND item.raw_record_id = detail.raw_record_id AND item.raw_inserted
            AND NOT (item.directory_evidence ? 'redacted')
            AND item.directory_evidence->>'method' = 'deterministic'
            AND item.directory_evidence->>'attemptId' = p_attempt::text
            AND item.directory_evidence->>'cardKey' = detail.card_key
            AND item.directory_evidence->>'detailDigest' = detail.detail_digest
        ))
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;

  -- Every result item agrees with its page projection: the card's detailDigest equals the item's (or the
  -- private link's, for a suppressed subject), both absent included. A Raw first inserted by an earlier
  -- query of the same run (raw_inserted = false) carries this query's digest, whose fresh random IV differs
  -- from the staged row; only items that inserted their Raw here are compared with the staged row.
  IF EXISTS (
    SELECT 1 FROM public.discovery_provider_result_item item
    LEFT JOIN public.directory_suppressed_result_link suppressed
      ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
         (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
    LEFT JOIN public.raw_source_record raw
      ON raw.workspace_id = item.workspace_id AND raw.id = coalesce(item.raw_record_id, suppressed.raw_record_id)
    LEFT JOIN public.directory_page_attempt p
      ON (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id, p.page_ordinal) =
         (item.workspace_id, item.run_id, item.query_ordinal, p_attempt, item.request_ordinal)
    WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
      (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND CASE
        WHEN suppressed.raw_record_id IS NOT NULL THEN
          EXISTS (
            SELECT 1 FROM public.directory_card_detail detail
            WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, suppressed.raw_record_id)
          )
          OR CASE WHEN suppressed.card_key IS NULL THEN suppressed.detail_digest IS NOT NULL
            ELSE NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') AS card
              WHERE card->>'key' = suppressed.card_key
                AND card->>'detailDigest' IS NOT DISTINCT FROM suppressed.detail_digest
            ) END
        WHEN NOT coalesce(item.directory_evidence ? 'cardKey', false) THEN coalesce(item.directory_evidence ? 'detailDigest', false)
        ELSE
          NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') AS card
            WHERE card->>'key' = item.directory_evidence->>'cardKey'
              AND card->>'detailDigest' IS NOT DISTINCT FROM item.directory_evidence->>'detailDigest'
          )
          OR CASE WHEN item.directory_evidence ? 'detailDigest' THEN
            item.directory_evidence->>'method' IS DISTINCT FROM 'deterministic'
            OR raw.ingest_status IS DISTINCT FROM 'ACCEPTED'
            OR (item.raw_inserted AND NOT EXISTS (
              SELECT 1 FROM public.directory_card_detail detail
              WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, item.raw_record_id)
                AND detail.directory_query_operation_id = p_operation_id
                AND detail.card_key = item.directory_evidence->>'cardKey'
                AND detail.detail_digest = item.directory_evidence->>'detailDigest'
            ))
          ELSE item.raw_inserted AND EXISTS (
            SELECT 1 FROM public.directory_card_detail detail
            WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, item.raw_record_id)
          ) END
      END
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;

  -- A projection card may declare a detailDigest only when a result item of the same page carries that card.
  IF EXISTS (
    SELECT 1 FROM public.directory_page_attempt p
    CROSS JOIN LATERAL jsonb_array_elements(p.evidence->'projection'->'cards') AS card
    WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
      (p_workspace_id, p_run_id, p_query_ordinal, p_attempt)
      AND card ? 'detailDigest'
      AND NOT EXISTS (
        SELECT 1 FROM public.discovery_provider_result_item item
        LEFT JOIN public.directory_suppressed_result_link suppressed
          ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
             (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
        WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
          (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
          AND item.request_ordinal = p.page_ordinal
          AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) = card->>'key'
      )
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.attest_directory_card_detail_v1(uuid, uuid, uuid, integer, jsonb, uuid) FROM PUBLIC, app_user;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.attest_directory_query_evidence_v1(uuid, uuid, uuid, integer, jsonb)'::regprocedure);
  anchor text := $old$    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;$old$;
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_ATTEST_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, anchor || $new$
  PERFORM public.attest_directory_card_detail_v1(
    p_workspace_id, p_run_id, p_operation_id, p_query_ordinal, p_evidence, v_attempt);$new$);
END
$migration$;

-- Company erasure (deletion_request subject_type = 'company') already deletes the company's canonical
-- contacts and contact points; the staged card details of that company go with them, so a later PR-3
-- materialization cannot write the contacts back.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.erase_discovery_diagnostic_subject_v1(uuid)'::regprocedure);
  anchor text := $old$  DELETE FROM public.discovery_provider_result_item i
  USING public.canonical_company subject$old$;
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_ERASURE_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $erase$  DELETE FROM public.directory_card_detail detail
  USING public.canonical_company subject
  WHERE (subject.workspace_id, subject.id) = (request.workspace_id, request.subject_id)
    AND detail.workspace_id = subject.workspace_id
    AND (
      detail.raw_record_id IN (
        SELECT l.raw_record_id FROM public.identity_link l
        WHERE l.workspace_id = subject.workspace_id AND l.canonical_type = 'company' AND l.canonical_id = subject.id
      )
      OR subject.id = (
        SELECT resolved.company_id
        FROM public.raw_source_record raw
        CROSS JOIN LATERAL public.resolve_discovery_diagnostic_company_v1(
          raw.workspace_id, raw.id, 'directory', NULL, raw.payload->>'domain', raw.payload->>'name', raw.payload->>'country'
        ) resolved
        WHERE (raw.workspace_id, raw.id) = (detail.workspace_id, detail.raw_record_id)
      )
    );

$erase$ || anchor);
END
$migration$;

-- Workspace purge counts staged details before raw_source_record would cascade them.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."raw_source_record" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_PURGE_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public.directory_card_detail WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('directory_card_detail', v_rows);
  END IF;
$steps$ || anchor);
END
$migration$;

-- Expired staged details leave with the other short-lived directory diagnostics.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.purge_expired_discovery_provider_results_v1(integer)'::regprocedure);
  declare_anchor text := 'DECLARE directory_pages integer;';
  return_anchor text := '  RETURN greatest(deleted, early_items, directory_pages);';
BEGIN
  IF length(definition) - length(replace(definition, declare_anchor, '')) <> length(declare_anchor)
     OR length(definition) - length(replace(definition, return_anchor, '')) <> length(return_anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_EXPIRY_TARGET_MISMATCH';
  END IF;
  definition := replace(definition, declare_anchor, declare_anchor || E'\nDECLARE card_details integer;');
  definition := replace(definition, return_anchor, $steps$  WITH due AS (
    SELECT workspace_id, raw_record_id
    FROM public.directory_card_detail
    WHERE expires_at <= statement_timestamp()
    ORDER BY expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.directory_card_detail AS detail
  USING due
  WHERE (detail.workspace_id, detail.raw_record_id) = (due.workspace_id, due.raw_record_id);
  GET DIAGNOSTICS card_details = ROW_COUNT;
  RETURN greatest(deleted, early_items, directory_pages, card_details);$steps$);
  EXECUTE definition;
END
$migration$;

-- Directory company channels (info@, sales@, switchboard) may now cite the member card as source.
ALTER TABLE public.company_contact_channel
  ADD CONSTRAINT company_contact_channel_source_check_v2
  CHECK ("source_type" IN ('impressum', 'contact_page', 'homepage', 'directory', 'operator')) NOT VALID;

-- Canonical cleanup (SQL side): directory_address is a governed namespace and
-- directory.address a closed field_evidence field. Both use the same address contract.
CREATE OR REPLACE FUNCTION public.sanitize_canonical_company_attributes_v3(p_attributes jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
 SELECT coalesce(public.raw_source_prune_empty_json_v4(public.sanitize_canonical_company_attributes_v2(p_attributes - 'manufacturer_network' - 'directory_address')),'{}'::jsonb)
 || CASE WHEN public.manufacturer_network_evidence_valid_v1(p_attributes#>'{manufacturer_network,evidence}')
 THEN jsonb_build_object('manufacturer_network',jsonb_build_object('evidence',p_attributes#>'{manufacturer_network,evidence}')) ELSE '{}'::jsonb END
 || CASE WHEN public.directory_address_sanitized_v1(p_attributes->'directory_address') IS NOT NULL
 THEN jsonb_build_object('directory_address',public.directory_address_sanitized_v1(p_attributes->'directory_address')) ELSE '{}'::jsonb END
$$;
REVOKE ALL ON FUNCTION public.sanitize_canonical_company_attributes_v3(jsonb) FROM PUBLIC, app_user;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.raw_source_sanitize_stored_company_field_evidence_v1(text, jsonb)'::regprocedure);
  anchor text := $old$  IF p_field='manufacturer_network.evidence' THEN$old$;
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_ADDRESS_FIELD_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $new$  IF p_field='directory.address' THEN
    RETURN public.directory_address_sanitized_v1(p_value);
  END IF;
$new$ || anchor);
END
$migration$;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.discovery_provider_result_item VALIDATE CONSTRAINT discovery_provider_result_item_detail_digest_check;
ALTER TABLE public.directory_page_attempt VALIDATE CONSTRAINT directory_page_attempt_detail_digest_check;
ALTER TABLE public.directory_suppressed_result_link VALIDATE CONSTRAINT directory_suppressed_result_link_detail_digest_check;
ALTER TABLE public.company_contact_channel VALIDATE CONSTRAINT company_contact_channel_source_check_v2;
ALTER TABLE public.company_contact_channel DROP CONSTRAINT company_contact_channel_source_check;
ALTER TABLE public.company_contact_channel
  RENAME CONSTRAINT company_contact_channel_source_check_v2 TO company_contact_channel_source_check;

-- Self-check: tenant isolation and the exact app_user surface of the new objects.
DO $selfcheck$
DECLARE
  table_oid oid := 'public.directory_card_detail'::regclass;
  privilege text;
  column_name text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c WHERE c.oid = table_oid AND c.relrowsecurity AND c.relforcerowsecurity
  ) OR (SELECT count(*) FROM pg_policy p WHERE p.polrelid = table_oid) <> 4 THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_RLS_SELF_CHECK_FAILED';
  END IF;
  IF NOT has_table_privilege('app_user', table_oid, 'SELECT')
     OR NOT has_table_privilege('app_user', table_oid, 'INSERT')
     OR NOT has_column_privilege('app_user', table_oid, 'materialized_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_GRANT_SELF_CHECK_FAILED';
  END IF;
  FOREACH privilege IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('app_user', table_oid, privilege) THEN
      RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_GRANT_SELF_CHECK_FAILED: %', privilege;
    END IF;
  END LOOP;
  FOR column_name IN
    SELECT a.attname FROM pg_attribute a
    WHERE a.attrelid = table_oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'materialized_at'
  LOOP
    IF has_column_privilege('app_user', table_oid, column_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_GRANT_SELF_CHECK_FAILED: UPDATE %', column_name;
    END IF;
  END LOOP;
  IF has_any_column_privilege('app_user', table_oid, 'REFERENCES')
     OR has_table_privilege('app_user', 'public.directory_suppressed_result_link'::regclass,
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege('app_user', 'public.directory_suppressed_result_link'::regclass,
       'SELECT, INSERT, UPDATE, REFERENCES')
     OR has_function_privilege('app_user', 'public.sanitize_canonical_company_attributes_v3(jsonb)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.raw_source_sanitize_stored_company_field_evidence_v1(text, jsonb)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.bind_directory_card_detail_query_v1()', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.guard_directory_card_detail_update_v1()', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.attest_directory_card_detail_v1(uuid, uuid, uuid, integer, jsonb, uuid)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.directory_card_detail_digest_v1(text, text, jsonb, text, integer, integer)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.directory_address_sanitized_v1(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_PRIVILEGE_SELF_CHECK_FAILED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass AND conname = 'company_contact_channel_source_check'
      AND convalidated AND pg_get_constraintdef(oid) LIKE '%directory%'
  ) THEN
    RAISE EXCEPTION 'COMPANY_CONTACT_CHANNEL_SOURCE_SELF_CHECK_FAILED';
  END IF;
END
$selfcheck$;
COMMIT;
