BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.seller_document
  ADD COLUMN unissued_signers integer CHECK (unissued_signers > 0),
  ADD COLUMN admission_key uuid,
  ADD COLUMN admission_version integer NOT NULL DEFAULT 0 CHECK (admission_version >= 0),
  ADD COLUMN upload_activity_at timestamptz(3),
  ADD COLUMN multipart_upload_id varchar(512),
  ADD COLUMN multipart_complete_hash varchar(64);
CREATE UNIQUE INDEX seller_document_workspace_id_admission_key_key
  ON public.seller_document (workspace_id, admission_key);

CREATE TABLE public.seller_document_limit (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  operation_id uuid NOT NULL,
  max_per_workspace integer NOT NULL CHECK (max_per_workspace > 0),
  max_per_company integer NOT NULL CHECK (max_per_company > 0),
  CHECK (max_per_company <= max_per_workspace),
  expected_usage varchar(64) NOT NULL CHECK (expected_usage ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, version)
);
CREATE UNIQUE INDEX seller_document_limit_workspace_id_operation_id_key
  ON public.seller_document_limit (workspace_id, operation_id);

CREATE TABLE public.seller_document_rejection (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  company_id uuid NOT NULL,
  operation_id uuid,
  request_hash varchar(64) NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  version integer NOT NULL CHECK (version >= 0),
  max_per_workspace integer NOT NULL CHECK (max_per_workspace > 0),
  max_per_company integer NOT NULL CHECK (max_per_company > 0),
  workspace_count integer NOT NULL CHECK (workspace_count >= 0),
  company_count integer NOT NULL CHECK (company_count >= 0),
  workspace_bytes bigint NOT NULL CHECK (workspace_bytes >= 0),
  requested_bytes bigint NOT NULL CHECK (requested_bytes >= 0),
  max_bytes_per_workspace bigint NOT NULL CHECK (max_bytes_per_workspace > 0),
  dimension text NOT NULL CHECK (dimension IN ('workspace','company','both','bytes')),
  decided_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, request_id),
  FOREIGN KEY (company_id, workspace_id) REFERENCES public.company_profile(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX seller_document_rejection_workspace_id_operation_id_idx
  ON public.seller_document_rejection (workspace_id, operation_id);
CREATE INDEX seller_document_rejection_workspace_id_decided_at_idx
  ON public.seller_document_rejection (workspace_id, decided_at);

ALTER TABLE public.seller_document_limit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seller_document_limit FORCE ROW LEVEL SECURITY;
CREATE POLICY seller_document_limit_workspace ON public.seller_document_limit TO app_user
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
ALTER TABLE public.seller_document_rejection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seller_document_rejection FORCE ROW LEVEL SECURITY;
CREATE POLICY seller_document_rejection_workspace ON public.seller_document_rejection TO app_user
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.seller_document_limit, public.seller_document_rejection FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON public.seller_document_limit, public.seller_document_rejection TO app_user;

-- A pre-rollout binary has no admission version/key. Once this workspace is
-- managed it must fail closed, even if it started counting before the revision.
CREATE FUNCTION public.require_seller_document_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  active_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text, 12221100));
  SELECT version INTO active_version FROM public.seller_document_limit
    WHERE workspace_id = NEW.workspace_id ORDER BY version DESC LIMIT 1;
  IF NEW.admission_version <> COALESCE(active_version, 0)
     OR (active_version IS NOT NULL AND NEW.admission_key IS NULL) THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_ADMISSION_VERSION_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.require_seller_document_admission() FROM PUBLIC;
CREATE TRIGGER require_seller_document_admission BEFORE INSERT ON public.seller_document
  FOR EACH ROW EXECUTE FUNCTION public.require_seller_document_admission();
-- Keep the existing RPC grants and caller checks. Include abandoned commits
-- only after both the activity timeout and their lease have expired.
CREATE OR REPLACE FUNCTION public.list_stale_pending_seller_document_workspaces_v1(
  p_older_than_hours INTEGER,
  p_limit INTEGER,
  p_after_workspace_id UUID DEFAULT NULL
)
RETURNS TABLE(workspace_id UUID)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
    OR current_user IS NOT DISTINCT FROM session_user
    OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_older_than_hours IS NULL
    OR p_older_than_hours NOT BETWEEN 1 AND 720
    OR p_limit IS NULL
    OR p_limit NOT BETWEEN 1 AND 500
  THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_PENDING_CLEANUP_LIST_DENIED'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT d."workspace_id"
  FROM public."seller_document" AS d
  WHERE d."status" IN ('pending_upload', 'committing')
    AND (d."lease_until" IS NULL OR d."lease_until" <= statement_timestamp())
    AND d."deleted_at" IS NULL
    AND COALESCE(d."upload_activity_at", d."created_at" AT TIME ZONE 'UTC') <= statement_timestamp() - make_interval(hours => p_older_than_hours)
    AND (p_after_workspace_id IS NULL OR d."workspace_id" > p_after_workspace_id)
  ORDER BY d."workspace_id" ASC
  LIMIT p_limit;
END
$$;

COMMIT;
