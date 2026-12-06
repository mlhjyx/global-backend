BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION public.directory_failed_clauses_valid_v1(value jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'array' THEN
    jsonb_array_length(value) <= 32 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(value) AS entries(entry)
      WHERE jsonb_typeof(entry) <> 'string' OR (entry #>> '{}') !~ '^[a-z][A-Za-z0-9_.]{1,63}$'
    )
  ELSE false END;
$$;

ALTER TABLE public.directory_page_attempt
  ADD COLUMN evidence jsonb,
  ADD CONSTRAINT directory_page_attempt_evidence_check CHECK (
    evidence IS NULL OR (
      jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 262144
      AND (NOT (evidence ? 'projection') OR (
        evidence->'projection'->>'schema' IS NOT DISTINCT FROM 'directory-listing/v1'
        AND evidence->'projection'->>'producer' IS NOT DISTINCT FROM 'directory.parse_cards'
        AND coalesce(evidence->'projection'->>'method', '') IN ('model', 'deterministic')
        AND CASE WHEN jsonb_typeof(evidence->'projection'->'cards') = 'array'
            THEN jsonb_array_length(evidence->'projection'->'cards') <= 100 ELSE false END
        AND coalesce(evidence->'projection'->>'pageDigest', '') ~ '^[0-9a-f]{64}$'
      ))
    )
  ) NOT VALID;

ALTER TABLE public.discovery_provider_result_item
  ADD COLUMN directory_evidence jsonb,
  ADD CONSTRAINT discovery_provider_result_item_directory_evidence_check CHECK (
    directory_evidence IS NULL OR (
      provider_key = 'directory' AND jsonb_typeof(directory_evidence) = 'object'
      AND octet_length(directory_evidence::text) <= 4096
      AND directory_evidence->>'version' IS NOT DISTINCT FROM '1'
      AND coalesce(directory_evidence->>'method', '') IN ('model', 'deterministic')
      AND public.directory_failed_clauses_valid_v1(directory_evidence->'failedClauses')
      AND CASE WHEN directory_evidence ? 'redacted' THEN
        directory_evidence->>'redacted' IS NOT DISTINCT FROM 'subject.suppressed'
        AND (directory_evidence - ARRAY['version','method','pageOrdinal','attemptId','redacted','failedClauses']) = '{}'::jsonb
        AND raw_record_id IS NULL AND NOT raw_inserted
        AND num_nonnulls(company_name, domain, source_origin, country, canonical_company_id, rule_code) = 0
      ELSE raw_record_id IS NOT NULL END
    )
  ) NOT VALID;

-- Only the suppression trigger can write this association. Its public row has no company identifiers.
CREATE TABLE public.directory_suppressed_result_link (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  query_ordinal integer NOT NULL,
  provider_key varchar(128) NOT NULL,
  item_rank integer NOT NULL,
  raw_record_id uuid NOT NULL,
  company_id uuid,
  card_key varchar(64),
  card_digest varchar(64),
  CONSTRAINT directory_suppressed_result_link_pkey PRIMARY KEY (workspace_id, run_id, query_ordinal, provider_key, item_rank),
  CONSTRAINT directory_suppressed_result_item_fkey FOREIGN KEY (workspace_id, run_id, query_ordinal, provider_key, item_rank)
    REFERENCES public.discovery_provider_result_item (workspace_id, run_id, query_ordinal, provider_key, item_rank)
    ON DELETE CASCADE ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX directory_suppressed_result_raw_idx ON public.directory_suppressed_result_link (workspace_id, raw_record_id);
ALTER TABLE public.directory_suppressed_result_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_suppressed_result_link FORCE ROW LEVEL SECURITY;
CREATE POLICY directory_suppressed_result_tenant ON public.directory_suppressed_result_link
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.directory_suppressed_result_link FROM PUBLIC, app_user;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.bind_discovery_diagnostic_company_v1()'::regprocedure);
  variable_anchor text := '  name_key text;';
  input_anchor text := '  SELECT resolved.company_id, resolved.exact_identity, c.status = ''SUPPRESSED''';
  erase_anchor text := '    NEW.company_name := NULL;';
  start_at integer;
  end_at integer;
  matching_sql text;
BEGIN
  IF length(definition) - length(replace(definition, variable_anchor, '')) <> length(variable_anchor)
     OR length(definition) - length(replace(definition, input_anchor, '')) <> length(input_anchor)
     OR length(definition) - length(replace(definition, erase_anchor, '')) <> length(erase_anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_SUPPRESSION_TARGET_MISMATCH';
  END IF;
  start_at := position(input_anchor IN definition);
  end_at := position(erase_anchor IN definition);
  matching_sql := substr(definition, start_at, end_at - start_at);
  matching_sql := replace(replace(replace(matching_sql,
    'NEW.domain', 'observed_domain'), 'NEW.company_name', 'observed_name'), 'NEW.country', 'observed_country');
  definition := substr(definition, 1, start_at - 1) || $input$
  observed_domain := NEW.domain;
  observed_name := NEW.company_name;
  observed_country := NEW.country;
  IF NEW.directory_evidence IS NOT NULL THEN
    IF NEW.directory_evidence ? 'redacted' OR NEW.raw_record_id IS NULL THEN
      RAISE EXCEPTION 'DIRECTORY_RESULT_REDACTION_MARKER_RESERVED' USING ERRCODE = '23514';
    END IF;
    SELECT raw.payload->>'domain', raw.payload->>'name', raw.payload->>'country'
    INTO observed_domain, observed_name, observed_country
    FROM public.raw_source_record raw
    WHERE (raw.workspace_id, raw.run_id, raw.id, raw.provider_key) =
      (NEW.workspace_id, NEW.run_id, NEW.raw_record_id, NEW.provider_key);
    IF NOT FOUND THEN RAISE EXCEPTION 'DIRECTORY_RESULT_RAW_BINDING_REQUIRED' USING ERRCODE = '23514'; END IF;
  END IF;
$input$ || matching_sql || substr(definition, end_at);
  definition := replace(definition, variable_anchor, variable_anchor || $vars$
  observed_domain text;
  observed_name text;
  observed_country text;
$vars$);
  definition := replace(definition, erase_anchor, $redact$    IF NEW.directory_evidence IS NOT NULL THEN
      INSERT INTO public.directory_suppressed_result_link
        (workspace_id, run_id, query_ordinal, provider_key, item_rank, raw_record_id, company_id, card_key, card_digest)
      VALUES (
        NEW.workspace_id, NEW.run_id, NEW.query_ordinal, NEW.provider_key, NEW.item_rank, NEW.raw_record_id, matched_company,
        NEW.directory_evidence->>'cardKey', NEW.directory_evidence->>'cardDigest'
      );
      NEW.directory_evidence := jsonb_build_object(
        'version', 1, 'method', NEW.directory_evidence->'method', 'attemptId', NEW.directory_evidence->'attemptId',
        'pageOrdinal', NEW.directory_evidence->'pageOrdinal', 'redacted', 'subject.suppressed',
        'failedClauses', jsonb_build_array('subject.suppressed')
      );
      NEW.country := NULL;
    END IF;
$redact$ || erase_anchor);
  EXECUTE definition;
END
$migration$;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.erase_discovery_diagnostic_subject_v1(uuid)'::regprocedure);
  anchor text := '      i.canonical_company_id = subject.id';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_DIAGNOSTIC_ERASURE_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, anchor || $erase$
      OR EXISTS (
        SELECT 1 FROM public.directory_suppressed_result_link link
        LEFT JOIN public.raw_source_record raw ON (raw.workspace_id, raw.id) = (link.workspace_id, link.raw_record_id)
        WHERE (link.workspace_id, link.run_id, link.query_ordinal, link.provider_key, link.item_rank) =
          (i.workspace_id, i.run_id, i.query_ordinal, i.provider_key, i.item_rank)
        AND (link.company_id = subject.id OR subject.id = (
          SELECT resolved.company_id FROM public.resolve_discovery_diagnostic_company_v1(
            link.workspace_id, link.raw_record_id, 'directory', NULL, raw.payload->>'domain',
            raw.payload->>'name', raw.payload->>'country'
          ) resolved
        ))
      )
$erase$);
END
$migration$;

-- Bind typed directory Raw to the operation that inserted it. Later ACKs stay
-- independent of earlier diagnostics that have expired or been erased.
ALTER TABLE public.raw_source_record ADD COLUMN directory_query_operation_id uuid;

CREATE FUNCTION public.bind_directory_raw_query_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  claim text := current_setting('app.directory_query_operation_id', true);
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR NEW.directory_query_operation_id IS NOT NULL
    OR coalesce(claim, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    RAISE EXCEPTION 'DIRECTORY_RAW_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM public.execution_operation operation
  WHERE operation.workspace_id = NEW.workspace_id AND operation.id = claim::uuid
    AND operation.producer = 'discovery.execute_query' AND operation.state = 'IN_FLIGHT'
    AND operation.subject_id = NEW.run_id AND operation.attempt_id = NEW.run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_RAW_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  NEW.directory_query_operation_id := claim::uuid;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_directory_raw_query_v1() FROM PUBLIC, app_user;
CREATE TRIGGER bind_directory_raw_query
  BEFORE INSERT ON public.raw_source_record FOR EACH ROW
  WHEN ((NEW.provider_key = 'directory' AND NEW.parser_version = 'directory-listing/v1')
        OR NEW.directory_query_operation_id IS NOT NULL)
  EXECUTE FUNCTION public.bind_directory_raw_query_v1();

CREATE FUNCTION public.directory_query_has_unbound_raw_v1(
  p_workspace uuid, p_run uuid, p_operation uuid, p_ordinal integer, p_attempt uuid
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.raw_source_record raw
    WHERE (raw.workspace_id, raw.run_id, raw.directory_query_operation_id) = (p_workspace, p_run, p_operation)
      AND raw.provider_key = 'directory' AND raw.parser_version = 'directory-listing/v1'
    AND NOT EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (raw.workspace_id, raw.run_id, p_ordinal, raw.provider_key)
        AND coalesce(item.raw_record_id, suppressed.raw_record_id) = raw.id
        AND item.directory_evidence->>'method' = 'deterministic'
        AND item.directory_evidence->>'attemptId' = p_attempt::text
    )
  );
$$;
REVOKE ALL ON FUNCTION public.directory_query_has_unbound_raw_v1(uuid,uuid,uuid,integer,uuid) FROM PUBLIC, app_user;

CREATE FUNCTION public.attest_directory_query_evidence_v1(
  p_workspace_id uuid, p_run_id uuid, p_operation_id uuid, p_query_ordinal integer, p_evidence jsonb
) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_attempt uuid;
  v_rows integer;
  v_projections integer;
BEGIN
  IF p_workspace_id IS DISTINCT FROM public.current_workspace_id()
     OR p_evidence->>'version' IS DISTINCT FROM '1'
     OR coalesce(p_evidence->>'recordCount', '') !~ '^[0-9]{1,4}$'
     OR coalesce(p_evidence->>'projectionCount', '') !~ '^[0-9]{1,3}$'
     OR coalesce(p_evidence->>'attemptId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_INVALID' USING ERRCODE = '23514';
  END IF;
  v_attempt := (p_evidence->>'attemptId')::uuid;

  SELECT count(*) INTO v_projections FROM public.directory_page_attempt p
  WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
    (p_workspace_id, p_run_id, p_query_ordinal, v_attempt) AND p.evidence ? 'projection';

  SELECT count(*) INTO v_rows FROM public.discovery_provider_result_item item
  WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
    (p_workspace_id, p_run_id, p_query_ordinal, 'directory');

  IF v_projections <> (p_evidence->>'projectionCount')::int OR v_rows <> (p_evidence->>'recordCount')::int
    OR public.directory_query_has_unbound_raw_v1(p_workspace_id, p_run_id, p_operation_id, p_query_ordinal, v_attempt)
    OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) IS NOT NULL
      GROUP BY item.request_ordinal, coalesce(item.directory_evidence->>'cardKey', suppressed.card_key)
      HAVING count(*) > 1
    )
    OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND NOT EXISTS (
        SELECT 1 FROM public.directory_page_attempt p
        LEFT JOIN public.directory_suppressed_result_link suppressed
          ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
             (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
        JOIN public.raw_source_record raw
          ON raw.workspace_id = item.workspace_id AND raw.id = coalesce(item.raw_record_id, suppressed.raw_record_id)
          AND raw.run_id = item.run_id AND raw.provider_key = item.provider_key
        WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id, p.page_ordinal) =
          (item.workspace_id, item.run_id, item.query_ordinal, v_attempt, item.request_ordinal)
          AND item.directory_evidence->>'attemptId' = v_attempt::text
          AND item.directory_evidence->>'pageOrdinal' = p.page_ordinal::text
          AND item.directory_evidence->>'method' = p.receipt->>'extractionMethod'
          AND p.receipt #>> '{fetch,status}' = 'page'
          AND (raw.ingest_status <> 'ACCEPTED' OR (
            (raw.parser_version IS NOT DISTINCT FROM 'directory-listing/v1') =
              (item.directory_evidence->>'method' = 'deterministic')
            AND encode(public.digest(raw.source_url, 'sha256'), 'hex') = p.receipt->>'sourcePageSha256'
            AND (item.directory_evidence->>'method' = 'model' OR (
              raw.content_hash = p.evidence->'projection'->>'pageDigest'
              AND (NOT item.raw_inserted OR raw.directory_query_operation_id = p_operation_id)
            ))
          ))
          AND CASE
            WHEN item.directory_evidence->>'redacted' = 'subject.suppressed' THEN
              item.raw_record_id IS NULL AND suppressed.raw_record_id = raw.id
              AND CASE WHEN suppressed.card_key IS NULL THEN
                item.directory_evidence->>'method' = 'model' AND raw.payload->>'domain' IS NULL
              ELSE EXISTS (
                SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') card
                WHERE p.evidence->'projection'->>'method' = item.directory_evidence->>'method'
                  AND card->>'key' = suppressed.card_key AND card->>'digest' = suppressed.card_digest
              ) END
            ELSE
              item.raw_record_id = raw.id AND suppressed.raw_record_id IS NULL
              AND CASE
                WHEN item.directory_evidence ? 'cardKey' THEN EXISTS (
                  SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') card
                  WHERE p.evidence->'projection'->>'method' = item.directory_evidence->>'method'
                    AND card->>'key' = item.directory_evidence->>'cardKey'
                    AND card->>'digest' = item.directory_evidence->>'cardDigest'
                    AND p.evidence->'projection'->>'pageDigest' = item.directory_evidence->>'pageDigest'
                    AND (raw.ingest_status <> 'ACCEPTED' OR (
                      encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', raw.payload->>'name'
                      )), 'sha256'), 'hex') = card->>'nameDigest'
                      AND encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', item.directory_evidence->>'websiteUrl',
                        item.directory_evidence->>'websiteBinding'
                      )), 'sha256'), 'hex') = card->>'websiteDigest'
                    ))
                    AND (item.directory_evidence->>'method' = 'model' OR raw.ingest_status <> 'ACCEPTED' OR
                      encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', raw.payload->>'name', item.directory_evidence->>'websiteUrl',
                        item.directory_evidence->>'websiteBinding', raw.payload->>'country', item.directory_evidence->>'category'
                      )), 'sha256'), 'hex') = card->>'digest')
                )
                ELSE item.directory_evidence->>'method' = 'model' AND item.domain IS NULL
                     AND item.directory_evidence->>'websiteUrl' IS NULL
              END
              AND CASE WHEN raw.ingest_status = 'ACCEPTED' THEN
                raw.payload->>'domain' IS NOT DISTINCT FROM item.domain
                AND item.domain IS NOT DISTINCT FROM regexp_replace(
                  rtrim(split_part(item.directory_evidence->>'websiteUrl', '://', 2), '.'), '^www\.', ''
                )
              ELSE item.domain IS NULL AND item.directory_evidence->>'websiteUrl' IS NULL
                   AND jsonb_array_length(item.directory_evidence->'failedClauses') > 0
              END
          END
      )
    ) THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.attest_directory_query_evidence_v1(uuid, uuid, uuid, integer, jsonb) FROM PUBLIC, app_user;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.record_discovery_query_operation_ack_v2(uuid)'::regprocedure);
  anchor text := '  v_domain_key := encode(public.digest(o.subject_id::text';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_ACK_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $insert$
  IF o.result_json ? 'directoryEvidence' THEN
    PERFORM public.attest_directory_query_evidence_v1(
      v_workspace, o.subject_id, o.id, (o.result_json->'receipt'->>'queryOrdinal')::int, o.result_json->'directoryEvidence');
  ELSIF EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      WHERE item.workspace_id = v_workspace AND item.run_id = o.subject_id AND item.provider_key = 'directory'
        AND item.query_ordinal = (o.result_json->'receipt'->>'queryOrdinal')::int AND item.directory_evidence IS NOT NULL
    ) OR public.directory_query_has_unbound_raw_v1(
      v_workspace, o.subject_id, o.id, (o.result_json->'receipt'->>'queryOrdinal')::int, NULL
    ) THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_REQUIRED' USING ERRCODE = '23514';
  END IF;
$insert$ || anchor);
END
$migration$;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.directory_page_attempt VALIDATE CONSTRAINT directory_page_attempt_evidence_check;
ALTER TABLE public.discovery_provider_result_item VALIDATE CONSTRAINT discovery_provider_result_item_directory_evidence_check;
COMMIT;
