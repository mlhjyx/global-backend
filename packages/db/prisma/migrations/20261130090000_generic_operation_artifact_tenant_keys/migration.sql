BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A NULL result denotes an invalid scope / privacy / digest combination.
CREATE FUNCTION public.generic_operation_artifact_key_v2(p_scope text, p_sha256 text, p_privacy text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (CASE
      WHEN p_scope = 'platform' AND p_privacy = 'PUBLIC_ORGANIZATION' THEN 'platform'
      WHEN p_scope ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN 'ws/' || p_scope
    END)
    || '/generic-operation-results/v2/final/'
    || CASE p_privacy
      WHEN 'PUBLIC_ORGANIZATION' THEN 'public-organization'
      WHEN 'CONFIDENTIAL_TENANT' THEN 'confidential-tenant'
      WHEN 'PERSONAL_DATA' THEN 'personal-data'
    END
    || '/sha256/' || left(p_sha256, 2) || '/' || p_sha256
  WHERE p_sha256 ~ '^[0-9a-f]{64}$';
$$;

CREATE FUNCTION public.generic_operation_artifact_key_valid_v2(p_key text, p_sha256 text, p_privacy text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT coalesce(p_key = generic_operation_artifact_key_v2(
    CASE split_part(p_key, '/', 1)
      WHEN 'ws' THEN split_part(p_key, '/', 2)
      WHEN 'platform' THEN 'platform'
    END, p_sha256, p_privacy
  ), false);
$$;

REVOKE ALL ON FUNCTION public.generic_operation_artifact_key_v2(text, text, text),
  public.generic_operation_artifact_key_valid_v2(text, text, text) FROM PUBLIC;

-- Existing v1 rows stay immutable. Deletes for erasure and whole workspace purge
-- remain governed by the existing fences. Legacy rows are kept as read-only history
-- (CON-DATA-001), so these constraints stay NOT VALID.
ALTER TABLE public.generic_operation_artifact_object
  DROP CONSTRAINT generic_operation_artifact_object_digest_key_check,
  ADD CONSTRAINT generic_operation_artifact_object_digest_key_v2_check
  CHECK (generic_operation_artifact_key_valid_v2(object_key, sha256, privacy_class)) NOT VALID;

ALTER TABLE public.generic_operation_artifact
  DROP CONSTRAINT generic_operation_artifact_digest_key_check,
  ADD CONSTRAINT generic_operation_artifact_digest_key_v2_check CHECK (
    coalesce(object_key = generic_operation_artifact_key_v2(scope_key, sha256, privacy_class), false)
    AND (source_digest IS NULL OR source_digest ~ '^[0-9a-f]{64}$')
  ) NOT VALID;

ALTER TABLE public.generic_operation_artifact_object_version
  ADD CONSTRAINT generic_operation_artifact_object_version_key_v2_check
  CHECK (generic_operation_artifact_key_valid_v2(object_key, sha256, privacy_class)) NOT VALID;

ALTER TABLE public.discovery_v3_artifact_promotion
  DROP CONSTRAINT discovery_v3_artifact_promotion_check,
  ADD CONSTRAINT discovery_v3_artifact_promotion_key_v2_check CHECK (
    coalesce(object_key = generic_operation_artifact_key_v2(workspace_id::text, sha256, 'PERSONAL_DATA'), false)
  ) NOT VALID;

-- Strict CHECKs cover every new row. A historical object cannot be rewritten
-- to a v2 key, including an orphan with no foreign key references.
CREATE FUNCTION public.reject_legacy_artifact_key_update_v2()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.object_key LIKE 'generic-operation-results/v1/%' THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.reject_legacy_artifact_key_update_v2() FROM PUBLIC;

CREATE TRIGGER generic_operation_artifact_object_legacy_immutable_v2
  BEFORE UPDATE ON public.generic_operation_artifact_object
  FOR EACH ROW EXECUTE FUNCTION public.reject_legacy_artifact_key_update_v2();

CREATE TRIGGER generic_operation_artifact_legacy_immutable_v2
  BEFORE UPDATE ON public.generic_operation_artifact
  FOR EACH ROW EXECUTE FUNCTION public.reject_legacy_artifact_key_update_v2();

CREATE TRIGGER generic_operation_artifact_object_version_legacy_immutable_v2
  BEFORE UPDATE ON public.generic_operation_artifact_object_version
  FOR EACH ROW EXECUTE FUNCTION public.reject_legacy_artifact_key_update_v2();

CREATE TRIGGER discovery_v3_artifact_promotion_legacy_immutable_v2
  BEFORE UPDATE ON public.discovery_v3_artifact_promotion
  FOR EACH ROW EXECUTE FUNCTION public.reject_legacy_artifact_key_update_v2();

-- Cleanup is the sole writer of new commands for a historical key.
ALTER TABLE public.personal_artifact_cleanup_command
  DROP CONSTRAINT personal_artifact_cleanup_command_object_key_check,
  ADD CONSTRAINT personal_artifact_cleanup_command_key_v2_check CHECK (
    object_key IN (
      generic_operation_artifact_key_v2(workspace_id::text, sha256, 'PERSONAL_DATA'),
      'generic-operation-results/v1/final/personal-data/ws/' || workspace_id::text
        || '/sha256/' || left(sha256, 2) || '/' || sha256,
      'generic-operation-results/v1/final/personal-data/sha256/' || left(sha256, 2) || '/' || sha256
    ) IS TRUE
  ) NOT VALID;


CREATE OR REPLACE FUNCTION assert_generic_operation_artifact_manifest_v2(
  p_scope_key TEXT,
  p_operation_id UUID,
  p_authority_id UUID,
  p_manifest JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  parsed_artifact_id UUID;
  parsed_size BIGINT;
  parsed_created TIMESTAMPTZ;
  parsed_expiry TIMESTAMPTZ;
BEGIN
  IF p_scope_key IS NULL
    OR p_operation_id IS NULL
    OR p_authority_id IS NULL
    OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(p_manifest)) <> 15
    OR NOT p_manifest ?& ARRAY[
      'schemaVersion', 'artifactId', 'scopeKind', 'workspaceId',
      'authorityId', 'operationId', 'resultSchema', 'objectKey', 'sha256',
      'sizeBytes', 'mediaType', 'privacyClass', 'sourceDigest', 'createdAt',
      'expiresAt'
    ]
    OR (
      p_manifest - ARRAY[
        'schemaVersion', 'artifactId', 'scopeKind', 'workspaceId',
        'authorityId', 'operationId', 'resultSchema', 'objectKey', 'sha256',
        'sizeBytes', 'mediaType', 'privacyClass', 'sourceDigest', 'createdAt',
        'expiresAt'
      ]
    ) <> '{}'::jsonb
    OR p_manifest->>'schemaVersion'
      IS DISTINCT FROM 'generic-operation-artifact/v1'
    OR NOT COALESCE(
      (p_manifest->>'artifactId') ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
      false
    )
    OR p_manifest->>'authorityId' IS DISTINCT FROM p_authority_id::text
    OR p_manifest->>'operationId' IS DISTINCT FROM p_operation_id::text
    OR NOT COALESCE(
      char_length(p_manifest->>'resultSchema') BETWEEN 1 AND 100
      AND (p_manifest->>'resultSchema') ~ '^[a-z0-9][a-z0-9._/-]*$',
      false
    )
    OR NOT COALESCE((p_manifest->>'sha256') ~ '^[0-9a-f]{64}$', false)
    OR (p_manifest->>'objectKey') IS NULL
    OR p_manifest->>'objectKey' IS DISTINCT FROM
      generic_operation_artifact_key_v2(p_scope_key, p_manifest->>'sha256', p_manifest->>'privacyClass')
    OR NOT COALESCE(
      (p_manifest->>'sizeBytes') ~ '^(0|[1-9][0-9]{0,18})$',
      false
    )
    OR NOT COALESCE(
      char_length(p_manifest->>'mediaType') <= 160
      AND (p_manifest->>'mediaType') ~
        '^[a-z0-9][a-z0-9!#$&^_.+-]{0,78}/[a-z0-9][a-z0-9!#$&^_.+-]{0,78}$',
      false
    )
    OR p_manifest->>'privacyClass' NOT IN (
      'PUBLIC_ORGANIZATION', 'CONFIDENTIAL_TENANT', 'PERSONAL_DATA'
    )
    OR NOT (
      p_manifest->'sourceDigest' = 'null'::jsonb
      OR COALESCE((p_manifest->>'sourceDigest') ~ '^[0-9a-f]{64}$', false)
    )
    OR NOT COALESCE(
      (p_manifest->>'createdAt') ~
        '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$',
      false
    )
    OR NOT COALESCE(
      (p_manifest->>'expiresAt') ~
        '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$',
      false
    )
    OR (
      p_scope_key = 'platform'
      AND (
        p_manifest->>'scopeKind' IS DISTINCT FROM 'platform'
        OR p_manifest->'workspaceId' IS DISTINCT FROM 'null'::jsonb
      )
    )
    OR (
      p_scope_key <> 'platform'
      AND (
        p_manifest->>'scopeKind' IS DISTINCT FROM 'workspace'
        OR p_manifest->>'workspaceId' IS DISTINCT FROM p_scope_key
      )
    )
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  BEGIN
    parsed_artifact_id := (p_manifest->>'artifactId')::UUID;
    parsed_size := (p_manifest->>'sizeBytes')::BIGINT;
    parsed_created := (p_manifest->>'createdAt')::TIMESTAMPTZ;
    parsed_expiry := (p_manifest->>'expiresAt')::TIMESTAMPTZ;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END;

  IF parsed_artifact_id::text IS DISTINCT FROM p_manifest->>'artifactId'
    OR parsed_size::text IS DISTINCT FROM p_manifest->>'sizeBytes'
    OR to_char(
      parsed_created AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
    ) IS DISTINCT FROM p_manifest->>'createdAt'
    OR to_char(
      parsed_expiry AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
    ) IS DISTINCT FROM p_manifest->>'expiresAt'
    OR parsed_expiry <= parsed_created
    OR parsed_expiry <= clock_timestamp()
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION append_generic_operation_artifact_internal_v1(
  p_scope_key TEXT,
  p_workspace_id UUID,
  p_artifact_id UUID,
  p_authority_id UUID,
  p_operation_id UUID,
  p_result_schema TEXT,
  p_object_key TEXT,
  p_sha256 TEXT,
  p_size_bytes BIGINT,
  p_media_type TEXT,
  p_privacy_class TEXT,
  p_source_digest TEXT,
  p_created_at TIMESTAMPTZ,
  p_expires_at TIMESTAMPTZ
)
RETURNS TABLE(
  artifact_id UUID,
  scope_key VARCHAR(200),
  workspace_id UUID,
  authority_id UUID,
  operation_id UUID,
  result_schema VARCHAR(100),
  object_key VARCHAR(200),
  sha256 CHAR(64),
  size_bytes BIGINT,
  media_type VARCHAR(160),
  privacy_class VARCHAR(40),
  source_digest CHAR(64),
  created_at TIMESTAMPTZ(3),
  expires_at TIMESTAMPTZ(3),
  replay BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  existing "generic_operation_artifact"%ROWTYPE;
  stored "generic_operation_artifact"%ROWTYPE;
  bound_operation RECORD;
  bound_object "generic_operation_artifact_object"%ROWTYPE;
  expected_object_key TEXT;
BEGIN
  IF p_scope_key IS NULL
    OR NOT COALESCE(char_length(p_scope_key) BETWEEN 1 AND 200, false)
    OR p_artifact_id IS NULL
    OR p_authority_id IS NULL
    OR p_operation_id IS NULL
    OR NOT COALESCE(
      char_length(p_result_schema) BETWEEN 1 AND 100
      AND p_result_schema ~ '^[a-z0-9][a-z0-9._/-]*$',
      false
    )
    OR NOT COALESCE(p_sha256 ~ '^[0-9a-f]{64}$', false)
    OR p_size_bytes IS NULL
    OR NOT COALESCE(p_size_bytes >= 0, false)
    OR NOT COALESCE(
      char_length(p_media_type) <= 160
      AND p_media_type ~
        '^[a-z0-9][a-z0-9!#$&^_.+-]{0,78}/[a-z0-9][a-z0-9!#$&^_.+-]{0,78}$',
      false
    )
    OR NOT COALESCE(p_privacy_class IN (
      'PUBLIC_ORGANIZATION', 'CONFIDENTIAL_TENANT', 'PERSONAL_DATA'
    ), false)
    OR NOT COALESCE(
      p_source_digest IS NULL OR p_source_digest ~ '^[0-9a-f]{64}$',
      false
    )
    OR p_created_at IS NULL
    OR p_expires_at IS NULL
    OR NOT COALESCE(p_created_at < p_expires_at, false)
    OR NOT COALESCE((
      (
        p_scope_key = 'platform'
        AND p_workspace_id IS NULL
      ) OR (
        p_scope_key <> 'platform'
        AND p_workspace_id IS NOT NULL
        AND p_scope_key = p_workspace_id::text
      )
    ), false)
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_scope_key = 'platform' THEN
    PERFORM assert_execution_budget_platform_writer_principal();
  ELSIF session_user IS DISTINCT FROM 'app_user'
    OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_workspace_id IS DISTINCT FROM current_workspace_id()
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  expected_object_key := generic_operation_artifact_key_v2(p_scope_key, p_sha256, p_privacy_class);
  IF expected_object_key IS NULL THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID' USING ERRCODE = 'P0001';
  END IF;

  IF p_object_key IS DISTINCT FROM expected_object_key THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'generic-operation-artifact-operation:'
      || p_scope_key || ':' || p_operation_id::text,
      0
    )
  );
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'generic-operation-artifact-object:' || expected_object_key,
      0
    )
  );

  SELECT artifact.* INTO existing
  FROM "generic_operation_artifact" artifact
  WHERE artifact."scope_key" = p_scope_key
    AND artifact."operation_id" = p_operation_id
  FOR UPDATE;

  IF existing."id" IS NOT NULL THEN
    IF existing."id" IS DISTINCT FROM p_artifact_id
      OR existing."scope_key" IS DISTINCT FROM p_scope_key
      OR existing."workspace_id" IS DISTINCT FROM p_workspace_id
      OR existing."authority_id" IS DISTINCT FROM p_authority_id
      OR existing."operation_id" IS DISTINCT FROM p_operation_id
      OR existing."result_schema" IS DISTINCT FROM p_result_schema
      OR existing."object_key" IS DISTINCT FROM p_object_key
      OR existing."sha256" IS DISTINCT FROM p_sha256
      OR existing."size_bytes" IS DISTINCT FROM p_size_bytes
      OR existing."media_type" IS DISTINCT FROM p_media_type
      OR existing."privacy_class" IS DISTINCT FROM p_privacy_class
      OR existing."source_digest" IS DISTINCT FROM p_source_digest
      OR existing."created_at" IS DISTINCT FROM p_created_at
      OR existing."expires_at" IS DISTINCT FROM p_expires_at
    THEN
      RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
        USING ERRCODE = 'P0001';
    END IF;

    RETURN QUERY SELECT
      existing."id", existing."scope_key", existing."workspace_id",
      existing."authority_id", existing."operation_id",
      existing."result_schema", existing."object_key", existing."sha256",
      existing."size_bytes", existing."media_type",
      existing."privacy_class", existing."source_digest",
      existing."created_at", existing."expires_at", true;
    RETURN;
  END IF;

  SELECT
    operation."id" AS operation_id,
    operation."status" AS operation_status,
    account."authority_id" AS authority_id,
    authority."authority_kind" AS authority_kind,
    authority."workspace_id" AS authority_workspace_id
  INTO bound_operation
  FROM "tool_budget_operation" operation
  JOIN "tool_budget_account" account
    ON account."scope_key" = operation."scope_key"
   AND account."id" = operation."account_id"
  JOIN "execution_budget_authority" authority
    ON authority."scope_key" = account."scope_key"
   AND authority."id" = account."authority_id"
  WHERE operation."scope_key" = p_scope_key
    AND operation."id" = p_operation_id
    AND account."authority_id" = p_authority_id
    AND authority."id" = p_authority_id
  FOR UPDATE OF operation, account, authority;

  IF bound_operation.operation_id IS NULL
    OR bound_operation.operation_status NOT IN ('RESERVED', 'RESULT_UNKNOWN')
    OR bound_operation.authority_id IS DISTINCT FROM p_authority_id
    OR NOT COALESCE((
      (
        p_scope_key = 'platform'
        AND bound_operation.authority_kind = 'PLATFORM_GRANT'
        AND bound_operation.authority_workspace_id IS NULL
      ) OR (
        p_scope_key <> 'platform'
        AND bound_operation.authority_kind = 'WORKSPACE_GRANT'
        AND bound_operation.authority_workspace_id IS NOT DISTINCT FROM p_workspace_id
      )
    ), false)
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO "generic_operation_artifact_object"(
    "sha256", "object_key", "size_bytes", "media_type", "privacy_class"
  ) VALUES (
    p_sha256, p_object_key, p_size_bytes, p_media_type, p_privacy_class
  ) ON CONFLICT ON CONSTRAINT "generic_operation_artifact_object_pkey"
    DO NOTHING;

  SELECT object.* INTO bound_object
  FROM "generic_operation_artifact_object" object
  WHERE object."object_key" = p_object_key
  FOR UPDATE;

  IF bound_object."object_key" IS NULL
    OR bound_object."sha256" IS DISTINCT FROM p_sha256
    OR bound_object."size_bytes" IS DISTINCT FROM p_size_bytes
    OR bound_object."privacy_class" IS DISTINCT FROM p_privacy_class
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO "generic_operation_artifact"(
    "id", "scope_key", "workspace_id", "authority_id", "operation_id",
    "result_schema", "object_key", "sha256", "size_bytes", "media_type",
    "privacy_class", "source_digest", "created_at", "expires_at"
  ) VALUES (
    p_artifact_id, p_scope_key, p_workspace_id, p_authority_id,
    p_operation_id, p_result_schema, p_object_key, p_sha256, p_size_bytes,
    p_media_type, p_privacy_class, p_source_digest, p_created_at, p_expires_at
  ) RETURNING * INTO stored;

  RETURN QUERY SELECT
    stored."id", stored."scope_key", stored."workspace_id",
    stored."authority_id", stored."operation_id", stored."result_schema",
    stored."object_key", stored."sha256", stored."size_bytes",
    stored."media_type", stored."privacy_class", stored."source_digest",
    stored."created_at", stored."expires_at", false;
