BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION
  public.heartbeat_platform_worker_runtime_process_lease(uuid,runtime_process_state,timestamptz),
  public.register_platform_worker_runtime_process_lease_v2(uuid,text,text,text,text,text,timestamptz,text,text,text,text),
  public.terminalize_platform_worker_runtime_process_lease_v2(uuid,text,text,text,text,text,timestamptz,timestamptz,text,text,text,text)
RESTRICT;

DELETE FROM public.runtime_process_lease WHERE role = 'PLATFORM_WORKER';

COMMIT;
