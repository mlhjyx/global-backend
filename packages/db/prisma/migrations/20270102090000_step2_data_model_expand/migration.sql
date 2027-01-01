BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
-- Require the existing migration role to see the full backfill under FORCE RLS.
SET LOCAL row_security = off;

CREATE TYPE public.offering_type AS ENUM (
  'STANDARD_PRODUCT', 'CUSTOM_BY_DRAWING', 'KIT_BUNDLE', 'TECHNICAL_SERVICE',
  'PROJECT_DELIVERABLE', 'UNIQUE_ARTWORK'
);
CREATE TYPE public.offering_status AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED');

ALTER TABLE public.offering
  ADD COLUMN offering_type public.offering_type NOT NULL DEFAULT 'STANDARD_PRODUCT',
  ADD COLUMN status public.offering_status NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN object_kind varchar(24) NOT NULL DEFAULT 'sku',
  ADD COLUMN identity_namespace varchar(64) NOT NULL DEFAULT 'legacy-name',
  ADD COLUMN identity_key varchar(200),
  ADD COLUMN display_name text,
  ADD COLUMN model_code varchar(160),
  ADD COLUMN product_line varchar(160),
  ADD COLUMN hs_codes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN capability_stage varchar(24) NOT NULL DEFAULT 'UNVERIFIED',
  ADD COLUMN capability_envelope jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN customer_sku_aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD COLUMN revision_id uuid,
  ADD COLUMN dedupe_fingerprint char(64),
  ADD COLUMN archived_at timestamptz(3);

-- Encode the constituent values as an array so embedded delimiters cannot alias
-- another identity. Neither the display name nor mutable product data is a key.
CREATE FUNCTION public.offering_identity_fingerprint_v1(
  p_company_id uuid, p_object_kind text, p_namespace text, p_identity_key text
) RETURNS text
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    p_company_id, p_object_kind, p_namespace, p_identity_key
  )::text, 'UTF8')), 'hex')
$$;

UPDATE public.offering
SET identity_key = id::text,
    revision_id = gen_random_uuid(),
    dedupe_fingerprint = public.offering_identity_fingerprint_v1(company_id, object_kind, identity_namespace, id::text);

ALTER TABLE public.offering
  ALTER COLUMN revision_id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN revision_id SET NOT NULL,
  ADD CONSTRAINT offering_capability_stage_chk CHECK (
    capability_stage IN ('UNVERIFIED', 'EVALUABLE', 'PROTOTYPE_READY', 'SAMPLE_APPROVED', 'MASS_PROD')
  ) NOT VALID,
  ADD CONSTRAINT offering_object_kind_chk CHECK (
    object_kind IN ('sku', 'unit', 'unique', 'service', 'capability', 'project')
  ) NOT VALID,
  ADD CONSTRAINT offering_unique_identity_chk CHECK (
    (object_kind = 'unique') = (offering_type = 'UNIQUE_ARTWORK')
    AND (object_kind <> 'unique' OR (
      nullif(btrim(identity_namespace), '') IS NOT NULL
      AND nullif(btrim(identity_key), '') IS NOT NULL
      AND nullif(btrim(display_name), '') IS NOT NULL
    ))
  ) NOT VALID,
  ADD CONSTRAINT offering_company_tenant_fkey
    FOREIGN KEY (company_id, workspace_id) REFERENCES public.company_profile (id, workspace_id)
    ON DELETE CASCADE ON UPDATE NO ACTION NOT VALID;

-- Retain offering_company_id_name_key throughout Expand.
CREATE UNIQUE INDEX offering_workspace_id_id_key ON public.offering (workspace_id, id);
CREATE UNIQUE INDEX offering_workspace_id_revision_id_key ON public.offering (workspace_id, id, revision_id);
CREATE UNIQUE INDEX offering_active_fingerprint_uidx ON public.offering (workspace_id, company_id, dedupe_fingerprint)
  WHERE status <> 'ARCHIVED' AND dedupe_fingerprint IS NOT NULL;
CREATE UNIQUE INDEX offering_unique_artwork_identity_uidx ON public.offering (workspace_id, identity_namespace, identity_key)
  WHERE object_kind = 'unique' AND status <> 'ARCHIVED' AND identity_key IS NOT NULL;
CREATE INDEX offering_company_status_type_idx ON public.offering (workspace_id, company_id, status, offering_type);
CREATE INDEX offering_hs_codes_gin_idx ON public.offering USING gin (hs_codes);

CREATE TABLE public.offering_revision (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  offering_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  snapshot_json jsonb NOT NULL,
  created_by_user_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, revision_id),
  UNIQUE (workspace_id, offering_id, revision_no),
  FOREIGN KEY (workspace_id, offering_id) REFERENCES public.offering(workspace_id, id) ON DELETE CASCADE
);