END
$$;

CREATE OR REPLACE FUNCTION record_generic_operation_artifact_object_version_v2(
  p_object_key TEXT,
  p_sha256 TEXT,
  p_privacy_class TEXT,
  p_object_version_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  changed INTEGER;
BEGIN
  IF NOT generic_operation_artifact_key_valid_v2(p_object_key, p_sha256, p_privacy_class)
    OR char_length(p_object_key) NOT BETWEEN 1 AND 200
    OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
    OR p_privacy_class IS NULL
    OR p_privacy_class NOT IN (
      'PUBLIC_ORGANIZATION', 'CONFIDENTIAL_TENANT', 'PERSONAL_DATA'
    )
    OR p_object_version_id IS NULL
    OR char_length(p_object_version_id) NOT BETWEEN 1 AND 1024
    OR p_object_version_id !~ '^[A-Za-z0-9._~+/=-]+$'
  THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;
  UPDATE "generic_operation_artifact_object" target
  SET "object_version_id" = p_object_version_id
  WHERE target."object_key" = p_object_key
    AND target."sha256" = p_sha256
    AND target."privacy_class" = p_privacy_class;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION 'GENERIC_OPERATION_ARTIFACT_INVALID'
      USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "generic_operation_artifact_object_version" (
    "object_key", "sha256", "privacy_class", "object_version_id"
  ) VALUES (p_object_key, p_sha256, p_privacy_class, p_object_version_id)
  ON CONFLICT ON CONSTRAINT "generic_operation_artifact_object_version_pkey"
    DO NOTHING;
END
$$;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.prepare_discovery_v3_artifact_v1(uuid,uuid,text,text,uuid,jsonb)'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ($old$'generic-operation-results/v1/final/personal-data/ws/' || p_workspace::text
    || '/sha256/' || left(reference->>'sha256', 2) || '/' || (reference->>'sha256')$old$, $new$generic_operation_artifact_key_v2(p_workspace::text, (reference->>'sha256'), 'PERSONAL_DATA')$new$)
  ) AS edits(anchor, replacement) LOOP
    IF length(definition) - length(replace(definition, patch.anchor, '')) <> length(patch.anchor) THEN
      RAISE EXCEPTION 'ARTIFACT_V2_MIGRATION_TARGET_MISMATCH';
    END IF;
    definition := replace(definition, patch.anchor, patch.replacement);
  END LOOP;
  EXECUTE definition;
