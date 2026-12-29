BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- No object I/O or bulk data rewrite in the migration. Pre-upgrade payload sizes are
-- verified against the immutable object before admission, including on the default cap.
ALTER TABLE public.seller_document
  ADD COLUMN admission_bytes_checked boolean NOT NULL DEFAULT false,
  ADD COLUMN legacy_admission_order bigint,
  ADD COLUMN storage_size_verified boolean NOT NULL DEFAULT false;

ALTER TABLE public.seller_document_limit
  ADD COLUMN max_bytes_per_workspace bigint,
  ADD COLUMN max_bytes_explicit boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT seller_document_limit_bytes_bound CHECK (
    max_bytes_per_workspace IS NULL
    OR (max_bytes_per_workspace > 0 AND max_bytes_per_workspace <= 1099511627776)
  ) NOT VALID;

-- Upgrade admission trigger so even a pre-rollout or rollback binary carrying a valid
-- admission_version + admission_key cannot bypass an active per-workspace byte cap.
CREATE OR REPLACE FUNCTION public.require_seller_document_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  active_version integer;
  active_max_bytes bigint;
  current_bytes bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text, 12221100));
  -- Only legacy writers need an ordering marker. The workspace lock above
  -- serializes assignment, including a new booking of a failed signer row.
  IF NOT NEW.admission_bytes_checked AND NEW.deleted_at IS NULL
     AND NEW.status = 'pending_upload' AND (TG_OP = 'INSERT' OR OLD.deleted_at IS NOT NULL) THEN
    SELECT COALESCE(max(legacy_admission_order), 0) + 1 INTO NEW.legacy_admission_order
      FROM public.seller_document WHERE workspace_id = NEW.workspace_id;
  END IF;
  SELECT version, max_bytes_per_workspace INTO active_version, active_max_bytes
    FROM public.seller_document_limit
    WHERE workspace_id = NEW.workspace_id
    ORDER BY version DESC LIMIT 1;
  -- Correcting an already-published legacy file changes neither its identity nor the
  -- original admission. It must be possible even after a count-only revision.
  IF TG_OP = 'UPDATE' AND active_max_bytes IS NULL
     AND NOT OLD.storage_size_verified AND NEW.storage_size_verified
     AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL
     AND OLD.workspace_id = NEW.workspace_id AND OLD.company_id = NEW.company_id
     AND OLD.id = NEW.id AND OLD.object_key = NEW.object_key AND OLD.status = NEW.status
     AND OLD.content_hash IS NOT DISTINCT FROM NEW.content_hash
     AND (OLD.content_hash IS NOT NULL OR OLD.status IN ('queued','processing','ready','failed_terminal'))
     AND OLD.admission_version = NEW.admission_version AND OLD.admission_key IS NOT DISTINCT FROM NEW.admission_key
  THEN RETURN NEW; END IF;
  IF NEW.admission_version <> COALESCE(active_version, 0)
     OR (active_version IS NOT NULL AND NEW.admission_key IS NULL) THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_ADMISSION_VERSION_MISMATCH' USING ERRCODE = '23514';
  END IF;
  IF active_max_bytes IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF NOT NEW.storage_size_verified AND
       (NEW.content_hash IS NOT NULL OR NEW.status IN ('queued','processing','ready','failed_terminal')) THEN
      RAISE EXCEPTION 'SELLER_DOCUMENT_STORAGE_SIZE_UNVERIFIED' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(SUM(size_bytes), 0) INTO current_bytes
      FROM public.seller_document
      WHERE workspace_id = NEW.workspace_id
        AND deleted_at IS NULL
        AND id IS DISTINCT FROM NEW.id;
    IF current_bytes + NEW.size_bytes > active_max_bytes THEN
      RAISE EXCEPTION 'SELLER_DOCUMENT_BYTES_LIMIT_EXCEEDED' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER require_seller_document_admission_revive
  BEFORE UPDATE OF deleted_at ON public.seller_document
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL)
  EXECUTE FUNCTION public.require_seller_document_admission();

CREATE TRIGGER require_seller_document_admission_size_change
  BEFORE UPDATE OF size_bytes, workspace_id ON public.seller_document
  FOR EACH ROW
  WHEN (
    NEW.deleted_at IS NULL
    AND (NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id)
  )
  EXECUTE FUNCTION public.require_seller_document_admission();

