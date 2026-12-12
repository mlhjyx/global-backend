-- Retain both historical ID forms and bind new observation IDs to the listing and website.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $migration$
DECLARE
  validator text := pg_get_functiondef('public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)'::regprocedure);
  old_binding text := $old$(
          p_payload ? 'domain'
          AND external_id IS DISTINCT FROM ('directory:' || (p_payload->>'domain'))
        )
        OR (
          NOT (p_payload ? 'domain')
          AND (external_id IS NULL OR left(
            external_id,
            char_length('directory:' || (attributes->>'source_directory') || ':')
          ) IS DISTINCT FROM ('directory:' || (attributes->>'source_directory') || ':'))
        )$old$;
BEGIN
  IF length(validator) - length(replace(validator, old_binding, '')) <> length(old_binding) THEN
    RAISE EXCEPTION 'DIRECTORY_MEMBER_BINDING_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(validator, old_binding, $new$(CASE WHEN external_id LIKE 'directory.member:%' THEN
          external_id !~ '^directory[.]member:[a-p]{64}:[a-p]{64}$'
          OR split_part(external_id, ':', 3) IS DISTINCT FROM translate(encode(sha256(convert_to(
            (attributes->>'source_directory') || '|' || coalesce(p_payload->>'domain','') ||
            '|' || split_part(external_id, ':', 2), 'UTF8')), 'hex'), '0123456789', 'ghijklmnop')
        ELSE ($new$ || old_binding || ') END)');
END
$migration$;

-- Explicit domain suppression applies even when multiple legal entities share a site.
-- Preserve the weak-identity rule: a shared domain alone never binds a diagnostic.
DO $redaction$
DECLARE
  body text := pg_get_functiondef('public.bind_discovery_diagnostic_company_v1()'::regprocedure);
  anchor text := $old$    -- A domain by itself can drive redaction only when it is not shared.
    SELECT count(*) <= 1 AND (
      (matched_company IS NULL AND name_key IS NULL AND bool_or(c.status = 'SUPPRESSED') IS TRUE)
      OR EXISTS (
        SELECT 1 FROM public.suppression_record s
        WHERE s.workspace_id = NEW.workspace_id AND s.type = 'domain' AND s.value = observed_domain
      )
    )$old$;
BEGIN
  IF length(body) - length(replace(body, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_DOMAIN_REDACTION_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(body, anchor, $new$    SELECT EXISTS (
      SELECT 1 FROM public.suppression_record s
      WHERE s.workspace_id = NEW.workspace_id AND s.type = 'domain' AND s.value = observed_domain
    ) OR (count(*) <= 1 AND matched_company IS NULL AND name_key IS NULL
          AND bool_or(c.status = 'SUPPRESSED') IS TRUE)$new$);
END
$redaction$;

-- Discard unassigned copies matching a deletion request without turning ambiguous
-- evidence into a company binding. Never override an existing raw identity or
-- delete another tenant's materialized detail merely because the website matches.
CREATE FUNCTION public.unassigned_directory_copy_matches_v1(
  subject public.canonical_company, raw_id uuid, observed_domain text, observed_name text, observed_country text
)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT observed_domain IS NOT NULL
    AND (observed_domain = subject.domain OR subject.dedupe_key = 'd:' || observed_domain)
    AND public.discovery_diagnostic_name_key_v1(observed_name) = public.discovery_diagnostic_name_key_v1(subject.name)
    AND (observed_country IS NULL OR subject.country IS NULL OR subject.country = observed_country)
    AND NOT EXISTS (
      SELECT 1 FROM public.identity_link l
      WHERE l.workspace_id = subject.workspace_id AND l.raw_record_id = raw_id AND l.canonical_type = 'company'
    );
$$;
REVOKE ALL ON FUNCTION public.unassigned_directory_copy_matches_v1(public.canonical_company, uuid, text, text, text)
  FROM PUBLIC, app_user;

DO $erasure$
DECLARE
  body text := pg_get_functiondef('public.erase_discovery_diagnostic_subject_v1(uuid)'::regprocedure);
  item_anchor text := '      i.canonical_company_id = subject.id';
  link_anchor text := '        AND (link.company_id = subject.id OR subject.id = (';
  detail_anchor text := '      detail.raw_record_id IN (';
BEGIN
  IF length(body) - length(replace(body, item_anchor, '')) <> length(item_anchor)
     OR length(body) - length(replace(body, detail_anchor, '')) <> length(detail_anchor)
     OR length(body) - length(replace(body, link_anchor, '')) <> length(link_anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_UNASSIGNED_ERASURE_TARGET_MISMATCH';
  END IF;
  body := replace(body, item_anchor, item_anchor || $item$
      OR (i.canonical_company_id IS NULL AND i.provider_key <> 'companies_house_registry'
          AND public.unassigned_directory_copy_matches_v1(subject, i.raw_record_id, i.domain, i.company_name, i.country))$item$);
  body := replace(body, link_anchor, $link$        AND ((link.company_id IS NULL AND public.unassigned_directory_copy_matches_v1(
          subject, raw.id, raw.payload->>'domain', raw.payload->>'name', raw.payload->>'country'
        )) OR link.company_id = subject.id OR subject.id = ($link$);
  body := replace(body, detail_anchor, $detail$      EXISTS (
        SELECT 1 FROM public.raw_source_record raw
        WHERE (raw.workspace_id, raw.id) = (detail.workspace_id, detail.raw_record_id)
          AND public.unassigned_directory_copy_matches_v1(
            subject, raw.id, raw.payload->>'domain', raw.payload->>'name', raw.payload->>'country'
          )
      )
      OR $detail$ || ltrim(detail_anchor));
  EXECUTE body;
END
$erasure$;
COMMIT;
