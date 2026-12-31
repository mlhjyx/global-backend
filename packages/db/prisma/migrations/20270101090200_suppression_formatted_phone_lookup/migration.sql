BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Canonical +digits rows use the existing (workspace_id, type, value) key.
-- Limit the compatibility query to active, formatted historical values.
CREATE INDEX suppression_record_formatted_phone_idx ON public.suppression_record (workspace_id)
  WHERE revoked_at IS NULL AND type IN ('phone', 'whatsapp') AND value !~ '^[+][0-9]+$';

COMMIT;