END
$migration$;


DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.append_discovery_v3_artifact_v1(uuid,uuid,text,text,uuid,jsonb,timestamptz,text,smallint,boolean,text,text,text,boolean)'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ($old$'generic-operation-results/v1/final/personal-data/ws/' || p_workspace::text
    || '/sha256/' || left(body_sha256, 2) || '/' || body_sha256$old$, $new$generic_operation_artifact_key_v2(p_workspace::text, body_sha256, 'PERSONAL_DATA')$new$)
  ) AS edits(anchor, replacement) LOOP
    IF length(definition) - length(replace(definition, patch.anchor, '')) <> length(patch.anchor) THEN
      RAISE EXCEPTION 'ARTIFACT_V2_MIGRATION_TARGET_MISMATCH';
    END IF;
    definition := replace(definition, patch.anchor, patch.replacement);
  END LOOP;
  EXECUTE definition;
END
$migration$;


DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.lock_discovery_v3_artifact_promotion_v1(uuid,uuid,text,text,uuid,jsonb)'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ($old$'generic-operation-results/v1/final/personal-data/ws/' || p_workspace::text
    || '/sha256/' || left(body_sha256, 2) || '/' || body_sha256$old$, $new$generic_operation_artifact_key_v2(p_workspace::text, body_sha256, 'PERSONAL_DATA')$new$)
  ) AS edits(anchor, replacement) LOOP
    IF length(definition) - length(replace(definition, patch.anchor, '')) <> length(patch.anchor) THEN
      RAISE EXCEPTION 'ARTIFACT_V2_MIGRATION_TARGET_MISMATCH';
    END IF;
    definition := replace(definition, patch.anchor, patch.replacement);
  END LOOP;
  EXECUTE definition;
