BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

ALTER TABLE public.outreach_outcome_receipt
  ADD COLUMN source_contract_version integer NOT NULL DEFAULT 2,
  ADD COLUMN ingestion_kind text NOT NULL DEFAULT 'v2_http',
  ADD COLUMN legacy_time_status text;

ALTER TABLE public.outreach_outcome_receipt DROP CONSTRAINT outreach_outcome_receipt_shape_check,
  ADD CONSTRAINT outreach_outcome_receipt_shape_check CHECK ((
    (source_contract_version = 2 AND ingestion_kind = 'v2_http' AND legacy_time_status IS NULL AND (
    (
      erased_at IS NULL AND
      num_nonnulls(event_type, source_category, actor_kind, workspace_class_version, producer_code,
        occurred_at, recorded_at, received_at, source_digest, context, evidence_refs, details,
        change_kind, learning_state, lead_id, icp_id, buyer_company_id, qualification_event_id) = 18 AND
      source_category IN ('system_observed', 'seller_confirmed', 'test_or_demo') AND
      actor_kind IN ('user', 'service') AND workspace_class_version > 0 AND
      learning_state = CASE WHEN source_category = 'test_or_demo' THEN 'excluded_test' ELSE 'held' END AND
      octet_length(source_digest) = 32 AND
      corrects_event_id IS DISTINCT FROM event_id AND causal_event_id IS DISTINCT FROM event_id AND
      ((change_kind = 'original' AND corrects_event_id IS NULL AND correction_reason IS NULL) OR
        (change_kind IN ('replace', 'retract') AND corrects_event_id IS NOT NULL AND correction_reason IS NOT NULL))
    ) OR (
      erased_at IS NOT NULL AND
      num_nonnulls(event_type, source_category, actor_kind, workspace_class_version, producer_code,
        occurred_at, recorded_at, received_at, source_digest, context, evidence_refs, details,
        change_kind, correction_reason, corrects_event_id, causal_event_id, learning_state,
        lead_id, icp_id, buyer_company_id, contact_id, contact_point_id, company_channel_ref,
        qualification_event_id) = 0
    )
    )) OR
    (source_contract_version = 1 AND ingestion_kind = 'legacy_import' AND (
      (erased_at IS NULL AND source_category = 'test_or_demo' AND learning_state = 'excluded_test'
       AND event_type IN ('opportunity_created','outreach_reply_positive')
       AND lead_id IS NOT NULL AND icp_id IS NOT NULL AND buyer_company_id IS NOT NULL
       AND received_at IS NOT NULL AND octet_length(source_digest) = 32
       AND legacy_time_status = CASE WHEN occurred_at IS NULL OR recorded_at IS NULL THEN 'legacy_unknown' ELSE 'known' END
       AND num_nonnulls(context, evidence_refs, details, actor_kind, workspace_class_version, producer_code,
         change_kind, correction_reason, corrects_event_id, causal_event_id, contact_id, contact_point_id,
         company_channel_ref, qualification_event_id) = 0)
      OR (erased_at IS NOT NULL AND legacy_time_status IS NULL AND num_nonnulls(event_type, source_category, actor_kind, workspace_class_version,
        producer_code, occurred_at, recorded_at, received_at, source_digest, context, evidence_refs, details,
        change_kind, correction_reason, corrects_event_id, causal_event_id, learning_state, lead_id, icp_id,
        buyer_company_id, contact_id, contact_point_id, company_channel_ref, qualification_event_id) = 0)
    ))
  ) IS TRUE) NOT VALID;
-- Extend the existing DSR update atomically with the new tombstone constraint.
DO $install_erase$
DECLARE
  body text := pg_get_functiondef('public.erase_outreach_outcome_receipts_v1(uuid,text,uuid)'::regprocedure);
  anchor text := 'qualification_event_id = NULL, erased_at = clock_timestamp()';
BEGIN
  IF position(anchor IN body) = 0 THEN RAISE EXCEPTION 'missing receipt erasure anchor'; END IF;
  EXECUTE replace(body, anchor, 'legacy_time_status = NULL, ' || anchor);
END $install_erase$;

CREATE POLICY outreach_http_insert_only ON public.outreach_outcome_receipt AS RESTRICTIVE FOR INSERT TO app_user
  WITH CHECK (source_contract_version = 2 AND ingestion_kind = 'v2_http');
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.outreach_outcome_receipt VALIDATE CONSTRAINT outreach_outcome_receipt_shape_check;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

