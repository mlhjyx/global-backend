BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A page attempt can exist even when the query never commits a result capture.
CREATE TABLE public.directory_page_attempt (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  query_ordinal integer NOT NULL CHECK (query_ordinal >= 0),
  attempt_id uuid NOT NULL,
  page_ordinal integer NOT NULL CHECK (page_ordinal BETWEEN 1 AND 128),
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object' AND octet_length(receipt::text) <= 4096),
  captured_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3) NOT NULL,
  CONSTRAINT directory_page_attempt_pkey PRIMARY KEY (workspace_id, run_id, query_ordinal, attempt_id, page_ordinal),
  CONSTRAINT directory_page_attempt_run_fkey FOREIGN KEY (workspace_id, run_id)
    REFERENCES public.discovery_run (workspace_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (captured_at <= statement_timestamp() + interval '1 minute'),
  CHECK (expires_at > captured_at AND expires_at <= captured_at + interval '336 hours')
);
CREATE INDEX directory_page_attempt_expires_idx ON public.directory_page_attempt (expires_at);

ALTER TABLE public.directory_page_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_page_attempt FORCE ROW LEVEL SECURITY;
CREATE POLICY directory_page_attempt_read ON public.directory_page_attempt FOR SELECT TO app_user
  USING (workspace_id = public.current_workspace_id() AND expires_at > statement_timestamp());
CREATE POLICY directory_page_attempt_insert ON public.directory_page_attempt FOR INSERT TO app_user
  WITH CHECK (workspace_id = public.current_workspace_id());
GRANT SELECT, INSERT ON public.directory_page_attempt TO app_user;

CREATE OR REPLACE FUNCTION public.purge_expired_discovery_provider_results_v1(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE deleted integer;
DECLARE early_items integer;
DECLARE directory_pages integer;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
    OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 256
  THEN
    RAISE EXCEPTION 'DISCOVERY_PROVIDER_RESULT_PURGE_DENIED' USING ERRCODE = '42501';
  END IF;
  WITH due AS (
    SELECT workspace_id, run_id, query_ordinal, provider_key
    FROM public.discovery_provider_result_capture
    WHERE expires_at <= statement_timestamp()
    ORDER BY expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.discovery_provider_result_capture AS capture
  USING due
  WHERE (capture.workspace_id, capture.run_id, capture.query_ordinal, capture.provider_key)
    = (due.workspace_id, due.run_id, due.query_ordinal, due.provider_key);
  GET DIAGNOSTICS deleted = ROW_COUNT;
  -- A parent is retained up to 14 days; individual mixed-source hits can expire earlier.
  WITH due AS (
    SELECT workspace_id, run_id, query_ordinal, provider_key, item_rank
    FROM public.discovery_provider_result_item
    WHERE expires_at <= statement_timestamp()
    ORDER BY expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.discovery_provider_result_item AS item
  USING due
  WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
    = (due.workspace_id, due.run_id, due.query_ordinal, due.provider_key, due.item_rank);
  GET DIAGNOSTICS early_items = ROW_COUNT;
  WITH due AS (
    SELECT workspace_id, run_id, query_ordinal, attempt_id, page_ordinal
    FROM public.directory_page_attempt
    WHERE expires_at <= statement_timestamp()
    ORDER BY expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.directory_page_attempt AS page
  USING due
  WHERE (page.workspace_id, page.run_id, page.query_ordinal, page.attempt_id, page.page_ordinal)
    = (due.workspace_id, due.run_id, due.query_ordinal, due.attempt_id, due.page_ordinal);
  GET DIAGNOSTICS directory_pages = ROW_COUNT;
  RETURN greatest(deleted, early_items, directory_pages);
END;
$$;
REVOKE ALL ON FUNCTION public.purge_expired_discovery_provider_results_v1(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_expired_discovery_provider_results_v1(integer) TO app_user;

COMMIT;