END
$migration$;


DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ($old$  -- Capture candidate PERSONAL_DATA object keys before deleting generic_operation_artifact
  SELECT COALESCE(ARRAY_AGG(DISTINCT a."object_key"), ARRAY[]::TEXT[])
  INTO v_candidate_keys
  FROM public."generic_operation_artifact" a
  WHERE a."workspace_id" = p_workspace_id
    AND a."privacy_class" = 'PERSONAL_DATA';$old$, $new$  -- Capture candidate operation artifact object keys before deleting generic_operation_artifact
  SELECT COALESCE(ARRAY_AGG(DISTINCT a."object_key"), ARRAY[]::TEXT[])
  INTO v_candidate_keys
  FROM public."generic_operation_artifact" a
  WHERE a."workspace_id" = p_workspace_id;$new$),
    ($old$  -- Prune ONLY unreferenced PERSONAL_DATA objects/versions previously used by this workspace
  IF COALESCE(array_length(v_candidate_keys, 1), 0) > 0 THEN
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_personal_objects
    FROM (
      SELECT jsonb_build_object(
        'objectKey', o."object_key",
        'sha256', o."sha256",
        'versionId', COALESCE(
          NULLIF(v."object_version_id", ''),
          NULLIF(o."object_version_id", ''),
          'null'
        ),
        'objectScope', CASE
          WHEN o."object_key" LIKE ('generic-operation-results/v1/final/personal-data/ws/' || p_workspace_id::text || '/%')
            THEN 'workspace'
          ELSE 'legacy_global'
        END
      ) AS item
      FROM public."generic_operation_artifact_object" o
      LEFT JOIN public."generic_operation_artifact_object_version" v
        ON v."object_key" = o."object_key"
      WHERE o."object_key" = ANY(v_candidate_keys)
        AND o."privacy_class" = 'PERSONAL_DATA'
        AND NOT EXISTS (
          SELECT 1 FROM public."generic_operation_artifact" a
          WHERE a."object_key" = o."object_key"
        )
    ) sub;

    DELETE FROM public."generic_operation_artifact_object_version" v
    USING public."generic_operation_artifact_object" o
    WHERE v."object_key" = o."object_key"
      AND o."object_key" = ANY(v_candidate_keys)
      AND o."privacy_class" = 'PERSONAL_DATA'
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object_version', v_rows); END IF;

    DELETE FROM public."generic_operation_artifact_object" o
    WHERE o."object_key" = ANY(v_candidate_keys)
      AND o."privacy_class" = 'PERSONAL_DATA'
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object', v_rows); END IF;
  END IF;$old$, $new$  -- Prune unreferenced tenant objects/versions previously used by this workspace
  IF COALESCE(array_length(v_candidate_keys, 1), 0) > 0 THEN
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    INTO v_personal_objects
    FROM (
      SELECT jsonb_build_object(
        'objectKey', o."object_key",
        'sha256', o."sha256",
        'versionId', COALESCE(
          NULLIF(v."object_version_id", ''),
          NULLIF(o."object_version_id", ''),
          'null'
        ),
        'objectScope', CASE
          WHEN o."object_key" = generic_operation_artifact_key_v2(p_workspace_id::text, o."sha256", o."privacy_class")
            THEN 'workspace'
          WHEN o."object_key" LIKE ('generic-operation-results/v1/final/personal-data/ws/' || p_workspace_id::text || '/%')
            THEN 'workspace'
          ELSE 'legacy_global'
        END
      ) AS item
      FROM public."generic_operation_artifact_object" o
      LEFT JOIN public."generic_operation_artifact_object_version" v
        ON v."object_key" = o."object_key"
      WHERE o."object_key" = ANY(v_candidate_keys)
        AND NOT EXISTS (
          SELECT 1 FROM public."generic_operation_artifact" a
          WHERE a."object_key" = o."object_key"
        )
    ) sub;

    DELETE FROM public."generic_operation_artifact_object_version" v
    USING public."generic_operation_artifact_object" o
    WHERE v."object_key" = o."object_key"
      AND o."object_key" = ANY(v_candidate_keys)
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object_version', v_rows); END IF;

    DELETE FROM public."generic_operation_artifact_object" o
    WHERE o."object_key" = ANY(v_candidate_keys)
      AND NOT EXISTS (
        SELECT 1 FROM public."generic_operation_artifact" a
        WHERE a."object_key" = o."object_key"
      );
    GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('generic_operation_artifact_object', v_rows); END IF;
  END IF;$new$)
  ) AS edits(anchor, replacement) LOOP
    IF length(definition) - length(replace(definition, patch.anchor, '')) <> length(patch.anchor) THEN
      RAISE EXCEPTION 'ARTIFACT_V2_MIGRATION_TARGET_MISMATCH';
    END IF;
    definition := replace(definition, patch.anchor, patch.replacement);
  END LOOP;
  EXECUTE definition;
