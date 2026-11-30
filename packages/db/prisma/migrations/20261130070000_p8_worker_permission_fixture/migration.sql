SET lock_timeout = '3s';
-- P8 control: the worker can still call the function used by its permission test.
DO $p8$
BEGIN
  IF NOT has_function_privilege('runtime_worker', 'begin_site_build_provider_wire_v1(uuid,uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'P8 control: worker function permission missing';
  END IF;
END
$p8$;
