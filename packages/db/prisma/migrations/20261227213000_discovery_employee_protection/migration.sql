BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The parent already has tenant RLS, an immutable v4 command, its original
-- confirmation FK and a purge path. No backfill and no new principal grants.
ALTER TABLE public.discovery_run ADD COLUMN employee_protection_sha256 varchar(64);

CREATE FUNCTION public.guard_discovery_employee_protection() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.employee_protection_sha256 IS NOT NULL THEN
    IF NEW.employee_protection_sha256 IS DISTINCT FROM OLD.employee_protection_sha256
       OR (NEW.phases->'stopRequestedAt') IS DISTINCT FROM (OLD.phases->'stopRequestedAt') THEN
      RAISE EXCEPTION 'DISCOVERY_PROTECTION_IMMUTABLE' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.employee_protection_sha256 IS NOT NULL THEN
    IF TG_OP <> 'UPDATE' OR (
      NEW.execution_contract_version=4 AND NEW.icp_snapshot_version=1
      AND NEW.confirmation_id IS NOT NULL AND NEW.execution_attempt_id IS NOT NULL
      AND NEW.employee_protection_sha256 ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(NEW.phases->'stopRequestedAt')='string'
      AND length(btrim(NEW.phases->>'stopRequestedAt')) > 0
    ) IS NOT TRUE THEN
      RAISE EXCEPTION 'DISCOVERY_PROTECTION_INVALID' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_discovery_employee_protection() FROM PUBLIC;
CREATE TRIGGER guard_discovery_employee_protection
  BEFORE INSERT OR UPDATE OF employee_protection_sha256,phases ON public.discovery_run
  FOR EACH ROW EXECUTE FUNCTION public.guard_discovery_employee_protection();
COMMIT;
