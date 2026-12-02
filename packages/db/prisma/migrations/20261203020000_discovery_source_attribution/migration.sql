BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.discovery_provider_result_capture (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  query_ordinal integer NOT NULL CHECK (query_ordinal >= 0),
  provider_key varchar(128) NOT NULL,
  source_class varchar(128) NOT NULL,
  capture_stage varchar(32) NOT NULL,
  item_count integer NOT NULL CHECK (item_count >= 0),
  captured_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3) NOT NULL,
  CONSTRAINT discovery_provider_result_capture_pkey PRIMARY KEY (workspace_id, run_id, query_ordinal, provider_key),
  CONSTRAINT discovery_provider_result_capture_run_fkey FOREIGN KEY (workspace_id, run_id)
    REFERENCES public.discovery_run (workspace_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (captured_at <= statement_timestamp() + interval '1 minute'),
  CHECK (expires_at <= captured_at + CASE WHEN provider_key = 'google_places' THEN interval '24 hours' ELSE interval '336 hours' END)
);
CREATE INDEX discovery_provider_result_capture_expires_idx ON public.discovery_provider_result_capture (expires_at);

CREATE TABLE public.discovery_provider_result_item (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  query_ordinal integer NOT NULL,
  provider_key varchar(128) NOT NULL,
  item_rank integer NOT NULL CHECK (item_rank > 0),
  request_ordinal integer NOT NULL CHECK (request_ordinal > 0),
  request_rank integer NOT NULL CHECK (request_rank > 0),
  request_source varchar(32),
  company_name varchar(160),
  domain varchar(253),
  source_origin varchar(270),
  country char(2),
  rule_code varchar(128),
  raw_record_id uuid,
  raw_inserted boolean NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  CONSTRAINT discovery_provider_result_item_pkey PRIMARY KEY (workspace_id, run_id, query_ordinal, provider_key, item_rank),
  CONSTRAINT discovery_provider_result_item_capture_fkey FOREIGN KEY (workspace_id, run_id, query_ordinal, provider_key)
    REFERENCES public.discovery_provider_result_capture (workspace_id, run_id, query_ordinal, provider_key)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (NOT raw_inserted OR raw_record_id IS NOT NULL),
  CHECK (expires_at <= statement_timestamp() + CASE
    WHEN provider_key = 'google_places' OR request_source = 'supplementary' THEN interval '24 hours 1 minute'
    ELSE interval '336 hours 1 minute' END)
);
CREATE INDEX discovery_provider_result_item_domain_idx ON public.discovery_provider_result_item (workspace_id, run_id, domain);
CREATE INDEX discovery_provider_result_item_origin_idx ON public.discovery_provider_result_item (workspace_id, run_id, source_origin);
CREATE INDEX discovery_provider_result_item_expires_idx ON public.discovery_provider_result_item (expires_at);

