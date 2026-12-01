BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.snapshot_workspace_purge_targets_v1(
  p_workspace_id UUID
)
RETURNS TABLE(
  "workflow_ids" TEXT[],
  "site_ids" UUID[],
  "legacy_release_prefixes" TEXT[],
  "export_object_keys" TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_wf_ids TEXT[];
  v_site_ids UUID[];
  v_release_prefixes TEXT[];
  v_export_keys TEXT[];
BEGIN
  IF session_user IS DISTINCT FROM 'app_user'
     OR current_user IS NOT DISTINCT FROM session_user
     OR current_setting('role', true) IS DISTINCT FROM 'none'
  THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_DENIED' USING ERRCODE = '42501';
  END IF;

  IF p_workspace_id IS NULL OR p_workspace_id IS DISTINCT FROM public.current_workspace_id() THEN
    RAISE EXCEPTION 'WORKSPACE_PURGE_WORKSPACE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(ARRAY_AGG(DISTINCT wf_id), ARRAY[]::TEXT[]) INTO v_wf_ids
  FROM (
    SELECT 'understanding-' || cp."id"::text AS wf_id
      FROM public."company_profile" cp WHERE cp."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'ws:' || p_workspace_id::text || ':understanding:' || oe.event_id::text
      FROM public.outbox_event oe
      WHERE oe.workspace_id = p_workspace_id AND oe.event_type = 'CompanyProfileCreated'
        AND oe.schema_version = 4
    UNION ALL
    SELECT 'discovery-' || dr."id"::text
      FROM public."discovery_run" dr WHERE dr."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'qualify-' || icp."id"::text
      FROM public."icp_definition" icp WHERE icp."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'deletion-' || dreq."id"::text
      FROM public."deletion_request" dreq WHERE dreq."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'personal-artifact-cleanup-' || dreq."id"::text
      FROM public."deletion_request" dreq WHERE dreq."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'site-demo-' || sbr."id"::text
      FROM public."site_build_run" sbr WHERE sbr."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'site-refurbish-' || sbr."id"::text
      FROM public."site_build_run" sbr WHERE sbr."workspace_id" = p_workspace_id
    UNION ALL
    SELECT sbr."temporal_workflow_id"
      FROM public."site_build_run" sbr
      WHERE sbr."workspace_id" = p_workspace_id AND sbr."temporal_workflow_id" IS NOT NULL
    UNION ALL
    SELECT 'seller-document-' || sd."id"::text
      FROM public."seller_document" sd WHERE sd."workspace_id" = p_workspace_id
    UNION ALL
    SELECT 'data-export-' || dej."id"::text
      FROM public."data_export_job" dej WHERE dej."workspace_id" = p_workspace_id
    UNION ALL
    SELECT oe."id"::text
      FROM public."outbox_event" oe
      WHERE oe."workspace_id" = p_workspace_id
        AND oe."event_type" = 'AssetObjectCleanupRequested'
  ) t
  WHERE wf_id IS NOT NULL AND char_length(trim(wf_id)) > 0;

  SELECT COALESCE(ARRAY_AGG(s."id"), ARRAY[]::UUID[]) INTO v_site_ids
  FROM public."site" s
  WHERE s."workspace_id" = p_workspace_id;

  SELECT COALESCE(ARRAY_AGG(DISTINCT sr."artifact_prefix"), ARRAY[]::TEXT[]) INTO v_release_prefixes
  FROM public."site_release" sr
  WHERE sr."workspace_id" = p_workspace_id
    AND sr."artifact_prefix" LIKE 'sites/%';

  SELECT COALESCE(ARRAY_AGG(DISTINCT dej."object_key"), ARRAY[]::TEXT[]) INTO v_export_keys
  FROM public."data_export_job" dej
  WHERE dej."workspace_id" = p_workspace_id
    AND dej."object_key" IS NOT NULL;

  RETURN QUERY SELECT v_wf_ids, v_site_ids, v_release_prefixes, v_export_keys;
END
$$;

COMMIT;
