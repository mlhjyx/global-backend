BEGIN;
SET LOCAL lock_timeout = '2s';

-- The dedicated customer worker already writes these tables. Never grant extra
-- permissions here or leave a deployment without a working aggregation role.
DO $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'public.metric_observation', 'public.metric_rollup_daily', 'public.metric_rollup_weekly'
  ] LOOP
    IF NOT has_table_privilege('runtime_customer_worker_ops', relation_name, 'SELECT')
       OR NOT has_table_privilege('runtime_customer_worker_ops', relation_name, 'INSERT')
       OR (relation_name <> 'public.metric_observation'
           AND NOT has_table_privilege('runtime_customer_worker_ops', relation_name, 'UPDATE'))
       OR NOT has_table_privilege('app_user', relation_name, 'SELECT') THEN
      RAISE EXCEPTION 'MEASUREMENT_WRITER_NOT_READY: %', relation_name;
    END IF;
  END LOOP;
END $$;

REVOKE INSERT ON TABLE public.metric_observation FROM app_user;
REVOKE INSERT, UPDATE ON TABLE public.metric_rollup_daily FROM app_user;
REVOKE INSERT, UPDATE ON TABLE public.metric_rollup_weekly FROM app_user;

DO $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'public.metric_observation', 'public.metric_rollup_daily', 'public.metric_rollup_weekly'
  ] LOOP
    IF has_any_column_privilege('app_user', relation_name, 'INSERT, UPDATE')
       OR has_table_privilege('app_user', relation_name, 'DELETE, TRUNCATE') THEN
      RAISE EXCEPTION 'MEASUREMENT_TENANT_STILL_WRITABLE: %', relation_name;
    END IF;
  END LOOP;
END $$;
COMMIT;
