SET lock_timeout = '5s';

CREATE TYPE "understanding_stage_kind" AS ENUM ('fast', 'deep');
CREATE TYPE "understanding_stage_state" AS ENUM ('running', 'completed', 'failed', 'cancelled');

CREATE TABLE "understanding_stage_run" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "command_id" UUID NOT NULL,
  "website" TEXT NOT NULL,
  "stage" "understanding_stage_kind" NOT NULL,
  "state" "understanding_stage_state" NOT NULL DEFAULT 'running',
  "error_code" VARCHAR(120),
  "partial_pages" INTEGER NOT NULL DEFAULT 0,
  "delta" JSONB,
  "superseded_offerings" JSONB,
  "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMPTZ(3),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "understanding_stage_run_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "understanding_stage_run_command_stage_key"
    UNIQUE ("company_id", "command_id", "stage"),
  CONSTRAINT "understanding_stage_run_company_fkey"
    FOREIGN KEY ("company_id", "workspace_id")
    REFERENCES "company_profile" ("id", "workspace_id")
    ON DELETE CASCADE ON UPDATE NO ACTION
);

-- 按企业查最新 deep/fast 阶段状态（预览接口、列表批量查询、重复发起与深度看门狗共用）
CREATE INDEX "understanding_stage_run_company_latest_idx"
  ON "understanding_stage_run" ("workspace_id", "company_id", "stage", "started_at" DESC, "id" DESC);

ALTER TABLE "understanding_stage_run" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "understanding_stage_run" FORCE ROW LEVEL SECURITY;

CREATE POLICY "understanding_stage_run_tenant_isolation" ON "understanding_stage_run"
  TO app_user
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());

GRANT SELECT, INSERT, UPDATE ON "understanding_stage_run" TO app_user;

-- 允许两段式后台深度终稿将未触碰的首屏 NEEDS_REVIEW 草稿软归档为
-- status = 'EXPIRED' + verification_method = 'superseded_by_deep_understanding'。
-- 既有 human_review 审批约束、桥接约束与终态不可变保护全部原样保留。
ALTER TABLE "claim"
  DROP CONSTRAINT "claim_human_verification_check",
  ADD CONSTRAINT "claim_human_verification_check"
    CHECK ((
      (
        "verified_by" IS NULL
        AND "verified_at" IS NULL
        AND "verification_method" IS NULL
        AND "verification_proof" IS NULL
      )
      OR (
        "status" IN ('APPROVED', 'REVOKED', 'EXPIRED')
        AND "verified_by" IS NOT NULL
        AND nullif(btrim("verified_by"), '') IS NOT NULL
        AND "verified_at" IS NOT NULL
        AND "verification_method" IS NOT NULL
        AND "verification_method" = 'human_review'
        AND "verification_proof" IS NOT NULL
        AND jsonb_typeof("verification_proof") = 'object'
      )
      OR (
        "status" = 'EXPIRED'
        AND "verified_by" IS NULL
        AND "verified_at" IS NULL
        AND "verification_method" = 'superseded_by_deep_understanding'
        AND "verification_proof" IS NOT NULL
        AND jsonb_typeof("verification_proof") = 'object'
        AND jsonb_typeof("verification_proof" -> 'supersededAt') = 'string'
        AND jsonb_typeof("verification_proof" -> 'commandId') = 'string'
        AND jsonb_typeof("verification_proof" -> 'model') = 'string'
      )
    ) IS TRUE) NOT VALID;

ALTER TABLE "claim" VALIDATE CONSTRAINT "claim_human_verification_check";

