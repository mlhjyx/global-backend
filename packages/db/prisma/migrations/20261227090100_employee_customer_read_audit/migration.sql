-- Keep the existing five purposes valid during a rolling upgrade. No grants,
-- RLS policies, retention or historical audit rows change.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.personal_data_access_audit
  ADD CONSTRAINT personal_data_access_audit_purpose_v2_check CHECK (
    purpose IN (
      'contact_discovery', 'email_guess', 'email_verification',
      'run_contact_materialization', 'run_email_guess', 'employee_customer_read'
    )
  ) NOT VALID;
ALTER TABLE public.personal_data_access_audit
  VALIDATE CONSTRAINT personal_data_access_audit_purpose_v2_check;
ALTER TABLE public.personal_data_access_audit
  DROP CONSTRAINT personal_data_access_audit_purpose_check;
ALTER TABLE public.personal_data_access_audit
  RENAME CONSTRAINT personal_data_access_audit_purpose_v2_check
  TO personal_data_access_audit_purpose_check;
COMMIT;
