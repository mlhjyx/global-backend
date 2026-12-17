SET lock_timeout = '5s';

CREATE TABLE "communication_daily_quota" (
  "workspace_id" UUID NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "day" DATE NOT NULL,
  "requests" INTEGER NOT NULL CHECK ("requests" BETWEEN 1 AND 300),
  PRIMARY KEY ("workspace_id", "day")
);

CREATE TABLE "communication_receipt" (
  "workspace_id" UUID NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "request_id" UUID NOT NULL,
  "user_id" TEXT NOT NULL,
  "task" TEXT NOT NULL,
  "task_version" TEXT NOT NULL,
  "request_hmac" TEXT NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('running','completed','OUTCOME_UNKNOWN','OUTPUT_INVALID')),
  "created_at" TIMESTAMPTZ(3) NOT NULL,
  "ciphertext" TEXT,
  "result_expires_at" TIMESTAMPTZ(3),
  PRIMARY KEY ("workspace_id", "request_id")
);
CREATE INDEX "communication_receipt_workspace_id_created_at_idx"
  ON "communication_receipt"("workspace_id", "created_at");

ALTER TABLE "communication_daily_quota" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "communication_daily_quota" FORCE ROW LEVEL SECURITY;
CREATE POLICY "communication_daily_quota_tenant_isolation" ON "communication_daily_quota" TO app_user
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON "communication_daily_quota" TO app_user;

ALTER TABLE "communication_receipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "communication_receipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY "communication_receipt_tenant_isolation" ON "communication_receipt" TO app_user
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON "communication_receipt" TO app_user;

DO $purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."company_profile" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'PURGE_ANCHOR_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public."communication_daily_quota" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('communication_daily_quota', v_rows); END IF;
  DELETE FROM public."communication_receipt" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('communication_receipt', v_rows); END IF;
$steps$ || anchor);
END
$purge$;

RESET lock_timeout;
