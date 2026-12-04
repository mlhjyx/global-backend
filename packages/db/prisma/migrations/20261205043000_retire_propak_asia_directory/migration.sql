-- Informa Markets' terms prohibit commercial use and storing directory content
-- in electronic retrieval systems without prior written permission.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

UPDATE public.source_policy
SET terms_status = 'REVIEWED_RESTRICTED',
    review_status = 'SUSPENDED',
    allowed_purpose = '[]'::jsonb,
    notes = concat_ws(E'\n', notes, 'ProPak Asia: Informa Markets terms prohibit commercial directory use and electronic storage without written permission.'),
    updated_at = now()
WHERE domain = 'propakasia.com'
  AND (terms_status, review_status, allowed_purpose)
      IS DISTINCT FROM ('REVIEWED_RESTRICTED', 'SUSPENDED', '[]'::jsonb);

-- The seed assigns UUIDs per database. Match the seeded name and origin.
UPDATE public.source_channel
SET status = 'DISABLED', disabled_reason = 'GOVERNANCE', updated_at = now()
WHERE name = 'ProPak Asia 2026'
  AND mode = 'crawl' AND category = 'trade_fair'
  AND base_url = 'https://www.propakasia.com'
  AND (status, disabled_reason) IS DISTINCT FROM ('DISABLED', 'GOVERNANCE');

-- This review table has no reason column. The system reviewer identifies the
-- reason on each row, with the details recorded in the domain policy above.
UPDATE public.source_channel_record AS record
SET review_status = 'REJECTED',
    reviewed_by = 'system:governance:propak-terms-prohibit-commercial-use',
    reviewed_at = now(),
    reviewed_content_hash = NULL
FROM public.source_channel AS channel
WHERE record.channel_id = channel.id
  AND channel.name = 'ProPak Asia 2026'
  AND channel.mode = 'crawl' AND channel.category = 'trade_fair'
  AND channel.base_url = 'https://www.propakasia.com'
  AND record.review_status IN ('PENDING', 'APPROVED');

COMMIT;
