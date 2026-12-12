-- The local registry_frame provider is distinct from the existing registry
-- source. Only the two corporate projections in registry/raw-contract.ts apply.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- app_user cannot seed platform tables. Match registryFrameSourcePolicyInputs
-- without enabling the adapter, granting network access or overriding an operator.
INSERT INTO public.data_provider (id, key, class, status, cost_per_call_cents)
VALUES (gen_random_uuid(), 'registry_frame', 'company_registry', 'DISABLED', 0)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.source_policy
  (id, domain, source_type, access_mode, personal_data, allowed_purpose, review_status,
   retention_days, crawl_delay_ms, updated_at, notes)
SELECT gen_random_uuid(), 'registry_frame:' || frame_key, 'gov_registry', 'local_query',
       false, '["discovery"]'::jsonb, 'APPROVED', 365, 2000, now(),
       format('本地工商数据集 %s，仅用于企业发现，禁止用于出网。来源 %s，许可 %s。', frame_key, source_url, licence)
FROM (VALUES
  ('au_abr_abn', 'https://data.gov.au/data/dataset/abn-bulk-extract', 'CC-BY-3.0-AU'),
  ('br_rfb_cnpj', 'https://dados.gov.br/dados/conjuntos-dados/cadastro-nacional-da-pessoa-juridica---cnpj', 'CC-BY-ND-3.0')
) AS datasets(frame_key, source_url, licence)
ON CONFLICT (domain) DO NOTHING;

CREATE FUNCTION public.raw_source_registry_frame_valid_v1(payload jsonb)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  reg jsonb := payload #> '{attributes,registry}';
  provenance jsonb := payload->'provenance';
  number_text text := reg->>'reg_number';
  digits integer[];
  first_check integer;
  second_check integer;
BEGIN
  -- Name safety is checked by the common caller before dispatch.
  IF NOT coalesce(
    public.raw_source_json_keys_within_v2(
      payload, ARRAY['attributes','country','externalId','identifier','license','name','provenance','region'],
      ARRAY['attributes','country','externalId','identifier','license','name','provenance']
    )
    AND public.raw_source_json_keys_within_v2(payload->'attributes', ARRAY['registry'], ARRAY['registry'])
    AND public.raw_source_json_keys_within_v2(
      reg, ARRAY['scheme','reg_number','status','legal_form','nace','nace_version','frame_key','snapshot_id'],
      ARRAY['scheme','reg_number','status','nace_version','frame_key','snapshot_id']
    )
    AND NOT EXISTS (SELECT FROM jsonb_each(reg) WHERE jsonb_typeof(value) <> 'string')
    AND reg->>'status' = 'ACTIVE'
    AND reg->>'snapshot_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND (NOT reg ? 'legal_form' OR reg->>'legal_form' ~ '^[a-z_]{1,32}$')
    AND (NOT reg ? 'nace' OR reg->>'nace' ~ '^[0-9]{2}([.][0-9]{1,2})?$')
    AND (NOT payload ? 'region' OR payload->>'region' ~ '^[A-Z]{2,3}$')
    AND payload->'identifier' = jsonb_build_object('scheme', reg->>'scheme', 'value', number_text)
    AND payload->>'externalId' = (reg->>'scheme') || ':' || number_text
    AND public.raw_source_json_keys_within_v2(
      provenance, ARRAY['sourceUrl','contentHash','fetchedAt','parserVersion'],
      ARRAY['sourceUrl','contentHash','fetchedAt','parserVersion']
    )
    AND jsonb_typeof(provenance->'contentHash') = 'string'
    AND provenance->>'contentHash' ~ '^[0-9a-f]{64}$'
    AND public.raw_source_iso_instant_valid_v1(provenance->>'fetchedAt')
    AND provenance->>'parserVersion' = 'registry-frame/v1',
    false
  ) THEN RETURN false; END IF;

  -- Use the same checksum rules as registry/open-data-cleaners.ts. Keep the
  -- original digit string in every identifier, including CNPJ leading zeros.
  IF reg->>'scheme' = 'au_abn' AND number_text ~ '^[0-9]{11}$' THEN
    digits := string_to_array(number_text, NULL)::integer[];
    RETURN payload->>'country' = 'AU' AND payload->>'license' = 'CC-BY-3.0-AU'
      AND reg->>'frame_key' = 'au_abr_abn' AND reg->>'nace_version' = 'AU-ABN-KW'
      AND provenance->>'sourceUrl' = 'https://data.gov.au/data/dataset/abn-bulk-extract'
      AND (SELECT (sum(digits[i] * (ARRAY[10,1,3,5,7,9,11,13,15,17,19])[i]) - 10) % 89 = 0
           FROM generate_series(1,11) AS i);
  ELSIF reg->>'scheme' = 'br_cnpj' AND number_text ~ '^[0-9]{14}$'
    AND number_text <> repeat(left(number_text,1),14)
  THEN
    digits := string_to_array(number_text, NULL)::integer[];
    SELECT sum(digits[i] * (ARRAY[5,4,3,2,9,8,7,6,5,4,3,2])[i]) FILTER (WHERE i <= 12) % 11,
           sum(digits[i] * (ARRAY[6,5,4,3,2,9,8,7,6,5,4,3,2])[i]) % 11
      INTO first_check, second_check
    FROM generate_series(1,13) AS i;
    RETURN payload->>'country' = 'BR' AND payload->>'license' = 'CC-BY-ND-3.0'
      AND reg->>'frame_key' = 'br_rfb_cnpj' AND reg->>'nace_version' = 'BR-CNAE-2.0'
      AND provenance->>'sourceUrl' = 'https://dados.gov.br/dados/conjuntos-dados/cadastro-nacional-da-pessoa-juridica---cnpj'
      AND digits[13] = CASE WHEN first_check < 2 THEN 0 ELSE 11 - first_check END
      AND digits[14] = CASE WHEN second_check < 2 THEN 0 ELSE 11 - second_check END;
  END IF;
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_registry_frame_valid_v1(jsonb) FROM PUBLIC, app_user;

