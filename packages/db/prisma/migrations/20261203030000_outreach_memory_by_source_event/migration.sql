BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the existing discovery key until both replacement indexes are ready.
CREATE UNIQUE INDEX "mem_run_episode_non_outreach_key"
  ON "mem_run_episode" ("workspace_id", "workflow_type", "run_id", "phase")
  WHERE "workflow_type" <> 'outreach_feedback';

CREATE UNIQUE INDEX "mem_run_episode_outreach_event_key"
  ON "mem_run_episode" ("workspace_id", "source_event_id")
  WHERE "workflow_type" = 'outreach_feedback';

-- Outreach events can predate discovery. They still belong to a workspace
-- and must be deleted with it even when the composite run FK does not apply.
ALTER TABLE "mem_run_episode"
  DROP CONSTRAINT "mem_run_episode_key",
  ALTER COLUMN "run_id" DROP NOT NULL,
  ADD CONSTRAINT "mem_run_episode_non_outreach_run_check"
    CHECK ("run_id" IS NOT NULL OR "workflow_type" = 'outreach_feedback') NOT VALID,
  ADD CONSTRAINT "mem_run_episode_workspace_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspace" ("id")
    ON DELETE CASCADE ON UPDATE RESTRICT NOT VALID;

ALTER TABLE "mem_run_episode"
  VALIDATE CONSTRAINT "mem_run_episode_non_outreach_run_check",
  VALIDATE CONSTRAINT "mem_run_episode_workspace_fkey";
COMMIT;
