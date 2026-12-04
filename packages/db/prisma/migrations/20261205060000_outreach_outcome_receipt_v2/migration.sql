BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE public.outreach_outcome_receipt (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text,
  source_category text,
  actor_kind text,
  workspace_class_version integer,
  producer_code text,
  occurred_at timestamptz(6),
  recorded_at timestamptz(6),
  received_at timestamptz(3) DEFAULT clock_timestamp(),
  source_digest bytea,
  context jsonb,
  evidence_refs jsonb,
  details jsonb,
  change_kind text,
  correction_reason text,
  corrects_event_id uuid,
  causal_event_id uuid,
  learning_state text,
  lead_id uuid,
  icp_id uuid,
  buyer_company_id uuid,
  contact_id uuid,
  contact_point_id uuid,
  company_channel_ref uuid,
  qualification_event_id uuid,
  erased_at timestamptz(3),
  CONSTRAINT outreach_outcome_receipt_pkey PRIMARY KEY (id),
  CONSTRAINT outreach_outcome_receipt_workspace_id_id_key UNIQUE (workspace_id, id),
  CONSTRAINT outreach_outcome_receipt_workspace_id_event_id_key UNIQUE (workspace_id, event_id),
  CONSTRAINT outreach_outcome_receipt_workspace_id_fkey FOREIGN KEY (workspace_id)
    REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT outreach_outcome_receipt_corrects_fkey FOREIGN KEY (workspace_id, corrects_event_id)
    REFERENCES public.outreach_outcome_receipt(workspace_id, event_id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT outreach_outcome_receipt_causal_fkey FOREIGN KEY (workspace_id, causal_event_id)
    REFERENCES public.outreach_outcome_receipt(workspace_id, event_id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT outreach_outcome_receipt_shape_check CHECK (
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
  )
);

CREATE UNIQUE INDEX outreach_outcome_receipt_successor_key
  ON public.outreach_outcome_receipt (workspace_id, corrects_event_id) WHERE corrects_event_id IS NOT NULL;
CREATE INDEX outreach_outcome_receipt_learning_idx
  ON public.outreach_outcome_receipt (workspace_id, learning_state, received_at, id);
CREATE INDEX outreach_outcome_receipt_lead_idx
  ON public.outreach_outcome_receipt (workspace_id, lead_id, occurred_at);
CREATE INDEX outreach_outcome_receipt_icp_idx
  ON public.outreach_outcome_receipt (workspace_id, icp_id);
CREATE INDEX outreach_outcome_receipt_buyer_idx
  ON public.outreach_outcome_receipt (workspace_id, buyer_company_id);
CREATE INDEX outreach_outcome_receipt_contact_idx
  ON public.outreach_outcome_receipt (workspace_id, contact_id);
CREATE INDEX outreach_outcome_receipt_contact_point_idx
  ON public.outreach_outcome_receipt (workspace_id, contact_point_id);
CREATE INDEX outreach_outcome_receipt_qualification_idx
  ON public.outreach_outcome_receipt (workspace_id, qualification_event_id);
CREATE INDEX outreach_outcome_receipt_causal_idx
  ON public.outreach_outcome_receipt (workspace_id, causal_event_id);

-- Match a message across all receipts in one workspace. The recursive scan
-- always also filters by workspace_id.
CREATE INDEX outreach_outcome_receipt_evidence_idx
  ON public.outreach_outcome_receipt USING gin (evidence_refs jsonb_path_ops);

ALTER TABLE public.outreach_outcome_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_outcome_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY outreach_outcome_receipt_tenant_isolation ON public.outreach_outcome_receipt
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.outreach_outcome_receipt FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON TABLE public.outreach_outcome_receipt TO app_user;

-- Exact lookup after a reference has been physically erased. Random UUIDs
-- are represented by a domain-separated digest, with no mapping back to the
-- UUID and no link between a contact, its points, and its messages.
CREATE TABLE public.outreach_erased_subject_ref (
  workspace_id uuid NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('contact', 'contact_point', 'inbound_message')),
  subject_digest bytea NOT NULL CHECK (octet_length(subject_digest) = 32),
  CONSTRAINT outreach_erased_subject_ref_pkey PRIMARY KEY (workspace_id, subject_kind, subject_digest),
  CONSTRAINT outreach_erased_subject_ref_workspace_id_fkey FOREIGN KEY (workspace_id)
    REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
ALTER TABLE public.outreach_erased_subject_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_erased_subject_ref FORCE ROW LEVEL SECURITY;
CREATE POLICY outreach_erased_subject_ref_tenant_isolation ON public.outreach_erased_subject_ref
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON TABLE public.outreach_erased_subject_ref FROM PUBLIC, app_user;
GRANT SELECT ON TABLE public.outreach_erased_subject_ref TO app_user;

CREATE FUNCTION public.outreach_subject_ref_digest_v1(p_workspace_id uuid, p_kind text, p_subject_id uuid)
RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT sha256(convert_to('outreach-erased-ref/v1/' || p_kind || '/', 'UTF8') ||
    uuid_send(p_workspace_id) || uuid_send(p_subject_id));
$$;
REVOKE ALL ON FUNCTION public.outreach_subject_ref_digest_v1(uuid, text, uuid) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.outreach_subject_ref_digest_v1(uuid, text, uuid) TO app_user;

CREATE FUNCTION public.mark_erased_outreach_contact_refs_v1(p_workspace_id uuid, p_contact_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.outreach_erased_subject_ref(workspace_id, subject_kind, subject_digest)
  SELECT p_workspace_id, refs.kind,
         public.outreach_subject_ref_digest_v1(p_workspace_id, refs.kind, refs.id)
  FROM (
    SELECT 'contact' AS kind, p_contact_id AS id
    UNION ALL
    SELECT 'contact_point', id FROM public.contact_point
    WHERE workspace_id = p_workspace_id AND contact_id = p_contact_id
  ) refs
  ON CONFLICT DO NOTHING;
$$;
REVOKE ALL ON FUNCTION public.mark_erased_outreach_contact_refs_v1(uuid, uuid) FROM PUBLIC, app_user;

-- DSR holds the workspace suppression lock. Walk the entire correction chain,
-- all causal descendants, and receipts using the same explicit source message.
-- A causal ancestor with unrelated evidence (e.g. engagement_created) stays live.
CREATE FUNCTION public.erase_outreach_outcome_receipts_v1(p_workspace_id uuid, p_subject_type text, p_subject_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH RECURSIVE affected(event_id, corrects_event_id, evidence_refs) AS (
    (
      SELECT event_id, corrects_event_id, evidence_refs FROM public.outreach_outcome_receipt
        WHERE workspace_id = p_workspace_id AND contact_id = p_subject_id AND p_subject_type = 'contact'
      UNION ALL
      SELECT event_id, corrects_event_id, evidence_refs FROM public.outreach_outcome_receipt
        WHERE workspace_id = p_workspace_id AND buyer_company_id = p_subject_id AND p_subject_type = 'company'
    )
    UNION
    SELECT linked.event_id, linked.corrects_event_id, linked.evidence_refs
    FROM affected a
    CROSS JOIN LATERAL (
      SELECT r.event_id, r.corrects_event_id, r.evidence_refs
      FROM public.outreach_outcome_receipt r
      WHERE r.workspace_id = p_workspace_id AND r.erased_at IS NULL AND
        (r.event_id = a.corrects_event_id OR r.corrects_event_id = a.event_id OR r.causal_event_id = a.event_id)
      UNION ALL
      SELECT r.event_id, r.corrects_event_id, r.evidence_refs
      FROM jsonb_array_elements(a.evidence_refs) AS source(ref)
      JOIN public.outreach_outcome_receipt r
        ON r.workspace_id = p_workspace_id AND
           r.evidence_refs @> jsonb_build_array(jsonb_build_object('kind', 'inbound_message', 'id', source.ref->>'id'))
      WHERE source.ref->>'kind' = 'inbound_message' AND r.erased_at IS NULL
    ) linked
  ), erased_messages AS (
    INSERT INTO public.outreach_erased_subject_ref(workspace_id, subject_kind, subject_digest)
    SELECT DISTINCT p_workspace_id, 'inbound_message',
           public.outreach_subject_ref_digest_v1(p_workspace_id, 'inbound_message', (source.ref->>'id')::uuid)
    FROM affected a CROSS JOIN LATERAL jsonb_array_elements(a.evidence_refs) AS source(ref)
    WHERE source.ref->>'kind' = 'inbound_message'
    ON CONFLICT DO NOTHING
  )
  UPDATE public.outreach_outcome_receipt
  SET event_type = NULL, source_category = NULL, actor_kind = NULL, workspace_class_version = NULL,
      producer_code = NULL, occurred_at = NULL, recorded_at = NULL, received_at = NULL, source_digest = NULL,
      context = NULL, evidence_refs = NULL, details = NULL, change_kind = NULL, correction_reason = NULL,
      corrects_event_id = NULL, causal_event_id = NULL, learning_state = NULL, lead_id = NULL, icp_id = NULL,
      buyer_company_id = NULL, contact_id = NULL, contact_point_id = NULL, company_channel_ref = NULL,
      qualification_event_id = NULL, erased_at = clock_timestamp()
  WHERE workspace_id = p_workspace_id AND event_id IN (SELECT event_id FROM affected);
$$;
REVOKE ALL ON FUNCTION public.erase_outreach_outcome_receipts_v1(uuid, text, uuid) FROM PUBLIC, app_user;

CREATE FUNCTION public.freeze_outreach_outcome_receipts_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.subject_type = 'contact' THEN
    PERFORM public.mark_erased_outreach_contact_refs_v1(NEW.workspace_id, NEW.subject_id);
  END IF;
  PERFORM public.erase_outreach_outcome_receipts_v1(NEW.workspace_id, NEW.subject_type, NEW.subject_id);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.freeze_outreach_outcome_receipts_v1() FROM PUBLIC, app_user;
CREATE TRIGGER freeze_outreach_outcome_receipts
  AFTER UPDATE OF status ON public.deletion_request
  FOR EACH ROW WHEN (NEW.status = 'FROZEN' AND OLD.status IS DISTINCT FROM NEW.status
                     AND NEW.subject_type IN ('contact', 'company'))
  EXECUTE FUNCTION public.freeze_outreach_outcome_receipts_v1();

-- DSR rechecks contact aliases at actual deletion. Include any newly identified
-- contact, even if its ID was absent from the original freeze snapshot.
CREATE FUNCTION public.erase_deleted_contact_outreach_receipts_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT public.workspace_purge_fence_active_v1(OLD.workspace_id) THEN
    PERFORM public.mark_erased_outreach_contact_refs_v1(OLD.workspace_id, OLD.id);
    PERFORM public.erase_outreach_outcome_receipts_v1(OLD.workspace_id, 'contact', OLD.id);
  END IF;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION public.erase_deleted_contact_outreach_receipts_v1() FROM PUBLIC, app_user;
CREATE TRIGGER erase_deleted_contact_outreach_receipts
  BEFORE DELETE ON public.canonical_contact
  FOR EACH ROW EXECUTE FUNCTION public.erase_deleted_contact_outreach_receipts_v1();

-- Use the same lock as intake and DSR. Explicitly delete receipts before the
-- workspace root and its business/subject rows, including minimal tombstones.
DO $install_outreach_purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  v_nonce := gen_random_uuid();';
  purge_step text := $sql$  PERFORM pg_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:' || p_workspace_id::text, 0));

  DELETE FROM public.outreach_outcome_receipt WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outreach_outcome_receipt', v_rows); END IF;

  DELETE FROM public.outreach_erased_subject_ref WHERE workspace_id = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outreach_erased_subject_ref', v_rows); END IF;

$sql$;
BEGIN
  IF position(anchor IN definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected workspace purge insertion point';
  END IF;
  EXECUTE replace(definition, anchor, purge_step || anchor);
END
$install_outreach_purge$;

COMMIT;
