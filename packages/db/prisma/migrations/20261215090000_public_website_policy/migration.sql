BEGIN;
SET LOCAL lock_timeout = '5s';

-- Public hosts inherit the existing shared policy. A registration must never
-- become an approval for an API, mask a parent, or change an in-flight Raw binding.
CREATE TABLE public.public_website_registration (
  domain text PRIMARY KEY CHECK (
    length(domain) BETWEEN 3 AND 253
    AND domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
    AND domain !~ '^[0-9.]+$'
  ),
  policy_domain text NOT NULL DEFAULT 'public_web:company_site'
    CHECK (policy_domain = 'public_web:company_site'),
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON public.public_website_registration FROM PUBLIC, app_user, execution_budget_platform_writer;
GRANT INSERT (domain) ON public.public_website_registration TO app_user;

-- Preserve the original allowedPurpose in the returned snapshot. Only relax
-- purpose for public crawl sources, leaving the full binding and status checks.
DO $migration$
DECLARE
  body text := pg_get_functiondef('public.raw_source_policy_binding_v3(text,text,text,jsonb,uuid,integer)'::regprocedure);
  fields text := 'policy."updated_at",policy."allowed_purpose"';
  gate text := $old$IF p_ingest_status='ACCEPTED' AND (NOT purpose_allowed
    OR bound_policy.review_status IS DISTINCT FROM 'APPROVED')$old$;
  covering text := $old$candidate."review_status" AS review_status$old$;
BEGIN
  IF strpos(body, fields) = 0 OR strpos(body, gate) = 0 OR strpos(body, covering) = 0 THEN
    RAISE EXCEPTION 'unexpected raw_source_policy_binding_v3 definition';
  END IF;
  body := replace(body, fields, fields || ',policy."access_mode"');
  -- The application applies the optional suspension gate. Preserve the actual
  -- list status in the snapshot and continue rejecting all unknown statuses.
  body := replace(body, covering, $new$CASE WHEN candidate.access_mode = 'crawl'
    AND candidate.review_status = 'SUSPENDED' AND p_provider_key IN ('public_web','model_web_search','directory')
    THEN 'APPROVED' ELSE candidate.review_status END AS review_status$new$);
  EXECUTE replace(body, gate, $new$IF p_ingest_status='ACCEPTED' AND (NOT purpose_allowed
    OR bound_policy.review_status IS DISTINCT FROM 'APPROVED')
    AND NOT (bound_policy.access_mode = 'crawl' AND bound_policy.review_status IN ('APPROVED','SUSPENDED')
      AND p_provider_key IN ('public_web','model_web_search','directory'))$new$);
END
$migration$;

CREATE OR REPLACE FUNCTION public.directory_policy_revision_v1(p_policy public.source_policy)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN ((p_policy).review_status = 'APPROVED' OR
    ((p_policy).access_mode = 'crawl' AND (p_policy).review_status = 'SUSPENDED')) AND (p_policy).retention_days > 0
    AND ((p_policy).access_mode = 'crawl' OR CASE WHEN jsonb_typeof((p_policy).allowed_purpose) = 'array' THEN
      (p_policy).allowed_purpose ? 'discovery'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements((p_policy).allowed_purpose) AS value
                      WHERE jsonb_typeof(value) <> 'string')
    ELSE false END)
  THEN encode(public.digest(jsonb_build_array(
    (p_policy).id, (p_policy).domain, (p_policy).source_type, (p_policy).access_mode,
    (p_policy).allowed_paths, (p_policy).disallowed_paths, (p_policy).robots_status,
    (p_policy).terms_status, (p_policy).personal_data, (p_policy).allowed_purpose,
    (p_policy).crawl_delay_ms, (p_policy).retention_days, (p_policy).review_status,
    (p_policy).updated_at
  )::text, 'sha256'), 'hex') END;
$$;

-- Retain existing explicit overrides, provider activation and approval state.
UPDATE public.source_policy
SET retention_days = 365, personal_data = true, updated_at = now(),
    notes = 'Places 商家资料，保留提供方条款受限标记；启用前确认实际授权和费用。'
