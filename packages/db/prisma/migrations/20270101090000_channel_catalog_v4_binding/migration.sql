BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Mirror the optional list projection in normalizeChannelCatalogAttributes.
-- The review-version trigger already invalidates approval on any list change.
CREATE FUNCTION public.discovery_v4_channel_terms(p_items jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH normalized AS (
    SELECT btrim(regexp_replace(normalize(item #>> '{}', NFKC), U&'[ \1680\2028\2029]+', ' ', 'g')) AS term, ordinal
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END)
      WITH ORDINALITY AS items(item, ordinal)
    WHERE jsonb_typeof(item) = 'string'
  ), bounded AS (
    SELECT term, ordinal FROM normalized
    WHERE public.raw_source_business_text_valid_v1(term, 100, 400)
    ORDER BY ordinal LIMIT 50
  )
  SELECT jsonb_agg(term ORDER BY ordinal) FROM bounded
$$;

CREATE FUNCTION public.enforce_discovery_v4_channel_catalog_raw(p_command jsonb, p_proof jsonb)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  projection jsonb := p_proof->'record';
  attrs jsonb := projection->'attributes';
  provenance jsonb := projection->'provenance';
  proof_hash text;
  query_ordinal integer;
  selected public.source_channel_record%ROWTYPE;
  company_name text;
  industry_text text;
  frozen_query jsonb;
  plan uuid;
  expected_key text;
BEGIN
  -- The shared validator already includes bounded business terms (20261208010000).
  -- V4 additionally admits only fields projected by this adapter.
  IF NOT COALESCE(
    public.raw_source_json_keys_within_v2(p_proof,
      ARRAY['operationId','queryKey','queryOrdinal','record'], ARRAY['operationId','queryKey','queryOrdinal','record'])
    AND jsonb_typeof(p_proof->'queryOrdinal') = 'number'
    AND p_proof->>'queryOrdinal' ~ '^(0|[1-9][0-9]{0,2}|10[01][0-9]|102[0-3])$'
    AND jsonb_typeof(p_proof->'queryKey') = 'string'
    AND p_proof->>'operationId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND p_proof->>'queryKey' ~ '^[0-9a-f]{64}$'
    AND p_command->>'costCents' = '0' AND p_command->>'sourceEntityId' IS NULL
    AND p_command->>'parserVersion' = 'channel_catalog/v1'
    AND public.discovery_v3_channel_catalog_payload_valid(projection)
    AND NOT projection ? 'license'
    AND attrs - ARRAY['channel_id','record_id','source_class','products','keywords'] = '{}'::jsonb
    AND provenance->>'contentHash' = p_command->>'contentHash'
    AND provenance->>'fetchedAt' = p_command->>'fetchedAt'
    AND provenance->>'sourceUrl' = p_command->>'sourceUrl'
    AND provenance->>'parserVersion' = p_command->>'parserVersion', false)
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  proof_hash := public.raw_source_payload_hash_v2(projection);
  IF (CASE WHEN p_command->>'ingestStatus' = 'ACCEPTED'
      THEN p_command->'payload' IS DISTINCT FROM projection
      ELSE p_command #>> '{payload,originalPayloadHash}' IS DISTINCT FROM proof_hash END)
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  query_ordinal := (p_proof->>'queryOrdinal')::integer;
  SELECT run.plan_id, frozen.query INTO plan, frozen_query
  FROM public.discovery_run run
  JOIN public.execution_operation op
    ON (op.workspace_id, op.subject_id, op.attempt_id) = (run.workspace_id, run.id, run.id)
  CROSS JOIN LATERAL (
    SELECT q AS query FROM jsonb_array_elements(run.execution_plan_queries) WITH ORDINALITY AS queries(q, pos)
    ORDER BY coalesce((q->>'priority')::integer, 99), pos
    OFFSET query_ordinal LIMIT 1
  ) frozen
  WHERE run.workspace_id = (p_command->>'workspaceId')::uuid AND run.id = (p_command->>'runId')::uuid
    AND run.execution_contract_version = 4 AND run.status = 'RUNNING'
    AND op.id = (p_proof->>'operationId')::uuid AND op.producer = 'discovery.execute_query'
    AND op.state = 'IN_FLIGHT' AND op.operation_key = p_proof->>'queryKey'
    AND op.request_sha256 = op.operation_key AND frozen.query->>'source_class' = 'industry_data'
  FOR SHARE OF run, op;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  -- Match discoveryQueryKey over the stable priority order, including defaults.
  expected_key := encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_object(
    'runId', p_command->>'runId', 'planId', plan, 'queryOrdinal', query_ordinal,
    'normalizedQuery', jsonb_build_object(
      'sourceClass', frozen_query->>'source_class',
      'filters', coalesce(nullif(frozen_query->'filters', 'null'::jsonb), '{}'::jsonb),
      'keywords', coalesce(nullif(frozen_query->'keywords', 'null'::jsonb), '[]'::jsonb),
      'priority', coalesce((frozen_query->>'priority')::integer, 99)
    )
  )), 'sha256'), 'hex');
  IF expected_key IS DISTINCT FROM p_proof->>'queryKey' THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  SELECT source.* INTO selected
  FROM public.source_channel_record source
  JOIN public.source_channel channel ON channel.id = source.channel_id
  WHERE source.id = (attrs->>'record_id')::uuid AND channel.id = (attrs->>'channel_id')::uuid
    AND channel.status = 'ENABLED' AND source.review_status = 'APPROVED'
    AND source.content_hash = source.reviewed_content_hash AND source.content_hash = provenance->>'contentHash'
    AND source.last_seen_at = (provenance->>'fetchedAt')::timestamptz
    AND lower(substring(btrim(source.source_url) FROM '(?i)^https://([^/:?#@]+)(?::443)?(?:[/?#]|$)'))
      = substring(provenance->>'sourceUrl' FROM '^https://([^/:?#]+)')
    AND coalesce(substring(btrim(source.source_url) FROM '(?i)^https://[^/?#]+(/[^?#]*)'), '/')
      = substring(provenance->>'sourceUrl' FROM '^https://[^/?#]+(/.*)')
  FOR SHARE OF source, channel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  -- Keep the provider's typography-only substitutions separate from identity:
  -- neither a new company nor a new sector may be asserted by changing both
  -- the submitted proof and the payload.
  company_name := normalize(translate(selected.name, '´©®℠™', ''''), NFKC);
  company_name := regexp_replace(company_name, '[`ʻʼ‘’‚‛′]', '''', 'g');
  company_name := regexp_replace(company_name, '[‐‑‒–—―−|¦·•‧∙⋅]', '-', 'g');
  company_name := translate(company_name, '_"«»“”„‟‹›', ' ');
  company_name := regexp_replace(company_name, U&'[\00AD\061C\200B-\200F\202A-\202E\2060-\206F\FEFF]', '', 'g');
  company_name := regexp_replace(company_name, '(^|[[:space:](])''([^'']+)''(?=$|[[:space:]),.:/-])', '\1\2', 'g');
  company_name := btrim(regexp_replace(company_name, '[[:space:]]+', ' ', 'g'));
  industry_text := btrim(regexp_replace(normalize(btrim(selected.industry), NFKC), U&'[ \1680\2028\2029]+', ' ', 'g'));
  IF projection->>'name' IS DISTINCT FROM company_name
    OR projection->>'industry' IS DISTINCT FROM (CASE
      WHEN public.raw_source_business_text_valid_v1(industry_text, 120, 480) THEN industry_text END)
    OR attrs->'products' IS DISTINCT FROM public.discovery_v4_channel_terms(selected.products)
    OR attrs->'keywords' IS DISTINCT FROM public.discovery_v4_channel_terms(selected.keywords)
    OR (btrim(selected.country) ~ '^[A-Za-z]{2}$' AND upper(btrim(selected.country)) IS DISTINCT FROM projection->>'country')
    OR (selected.country IS NULL AND projection ? 'country')
    OR projection->>'domain' IS DISTINCT FROM nullif(rtrim(regexp_replace(
      split_part(regexp_replace(lower(btrim(selected.website)), '^(https?://)?(www\.)?', ''), '/', 1),
      '([?#].*|:[0-9]+)$', ''), '.'), '')
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  -- Persist only binding identifiers and the digest, including on minimal receipts.
  RETURN jsonb_build_object('operationId', p_proof->>'operationId', 'queryKey', expected_key,
    'queryOrdinal', query_ordinal, 'channelId', selected.channel_id, 'recordId', selected.id,
    'payloadHash', proof_hash);
END
$$;

REVOKE ALL ON FUNCTION public.discovery_v4_channel_terms(jsonb) FROM PUBLIC, app_user;
REVOKE ALL ON FUNCTION public.enforce_discovery_v4_channel_catalog_raw(jsonb,jsonb) FROM PUBLIC, app_user;

-- Extend only the active inner writer. Preserve its exact command allowlist,
-- v3 proof contract, policy derivation, idempotency checks and ACLs.
-- Static definition from the fully migrated 20261229120100 database. Only
-- proof extraction, run-version dispatch and receipt attachment are added.
CREATE OR REPLACE FUNCTION public.write_raw_source_record_v2_legacy(p_command jsonb)
 RETURNS TABLE(raw_record_id uuid, payload_hash text, payload_bytes integer, ingest_status text, inserted boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  command_keys TEXT;
  actual_run_version integer;
  channel_proof jsonb;
  channel_receipt jsonb;
  command_workspace_id UUID;
  command_record_id UUID;
  command_run_id UUID;
  command_source_entity_id UUID;
  command_source_policy_id UUID;
  command_provider_key TEXT;
  command_source_class TEXT;
  command_external_id TEXT;
  command_payload JSONB;
  command_source_url TEXT;
  command_fetched_at_text TEXT;
  command_fetched_at TIMESTAMPTZ;
  command_content_hash TEXT;
  command_parser_version TEXT;
  command_ingest_key TEXT;
  command_ingest_status TEXT;
  command_disposition_code TEXT;
  command_retention_days INTEGER;
  command_cost_cents INTEGER;
  derived_hash TEXT;
  derived_bytes INTEGER;
  derived_ingest_key TEXT;
  derived_snapshot JSONB;
  derived_expires_at TIMESTAMPTZ;
  source_host TEXT;
  policy_row RECORD;
  monitored_row RECORD;
  stored_row RECORD;
  inserted_count INTEGER;
  was_inserted BOOLEAN;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
    OR current_user IS NOT DISTINCT FROM session_user
    OR current_setting('role', true) IS DISTINCT FROM 'none'
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_DENIED' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_command) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023';
  END IF;
  PERFORM set_config('statement_timeout','5000',true);

  IF p_command->>'providerKey' = 'channel_catalog'
    AND p_command->>'schemaVersion' = 'raw-source-writer/v2' AND p_command ? 'channelCatalogProof' THEN
    channel_proof := p_command->'channelCatalogProof';
    p_command := p_command - 'channelCatalogProof';
  END IF;
  SELECT string_agg(key, ',' ORDER BY key COLLATE "C") INTO command_keys
  FROM jsonb_object_keys(p_command) AS key;
  IF p_command->>'schemaVersion' = 'raw-source-writer/v2' THEN
    IF command_keys IS DISTINCT FROM
      'contentHash,costCents,dispositionCode,externalId,fetchedAt,ingestKey,ingestStatus,parserVersion,payload,providerKey,recordId,retentionDays,runId,schemaVersion,sourceClass,sourceEntityId,sourcePolicyId,sourceUrl,workspaceId'
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023'; END IF;
  ELSIF p_command->>'schemaVersion' = 'raw-source-writer/v1' THEN
    IF command_keys IS DISTINCT FROM
      'contentHash,costCents,dispositionCode,expectedPayloadBytes,expectedPayloadHash,externalId,fetchedAt,ingestKey,ingestStatus,parserVersion,payload,providerKey,recordId,retentionDays,runId,schemaVersion,sourceClass,sourceEntityId,sourcePolicyId,sourceUrl,workspaceId'
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023'; END IF;
  ELSE RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023';
  END IF;

  BEGIN
    command_workspace_id := (p_command->>'workspaceId')::UUID;
    command_record_id := (p_command->>'recordId')::UUID;
    command_run_id := NULLIF(p_command->>'runId','')::UUID;
    command_source_entity_id := NULLIF(p_command->>'sourceEntityId','')::UUID;
    command_source_policy_id := NULLIF(p_command->>'sourcePolicyId','')::UUID;
    command_retention_days := (p_command->>'retentionDays')::INTEGER;
    command_cost_cents := (p_command->>'costCents')::INTEGER;
    command_fetched_at_text := p_command->>'fetchedAt';
    command_fetched_at := NULLIF(command_fetched_at_text,'')::TIMESTAMPTZ;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023';
  END;
  command_provider_key := p_command->>'providerKey';
  command_source_class := p_command->>'sourceClass';
  command_external_id := p_command->>'externalId';
  command_payload := p_command->'payload';
  command_source_url := p_command->>'sourceUrl';
  command_content_hash := p_command->>'contentHash';
  command_parser_version := p_command->>'parserVersion';
  command_ingest_key := p_command->>'ingestKey';
  command_ingest_status := p_command->>'ingestStatus';
  command_disposition_code := p_command->>'dispositionCode';

  IF command_workspace_id IS DISTINCT FROM current_workspace_id() THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_DENIED' USING ERRCODE='42501';
  END IF;
  IF command_record_id IS NULL
    OR ((command_run_id IS NULL) = (command_source_entity_id IS NULL))
    OR jsonb_typeof(command_payload) IS DISTINCT FROM 'object'
    OR char_length(command_provider_key) NOT BETWEEN 1 AND 128
    OR char_length(command_source_class) NOT BETWEEN 1 AND 64
    OR char_length(command_ingest_key) NOT BETWEEN 1 AND 512
    OR command_retention_days NOT BETWEEN 1 AND 3650
    OR command_cost_cents NOT BETWEEN 0 AND 2147483647
    OR command_ingest_status NOT IN ('ACCEPTED','QUARANTINED','REJECTED')
    OR (command_fetched_at_text IS NOT NULL AND command_fetched_at_text !~
      '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$')
    OR (command_fetched_at IS NOT NULL
      AND command_fetched_at > statement_timestamp() + interval '5 minutes')
    OR (command_ingest_status='ACCEPTED' AND command_disposition_code IS NOT NULL)
    OR (command_ingest_status IN ('QUARANTINED','REJECTED')
      AND char_length(command_disposition_code) NOT BETWEEN 1 AND 128)
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_COMMAND_INVALID' USING ERRCODE='22023';
  END IF;
  IF pg_column_size(command_payload) > 4 * 1024 * 1024
    OR octet_length(command_payload::text) > 4 * 1024 * 1024
    OR NOT public.raw_source_json_shape_valid_v2(
      command_payload,
      CASE WHEN command_ingest_status='ACCEPTED' THEN 6 ELSE 32 END,
      CASE WHEN command_ingest_status='ACCEPTED' THEN 768 ELSE 1000 END
    )
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_PAYLOAD_BOUNDS' USING ERRCODE='54000';
  END IF;

  derived_hash := public.raw_source_payload_hash_v2(command_payload);
  derived_bytes := public.raw_source_payload_bytes_v2(command_payload);
  IF derived_bytes NOT BETWEEN 1 AND 4 * 1024 * 1024 THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_PAYLOAD_BOUNDS' USING ERRCODE='54000';
  END IF;
  IF command_external_id IS DISTINCT FROM command_payload->>'externalId' THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_EXTERNAL_BINDING_INVALID' USING ERRCODE='23514';
  END IF;
  derived_ingest_key := public.raw_source_ingest_key_v2(command_payload,derived_hash);
  IF command_ingest_key IS DISTINCT FROM derived_ingest_key THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_INGEST_KEY_INVALID' USING ERRCODE='23514';
  END IF;

  PERFORM 1 FROM public.data_provider provider
  WHERE provider."key"=command_provider_key AND provider."status"='ENABLED'
    AND CASE command_provider_key
      WHEN 'registry' THEN command_source_class='company_registry'
      WHEN 'registry_frame' THEN command_source_class='company_registry'
        AND command_run_id IS NOT NULL AND command_cost_cents=0
      WHEN 'directory' THEN command_source_class='industry_data'
      WHEN 'wikidata' THEN command_source_class IN ('company_registry','industry_data')
      WHEN 'openstreetmap' THEN command_source_class='industry_data'
      WHEN 'trade_fair' THEN command_source_class='industry_data'
      WHEN 'ted' THEN command_source_class='public_intelligence'
      WHEN 'openfda' THEN command_source_class='public_intelligence'
      WHEN 'public_web' THEN command_source_class IN ('public_intelligence','industry_data')
      WHEN 'opencorporates' THEN command_source_class='company_registry'
      WHEN 'companies_house_registry' THEN command_source_class='company_registry'
      WHEN 'model_web_search' THEN command_source_class='public_intelligence'
      WHEN 'channel_catalog' THEN command_source_class='industry_data'
      WHEN 'google_places' THEN command_source_class='industry_data'
      ELSE false END
  FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_PROVIDER_BINDING_INVALID'
    USING ERRCODE='23503'; END IF;
  IF command_provider_key='registry_frame' AND command_ingest_status='ACCEPTED' THEN
    PERFORM 1
    FROM public.registry_entity e
    JOIN public.registry_frame f ON f.id=e.source_frame_id AND f.scheme=e.scheme AND f.country=e.country
    JOIN public.registry_snapshot s ON s.id=e.last_snapshot_id AND s.frame_id=f.id
    WHERE e.scheme=command_payload #>> '{identifier,scheme}'
      AND e.reg_number=command_payload #>> '{identifier,value}'
      AND e.country=command_payload->>'country'
      AND command_payload->>'name' = CASE
        WHEN e.scheme='au_abn'
          AND normalize(e.name,NFKC) ~* '^(A[.]C[.]N[.]|ACN) [0-9]{3} ?[0-9]{3} ?[0-9]{3} (PTY )?LTD$'
          AND regexp_replace(normalize(e.name,NFKC),'[^0-9]','','g')=right(e.reg_number,9)
          AND e.identifiers @> jsonb_build_array(jsonb_build_object('scheme','au_acn','value',right(e.reg_number,9)))
        THEN 'ACN' || right(e.reg_number,9) || ' ' || regexp_replace(normalize(e.name,NFKC),'^.*[0-9] ','')
        ELSE normalize(e.name,NFKC) END
      AND e.region IS NOT DISTINCT FROM command_payload->>'region'
      AND e.status='ACTIVE' AND e.withdrawn_at IS NULL AND e.content_hash=command_content_hash
      AND e.legal_form IS NOT DISTINCT FROM command_payload #>> '{attributes,registry,legal_form}'
      AND e.nace IS NOT DISTINCT FROM command_payload #>> '{attributes,registry,nace}'
      AND e.nace_version=command_payload #>> '{attributes,registry,nace_version}'
      AND f.status='ACTIVE' AND f.source_url=command_source_url AND f.licence=command_payload->>'license'
      AND f.frame_key=command_payload #>> '{attributes,registry,frame_key}'
      AND s.status='PARSED' AND s.fetched_at=command_fetched_at
      AND s.id::text=command_payload #>> '{attributes,registry,snapshot_id}'
    FOR SHARE OF e,f,s;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_PAYLOAD_SCHEMA_INVALID' USING ERRCODE='23514';
    END IF;
  END IF;
  IF command_provider_key='channel_catalog' THEN
    SELECT run.execution_contract_version INTO actual_run_version
    FROM public.discovery_run run
    WHERE run.workspace_id = command_workspace_id AND run.id = command_run_id
    FOR SHARE;
    IF actual_run_version = 3 AND channel_proof IS NULL THEN
      PERFORM public.enforce_discovery_v3_channel_catalog_raw(p_command);
    ELSIF actual_run_version = 4 THEN
      channel_receipt := public.enforce_discovery_v4_channel_catalog_raw(p_command, channel_proof);
    ELSE
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
    END IF;
  END IF;
  IF command_ingest_status='ACCEPTED' AND command_provider_key <> 'channel_catalog'
    AND NOT public.raw_source_provider_payload_valid_v2(
      command_provider_key, command_payload
    )
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_PAYLOAD_SCHEMA_INVALID' USING ERRCODE='23514';
  END IF;

  IF command_run_id IS NOT NULL THEN
    IF command_payload ? 'monitoredSource' THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_SOURCE_BINDING_INVALID' USING ERRCODE='23503';
    END IF;
    PERFORM 1 FROM public.discovery_run run
    WHERE run."workspace_id"=command_workspace_id AND run."id"=command_run_id
    FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_RUN_BINDING_INVALID'
      USING ERRCODE='23503'; END IF;
  ELSE
    SELECT entity."id" entity_id, entity."external_id" entity_external_id,
      entity."content_hash" entity_content_hash,
      entity."last_seen_fetch_id" fetch_id, source."id" source_id,
      source."source_key", source."provider_key" origin_provider_key,
      observed_fetch."finished_at" fetched_at, observed_fetch."parser_version"
    INTO monitored_row
    FROM public.source_entity entity
    JOIN public.monitored_source source ON source."id"=entity."source_id"
    JOIN public.source_fetch observed_fetch
      ON observed_fetch."id"=entity."last_seen_fetch_id"
     AND observed_fetch."source_id"=source."id"
     AND observed_fetch."status" IN ('DONE','PARTIAL')
    WHERE entity."id"=command_source_entity_id
      AND entity."entity_kind"='company'
      AND observed_fetch."parser_version"='acquisition/company-v2'
    FOR KEY SHARE OF entity,source,observed_fetch;
    IF NOT FOUND OR command_provider_key IS DISTINCT FROM 'trade_fair'
      OR command_content_hash IS DISTINCT FROM monitored_row.entity_content_hash
      OR command_payload->>'license' IS DISTINCT FROM 'SOURCE_SPECIFIC_RESTRICTED'
      OR command_external_id IS DISTINCT FROM 'monitored:' || (
        SELECT encode(sha256(string_agg(convert_to(part, 'UTF8'), decode('00','hex') ORDER BY pos)), 'hex')
        FROM unnest(ARRAY[
          'monitored-observation/v2', monitored_row.source_id::text, monitored_row.entity_id::text,
          monitored_row.fetch_id::text, monitored_row.entity_content_hash, monitored_row.parser_version,
          command_source_url, 'SOURCE_SPECIFIC_RESTRICTED'
        ]) WITH ORDINALITY AS identity_parts(part, pos)
      )
      OR command_fetched_at IS DISTINCT FROM monitored_row.fetched_at
      OR command_parser_version IS DISTINCT FROM monitored_row.parser_version
      OR command_payload #>> '{monitoredSource,sourceId}'
        IS DISTINCT FROM monitored_row.source_id::text
      OR command_payload #>> '{monitoredSource,sourceEntityId}'
        IS DISTINCT FROM monitored_row.entity_id::text
      OR command_payload #>> '{monitoredSource,sourceExternalId}'
        IS DISTINCT FROM monitored_row.entity_external_id
      OR command_payload #>> '{monitoredSource,sourceFetchId}'
        IS DISTINCT FROM monitored_row.fetch_id::text
      OR command_payload #>> '{monitoredSource,sourceKey}'
        IS DISTINCT FROM monitored_row.source_key
      OR command_payload #>> '{monitoredSource,originProviderKey}'
        IS DISTINCT FROM monitored_row.origin_provider_key
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_SOURCE_BINDING_INVALID'
      USING ERRCODE='23503'; END IF;
  END IF;

  IF command_source_url IS NOT NULL THEN
    IF NOT public.raw_source_provider_source_url_valid_v1(command_provider_key, command_source_url) THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID' USING ERRCODE='23514';
    END IF;
    source_host := lower(substring(command_source_url FROM '^https?://([^/:?#]+)'));
  END IF;
  IF command_ingest_status='ACCEPTED' AND (
    (command_provider_key='directory'
      AND source_host IS DISTINCT FROM command_payload #>> '{attributes,source_directory}'
      AND regexp_replace(source_host, '^www\.', '') IS DISTINCT FROM command_payload #>> '{attributes,source_directory}')
    OR (command_provider_key='wikidata' AND source_host <> 'www.wikidata.org')
    OR (command_provider_key='openstreetmap' AND source_host <> 'overpass-api.de')
    OR (command_provider_key='ted' AND source_host <> 'api.ted.europa.eu')
    OR (command_provider_key='openfda' AND source_host <> 'api.fda.gov')
    OR (command_provider_key='google_places' AND source_host <> 'places.googleapis.com')
    OR (command_provider_key='public_web'
      AND source_host IS DISTINCT FROM command_payload->>'domain'
      AND regexp_replace(source_host, '^www\.', '') IS DISTINCT FROM command_payload->>'domain')
  ) THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_ORIGIN_BINDING_INVALID'
    USING ERRCODE='23514'; END IF;

  derived_snapshot := public.raw_source_policy_binding_v3(
    command_provider_key,command_ingest_status,source_host,
    command_payload,command_source_policy_id,command_retention_days
  );

  IF command_ingest_status='ACCEPTED' AND (
    command_source_url IS NULL OR command_fetched_at IS NULL
    OR command_content_hash !~ '^[0-9a-f]{64}$'
    OR char_length(command_parser_version) NOT BETWEEN 1 AND 256
    OR command_payload #>> '{provenance,sourceUrl}' IS DISTINCT FROM command_source_url
    OR command_payload #>> '{provenance,fetchedAt}' IS DISTINCT FROM command_fetched_at_text
    OR command_payload #>> '{provenance,contentHash}' IS DISTINCT FROM command_content_hash
    OR command_payload #>> '{provenance,parserVersion}' IS DISTINCT FROM command_parser_version
  ) THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_PROVENANCE_BINDING_INVALID'
    USING ERRCODE='23514'; END IF;

  IF channel_receipt IS NOT NULL THEN
    derived_snapshot := derived_snapshot || jsonb_build_object('channelCatalogProof', channel_receipt);
  END IF;
  derived_expires_at := coalesce(command_fetched_at,statement_timestamp())
    + make_interval(days=>command_retention_days);
  INSERT INTO public.raw_source_record(
    "id","workspace_id","run_id","source_entity_id","provider_key",
    "source_class","external_id","payload","source_url","fetched_at",
    "content_hash","parser_version","cost_cents","ingest_key",
    "payload_hash","payload_bytes","ingest_version","ingest_status",
    "disposition_code","retention_days","expires_at","expired_at",
    "source_policy_snapshot","created_at"
  ) VALUES (
    command_record_id,command_workspace_id,command_run_id,
    command_source_entity_id,command_provider_key,command_source_class,
    command_external_id,command_payload,command_source_url,command_fetched_at,
    command_content_hash,command_parser_version,command_cost_cents,
    command_ingest_key,derived_hash,derived_bytes,'raw-source/v2',
    command_ingest_status,command_disposition_code,command_retention_days,
    derived_expires_at,NULL,derived_snapshot,statement_timestamp()
  ) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted_count=ROW_COUNT;
  was_inserted := inserted_count=1;

  SELECT raw.* INTO stored_row FROM public.raw_source_record raw
  WHERE raw."workspace_id"=command_workspace_id
    AND raw."ingest_version"='raw-source/v2'
    AND raw."ingest_key"=command_ingest_key
    AND ((command_run_id IS NOT NULL AND raw."run_id"=command_run_id
      AND raw."provider_key"=command_provider_key)
      OR (command_source_entity_id IS NOT NULL
        AND raw."source_entity_id"=command_source_entity_id))
  FOR UPDATE;
  IF NOT FOUND
    OR (was_inserted AND stored_row."id" IS DISTINCT FROM command_record_id)
    OR stored_row."provider_key" IS DISTINCT FROM command_provider_key
    OR stored_row."source_class" IS DISTINCT FROM command_source_class
    OR stored_row."external_id" IS DISTINCT FROM command_external_id
    OR stored_row."payload" IS DISTINCT FROM command_payload
    OR stored_row."source_url" IS DISTINCT FROM command_source_url
    OR stored_row."fetched_at" IS DISTINCT FROM command_fetched_at
    OR stored_row."content_hash" IS DISTINCT FROM command_content_hash
    OR stored_row."parser_version" IS DISTINCT FROM command_parser_version
    OR stored_row."cost_cents" IS DISTINCT FROM command_cost_cents
    OR stored_row."payload_hash" IS DISTINCT FROM derived_hash
    OR stored_row."payload_bytes" IS DISTINCT FROM derived_bytes
    OR stored_row."ingest_status" IS DISTINCT FROM command_ingest_status
    OR stored_row."disposition_code" IS DISTINCT FROM command_disposition_code
    OR stored_row."retention_days" IS DISTINCT FROM command_retention_days
    OR stored_row."source_policy_snapshot" IS DISTINCT FROM derived_snapshot
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_DRIFT' USING ERRCODE='23505'; END IF;
  RETURN QUERY SELECT stored_row."id",stored_row."payload_hash"::text,
    stored_row."payload_bytes",stored_row."ingest_status"::text,was_inserted;
END
$function$;

REVOKE ALL ON FUNCTION public.write_raw_source_record_v2_legacy(jsonb) FROM PUBLIC, app_user;
COMMIT;
