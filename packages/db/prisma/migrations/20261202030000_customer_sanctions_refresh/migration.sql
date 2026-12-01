BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'runtime_sanctions_refresh') THEN
    CREATE ROLE runtime_sanctions_refresh NOLOGIN NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO runtime_sanctions_refresh;
GRANT SELECT ON public.sanctions_source TO runtime_sanctions_refresh;
GRANT UPDATE (last_refreshed_at, last_fetch_status, publish_date, record_count, updated_at)
  ON public.sanctions_source TO runtime_sanctions_refresh;
GRANT SELECT, INSERT, UPDATE ON public.sanctions_entity TO runtime_sanctions_refresh;

COMMIT;
