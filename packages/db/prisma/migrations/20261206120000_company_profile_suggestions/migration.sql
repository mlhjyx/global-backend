SET lock_timeout = '5s';

CREATE TYPE "company_profile_suggestion_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "company_profile_suggestion" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "company_id" UUID NOT NULL,
  "base_version" INTEGER NOT NULL,
  "patch" JSONB NOT NULL,
  "status" "company_profile_suggestion_status" NOT NULL DEFAULT 'PENDING',
  "submitted_by" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewed_by" TEXT,
  "reviewed_at" TIMESTAMPTZ(3),
  CONSTRAINT "company_profile_suggestion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "company_profile_suggestion_company_fkey"
    FOREIGN KEY ("company_id", "workspace_id") REFERENCES "company_profile" ("id", "workspace_id")
    ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE INDEX "company_profile_suggestion_queue_idx"
  ON "company_profile_suggestion" ("workspace_id", "company_id", "status", "created_at", "id");

ALTER TABLE "company_profile_suggestion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_profile_suggestion" FORCE ROW LEVEL SECURITY;
CREATE POLICY "company_profile_suggestion_tenant_isolation" ON "company_profile_suggestion"
  TO app_user
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());

GRANT SELECT, INSERT, UPDATE ON "company_profile_suggestion" TO app_user;

RESET lock_timeout;
