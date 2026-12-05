BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The worker may enqueue opaque references. Review access stays with the database
-- operator. No personal values or cross-tenant lookup are exposed by this queue.
CREATE TABLE public.deletion_binding_review (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL REFERENCES public.deletion_request(id) ON DELETE CASCADE,
  candidate_type text NOT NULL CHECK (candidate_type IN ('contact','patent_inventor_cache')),
  candidate_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, candidate_type, candidate_id)
);
ALTER TABLE public.deletion_binding_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deletion_binding_review FORCE ROW LEVEL SECURITY;
CREATE POLICY enqueue_review ON public.deletion_binding_review FOR INSERT TO app_user
  WITH CHECK (workspace_id = public.current_workspace_id() AND EXISTS (
    SELECT FROM public.deletion_request r WHERE r.id = request_id AND r.workspace_id = deletion_binding_review.workspace_id
  ));
REVOKE ALL ON public.deletion_binding_review FROM PUBLIC, app_user;
GRANT INSERT ON public.deletion_binding_review TO app_user;

-- Existing blind values remain audit evidence. Only scoped keys are active.
REVOKE EXECUTE ON FUNCTION public.record_patent_inventor_tombstones_v1(text[]),
  public.purge_patent_inventor_cache_by_keys_v1(text[]) FROM app_user;
CREATE FUNCTION public.purge_company_patent_names_v2(p_request_id uuid, p_name_keys text[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE company_name text; country_code text; deleted integer;
BEGIN
  IF session_user <> 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR public.current_workspace_id() IS NULL OR cardinality(p_name_keys) NOT BETWEEN 1 AND 256
    OR p_name_keys IS NULL OR EXISTS (SELECT FROM unnest(p_name_keys) k WHERE k IS NULL OR
      k !~ '^bi:(v1|v2:[A-Za-z0-9_-]{1,32}):[a-f0-9]{64}$') THEN
    RAISE EXCEPTION 'invalid company erasure' USING ERRCODE = '42501';
  END IF;
  SELECT c.name, lower(c.country) INTO STRICT company_name, country_code
    FROM public.deletion_request r JOIN public.canonical_company c
      ON c.id = r.subject_id AND c.workspace_id = r.workspace_id
    WHERE r.id = p_request_id AND r.workspace_id = public.current_workspace_id()
      AND r.subject_type = 'company' AND r.status = 'ERASING' AND c.status = 'SUPPRESSED';
  IF country_code IS NULL OR country_code !~ '^[a-z]{2}$' THEN RETURN 0; END IF;
  LOCK TABLE public.patent_inventor_cache IN SHARE ROW EXCLUSIVE MODE;
  INSERT INTO public.patent_inventor_tombstone(id, inventor_name_key)
    SELECT gen_random_uuid(), 'scoped:v1:' || encode(sha256(convert_to(
      company_name || chr(31) || country_code || chr(31) || k, 'UTF8')), 'hex')
    FROM unnest(p_name_keys) k ON CONFLICT DO NOTHING;
  DELETE FROM public.patent_inventor_cache WHERE assignee_name_raw = company_name
    AND assignee_country = country_code AND inventor_name_key = ANY(p_name_keys);
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION public.purge_company_patent_names_v2(uuid,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_company_patent_names_v2(uuid,text[]) TO app_user;

-- Cover a refresh that checked for tombstones before the erase transaction.
CREATE FUNCTION public.check_patent_company_tombstone_v2() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM public.patent_inventor_tombstone t WHERE t.inventor_name_key =
    'scoped:v1:' || encode(sha256(convert_to(NEW.assignee_name_raw || chr(31) ||
    NEW.assignee_country || chr(31) || NEW.inventor_name_key, 'UTF8')), 'hex')) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_patent_company_tombstone_v2() FROM PUBLIC;
CREATE TRIGGER check_patent_company_tombstone BEFORE INSERT OR UPDATE ON public.patent_inventor_cache
  FOR EACH ROW EXECUTE FUNCTION public.check_patent_company_tombstone_v2();
COMMIT;