CREATE FUNCTION public.offering_revision_snapshot_v1(p_offering public.offering) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'name', coalesce(p_offering.display_name, p_offering.name),
    'description', p_offering.description,
    'attributes', p_offering.attributes,
    'offering_type', p_offering.offering_type,
    'status', p_offering.status,
    'object_kind', p_offering.object_kind,
    'identity_namespace', p_offering.identity_namespace,
    'identity_key', p_offering.identity_key,
    'model_code', p_offering.model_code,
    'product_line', p_offering.product_line,
    'hs_codes', p_offering.hs_codes,
    'capability_stage', p_offering.capability_stage,
    'capability_envelope', p_offering.capability_envelope,
    'customer_sku_aliases', p_offering.customer_sku_aliases,
    'archived_at', p_offering.archived_at
  )
$$;

INSERT INTO public.offering_revision (workspace_id, revision_id, offering_id, revision_no, snapshot_json)
SELECT o.workspace_id, o.revision_id, o.id, o.revision, public.offering_revision_snapshot_v1(o)
FROM public.offering o;

-- Cover legacy and new writers, including ON CONFLICT and bulk inserts.
CREATE FUNCTION public.prepare_offering_revision_v1() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.object_kind = 'unique' THEN
    IF NEW.offering_type = 'STANDARD_PRODUCT' THEN
      NEW.offering_type := 'UNIQUE_ARTWORK';
    END IF;
    NEW.display_name := coalesce(NEW.display_name, NEW.name);
  END IF;
  IF NEW.object_kind = 'unique' THEN
    NEW.name := 'unique-artwork:' || NEW.id::text;
  END IF;

  IF TG_OP = 'UPDATE' AND (OLD.object_kind = 'unique' OR NEW.object_kind = 'unique')
     AND ROW(NEW.id, NEW.workspace_id, NEW.company_id, NEW.object_kind, NEW.identity_namespace, NEW.identity_key)
         IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.company_id, OLD.object_kind, OLD.identity_namespace, OLD.identity_key)
  THEN
    RAISE EXCEPTION 'Unique offering identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.object_kind <> 'unique' THEN
    NEW.identity_key := coalesce(NEW.identity_key, NEW.id::text);
  END IF;
  NEW.dedupe_fingerprint := public.offering_identity_fingerprint_v1(
    NEW.company_id, NEW.object_kind, NEW.identity_namespace, NEW.identity_key
  );

  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1;
    NEW.revision_id := gen_random_uuid();
  ELSIF public.offering_revision_snapshot_v1(NEW) IS DISTINCT FROM public.offering_revision_snapshot_v1(OLD) THEN
    NEW.revision := OLD.revision + 1;
    NEW.revision_id := gen_random_uuid();
  ELSE
    NEW.revision := OLD.revision;
    NEW.revision_id := OLD.revision_id;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION public.append_offering_revision_v1() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.revision_id IS DISTINCT FROM OLD.revision_id THEN
    INSERT INTO public.offering_revision (workspace_id, revision_id, offering_id, revision_no, snapshot_json)
    VALUES (NEW.workspace_id, NEW.revision_id, NEW.id, NEW.revision, public.offering_revision_snapshot_v1(NEW));
  END IF;
  RETURN NEW;
END
$$;

-- INSERT is an app_user privilege for the writer above. Validate the appended
-- row against the authoritative head so callers cannot pre-empt future versions.
CREATE FUNCTION public.validate_offering_revision_insert_v1() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.offering o
    WHERE (o.workspace_id, o.id, o.revision_id, o.revision)
        = (NEW.workspace_id, NEW.offering_id, NEW.revision_id, NEW.revision_no)
      AND public.offering_revision_snapshot_v1(o) = NEW.snapshot_json
  ) THEN
    RAISE EXCEPTION 'Revision must match the current offering' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER offering_prepare_revision BEFORE INSERT OR UPDATE ON public.offering
  FOR EACH ROW EXECUTE FUNCTION public.prepare_offering_revision_v1();
CREATE TRIGGER offering_append_revision AFTER INSERT OR UPDATE ON public.offering
  FOR EACH ROW EXECUTE FUNCTION public.append_offering_revision_v1();
CREATE TRIGGER offering_revision_validate_insert BEFORE INSERT ON public.offering_revision
  FOR EACH ROW EXECUTE FUNCTION public.validate_offering_revision_insert_v1();