END
$migration$;


-- All budget-lineage readers use one of these routines. Keep the existing
-- authority/RLS filters and retire v1 at the database read boundary too.
DO $migration$
DECLARE
  signature regprocedure;
  definition text;
  anchor text := 'FROM "generic_operation_artifact" artifact
  WHERE artifact."scope_key" =';
  qualified text := 'FROM "generic_operation_artifact" artifact
  WHERE artifact."object_key" = generic_operation_artifact_key_v2(
    artifact."scope_key", artifact."sha256", artifact."privacy_class")
    AND artifact."scope_key" =';
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public.find_exact_workspace_generic_operation_artifact_v1(uuid,uuid,uuid,uuid,text,text,bigint,text,timestamptz)'::regprocedure,
    'public.find_exact_platform_generic_operation_artifact_v1(uuid,uuid,uuid,text,text,bigint,text,timestamptz)'::regprocedure,
    'public.find_workspace_generic_operation_artifact_by_operation_v1(uuid,uuid,uuid,text)'::regprocedure,
    'public.find_platform_generic_operation_artifact_by_operation_v1(uuid,uuid,text)'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(signature);
    IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
      RAISE EXCEPTION 'ARTIFACT_V2_READ_MIGRATION_TARGET_MISMATCH';
    END IF;
    EXECUTE replace(definition, anchor, qualified);
  END LOOP;
END
$migration$;

-- v4 is the sole runtime settlement entry point. Its owner can still call
-- the internal predecessor to preserve budget and receipt semantics.
REVOKE EXECUTE ON FUNCTION
  public.settle_tool_budget_artifact_manifest_with_receipt_v2(text, uuid, bigint, jsonb, smallint, boolean, text, text, text, boolean, jsonb, text, text, uuid),
  public.settle_tool_budget_artifact_manifest_with_receipt_v3(text, uuid, bigint, jsonb, smallint, boolean, text, text, text, boolean, jsonb, text, text, uuid, text)
FROM PUBLIC, app_user, execution_budget_platform_writer;

COMMIT;
