-- PR-B (2026-12-07 精简个人级合规):
--   1) suppression_record 增加 actor_id / updated_at / revoked_at / revoked_by 审计与软撤回列，
--      并将存量行的 updated_at 回填为 created_at（避免存量记录显示为迁移执行时间）；
--   2) 扩展 reason 约束以区分 recipient_request（可软撤回）与 hard_bounce；
--      退订与投诉仅允许 LEGAL 保护级别，不放宽到 PREFERENCE；
--   3) 更新 enforce_suppression_record_immutable() 触发器，仅放行 email/phone/whatsapp 上
--      recipient_request 的软撤回、重新启用与向更严原因的单向升级，LEGAL 行的所有字段（含 actor_id 与 updated_at）
--      均不可修改；
--   4) 扩展 outreach_global_suppression_reason_check 以允许写入 hard_bounce（不改不删既有历史行）。
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "suppression_record"
  ADD COLUMN "actor_id" VARCHAR(256),
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "revoked_at" TIMESTAMP(3),
  ADD COLUMN "revoked_by" VARCHAR(256);

-- 存量行 updated_at 回填为 created_at（此时旧触发器仍在生效，放行非核心列更新）。
UPDATE "suppression_record"
  SET "updated_at" = "created_at"
  WHERE "updated_at" IS DISTINCT FROM "created_at";

ALTER TABLE "suppression_record"
  DROP CONSTRAINT "suppression_record_preference_reason_check",
  ADD CONSTRAINT "suppression_record_preference_reason_check"
  CHECK (
    "protection_class" <> 'PREFERENCE'
    OR "reason" IS NULL
    OR lower("reason") IN (
      'manual',
      'bounce',
      'hard_bounce',
      'recipient_request'
    )
  ),
  ADD CONSTRAINT "suppression_record_revocation_consistency_check"
  CHECK (
    ("revoked_at" IS NULL AND "revoked_by" IS NULL)
    OR (
      "revoked_at" IS NOT NULL
      AND "revoked_by" IS NOT NULL
      AND char_length(btrim("revoked_by")) > 0
      AND "protection_class" = 'PREFERENCE'
      AND lower(COALESCE("reason", '')) = 'recipient_request'
      AND "type" IN ('email', 'phone', 'whatsapp')
    )
  );

ALTER TABLE "outreach_global_suppression"
  DROP CONSTRAINT "outreach_global_suppression_reason_check",
  ADD CONSTRAINT "outreach_global_suppression_reason_check"
  CHECK ("reason" IN ('unsubscribe', 'bounce', 'hard_bounce', 'complaint', 'manual', 'legal'));

CREATE OR REPLACE FUNCTION enforce_suppression_record_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_reason text := lower(COALESCE(OLD."reason", ''));
  new_reason text := lower(COALESCE(NEW."reason", ''));
  old_is_revocable_request boolean :=
    OLD."protection_class" = 'PREFERENCE'
    AND old_reason = 'recipient_request'
    AND OLD."type" IN ('email', 'phone', 'whatsapp');
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."type" IS DISTINCT FROM OLD."type"
     OR NEW."value" IS DISTINCT FROM OLD."value"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'suppression facts are immutable';
  END IF;

  IF OLD."protection_class" = 'LEGAL' THEN
    IF NEW."protection_class" <> 'LEGAL' THEN
      RAISE EXCEPTION 'legal suppression cannot be downgraded';
    END IF;
    IF NEW."reason" IS DISTINCT FROM OLD."reason" THEN
      RAISE EXCEPTION 'suppression facts are immutable';
    END IF;
    IF NEW."revoked_at" IS NOT NULL OR NEW."revoked_by" IS NOT NULL THEN
      RAISE EXCEPTION 'legal suppression cannot be revoked';
    END IF;
    IF NEW."actor_id" IS DISTINCT FROM OLD."actor_id"
       OR NEW."updated_at" IS DISTINCT FROM OLD."updated_at" THEN
      RAISE EXCEPTION 'legal suppression metadata is immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT old_is_revocable_request THEN
    IF NEW."reason" IS DISTINCT FROM OLD."reason" THEN
      RAISE EXCEPTION 'suppression facts are immutable';
    END IF;
    IF NEW."revoked_at" IS NOT NULL OR NEW."revoked_by" IS NOT NULL THEN
      RAISE EXCEPTION 'only recipient_request suppression can be revoked';
    END IF;
    RETURN NEW;
  END IF;

  -- OLD is PREFERENCE + recipient_request on email/phone/whatsapp.
  IF new_reason = 'recipient_request' THEN
    IF NEW."protection_class" <> 'PREFERENCE' THEN
      RAISE EXCEPTION 'recipient_request suppression must remain PREFERENCE';
    END IF;
    IF (NEW."revoked_at" IS NULL) <> (NEW."revoked_by" IS NULL) THEN
      RAISE EXCEPTION 'revoked_at and revoked_by must be set together';
    END IF;
    IF NEW."revoked_by" IS NOT NULL AND char_length(btrim(NEW."revoked_by")) = 0 THEN
      RAISE EXCEPTION 'revoked_by must not be empty';
    END IF;
    RETURN NEW;
  END IF;

  IF new_reason IN ('unsubscribe_link', 'unsubscribe', 'complaint')
     AND NEW."protection_class" = 'LEGAL'
     AND NEW."revoked_at" IS NULL
     AND NEW."revoked_by" IS NULL THEN
    RETURN NEW;
  END IF;

  IF new_reason IN ('hard_bounce', 'bounce')
     AND NEW."protection_class" IN ('PREFERENCE', 'LEGAL')
     AND NEW."revoked_at" IS NULL
     AND NEW."revoked_by" IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'suppression transition not permitted';
END;
$$;

COMMIT;
