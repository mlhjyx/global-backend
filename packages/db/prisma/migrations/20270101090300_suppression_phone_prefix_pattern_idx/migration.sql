BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Keep anchored LIKE probes indexable even under non-C collations.
CREATE INDEX suppression_record_active_phone_prefix_idx
  ON public.suppression_record (workspace_id, value text_pattern_ops)
  WHERE revoked_at IS NULL AND type IN ('phone', 'whatsapp');

COMMIT;
