BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "sanctions_screening_evidence" (
    "workspace_id" UUID NOT NULL,
    "execution_key" TEXT NOT NULL,
    "lead_id" UUID NOT NULL,
    "canonical_company_id" UUID NOT NULL,
    "company_version" INTEGER NOT NULL,
    "delivery_event_id" UUID,
    "outcome" TEXT NOT NULL CHECK ("outcome" IN ('clear', 'potential_match')),
    "matches" JSONB NOT NULL,
    "screened_at" TIMESTAMP(3) NOT NULL,
    "list_versions" JSONB NOT NULL,
    "list_watermarks" JSONB NOT NULL,
    "rule_version" TEXT NOT NULL,
    "list_stale" BOOLEAN NOT NULL,
    CONSTRAINT "sanctions_screening_evidence_pkey" PRIMARY KEY ("workspace_id", "execution_key"),
    CONSTRAINT "sanctions_screening_evidence_lead_fkey"
      FOREIGN KEY ("workspace_id", "lead_id") REFERENCES "lead" ("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "sanctions_screening_evidence_company_time_idx"
    ON "sanctions_screening_evidence" ("workspace_id", "canonical_company_id", "screened_at" DESC);
CREATE INDEX "sanctions_screening_evidence_lead_idx"
    ON "sanctions_screening_evidence" ("workspace_id", "lead_id");
CREATE INDEX "sanctions_screening_evidence_delivery_idx"
    ON "sanctions_screening_evidence" ("workspace_id", "delivery_event_id");

ALTER TABLE "sanctions_screening_evidence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sanctions_screening_evidence" FORCE ROW LEVEL SECURITY;
CREATE POLICY "sanctions_screening_evidence_tenant_isolation" ON "sanctions_screening_evidence"
  USING ("workspace_id" = public.current_workspace_id())
  WITH CHECK ("workspace_id" = public.current_workspace_id());
REVOKE ALL ON "sanctions_screening_evidence" FROM PUBLIC, app_user;
GRANT SELECT, INSERT ON "sanctions_screening_evidence" TO app_user;

COMMIT;
