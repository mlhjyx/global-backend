BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.discovery_provider_result_item
  ADD COLUMN canonical_company_id uuid,
  ADD CONSTRAINT discovery_provider_result_item_company_fkey
    FOREIGN KEY (workspace_id, canonical_company_id) REFERENCES public.canonical_company (workspace_id, id)
    ON DELETE CASCADE ON UPDATE RESTRICT NOT VALID;

CREATE INDEX discovery_provider_result_item_company_idx
  ON public.discovery_provider_result_item (workspace_id, canonical_company_id);
CREATE INDEX discovery_provider_result_item_raw_idx
  ON public.discovery_provider_result_item (workspace_id, raw_record_id);
CREATE INDEX identity_link_workspace_raw_type_idx
  ON public.identity_link (workspace_id, raw_record_id, canonical_type);

CREATE INDEX canonical_company_workspace_id_domain_idx ON public.canonical_company (workspace_id, domain);

CREATE FUNCTION public.discovery_diagnostic_name_key_v1(p_name text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULLIF(lower(btrim(regexp_replace(normalize(p_name, NFC), '[[:space:]]+', ' ', 'g'))), '');
$$;
REVOKE ALL ON FUNCTION public.discovery_diagnostic_name_key_v1(text) FROM PUBLIC;

-- Raw identity and scoped registry numbers identify a company directly. A
-- provider observation without either needs a matching name and a domain
-- owned by exactly one company in the workspace. The source origin is never
-- evidence of the company website.
CREATE FUNCTION public.resolve_discovery_diagnostic_company_v1(
  p_workspace_id uuid, p_raw_record_id uuid, p_provider_key text, p_rule_code text,
  p_domain text, p_company_name text, p_country text
)
RETURNS TABLE (company_id uuid, exact_identity boolean)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  candidates uuid[];
  registry_number text;
BEGIN
  IF p_raw_record_id IS NOT NULL THEN
    SELECT ARRAY(
      SELECT DISTINCT c.id
      FROM public.identity_link l
      JOIN public.canonical_company c ON (c.workspace_id, c.id) = (l.workspace_id, l.canonical_id)
      WHERE l.workspace_id = p_workspace_id AND l.raw_record_id = p_raw_record_id
        AND l.canonical_type = 'company'
      LIMIT 2
    ) INTO candidates;
    IF cardinality(candidates) > 0 THEN
      RETURN QUERY SELECT candidates[1], true WHERE cardinality(candidates) = 1;
      RETURN;
    END IF;
  END IF;

  IF p_provider_key = 'companies_house_registry' THEN
    registry_number := substring(p_rule_code FROM '^[A-Z][A-Z0-9_]{0,63}:([A-Z0-9]{1,12}):[0-9,]*$');
    IF registry_number IS NULL AND p_raw_record_id IS NOT NULL THEN
      SELECT substring(r.external_id FROM '^companies_house_registry:([A-Z0-9]{1,12})$')
      INTO registry_number
      FROM public.raw_source_record r
      WHERE r.workspace_id = p_workspace_id AND r.id = p_raw_record_id
        AND r.provider_key = p_provider_key;
    END IF;
    IF registry_number IS NOT NULL THEN
      RETURN QUERY
        SELECT c.id, true FROM public.canonical_company c
        WHERE c.workspace_id = p_workspace_id
          AND c.dedupe_key = 'id:ch-company-number:' || lower(registry_number);
      RETURN;
    END IF;
  END IF;

  IF p_domain IS NOT NULL AND p_company_name IS NOT NULL THEN
    RETURN QUERY
      SELECT c.id, false
      FROM public.canonical_company c
      WHERE c.workspace_id = p_workspace_id
        AND (c.domain = p_domain OR c.dedupe_key = 'd:' || p_domain)
        AND public.discovery_diagnostic_name_key_v1(c.name) = public.discovery_diagnostic_name_key_v1(p_company_name)
        AND (p_country IS NULL OR c.country IS NULL OR c.country = p_country)
        AND NOT EXISTS (
          SELECT 1 FROM public.canonical_company other
          WHERE other.workspace_id = c.workspace_id AND other.id <> c.id
            AND (other.domain = p_domain OR other.dedupe_key = 'd:' || p_domain)
        );
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_discovery_diagnostic_company_v1(uuid, uuid, text, text, text, text, text) FROM PUBLIC;

CREATE FUNCTION public.bind_discovery_diagnostic_company_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  matched_company uuid;
  exact_identity boolean;
  company_suppressed boolean;
  name_key text;
BEGIN
  -- Same transaction lock as suppression and canonical materialization.
  PERFORM pg_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:' || NEW.workspace_id::text, 0));

  SELECT resolved.company_id, resolved.exact_identity, c.status = 'SUPPRESSED'
  INTO matched_company, exact_identity, company_suppressed
  FROM public.resolve_discovery_diagnostic_company_v1(
    NEW.workspace_id, NEW.raw_record_id, NEW.provider_key, NEW.rule_code, NEW.domain, NEW.company_name, NEW.country
  ) resolved
  JOIN public.canonical_company c ON (c.workspace_id, c.id) = (NEW.workspace_id, resolved.company_id);

  -- A pending raw observation waits for materialization before persisting a
  -- match based on weaker evidence. The match still informs redaction.
  NEW.canonical_company_id := CASE WHEN exact_identity OR NEW.raw_record_id IS NULL THEN matched_company END;
  name_key := public.discovery_diagnostic_name_key_v1(NEW.company_name);
  IF company_suppressed OR EXISTS (
    SELECT 1 FROM public.suppression_record s
    WHERE s.workspace_id = NEW.workspace_id AND s.type = 'company_name' AND s.value = name_key
  ) OR (NEW.domain IS NOT NULL AND (
    -- A domain by itself can drive redaction only when it is not shared.
    SELECT count(*) <= 1 AND (
      (matched_company IS NULL AND name_key IS NULL AND bool_or(c.status = 'SUPPRESSED') IS TRUE)
      OR EXISTS (
        SELECT 1 FROM public.suppression_record s
        WHERE s.workspace_id = NEW.workspace_id AND s.type = 'domain' AND s.value = NEW.domain
      )
    )
    FROM public.canonical_company c
    WHERE c.workspace_id = NEW.workspace_id
      AND (c.domain = NEW.domain OR c.dedupe_key = 'd:' || NEW.domain)
  )) OR (matched_company IS NULL AND name_key IS NOT NULL AND EXISTS (
    -- A suppressed company can recur before a raw identity is materialized
    -- or with no website at all. This name match only redacts a new capture.
    SELECT 1 FROM public.canonical_company c
    WHERE c.workspace_id = NEW.workspace_id AND c.status = 'SUPPRESSED'
      AND public.discovery_diagnostic_name_key_v1(c.name) = name_key
      AND (NEW.country IS NULL OR c.country IS NULL OR c.country = NEW.country)
      AND (NEW.domain IS NULL OR c.domain = NEW.domain OR c.dedupe_key = 'd:' || NEW.domain)
  )) THEN
    NEW.company_name := NULL;
    NEW.domain := NULL;
    NEW.source_origin := NULL;
    NEW.rule_code := NULL;
    NEW.raw_record_id := NULL;
    NEW.raw_inserted := false;
    NEW.canonical_company_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_discovery_diagnostic_company_v1() FROM PUBLIC;
CREATE TRIGGER discovery_provider_result_bind_company
  BEFORE INSERT ON public.discovery_provider_result_item
  FOR EACH ROW EXECUTE FUNCTION public.bind_discovery_diagnostic_company_v1();

-- Diagnostics are captured before a newly discovered company is materialized.
-- Bind the expiring copy as soon as the exact raw identity is committed.
CREATE FUNCTION public.bind_materialized_discovery_diagnostic_company_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  resolved_company uuid;
BEGIN
  SELECT resolved.company_id INTO resolved_company
  FROM public.resolve_discovery_diagnostic_company_v1(
    NEW.workspace_id, NEW.raw_record_id, NULL, NULL, NULL, NULL, NULL
  ) resolved;
  UPDATE public.discovery_provider_result_item
  SET canonical_company_id = resolved_company
  WHERE workspace_id = NEW.workspace_id AND raw_record_id = NEW.raw_record_id
    AND canonical_company_id IS DISTINCT FROM resolved_company AND expires_at > statement_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_materialized_discovery_diagnostic_company_v1() FROM PUBLIC;
CREATE TRIGGER identity_link_bind_discovery_diagnostic_company
  AFTER INSERT ON public.identity_link
  FOR EACH ROW WHEN (NEW.canonical_type = 'company')
  EXECUTE FUNCTION public.bind_materialized_discovery_diagnostic_company_v1();

-- Keep diagnostics append-only for app_user. Derive the erase scope from
-- the active request rather than accepting subject or domain inputs.
CREATE FUNCTION public.erase_discovery_diagnostic_subject_v1(p_request_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  request public.deletion_request%ROWTYPE;
  erased integer;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
     OR current_setting('role', true) IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'DISCOVERY_DIAGNOSTIC_ERASURE_DENIED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO request FROM public.deletion_request r
  WHERE r.id = p_request_id AND r.workspace_id = public.current_workspace_id()
    AND r.status = 'ERASING' AND r.subject_type = 'company';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DISCOVERY_DIAGNOSTIC_ERASURE_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.discovery_provider_result_item i
  USING public.canonical_company subject
  WHERE (subject.workspace_id, subject.id) = (request.workspace_id, request.subject_id)
    AND i.workspace_id = subject.workspace_id
    AND (
      i.canonical_company_id = subject.id
      OR (i.canonical_company_id IS NULL AND (
        i.domain = subject.domain OR subject.dedupe_key = 'd:' || i.domain
        OR (i.provider_key = 'companies_house_registry' AND subject.dedupe_key LIKE 'id:ch-company-number:%')
        OR i.raw_record_id IN (
          SELECT l.raw_record_id FROM public.identity_link l
          WHERE l.workspace_id = subject.workspace_id AND l.canonical_type = 'company' AND l.canonical_id = subject.id
        )
      ) AND subject.id = (
        SELECT resolved.company_id
        FROM public.resolve_discovery_diagnostic_company_v1(
          i.workspace_id, i.raw_record_id, i.provider_key, i.rule_code, i.domain, i.company_name, i.country
        ) resolved
      ))
    );
  GET DIAGNOSTICS erased = ROW_COUNT;
  RETURN erased;
END;
$$;
REVOKE ALL ON FUNCTION public.erase_discovery_diagnostic_subject_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.erase_discovery_diagnostic_subject_v1(uuid) TO app_user;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.discovery_provider_result_item VALIDATE CONSTRAINT discovery_provider_result_item_company_fkey;
COMMIT;