-- Patch only the active dispatch sites. Keep ownership, security mode, privileges,
-- workspace and source-policy checks, and all historical provider rules intact.
DO $migration$
DECLARE
  validator text := pg_get_functiondef('public.raw_source_provider_payload_valid_v2(text,jsonb)'::regprocedure);
  policy text := pg_get_functiondef('public.raw_source_policy_binding_v3(text,text,text,jsonb,uuid,integer)'::regprocedure);
  reserved_keys text := $old$'public_web:company_site', 'directory:public_b2b_listing'$old$;
  before_directory text := $old$ELSIF bound_policy.domain='directory:public_b2b_listing' THEN$old$;
  writer text := pg_get_functiondef('public.write_raw_source_record_v2_legacy(jsonb)'::regprocedure);
  after_name text := 'validation_payload := jsonb_set(';
  provider_case text := $old$WHEN 'registry' THEN command_source_class='company_registry'$old$;
  before_channel text := $old$IF command_provider_key='channel_catalog' THEN$old$;
BEGIN
  IF length(validator) - length(replace(validator, after_name, '')) <> length(after_name)
    OR length(policy) - length(replace(policy, reserved_keys, '')) <> length(reserved_keys)
    OR length(policy) - length(replace(policy, before_directory, '')) <> length(before_directory)
    OR length(writer) - length(replace(writer, provider_case, '')) <> length(provider_case)
    OR length(writer) - length(replace(writer, before_channel, '')) <> length(before_channel)
  THEN
    RAISE EXCEPTION 'REGISTRY_FRAME_RAW_PATCH_TARGET_MISMATCH';
  END IF;

  EXECUTE replace(validator, after_name, $new$IF p_provider_key = 'registry_frame' THEN
    RETURN coalesce(public.raw_source_registry_frame_valid_v1(p_payload), false);
  END IF;
  validation_payload := jsonb_set($new$);

  -- Dataset keys are never hosts. An explicit site policy, including a
  -- suspended parent, takes precedence. Receipt-only rows have no payload URL.
  policy := replace(policy, reserved_keys, reserved_keys || $new$, 'registry_frame:au_abr_abn', 'registry_frame:br_rfb_cnpj'$new$);
  EXECUTE replace(policy, before_directory, $new$ELSIF bound_policy.domain IN ('registry_frame:au_abr_abn','registry_frame:br_rfb_cnpj') THEN
    IF p_provider_key IS DISTINCT FROM 'registry_frame' OR covering_length IS NOT NULL
      OR p_source_host IS DISTINCT FROM (CASE bound_policy.domain
        WHEN 'registry_frame:au_abr_abn' THEN 'data.gov.au' ELSE 'dados.gov.br' END)
      OR (p_ingest_status='ACCEPTED' AND (
        bound_policy.domain IS DISTINCT FROM 'registry_frame:' || (p_payload #>> '{attributes,registry,frame_key}')
        OR p_payload #>> '{provenance,sourceUrl}' IS DISTINCT FROM (CASE bound_policy.domain
          WHEN 'registry_frame:au_abr_abn' THEN 'https://data.gov.au/data/dataset/abn-bulk-extract'
          ELSE 'https://dados.gov.br/dados/conjuntos-dados/cadastro-nacional-da-pessoa-juridica---cnpj' END)
      ))
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
      USING ERRCODE='23514'; END IF;
  $new$ || before_directory);

  writer := replace(writer, provider_case, provider_case || $new$
      WHEN 'registry_frame' THEN command_source_class='company_registry'
        AND command_run_id IS NOT NULL AND command_cost_cents=0$new$);
  -- Lock the projected version until the receipt commits. A changed/withdrawn
  -- entity, paused frame or superseded snapshot cannot mint a new accepted row.
  EXECUTE replace(writer, before_channel, $new$IF command_provider_key='registry_frame' AND command_ingest_status='ACCEPTED' THEN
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
  $new$ || before_channel);
END
$migration$;

COMMIT;
