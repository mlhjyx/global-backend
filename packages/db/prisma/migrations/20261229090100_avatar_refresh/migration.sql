BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.contact_avatar_refresh (
 workspace_id uuid NOT NULL,
 company_id uuid NOT NULL,
 cursor text,
 attempts integer NOT NULL DEFAULT 0,
 retry_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 completed_at timestamptz(3),
 PRIMARY KEY (workspace_id,company_id),
 CONSTRAINT contact_avatar_refresh_workspace_id_company_id_fkey FOREIGN KEY(workspace_id,company_id)
  REFERENCES public.canonical_company(workspace_id,id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX contact_avatar_refresh_workspace_id_retry_at_idx ON public.contact_avatar_refresh(workspace_id,retry_at);
ALTER TABLE public.contact_avatar_refresh ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_avatar_refresh FORCE ROW LEVEL SECURITY;
CREATE POLICY avatar_refresh_workspace ON public.contact_avatar_refresh
 USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
REVOKE ALL ON public.contact_avatar_refresh FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_avatar_refresh TO app_user;
COMMIT;