WHERE domain = 'places.googleapis.com' AND access_mode = 'api' AND retention_days = 1;
UPDATE public.source_compliance_matrix
SET retention_days = 365, personal_data_class = 'RESTRICTED_POSSIBLE',
    license_classification = 'GOOGLE_MAPS_PLACES', updated_at = now(),
    notes = 'Places 商家资料与可选评论。启用前核对许可和计费，未自动批准。'
WHERE source_key = 'google_places' AND license_classification = 'GOOGLE_MAPS_TERMS_3_2_3_PLACE_ID_ONLY';

-- Use the same 14-day diagnostic window as other search results.
ALTER TABLE public.discovery_provider_result_capture
  DROP CONSTRAINT discovery_provider_result_capture_check,
  ADD CONSTRAINT discovery_provider_result_capture_check
  CHECK (expires_at <= captured_at + interval '336 hours') NOT VALID;
ALTER TABLE public.discovery_provider_result_item
  DROP CONSTRAINT discovery_provider_result_item_check1,
  ADD CONSTRAINT discovery_provider_result_item_check1
  CHECK (expires_at <= statement_timestamp() + interval '336 hours 1 minute') NOT VALID;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.discovery_provider_result_capture VALIDATE CONSTRAINT discovery_provider_result_capture_check;
ALTER TABLE public.discovery_provider_result_item VALIDATE CONSTRAINT discovery_provider_result_item_check1;

-- Replace just the Google branch in the existing closed Raw validator.
DO $maps$
DECLARE
  body text := pg_get_functiondef('public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)'::regprocedure);
  marker text := $old$nested, ARRAY['place_id','source_class'], ARRAY['place_id','source_class']$old$;
  license_gate text := $old$p_payload->>'license' IS DISTINCT FROM 'GOOGLE_MAPS_PLACE_ID_ONLY'$old$;
  domain_gate text := $old$OR NOT (p_payload ? 'domain')
        OR external_id IS NULL
        OR external_id !~ '^google_places:$old$;
BEGIN
  IF strpos(body, marker) = 0 OR strpos(body, license_gate) = 0 OR strpos(body, domain_gate) = 0 THEN
    RAISE EXCEPTION 'unexpected Places validator definition';
  END IF;
  body := replace(body, license_gate, $new$coalesce(p_payload->>'license','') NOT IN ('GOOGLE_MAPS_PLACE_ID_ONLY','GOOGLE_MAPS_PLACES')$new$);
  body := replace(body, domain_gate, $new$OR external_id IS NULL
        OR external_id !~ '^google_places:$new$);
  EXECUTE replace(body, marker, $new$nested, ARRAY['place_id','source_class','address','phone','latitude','longitude','rating','ratingCount','reviews'],
        ARRAY['place_id','source_class']
      ) OR (nested ? 'address' AND (jsonb_typeof(nested->'address') <> 'string'
          OR NOT public.raw_source_text_secret_safe_bounded_v1(nested->>'address',1024)))
        OR (nested ? 'phone' AND (jsonb_typeof(nested->'phone') <> 'string'
          OR nested->>'phone' !~ '^[+]?[0-9][0-9 ().-]{4,38}$'))
        OR (nested ? 'latitude' AND (jsonb_typeof(nested->'latitude') <> 'number'
          OR (nested->>'latitude')::numeric NOT BETWEEN -90 AND 90))
        OR (nested ? 'longitude' AND (jsonb_typeof(nested->'longitude') <> 'number'
          OR (nested->>'longitude')::numeric NOT BETWEEN -180 AND 180))
        OR (nested ? 'rating' AND (jsonb_typeof(nested->'rating') <> 'number'
          OR (nested->>'rating')::numeric NOT BETWEEN 0 AND 5))
        OR (nested ? 'ratingCount' AND (jsonb_typeof(nested->'ratingCount') <> 'number'
          OR (nested->>'ratingCount')::numeric NOT BETWEEN 0 AND 2147483647
          OR (nested->>'ratingCount')::numeric <> trunc((nested->>'ratingCount')::numeric)))
        OR (nested ? 'reviews' AND (jsonb_typeof(nested->'reviews') <> 'array'
          OR jsonb_array_length(nested->'reviews') NOT BETWEEN 1 AND 5
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'reviews') AS r
                     WHERE jsonb_typeof(r) <> 'string'
                        OR NOT public.raw_source_text_contact_safe_bounded_v1(r #>> '{}',1024)))$new$);
END
$maps$;
COMMIT;