CREATE TABLE public.outreach_learning_repair (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  repair_id uuid NOT NULL,
  icp_id uuid NOT NULL,
  projection_version integer NOT NULL CHECK (projection_version > 0),
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  before_digest text NOT NULL CHECK (before_digest ~ '^[0-9a-f]{64}$'),
  after_digest text NOT NULL CHECK (after_digest ~ '^[0-9a-f]{64}$'),
  before_projection jsonb NOT NULL,
  isolated_fields text[] NOT NULL,
  query_family text NOT NULL,
  classified_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id,repair_id)
);
CREATE TABLE public.outreach_legacy_outcome_link (
  workspace_id uuid NOT NULL,
  outbox_event_id uuid NOT NULL,
  business_key text NOT NULL,
  event_id uuid NOT NULL,
  lead_outcome_id uuid,
  episode_id uuid,
  source_category text NOT NULL CHECK (source_category = 'test_or_demo'),
  eligible boolean NOT NULL CHECK (NOT eligible),
  decision_code text NOT NULL CHECK (decision_code = 'excluded_test'),
  classified_at timestamptz(3) NOT NULL DEFAULT now(),
  repair_id uuid NOT NULL,
  PRIMARY KEY (workspace_id,outbox_event_id),
  UNIQUE (workspace_id,business_key), UNIQUE (workspace_id,event_id),
  UNIQUE (workspace_id,lead_outcome_id), UNIQUE (workspace_id,episode_id),
  FOREIGN KEY (workspace_id,event_id) REFERENCES public.outreach_outcome_receipt(workspace_id,event_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (workspace_id,repair_id) REFERENCES public.outreach_learning_repair(workspace_id,repair_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- Validate old identities without taking index-building locks on historical tables.
CREATE FUNCTION public.validate_legacy_outcome_link() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.outbox_event e
    JOIN public.outreach_outcome_receipt r ON (r.workspace_id,r.event_id)=(NEW.workspace_id,NEW.event_id)
    JOIN public.outreach_learning_repair b ON (b.workspace_id,b.repair_id)=(NEW.workspace_id,NEW.repair_id)
    WHERE e.workspace_id=NEW.workspace_id AND e.event_id=NEW.outbox_event_id
      AND e.event_type='OutreachOutcomeRecorded' AND e.aggregate_type='ICP'
      AND e.aggregate_id=b.icp_id::text AND e.payload->>'icpId'=b.icp_id::text
      AND r.icp_id=b.icp_id AND r.source_contract_version=1 AND r.learning_state='excluded_test'
      AND e.payload->>'leadId'=r.lead_id::text AND e.payload->>'eventType'=r.event_type
      AND e.payload->>'eventId'=NEW.business_key
      AND (NEW.episode_id IS NULL OR EXISTS (SELECT 1 FROM public.mem_run_episode m
        WHERE m.workspace_id=e.workspace_id AND m.id=NEW.episode_id AND m.source_event_id=e.event_id
          AND m.workflow_type='outreach_feedback'))
      AND (NEW.lead_outcome_id IS NULL OR EXISTS (SELECT 1 FROM public.lead_outcome l
        WHERE l.workspace_id=e.workspace_id AND l.id=NEW.lead_outcome_id AND l.lead_id=r.lead_id
          AND right(l.note,length(NEW.business_key)+8)='eventId=' || NEW.business_key))
  ) THEN RAISE EXCEPTION 'legacy outcome reference mismatch'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_legacy_outcome_link() FROM PUBLIC;
CREATE TRIGGER validate_legacy_outcome_link BEFORE INSERT OR UPDATE ON public.outreach_legacy_outcome_link
  FOR EACH ROW EXECUTE FUNCTION public.validate_legacy_outcome_link();

ALTER TABLE public.outreach_learning_repair ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_learning_repair FORCE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_legacy_outcome_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_legacy_outcome_link FORCE ROW LEVEL SECURITY;
CREATE POLICY repair_tenant ON public.outreach_learning_repair
  USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
CREATE POLICY legacy_link_tenant ON public.outreach_legacy_outcome_link
  USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
REVOKE ALL ON public.outreach_learning_repair, public.outreach_legacy_outcome_link FROM PUBLIC, app_user;
GRANT SELECT ON public.outreach_legacy_outcome_link TO app_user;
GRANT SELECT (workspace_id,icp_id,query_family,isolated_fields) ON public.outreach_learning_repair TO app_user;

CREATE VIEW public.v_effective_outreach_episode WITH (security_invoker=true) AS
  SELECT m.* FROM public.mem_run_episode m WHERE NOT EXISTS (
    SELECT 1 FROM public.outreach_legacy_outcome_link l
    WHERE l.workspace_id=m.workspace_id AND l.episode_id=m.id AND NOT l.eligible);
CREATE VIEW public.v_effective_lead_outcome WITH (security_invoker=true) AS
  SELECT o.* FROM public.lead_outcome o WHERE NOT EXISTS (
    SELECT 1 FROM public.outreach_legacy_outcome_link l
    WHERE l.workspace_id=o.workspace_id AND l.lead_outcome_id=o.id AND NOT l.eligible);
REVOKE ALL ON public.v_effective_outreach_episode, public.v_effective_lead_outcome FROM PUBLIC, app_user;
GRANT SELECT ON public.v_effective_outreach_episode, public.v_effective_lead_outcome TO app_user;

DO $install$
DECLARE
  body text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public.outreach_outcome_receipt WHERE workspace_id = p_workspace_id;';
BEGIN
  IF position(anchor IN body)=0 THEN RAISE EXCEPTION 'missing receipt purge anchor'; END IF;
  EXECUTE replace(body, anchor, $steps$  DELETE FROM public.outreach_legacy_outcome_link WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('outreach_legacy_outcome_link',v_rows);
  END IF;
  DELETE FROM public.outreach_learning_repair WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('outreach_learning_repair',v_rows);
  END IF;
$steps$ || anchor);
END $install$;
COMMIT;
