-- A first confirmation may carry an opaque SaaS reference. Historical rows
-- remain NULL and keep the same freeze trigger, workspace policy and purge path.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.discovery_plan_confirmation
  ADD COLUMN employee_evidence_ref uuid;

COMMIT;
