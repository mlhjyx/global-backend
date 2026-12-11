BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.directory_scan_state (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  seller_profile_id uuid NOT NULL,
  seller_version integer NOT NULL CHECK (seller_version > 0),
  intent_digest char(64) NOT NULL CHECK (intent_digest ~ '^[0-9a-f]{64}$'),
  source_policy_id uuid NOT NULL,
  source_revision char(64) NOT NULL CHECK (source_revision ~ '^[0-9a-f]{64}$'),
  directory_scope char(64) NOT NULL CHECK (directory_scope ~ '^[0-9a-f]{64}$'),
  generation integer NOT NULL CHECK (generation > 0),
  lease_workspace_id uuid,
  lease_operation_id uuid,
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_until timestamptz,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT directory_scan_scope_generation_key UNIQUE
    (workspace_id, seller_profile_id, seller_version, intent_digest, source_policy_id, source_revision, directory_scope, generation),
  CONSTRAINT directory_scan_seller_fkey FOREIGN KEY (seller_profile_id, workspace_id)
    REFERENCES public.company_profile (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT directory_scan_source_policy_fkey FOREIGN KEY (source_policy_id)
    REFERENCES public.source_policy (id) ON DELETE CASCADE,
  CONSTRAINT directory_scan_lease_operation_fkey FOREIGN KEY (lease_workspace_id, lease_operation_id)
    REFERENCES public.execution_operation (workspace_id, id) ON DELETE SET NULL,
  CHECK (num_nonnulls(lease_workspace_id, lease_operation_id) IN (0, 2)
    AND (lease_workspace_id IS NULL OR lease_workspace_id = workspace_id)),
  CHECK (lease_operation_id IS NULL OR (lease_until IS NOT NULL AND lease_until <= expires_at)),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '336 hours')
);
CREATE UNIQUE INDEX directory_scan_active_scope_idx ON public.directory_scan_state
  (workspace_id, seller_profile_id, seller_version, intent_digest, source_policy_id, source_revision, directory_scope)
  WHERE closed_at IS NULL;
CREATE INDEX directory_scan_expires_idx ON public.directory_scan_state (expires_at);

