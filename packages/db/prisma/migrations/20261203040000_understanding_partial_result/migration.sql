BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.company_profile
  ADD COLUMN understanding_partial boolean NOT NULL DEFAULT false;
COMMIT;