CREATE OR REPLACE FUNCTION reject_bridged_claim_identity_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  audit_changed BOOLEAN;
  approval_transition BOOLEAN;
  deep_supersede_transition BOOLEAN;
  document_claim BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" = 'APPROVED' THEN
      RAISE EXCEPTION 'new Claim approval must transition from NEEDS_REVIEW';
    END IF;
    RETURN NEW;
  END IF;

  audit_changed := ROW(
    NEW."verified_by", NEW."verified_at", NEW."verification_method",
    NEW."verification_proof"
  ) IS DISTINCT FROM ROW(
    OLD."verified_by", OLD."verified_at", OLD."verification_method",
    OLD."verification_proof"
  );
  approval_transition :=
    OLD."status" = 'NEEDS_REVIEW' AND NEW."status" = 'APPROVED';
  deep_supersede_transition :=
    OLD."status" = 'NEEDS_REVIEW'
    AND NEW."status" = 'EXPIRED'
    AND OLD."origin_key" IS NULL
    AND OLD."fact_key" IS NULL
    AND NEW."origin_key" IS NULL
    AND NEW."fact_key" IS NULL
    AND ROW(
      NEW."workspace_id", NEW."company_id", NEW."source_id",
      NEW."type", NEW."statement", NEW."confidence", NEW."valid_until"
    ) IS NOT DISTINCT FROM ROW(
      OLD."workspace_id", OLD."company_id", OLD."source_id",
      OLD."type", OLD."statement", OLD."confidence", OLD."valid_until"
    )
    AND OLD."verified_by" IS NULL
    AND OLD."verified_at" IS NULL
    AND OLD."verification_method" IS NULL
    AND OLD."verification_proof" IS NULL
    AND NEW."verified_by" IS NULL
    AND NEW."verified_at" IS NULL
    AND NEW."verification_method" = 'superseded_by_deep_understanding'
    AND NEW."verification_proof" IS NOT NULL
    AND jsonb_typeof(NEW."verification_proof") = 'object'
    AND jsonb_typeof(NEW."verification_proof" -> 'supersededAt') = 'string'
    AND jsonb_typeof(NEW."verification_proof" -> 'commandId') = 'string'
    AND jsonb_typeof(NEW."verification_proof" -> 'model') = 'string'
    AND NOT EXISTS (
      SELECT 1 FROM public."claim_document_evidence" evidence
      WHERE evidence."claim_id" = OLD."id"
        AND evidence."workspace_id" = OLD."workspace_id"
    );

  IF EXISTS (
      SELECT 1 FROM public."brand_profile_claim_bridge"
      WHERE "claim_id" = OLD."id"
    ) OR OLD."status" IN ('APPROVED', 'REVOKED', 'EXPIRED')
  THEN
    IF ROW(
      NEW."workspace_id", NEW."company_id", NEW."source_id", NEW."origin_key",
      NEW."fact_key", NEW."type", NEW."statement", NEW."confidence", NEW."valid_until"
    ) IS DISTINCT FROM ROW(
      OLD."workspace_id", OLD."company_id", OLD."source_id", OLD."origin_key",
      OLD."fact_key", OLD."type", OLD."statement", OLD."confidence", OLD."valid_until"
    ) THEN
      RAISE EXCEPTION 'bridged or terminal Claim identity is immutable';
    END IF;
  END IF;

  IF NEW."status" = 'APPROVED'
    AND OLD."status" IS DISTINCT FROM 'APPROVED'
  THEN
    SELECT EXISTS (
      SELECT 1 FROM public."claim_document_evidence" evidence
      WHERE evidence."claim_id" = NEW."id"
        AND evidence."workspace_id" = NEW."workspace_id"
        AND evidence."company_id" = NEW."company_id"
    ) INTO document_claim;

    IF NEW."origin_key" IS NULL AND NEW."fact_key" IS NULL THEN
      IF document_claim THEN
        RAISE EXCEPTION 'document Claim approval requires its origin key';
      END IF;
    ELSIF NEW."origin_key" IS NOT NULL AND NEW."fact_key" IS NOT NULL THEN
      PERFORM 1
      FROM public."brand_profile_claim_bridge" bridge
      JOIN public."brand_profile_evidence_ref" ref
        ON ref."id" = bridge."evidence_ref_id"
       AND ref."workspace_id" = bridge."workspace_id"
       AND ref."site_id" = bridge."site_id"
       AND ref."brand_profile_id" = bridge."brand_profile_id"
      WHERE bridge."claim_id" = NEW."id"
        AND bridge."workspace_id" = NEW."workspace_id"
        AND bridge."company_profile_id" = NEW."company_id"
        AND ref."fact_key" = NEW."fact_key"
      LIMIT 1
      FOR SHARE OF bridge;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'origin-keyed Claim approval requires a surviving exact bridge';
      END IF;
    ELSE
      IF NOT document_claim THEN
        RAISE EXCEPTION 'origin-keyed Claim approval requires a surviving exact bridge';
      END IF;
    END IF;

    IF NOT COALESCE((
      approval_transition
      AND NEW."version" = OLD."version" + 1
      AND OLD."verified_by" IS NULL
      AND OLD."verified_at" IS NULL
      AND OLD."verification_method" IS NULL
      AND OLD."verification_proof" IS NULL
      AND NEW."verified_by" IS NOT NULL
      AND nullif(btrim(NEW."verified_by"), '') IS NOT NULL
      AND NEW."verified_at" IS NOT NULL
      AND NEW."verification_method" IS NOT NULL
      AND NEW."verification_method" = 'human_review'
      AND NEW."verification_proof" IS NOT NULL
      AND jsonb_typeof(NEW."verification_proof") = 'object'
      AND jsonb_typeof(NEW."verification_proof" -> 'action') = 'string'
      AND NEW."verification_proof" ->> 'action' = 'claim_approval'
      AND jsonb_typeof(NEW."verification_proof" -> 'proofVersion') = 'number'
      AND jsonb_typeof(NEW."verification_proof" -> 'approvedVersion') = 'number'
      AND NEW."verification_proof" -> 'approvedVersion' = to_jsonb(NEW."version")
    ), FALSE) THEN
      RAISE EXCEPTION 'Claim approval requires a complete human verification proof';
    END IF;

    IF document_claim THEN
      IF NOT COALESCE((
        NEW."verification_proof" -> 'proofVersion' = '4'::jsonb
        AND jsonb_typeof(NEW."verification_proof" -> 'documentReferenceId') = 'string'
        AND NEW."verification_proof" ->> 'documentReferenceId' = (
          SELECT evidence."id"::text FROM public."claim_document_evidence" evidence
          WHERE evidence."claim_id" = NEW."id" AND evidence."workspace_id" = NEW."workspace_id"
        )
        AND jsonb_typeof(NEW."verification_proof" -> 'bindingHash') = 'string'
        AND NEW."verification_proof" ->> 'bindingHash' ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(NEW."verification_proof" -> 'claimDigest') = 'string'
        AND NEW."verification_proof" ->> 'claimDigest' ~ '^[0-9a-f]{64}$'
      ), FALSE) THEN
        RAISE EXCEPTION 'Document Claim approval requires a complete v4 proof';
      END IF;
    ELSE
      IF NOT COALESCE((
        NEW."verification_proof" -> 'proofVersion' = '3'::jsonb
        AND jsonb_typeof(NEW."verification_proof" -> 'claimDigest') = 'string'
        AND NEW."verification_proof" ->> 'claimDigest' ~ '^[0-9a-f]{64}$'
      ), FALSE) THEN
        RAISE EXCEPTION 'Claim approval requires a complete v3 human verification proof';
      END IF;
    END IF;
  END IF;

  IF audit_changed AND NOT approval_transition AND NOT deep_supersede_transition THEN
    RAISE EXCEPTION 'Claim approval audit is immutable after initial approval';
  END IF;

  RETURN NEW;
END
$$;

-- 同步更新整工作空间物理清除函数 `purge_workspace_tenant_data_v1`（幂等：已含删除步时安全跳过）
DO $update_purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."company_profile" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF position('DELETE FROM public."understanding_stage_run"' IN definition) > 0 THEN
    RETURN;
  END IF;
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'UNDERSTANDING_STAGE_RUN_PURGE_ANCHOR_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public."understanding_stage_run" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('understanding_stage_run', v_rows); END IF;

$steps$ || anchor);
END
$update_purge$;

RESET lock_timeout;