CREATE TABLE public.directory_scan_page (
  workspace_id uuid NOT NULL,
  scan_id uuid NOT NULL,
  page_key char(64) NOT NULL CHECK (page_key ~ '^[0-9a-f]{64}$'),
  page_digest char(64) NOT NULL CHECK (page_digest ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, scan_id, page_key),
  CONSTRAINT directory_scan_page_scan_fkey FOREIGN KEY (workspace_id, scan_id)
    REFERENCES public.directory_scan_state (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE public.directory_scan_member (
  workspace_id uuid NOT NULL,
  scan_id uuid NOT NULL,
  page_key char(64) NOT NULL,
  page_digest char(64) NOT NULL CHECK (page_digest ~ '^[0-9a-f]{64}$'),
  card_ordinal integer NOT NULL CHECK (card_ordinal BETWEEN 1 AND 100),
  card_key char(64) NOT NULL CHECK (card_key ~ '^[0-9a-f]{64}$'),
  card_digest char(64) NOT NULL CHECK (card_digest ~ '^[0-9a-f]{64}$'),
  acked_operation_id uuid,
  raw_record_id uuid,
  ack_expires_at timestamptz,
  PRIMARY KEY (workspace_id, scan_id, page_key, page_digest, card_ordinal),
  CONSTRAINT directory_scan_member_card_key UNIQUE (workspace_id, scan_id, page_key, page_digest, card_key),
  CONSTRAINT directory_scan_member_page_fkey FOREIGN KEY (workspace_id, scan_id, page_key)
    REFERENCES public.directory_scan_page (workspace_id, scan_id, page_key) ON DELETE CASCADE,
  CONSTRAINT directory_scan_member_operation_fkey FOREIGN KEY (workspace_id, acked_operation_id)
    REFERENCES public.execution_operation (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT directory_scan_member_raw_fkey FOREIGN KEY (workspace_id, raw_record_id)
    REFERENCES public.raw_source_record (workspace_id, id) ON DELETE CASCADE,
  CHECK (num_nonnulls(acked_operation_id, raw_record_id, ack_expires_at) IN (0, 3))
);
CREATE INDEX directory_scan_member_raw_idx ON public.directory_scan_member (workspace_id, raw_record_id);

ALTER TABLE public.directory_scan_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_scan_state FORCE ROW LEVEL SECURITY;
ALTER TABLE public.directory_scan_page ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_scan_page FORCE ROW LEVEL SECURITY;
ALTER TABLE public.directory_scan_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.directory_scan_member FORCE ROW LEVEL SECURITY;
CREATE POLICY directory_scan_state_tenant ON public.directory_scan_state
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY directory_scan_page_tenant ON public.directory_scan_page
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
CREATE POLICY directory_scan_member_tenant ON public.directory_scan_member
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.directory_scan_state, public.directory_scan_page, public.directory_scan_member FROM PUBLIC, app_user;

CREATE FUNCTION public.directory_policy_revision_v1(p_policy public.source_policy)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN (p_policy).review_status = 'APPROVED' AND (p_policy).retention_days > 0
    AND CASE WHEN jsonb_typeof((p_policy).allowed_purpose) = 'array' THEN
      (p_policy).allowed_purpose ? 'discovery'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements((p_policy).allowed_purpose) AS value
                      WHERE jsonb_typeof(value) <> 'string')
    ELSE false END
  THEN encode(public.digest(jsonb_build_array(
    (p_policy).id, (p_policy).domain, (p_policy).source_type, (p_policy).access_mode,
    (p_policy).allowed_paths, (p_policy).disallowed_paths, (p_policy).robots_status,
    (p_policy).terms_status, (p_policy).personal_data, (p_policy).allowed_purpose,
    (p_policy).crawl_delay_ms, (p_policy).retention_days, (p_policy).review_status,
    (p_policy).updated_at
  )::text, 'sha256'), 'hex') END;
$$;

CREATE FUNCTION public.directory_scan_workspace_v1()
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE w uuid := public.current_workspace_id();
BEGIN
  IF session_user IS DISTINCT FROM 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none' OR w IS NULL THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_ACCESS_DENIED' USING ERRCODE = '42501';
  END IF;
  RETURN w;
END;
$$;

CREATE FUNCTION public.claim_directory_scan_v1(
  p_seller uuid, p_seller_version integer, p_intent text, p_policy uuid, p_revision text, p_directory text,
  p_generation integer, p_operation uuid, p_lease_seconds integer
)
RETURNS TABLE (scan_id uuid, lease_epoch bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE w uuid := public.directory_scan_workspace_v1();
DECLARE source public.source_policy%ROWTYPE;
DECLARE scan public.directory_scan_state%ROWTYPE;
DECLARE at_time timestamptz := clock_timestamp();
BEGIN
  IF p_generation IS NULL OR p_generation < 1 OR p_seller_version IS NULL OR p_seller_version < 1
     OR coalesce(p_intent, '') !~ '^[0-9a-f]{64}$'
     OR coalesce(p_revision, '') !~ '^[0-9a-f]{64}$'
     OR coalesce(p_directory, '') !~ '^[0-9a-f]{64}$'
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 900 THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.execution_operation op
    JOIN public.discovery_run run ON (run.workspace_id, run.id) = (op.workspace_id, op.subject_id)
    JOIN public.icp_definition icp ON (icp.workspace_id, icp.id) = (run.workspace_id, run.icp_id)
    JOIN public.company_profile seller ON (seller.workspace_id, seller.id) = (icp.workspace_id, icp.company_id)
    WHERE op.workspace_id = w AND op.id = p_operation AND op.producer = 'discovery.execute_query'
      AND op.state = 'IN_FLIGHT' AND op.attempt_id = run.id
      AND run.execution_contract_version = 4 AND run.status = 'RUNNING'
      AND seller.id = p_seller AND seller.version = p_seller_version AND seller.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_OPERATION_NOT_ELIGIBLE' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO source FROM public.source_policy WHERE id = p_policy FOR SHARE;
  IF NOT FOUND OR public.directory_policy_revision_v1(source) IS DISTINCT FROM p_revision THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_POLICY_CHANGED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.company_profile seller WHERE seller.workspace_id = w
    AND seller.id = p_seller AND seller.version = p_seller_version AND seller.deleted_at IS NULL FOR SHARE) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_SELLER_CHANGED' USING ERRCODE = '42501';
  END IF;

  UPDATE public.directory_scan_state s SET closed_at = at_time, lease_workspace_id = NULL,
    lease_operation_id = NULL, lease_until = NULL
    WHERE (s.workspace_id, s.seller_profile_id, s.seller_version, s.intent_digest, s.source_policy_id,
           s.source_revision, s.directory_scope) = (w, p_seller, p_seller_version, p_intent, p_policy, p_revision, p_directory)
      AND s.closed_at IS NULL AND s.expires_at <= at_time;
  INSERT INTO public.directory_scan_state (workspace_id, seller_profile_id, seller_version, intent_digest, source_policy_id,
    source_revision, directory_scope, generation, created_at, expires_at)
  VALUES (w, p_seller, p_seller_version, p_intent, p_policy, p_revision, p_directory, p_generation, at_time,
    at_time + make_interval(hours => 24 * least(source.retention_days, 14)))
  ON CONFLICT DO NOTHING;
  SELECT * INTO scan FROM public.directory_scan_state s
    WHERE (s.workspace_id, s.seller_profile_id, s.seller_version, s.intent_digest, s.source_policy_id,
           s.source_revision, s.directory_scope, s.generation) =
          (w, p_seller, p_seller_version, p_intent, p_policy, p_revision, p_directory, p_generation)
    FOR UPDATE;
  at_time := clock_timestamp();
  IF NOT FOUND OR scan.closed_at IS NOT NULL OR scan.expires_at <= at_time THEN RETURN; END IF;
  IF scan.lease_operation_id IS NOT NULL AND scan.lease_until > at_time THEN
    IF scan.lease_operation_id = p_operation THEN RETURN QUERY SELECT scan.id, scan.lease_epoch; END IF;
    RETURN;
  END IF;
  RETURN QUERY UPDATE public.directory_scan_state s
    SET lease_workspace_id = w, lease_operation_id = p_operation, lease_epoch = s.lease_epoch + 1,
      lease_until = least(scan.expires_at, at_time + make_interval(secs => p_lease_seconds))
    WHERE s.workspace_id = w AND s.id = scan.id
    RETURNING s.id, s.lease_epoch;
END;
$$;

CREATE FUNCTION public.require_directory_scan_lease_v1(p_scan uuid, p_epoch bigint, p_operation uuid)
RETURNS public.directory_scan_state LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE w uuid := public.directory_scan_workspace_v1();
DECLARE scan public.directory_scan_state%ROWTYPE;
DECLARE source public.source_policy%ROWTYPE;
BEGIN
  -- Source and seller are locked before the scan row, in the same order as claim.
  SELECT * INTO scan FROM public.directory_scan_state
    WHERE workspace_id = w AND id = p_scan;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_LEASE_STALE' USING ERRCODE = '40001';
  END IF;
  SELECT * INTO source FROM public.source_policy WHERE id = scan.source_policy_id FOR SHARE;
  IF NOT FOUND OR public.directory_policy_revision_v1(source) IS DISTINCT FROM scan.source_revision::text THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_POLICY_CHANGED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.company_profile seller
    WHERE seller.workspace_id = w AND seller.id = scan.seller_profile_id
      AND seller.version = scan.seller_version AND seller.deleted_at IS NULL FOR SHARE) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_SELLER_CHANGED' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO scan FROM public.directory_scan_state
    WHERE workspace_id = w AND id = p_scan FOR UPDATE;
  IF NOT FOUND OR scan.lease_operation_id IS DISTINCT FROM p_operation OR p_operation IS NULL
    OR scan.lease_epoch IS DISTINCT FROM p_epoch OR scan.lease_until <= clock_timestamp()
    OR scan.expires_at <= clock_timestamp() OR scan.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_LEASE_STALE' USING ERRCODE = '40001';
  END IF;
  RETURN scan;
END;
$$;

CREATE FUNCTION public.observe_directory_scan_page_v1(
  p_scan uuid, p_epoch bigint, p_operation uuid, p_page_key text, p_expected_digest text,
  p_digest text, p_cards jsonb
)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE scan public.directory_scan_state%ROWTYPE := public.require_directory_scan_lease_v1(p_scan, p_epoch, p_operation);
DECLARE previous text;
BEGIN
  IF coalesce(p_page_key, '') !~ '^[0-9a-f]{64}$' OR coalesce(p_digest, '') !~ '^[0-9a-f]{64}$'
    OR (p_expected_digest IS NOT NULL AND p_expected_digest !~ '^[0-9a-f]{64}$')
    OR jsonb_typeof(p_cards) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_PAGE_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_cards) NOT BETWEEN 1 AND 100
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_cards) AS card
      WHERE CASE WHEN jsonb_typeof(card) <> 'object' THEN true
      ELSE card - ARRAY['key','digest'] <> '{}'::jsonb
        OR coalesce(card->>'key', '') !~ '^[0-9a-f]{64}$' OR coalesce(card->>'digest', '') !~ '^[0-9a-f]{64}$' END)
    OR jsonb_array_length(p_cards) <> (SELECT count(DISTINCT card->>'key') FROM jsonb_array_elements(p_cards) AS card) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_CARD_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT s.page_digest INTO previous FROM public.directory_scan_page s
    WHERE (s.workspace_id,s.scan_id,s.page_key) = (scan.workspace_id,scan.id,p_page_key);
  IF previous IS DISTINCT FROM p_digest AND previous IS DISTINCT FROM p_expected_digest THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_PAGE_SNAPSHOT_STALE' USING ERRCODE = '40001';
  END IF;
  INSERT INTO public.directory_scan_page (workspace_id,scan_id,page_key,page_digest,observed_at)
  VALUES (scan.workspace_id,scan.id,p_page_key,p_digest,clock_timestamp())
  ON CONFLICT (workspace_id,scan_id,page_key) DO UPDATE
    SET page_digest = EXCLUDED.page_digest, observed_at = EXCLUDED.observed_at;
  INSERT INTO public.directory_scan_member (workspace_id,scan_id,page_key,page_digest,card_ordinal,card_key,card_digest)
  SELECT scan.workspace_id,scan.id,p_page_key,p_digest,ordinal,card->>'key',card->>'digest'
  FROM jsonb_array_elements(p_cards) WITH ORDINALITY AS rows(card, ordinal)
  ON CONFLICT (workspace_id,scan_id,page_key,page_digest,card_ordinal) DO NOTHING;
  IF EXISTS (
    SELECT 1 FROM public.directory_scan_member m
    LEFT JOIN jsonb_array_elements(p_cards) WITH ORDINALITY AS rows(card, ordinal) ON ordinal = m.card_ordinal
    WHERE (m.workspace_id,m.scan_id,m.page_key,m.page_digest) = (scan.workspace_id,scan.id,p_page_key,p_digest)
      AND (m.card_key::text IS DISTINCT FROM rows.card->>'key' OR m.card_digest::text IS DISTINCT FROM rows.card->>'digest')
  ) THEN RAISE EXCEPTION 'DIRECTORY_SCAN_PAGE_SNAPSHOT_MISMATCH' USING ERRCODE = '23514'; END IF;
  RETURN jsonb_array_length(p_cards);