-- Exact first-query attribution recorded with legacy materialization. Survives diagnostic expiry
-- and stores only tenant-scoped company/run identifiers and accounting dimensions.
CREATE TABLE public.discovery_source_company_attribution (
  workspace_id uuid NOT NULL,
  run_id uuid NOT NULL,
  canonical_company_id uuid NOT NULL,
  provider_key varchar(128) NOT NULL,
  query_key char(64) NOT NULL,
  query_ordinal integer NOT NULL,
  record_index integer NOT NULL,
  created_company boolean NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT discovery_source_company_attribution_pkey PRIMARY KEY (workspace_id, run_id, canonical_company_id),
  CONSTRAINT discovery_source_company_attribution_run_fkey FOREIGN KEY (workspace_id, run_id)
    REFERENCES public.discovery_run (workspace_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT discovery_source_company_attribution_company_fkey FOREIGN KEY (workspace_id, canonical_company_id)
    REFERENCES public.canonical_company (workspace_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX discovery_source_company_attribution_company_idx
  ON public.discovery_source_company_attribution (workspace_id, canonical_company_id, created_at);

ALTER TABLE public.discovery_provider_result_capture ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovery_provider_result_capture FORCE ROW LEVEL SECURITY;
CREATE POLICY discovery_provider_result_capture_read ON public.discovery_provider_result_capture FOR SELECT
  USING (workspace_id = public.current_workspace_id() AND expires_at > statement_timestamp());
CREATE POLICY discovery_provider_result_capture_insert ON public.discovery_provider_result_capture FOR INSERT
  WITH CHECK (workspace_id = public.current_workspace_id());
ALTER TABLE public.discovery_provider_result_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovery_provider_result_item FORCE ROW LEVEL SECURITY;
CREATE POLICY discovery_provider_result_item_read ON public.discovery_provider_result_item FOR SELECT
  USING (workspace_id = public.current_workspace_id() AND expires_at > statement_timestamp());
CREATE POLICY discovery_provider_result_item_insert ON public.discovery_provider_result_item FOR INSERT
  WITH CHECK (workspace_id = public.current_workspace_id());
ALTER TABLE public.discovery_source_company_attribution ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.discovery_source_company_attribution FORCE ROW LEVEL SECURITY;
CREATE POLICY discovery_source_company_attribution_tenant ON public.discovery_source_company_attribution
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
GRANT SELECT, INSERT ON public.discovery_provider_result_capture, public.discovery_provider_result_item,
  public.discovery_source_company_attribution TO app_user;

-- Same restricted expiry-only worker entry point as the HTTP cache maintenance.
CREATE FUNCTION public.purge_expired_discovery_provider_results_v1(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE deleted integer;
DECLARE early_items integer;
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
  RETURN greatest(deleted, early_items);
END;
$$;
REVOKE ALL ON FUNCTION public.purge_expired_discovery_provider_results_v1(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_expired_discovery_provider_results_v1(integer) TO app_user;

-- Project the current human decision over existing ledger dimensions. An early accept is
-- visible as soon as the run's ledger commits. One lead/ICP is credited to one source.
CREATE VIEW public.discovery_source_adopted_yield WITH (security_invoker = true) AS
WITH latest_decision AS (
  SELECT DISTINCT ON (workspace_id, lead_id) workspace_id, lead_id, action
  FROM public.lead_decision
  ORDER BY workspace_id, lead_id, created_at DESC, id DESC
), accepted AS (
  SELECT l.workspace_id, l.icp_id, l.canonical_company_id, min(d.created_at) AS first_accepted_at
  FROM public.lead l
  JOIN latest_decision latest ON latest.workspace_id = l.workspace_id AND latest.lead_id = l.id AND latest.action = 'accept'
  JOIN public.lead_decision d ON d.workspace_id = l.workspace_id AND d.lead_id = l.id AND d.action = 'accept'
  WHERE l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED')
  GROUP BY l.workspace_id, l.icp_id, l.canonical_company_id
), first_source AS (
  SELECT a.workspace_id, source.run_id, source.provider_key, source.query_key
  FROM accepted a
  CROSS JOIN LATERAL (
    SELECT s.run_id, s.provider_key, s.query_key
    FROM (
      SELECT workspace_id, run_id, provider_key, query_key, query_ordinal, record_index, created_at
      FROM public.discovery_source_company_attribution
      WHERE workspace_id = a.workspace_id AND canonical_company_id = a.canonical_company_id
      UNION ALL
      SELECT workspace_id, run_id, provider_key, query_key, query_ordinal, record_index, created_at
      FROM public.discovery_company_materialization_outcome
      WHERE workspace_id = a.workspace_id AND canonical_company_id = a.canonical_company_id
        AND outcome = 'CANONICALIZED'
    ) s
    JOIN public.discovery_run r ON r.workspace_id = s.workspace_id AND r.id = s.run_id AND r.icp_id = a.icp_id
    JOIN public.source_yield_ledger y ON (y.workspace_id, y.run_id, y.provider_key, y.query_key)
      = (s.workspace_id, s.run_id, s.provider_key, s.query_key)
    WHERE s.created_at <= a.first_accepted_at AT TIME ZONE 'UTC'
    ORDER BY r.created_at, s.query_ordinal, s.record_index, s.provider_key, s.run_id
    LIMIT 1
  ) source
), counts AS (
  SELECT workspace_id, run_id, provider_key, query_key, count(*) AS adopted_count
  FROM first_source
  GROUP BY workspace_id, run_id, provider_key, query_key
)
SELECT l.workspace_id, l.run_id, l.provider_key, l.query_key, l.computed_at,
  coalesce(c.adopted_count, 0::bigint) AS adopted_count
FROM public.source_yield_ledger l
LEFT JOIN counts c USING (workspace_id, run_id, provider_key, query_key);
GRANT SELECT ON public.discovery_source_adopted_yield TO app_user;

COMMIT;
