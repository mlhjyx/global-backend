BEGIN;
SET LOCAL lock_timeout = '5s';

-- The customer worker does not read the former platform schedule kill switches.
DROP TABLE public.platform_schedule_config RESTRICT;

COMMIT;