END;
$$;

CREATE FUNCTION public.directory_scan_ack_cells_v1(p_workspace uuid, p_operation uuid, p_policy uuid)
RETURNS TABLE (page_key text, page_digest text, card_key text, card_digest text, raw_id uuid, proof_expires_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT DISTINCT coalesce(nullif(page.receipt->>'canonicalPageKey',''), page.receipt->>'pageKey'),
    item.directory_evidence->>'pageDigest', item.directory_evidence->>'cardKey', item.directory_evidence->>'cardDigest',
    raw.id, least(page.expires_at,item.expires_at,raw.expires_at)
  FROM public.execution_operation op
  JOIN public.execution_domain_ack ack ON (ack.operation_workspace_id,ack.operation_id) = (op.workspace_id,op.id)
    AND ack.operation_key = op.operation_key AND ack.result_digest = op.result_digest AND ack.result_schema = op.result_schema
    AND ack.consumer = 'DiscoveryActivities.executeQuery' AND ack.domain_aggregate_type = 'DiscoveryRun'
  JOIN public.discovery_provider_result_item item ON (item.workspace_id,item.run_id) = (op.workspace_id,op.subject_id)
    AND item.query_ordinal::text = op.result_json#>>'{receipt,queryOrdinal}'
  JOIN public.directory_page_attempt page
    ON (page.workspace_id,page.run_id,page.query_ordinal,page.page_ordinal) =
       (item.workspace_id,item.run_id,item.query_ordinal,item.request_ordinal)
    AND page.attempt_id::text = op.result_json#>>'{directoryEvidence,attemptId}'
    AND item.directory_evidence->>'attemptId' = page.attempt_id::text
  JOIN public.raw_source_record raw
    ON (raw.workspace_id,raw.run_id,raw.id,raw.provider_key,raw.directory_query_operation_id) =
       (item.workspace_id,item.run_id,item.raw_record_id,item.provider_key,op.id)
  WHERE op.workspace_id = p_workspace AND op.id = p_operation AND op.producer = 'discovery.execute_query'
    AND op.state = 'SUCCEEDED' AND op.result_schema = 'discovery-query-receipt/v1'
    AND item.provider_key = 'directory' AND item.raw_inserted AND raw.ingest_status = 'ACCEPTED'
    AND raw.content_hash = item.directory_evidence->>'pageDigest'
    AND item.directory_evidence->>'method' = 'deterministic' AND item.directory_evidence->>'sourcePolicyId' = p_policy::text
    AND item.directory_evidence->'failedClauses' = '[]'::jsonb
    AND page.receipt#>>'{fetch,status}' = 'page' AND NOT page.receipt ? 'batchFailure'
    AND least(page.expires_at,item.expires_at,raw.expires_at) > statement_timestamp();
$$;

CREATE FUNCTION public.confirm_directory_scan_v1(p_scan uuid, p_epoch bigint, p_operation uuid, p_pages jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE scan public.directory_scan_state%ROWTYPE := public.require_directory_scan_lease_v1(p_scan,p_epoch,p_operation);
DECLARE confirmed integer;
BEGIN
  IF jsonb_typeof(p_pages) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_CONFIRMATION_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_pages) > 128 OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_pages) AS p
    WHERE CASE WHEN jsonb_typeof(p) <> 'object' THEN true ELSE p - ARRAY['key','digest'] <> '{}'::jsonb
      OR coalesce(p->>'key','') !~ '^[0-9a-f]{64}$' OR coalesce(p->>'digest','') !~ '^[0-9a-f]{64}$' END)
    OR jsonb_array_length(p_pages) <> (SELECT count(DISTINCT p->>'key') FROM jsonb_array_elements(p_pages) AS p) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_CONFIRMATION_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.execution_operation op JOIN public.execution_domain_ack a
      ON (a.operation_workspace_id,a.operation_id) = (op.workspace_id,op.id)
      AND a.operation_key = op.operation_key AND a.result_digest = op.result_digest AND a.result_schema = op.result_schema
    WHERE op.workspace_id = scan.workspace_id AND op.id = p_operation AND op.producer = 'discovery.execute_query'
      AND op.state = 'SUCCEEDED' AND op.result_schema = 'discovery-query-receipt/v1'
      AND a.consumer = 'DiscoveryActivities.executeQuery' AND a.domain_aggregate_type = 'DiscoveryRun'
  ) THEN RAISE EXCEPTION 'DIRECTORY_SCAN_QUERY_ACK_REQUIRED' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_pages) AS p WHERE NOT EXISTS (
    SELECT 1 FROM public.directory_scan_page s
    WHERE (s.workspace_id,s.scan_id,s.page_key,s.page_digest) = (scan.workspace_id,scan.id,p->>'key',p->>'digest')
  )) THEN RAISE EXCEPTION 'DIRECTORY_SCAN_PAGE_SNAPSHOT_STALE' USING ERRCODE = '40001'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.directory_scan_ack_cells_v1(scan.workspace_id,p_operation,scan.source_policy_id) cell
    JOIN jsonb_array_elements(p_pages) AS p ON p->>'key' = cell.page_key
    WHERE NOT EXISTS (SELECT 1 FROM public.directory_scan_member m
      WHERE (m.workspace_id,m.scan_id,m.page_key,m.page_digest,m.card_key,m.card_digest) =
        (scan.workspace_id,scan.id,cell.page_key,cell.page_digest,cell.card_key,cell.card_digest)
        AND m.page_digest = p->>'digest')
  ) THEN RAISE EXCEPTION 'DIRECTORY_SCAN_ACK_SNAPSHOT_MISMATCH' USING ERRCODE = '40001'; END IF;
  UPDATE public.directory_scan_member m
    SET acked_operation_id = p_operation, raw_record_id = cell.raw_id,
      ack_expires_at = least(cell.proof_expires_at,scan.expires_at)
    FROM public.directory_scan_ack_cells_v1(scan.workspace_id,p_operation,scan.source_policy_id) cell
    JOIN jsonb_array_elements(p_pages) AS p ON (p->>'key',p->>'digest') = (cell.page_key,cell.page_digest)
    WHERE (m.workspace_id,m.scan_id,m.page_key,m.page_digest,m.card_key,m.card_digest) =
      (scan.workspace_id,scan.id,cell.page_key,cell.page_digest,cell.card_key,cell.card_digest)
      AND (m.acked_operation_id IS NULL OR m.ack_expires_at <= statement_timestamp());
  GET DIAGNOSTICS confirmed = ROW_COUNT;
  UPDATE public.directory_scan_state SET lease_workspace_id = NULL, lease_operation_id = NULL, lease_until = NULL
    WHERE (workspace_id,id) = (scan.workspace_id,scan.id);
  RETURN confirmed;
