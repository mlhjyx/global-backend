BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.offering VALIDATE CONSTRAINT offering_capability_stage_chk;
ALTER TABLE public.offering VALIDATE CONSTRAINT offering_object_kind_chk;
ALTER TABLE public.offering VALIDATE CONSTRAINT offering_unique_identity_chk;
ALTER TABLE public.offering VALIDATE CONSTRAINT offering_company_tenant_fkey;

COMMIT;
