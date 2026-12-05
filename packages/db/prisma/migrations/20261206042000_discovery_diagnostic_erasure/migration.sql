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

-- Resolve through the raw identity first. A provider-only row can also bind
-- through the tenant's exact company domain identity. A publisher origin is
-- not a company identity.
CREATE FUNCTION public.bind_discovery_diagnostic_company_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  matched_company uuid;
  company_suppressed boolean;
BEGIN
  -- Same transaction lock as suppression and canonical materialization.
  PERFORM pg_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:' || NEW.workspace_id::text, 0));

  SELECT c.id, c.status = 'SUPPRESSED' INTO matched_company, company_suppressed
  FROM public.identity_link l
  JOIN public.canonical_company c ON (c.workspace_id, c.id) = (l.workspace_id, l.canonical_id)
  WHERE l.workspace_id = NEW.workspace_id AND l.raw_record_id = NEW.raw_record_id
    AND l.canonical_type = 'company';

  IF matched_company IS NULL AND NEW.domain IS NOT NULL THEN
    SELECT c.id, c.status = 'SUPPRESSED' INTO matched_company, company_suppressed
    FROM public.canonical_company c
    WHERE c.workspace_id = NEW.workspace_id AND c.dedupe_key = 'd:' || NEW.domain;
    -- Pending raw rows get their durable binding when materialization
    -- resolves their identity. Still honor an exact-domain suppression.
    IF NEW.raw_record_id IS NOT NULL THEN
      matched_company := NULL;
    END IF;
  END IF;

  NEW.canonical_company_id := matched_company;
  IF company_suppressed OR EXISTS (
    SELECT 1
    FROM public.identity_link l
    JOIN public.deletion_request r ON r.workspace_id = l.workspace_id AND r.subject_id = l.canonical_id
    WHERE l.workspace_id = NEW.workspace_id AND l.raw_record_id = NEW.raw_record_id
      AND l.canonical_type = 'contact' AND r.subject_type = 'contact'
      AND r.status IN ('FROZEN', 'ERASING', 'COMPLETED')
  ) THEN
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
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.discovery_provider_result_item
  SET canonical_company_id = NEW.canonical_id
  WHERE workspace_id = NEW.workspace_id AND raw_record_id = NEW.raw_record_id
    AND canonical_company_id IS NULL AND expires_at > statement_timestamp();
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
SET search_path = pg_catalog, public, pg_temp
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
    AND r.status = 'ERASING' AND r.subject_type IN ('contact', 'company');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DISCOVERY_DIAGNOSTIC_ERASURE_REQUEST_INVALID' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.discovery_provider_result_item i
  WHERE i.workspace_id = request.workspace_id AND (
    (request.subject_type = 'company' AND i.canonical_company_id = request.subject_id)
    OR EXISTS (
      SELECT 1 FROM public.identity_link l
      WHERE l.workspace_id = i.workspace_id AND l.raw_record_id = i.raw_record_id AND (
        (l.canonical_type = request.subject_type AND l.canonical_id = request.subject_id)
        OR (request.subject_type = 'company' AND l.canonical_type = 'contact' AND EXISTS (
          SELECT 1 FROM public.canonical_contact c
          WHERE c.workspace_id = l.workspace_id AND c.id = l.canonical_id AND c.company_id = request.subject_id
        ))
      )
    )
    OR (
      request.subject_type = 'company' AND i.canonical_company_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.identity_link l
        WHERE l.workspace_id = i.workspace_id AND l.raw_record_id = i.raw_record_id
      )
      AND EXISTS (
        SELECT 1 FROM public.canonical_company c
        WHERE c.workspace_id = i.workspace_id AND c.id = request.subject_id
          AND c.dedupe_key = 'd:' || i.domain
      )
    )
  );
  GET DIAGNOSTICS erased = ROW_COUNT;
  RETURN erased;
END;
$$;
REVOKE ALL ON FUNCTION public.erase_discovery_diagnostic_subject_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.erase_discovery_diagnostic_subject_v1(uuid) TO app_user;

COMMIT;

SET lock_timeout = '5s';
ALTER TABLE public.discovery_provider_result_item VALIDATE CONSTRAINT discovery_provider_result_item_company_fkey;
RESET lock_timeout;