END;
$$;

CREATE FUNCTION public.read_directory_scan_v1(p_scan uuid, p_epoch bigint, p_operation uuid)
RETURNS TABLE (page_key text, page_digest text, card_key text, card_digest text, acked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p.page_key::text,p.page_digest::text,m.card_key::text,m.card_digest::text,
    coalesce(m.ack_expires_at > statement_timestamp() AND raw.ingest_status = 'ACCEPTED'
      AND raw.expired_at IS NULL AND (raw.expires_at IS NULL OR raw.expires_at > statement_timestamp()),false)
  FROM public.directory_scan_state s
  JOIN public.source_policy policy ON policy.id = s.source_policy_id AND public.directory_policy_revision_v1(policy) = s.source_revision
  JOIN public.company_profile seller ON (seller.workspace_id,seller.id,seller.version) =
    (s.workspace_id,s.seller_profile_id,s.seller_version) AND seller.deleted_at IS NULL
  JOIN public.directory_scan_page p ON (p.workspace_id,p.scan_id) = (s.workspace_id,s.id)
  JOIN public.directory_scan_member m ON (m.workspace_id,m.scan_id,m.page_key,m.page_digest) =
    (p.workspace_id,p.scan_id,p.page_key,p.page_digest)
  LEFT JOIN public.raw_source_record raw ON (raw.workspace_id,raw.id) = (m.workspace_id,m.raw_record_id)
  WHERE s.workspace_id = public.directory_scan_workspace_v1() AND s.id = p_scan
    AND s.lease_operation_id = p_operation AND s.lease_epoch = p_epoch
    AND s.closed_at IS NULL AND s.lease_until > statement_timestamp() AND s.expires_at > statement_timestamp()
  ORDER BY p.page_key,m.card_ordinal;
$$;

REVOKE ALL ON FUNCTION public.directory_policy_revision_v1(public.source_policy),
  public.directory_scan_workspace_v1(), public.claim_directory_scan_v1(uuid,integer,text,uuid,text,text,integer,uuid,integer),
  public.require_directory_scan_lease_v1(uuid,bigint,uuid),
  public.observe_directory_scan_page_v1(uuid,bigint,uuid,text,text,text,jsonb),
  public.directory_scan_ack_cells_v1(uuid,uuid,uuid), public.confirm_directory_scan_v1(uuid,bigint,uuid,jsonb),
  public.read_directory_scan_v1(uuid,bigint,uuid) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.directory_policy_revision_v1(public.source_policy), public.directory_scan_workspace_v1(),
  public.claim_directory_scan_v1(uuid,integer,text,uuid,text,text,integer,uuid,integer),
  public.observe_directory_scan_page_v1(uuid,bigint,uuid,text,text,text,jsonb),
  public.confirm_directory_scan_v1(uuid,bigint,uuid,jsonb), public.read_directory_scan_v1(uuid,bigint,uuid) TO app_user;

-- The existing expiry job also deletes scan state once its source or seller changes.
DO $migration$
DECLARE definition text := pg_get_functiondef('public.purge_expired_discovery_provider_results_v1(integer)'::regprocedure);
DECLARE anchor text := '  RETURN greatest(deleted, early_items, directory_pages, card_details);';
DECLARE variables text := 'DECLARE directory_pages integer;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor)
    OR length(definition) - length(replace(definition, variables, '')) <> length(variables) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_EXPIRY_TARGET_MISMATCH';
  END IF;
  definition := replace(definition, variables, variables || E'\nDECLARE directory_scans integer;');
  EXECUTE replace(definition, anchor, $steps$  WITH due AS (
    SELECT s.workspace_id,s.id FROM public.directory_scan_state s
    WHERE s.expires_at <= statement_timestamp()
      OR NOT EXISTS (SELECT 1 FROM public.source_policy p WHERE p.id = s.source_policy_id
        AND public.directory_policy_revision_v1(p) = s.source_revision)
      OR NOT EXISTS (SELECT 1 FROM public.company_profile seller WHERE (seller.workspace_id,seller.id,seller.version) =
        (s.workspace_id,s.seller_profile_id,s.seller_version) AND seller.deleted_at IS NULL)
    ORDER BY s.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.directory_scan_state s USING due WHERE (s.workspace_id,s.id) = (due.workspace_id,due.id);
  GET DIAGNOSTICS directory_scans = ROW_COUNT;
  RETURN greatest(deleted, early_items, directory_pages, card_details, directory_scans);$steps$);
END;
$migration$;

DO $migration$
DECLARE definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
DECLARE anchor text := '  DELETE FROM public."raw_source_record" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'DIRECTORY_SCAN_PURGE_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public.directory_scan_member WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_member', v_rows); END IF;
  DELETE FROM public.directory_scan_page WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_page', v_rows); END IF;
  DELETE FROM public.directory_scan_state WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('directory_scan_state', v_rows); END IF;
$steps$ || anchor);
END;
$migration$;

-- Resolve the current generation using the same scope and expiry as the explicit claim.
CREATE FUNCTION public.claim_current_directory_scan_v1(
  p_seller uuid, p_seller_version integer, p_intent text, p_policy uuid, p_revision text, p_directory text,
  p_operation uuid, p_lease_seconds integer
)
RETURNS TABLE (scan_id uuid, lease_epoch bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE w uuid := public.directory_scan_workspace_v1();
DECLARE g integer;
BEGIN
  SELECT coalesce(max(s.generation) FILTER (WHERE s.closed_at IS NULL AND s.expires_at > clock_timestamp()),
    coalesce(max(s.generation), 0) + 1) INTO g
  FROM public.directory_scan_state s
  WHERE (s.workspace_id,s.seller_profile_id,s.seller_version,s.intent_digest,s.source_policy_id,
    s.source_revision,s.directory_scope) = (w,p_seller,p_seller_version,p_intent,p_policy,p_revision,p_directory);
  RETURN QUERY SELECT * FROM public.claim_directory_scan_v1(
    p_seller,p_seller_version,p_intent,p_policy,p_revision,p_directory,g,p_operation,p_lease_seconds
  );
END;
$$;
REVOKE ALL ON FUNCTION public.claim_current_directory_scan_v1(uuid,integer,text,uuid,text,text,uuid,integer)
  FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.claim_current_directory_scan_v1(uuid,integer,text,uuid,text,text,uuid,integer) TO app_user;

COMMIT;