CREATE TABLE public.evidence_claim (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  raw_record_id uuid NOT NULL,
  event_key varchar(200) NOT NULL,
  revision_key varchar(80) NOT NULL DEFAULT 'v1',
  claim_type varchar(48) NOT NULL,
  locator_hash char(64) NOT NULL,
  origin_root_hash char(64) NOT NULL,
  source_url varchar(2048),
  verbatim_quote text NOT NULL,
  what_it_proves varchar(500) NOT NULL,
  what_it_cannot_prove varchar(500) NOT NULL,
  event_at timestamptz,
  published_at timestamptz,
  observed_at timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  revoked_at timestamptz,
  CONSTRAINT evidence_claim_ws_uk UNIQUE (workspace_id, raw_record_id, event_key, revision_key, claim_type, locator_hash)
);

CREATE TABLE public.buyer_opportunity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  company_id uuid NOT NULL,
  offering_revision_id uuid NOT NULL,
  procurement_unit_key varchar(128) NOT NULL,
  assessment_version integer NOT NULL DEFAULT 1,
  delivery_state varchar(24) NOT NULL DEFAULT 'RESEARCH_ONLY'
    CHECK (delivery_state IN ('RESEARCH_ONLY','QUALIFIED_ROUTE_READY','PERSONAL_READY','DELIVERED','DISPUTED','REJECTED')),
  billable boolean NOT NULL DEFAULT false,
  contact_tier varchar(8) NOT NULL DEFAULT 'X' CHECK (contact_tier IN ('P1','P2','P3','C1','C2','X')),
  contact_maturity varchar(32) NOT NULL DEFAULT 'UNRESOLVED'
    CHECK (contact_maturity IN ('PERSONAL_READY','PROCUREMENT_ROUTE_READY','SWITCHBOARD_ONLY','RESEARCH_ONLY','UNRESOLVED','POLICY_BLOCKED')),
  action_eligibility varchar(32) NOT NULL DEFAULT 'HOLD_REVIEW',
  delivery_eligibility boolean NOT NULL DEFAULT false,
  dimensions_10d_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT buyer_opp_research_never_billable_chk CHECK (delivery_state <> 'RESEARCH_ONLY' OR billable = FALSE),
  CONSTRAINT buyer_opp_offering_rev_fkey FOREIGN KEY (workspace_id, offering_revision_id)
    REFERENCES public.offering_revision(workspace_id, revision_id) ON DELETE RESTRICT,
  CONSTRAINT buyer_opp_run_unit_uk UNIQUE (workspace_id, run_id, company_id, offering_revision_id, procurement_unit_key, assessment_version)
);
CREATE INDEX buyer_opp_offering_rev_idx ON public.buyer_opportunity (workspace_id, offering_revision_id);

CREATE TABLE public.unique_item_reservation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  offering_id uuid NOT NULL,
  buyer_ref varchar(128) NOT NULL,
  state varchar(16) NOT NULL CHECK (state IN ('RESERVED','SOLD','RELEASED','EXPIRED','REFUNDED','WITHDRAWN')),
  expires_at timestamptz(3),
  transition_note varchar(500),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, offering_id) REFERENCES public.offering(workspace_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX unique_item_exclusive_active_uidx
  ON public.unique_item_reservation (workspace_id, offering_id) WHERE state IN ('RESERVED', 'SOLD');
CREATE INDEX unique_item_reservation_offering_idx ON public.unique_item_reservation (workspace_id, offering_id);

ALTER TABLE public.offering_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offering_revision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_offering_revision ON public.offering_revision TO app_user
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.offering_revision FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON public.offering_revision TO app_user;

ALTER TABLE public.evidence_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_claim FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_evidence_claim ON public.evidence_claim TO app_user
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());

ALTER TABLE public.buyer_opportunity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.buyer_opportunity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_buyer_opportunity ON public.buyer_opportunity TO app_user
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());

ALTER TABLE public.unique_item_reservation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unique_item_reservation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_unique_item_reservation ON public.unique_item_reservation TO app_user
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());

GRANT SELECT, INSERT, UPDATE ON public.evidence_claim, public.buyer_opportunity, public.unique_item_reservation TO app_user;

ALTER TABLE public.discovery_query_plan ADD COLUMN vertical_pack_snapshot jsonb;
ALTER TABLE public.discovery_run ADD COLUMN vertical_pack_snapshot jsonb;

-- Preserve the existing purge authorization, fence, checkpoint and receipt.
DO $update_purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."offering" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'PURGE_ANCHOR_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public."unique_item_reservation" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('unique_item_reservation', v_rows); END IF;

  DELETE FROM public."buyer_opportunity" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('buyer_opportunity', v_rows); END IF;

  DELETE FROM public."offering_revision" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('offering_revision', v_rows); END IF;

  DELETE FROM public."evidence_claim" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('evidence_claim', v_rows); END IF;

$steps$ || anchor);
END
$update_purge$;

COMMIT;