-- A legacy writer can publish a multipart body without updating size_bytes. Serialize
-- with the first quota revision OR the first current admission on the default cap.
-- Pre-upgrade v0 workspaces that haven't been touched yet remain readable by both.
CREATE FUNCTION public.guard_seller_document_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text, 12221100));
  IF NEW.admission_bytes_checked
    OR EXISTS (SELECT 1 FROM public.seller_document_limit WHERE workspace_id = NEW.workspace_id)
    OR EXISTS (SELECT 1 FROM public.seller_document
                WHERE workspace_id = NEW.workspace_id AND deleted_at IS NULL AND admission_bytes_checked) THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_STORAGE_SIZE_UNVERIFIED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.guard_seller_document_publication() FROM PUBLIC;
CREATE TRIGGER guard_seller_document_publication
  BEFORE UPDATE OF object_key, content_hash, status, storage_size_verified, deleted_at ON public.seller_document
  FOR EACH ROW
  WHEN (
    NEW.deleted_at IS NULL AND NOT NEW.storage_size_verified
    AND (NEW.content_hash IS NOT NULL OR NEW.status IN ('queued','processing','ready','failed_terminal'))
    AND (NEW.object_key IS DISTINCT FROM OLD.object_key OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
         OR OLD.deleted_at IS NOT NULL OR OLD.storage_size_verified
         OR OLD.status IN ('pending_upload','committing','rejected','deleted'))
  )
  EXECUTE FUNCTION public.guard_seller_document_publication();
CREATE TRIGGER guard_seller_document_published_insert
  BEFORE INSERT ON public.seller_document
  FOR EACH ROW
  WHEN (
    NEW.deleted_at IS NULL AND NOT NEW.storage_size_verified
    AND (NEW.content_hash IS NOT NULL OR NEW.status IN ('queued','processing','ready','failed_terminal'))
  )
  EXECUTE FUNCTION public.guard_seller_document_publication();

-- Prevent a pre-rollout or rollback binary from silently resetting a workspace's custom
-- byte cap back to NULL (env default) when writing a subsequent count revision.
CREATE FUNCTION public.guard_seller_document_limit_bytes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  prev_max_bytes bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.workspace_id::text, 12221100));
  IF NEW.max_bytes_per_workspace IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.seller_document WHERE workspace_id = NEW.workspace_id
      AND deleted_at IS NULL AND NOT storage_size_verified
      AND (content_hash IS NOT NULL OR status IN ('queued','processing','ready','failed_terminal'))
  ) THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_STORAGE_SIZE_UNVERIFIED' USING ERRCODE = '23514';
  END IF;
  SELECT max_bytes_per_workspace INTO prev_max_bytes
    FROM public.seller_document_limit
    WHERE workspace_id = NEW.workspace_id AND version < NEW.version
    ORDER BY version DESC LIMIT 1;
  IF prev_max_bytes IS NOT NULL AND NEW.max_bytes_per_workspace IS NULL THEN
    RAISE EXCEPTION 'SELLER_DOCUMENT_LIMIT_BYTES_REQUIRED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.guard_seller_document_limit_bytes() FROM PUBLIC;
CREATE TRIGGER guard_seller_document_limit_bytes
  BEFORE INSERT ON public.seller_document_limit
  FOR EACH ROW EXECUTE FUNCTION public.guard_seller_document_limit_bytes();

-- Select unfinished storage intents and unacknowledged ingest dispatches as well as stale uploads.
-- A retry after a missing provisional object closes the reservation without publishing the upload.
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
  WHERE d."deleted_at" IS NULL
    AND (
      (
        d."status" IN ('pending_upload', 'committing')
        AND (d."lease_until" IS NULL OR d."lease_until" <= statement_timestamp())
        AND COALESCE(d."upload_activity_at", d."created_at" AT TIME ZONE 'UTC')
          <= statement_timestamp() - make_interval(hours => p_older_than_hours)
      )
      OR (
        d."status" IN ('committing', 'queued')
        AND d."processing_stage" = 'promoting_storage'
      )
      OR (
        d."status" = 'queued'
        AND d."processing_stage" = 'ingest_pending'
        AND (d."lease_until" IS NULL OR d."lease_until" <= statement_timestamp())
      )
    )
    AND (p_after_workspace_id IS NULL OR d."workspace_id" > p_after_workspace_id)
  ORDER BY d."workspace_id" ASC
  LIMIT p_limit;
END
$$;

COMMIT;
