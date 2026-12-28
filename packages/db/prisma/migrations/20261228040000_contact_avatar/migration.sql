BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.contact_avatar (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  company_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('website','exa')),
  origin text NOT NULL,
  evidence text NOT NULL CHECK (evidence IN ('named_image','same_card','personal_channel','profile_image')),
  source_key text NOT NULL,
  source_cipher text,
  grant_ref text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','REVIEW','APPROVED','REJECTED','FAILED')),
  image_key text,
  thumbnail text,
  observed_at timestamptz(3) NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL,
  reviewed_by text,
  retry_at timestamptz(3),
  attempts integer NOT NULL DEFAULT 0,
  CONSTRAINT contact_avatar_workspace_id_company_id_contact_id_fkey
    FOREIGN KEY (workspace_id,company_id,contact_id)
    REFERENCES public.canonical_contact(workspace_id,company_id,id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CHECK (source_cipher IS NULL OR (source_cipher LIKE 'enc:v2:%' AND octet_length(source_cipher) <= 32768)),
  CHECK (thumbnail IS NULL OR (thumbnail LIKE 'enc:v2:%' AND octet_length(thumbnail) <= 130000)),
  CHECK ((status IN ('REVIEW','APPROVED')) = (thumbnail IS NOT NULL)),
  CHECK ((status IN ('REVIEW','APPROVED','QUEUED')) = (source_cipher IS NOT NULL)),
  CHECK (status <> 'APPROVED' OR (image_key IS NOT NULL AND reviewed_by IS NOT NULL))
);
CREATE UNIQUE INDEX contact_avatar_workspace_id_contact_id_source_key_key ON public.contact_avatar(workspace_id, contact_id, source_key);
CREATE INDEX contact_avatar_workspace_id_status_expires_at_idx ON public.contact_avatar(workspace_id, status, expires_at);
CREATE INDEX contact_avatar_workspace_id_image_key_idx ON public.contact_avatar(workspace_id, image_key);
CREATE UNIQUE INDEX contact_avatar_one_active_per_contact ON public.contact_avatar(workspace_id, contact_id) WHERE status='APPROVED';
ALTER TABLE public.contact_avatar ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_avatar FORCE ROW LEVEL SECURITY;
CREATE POLICY contact_avatar_workspace ON public.contact_avatar
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.contact_avatar FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_avatar TO app_user;
COMMIT;
