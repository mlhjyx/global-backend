BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE INDEX contact_point_channel_idx ON public.contact_point(workspace_id, type, value);
CREATE TABLE public.contact_point_ownership_review (
 seq bigserial PRIMARY KEY, workspace_id uuid NOT NULL, contact_id uuid NOT NULL, point_id uuid NOT NULL,
 status text NOT NULL CHECK(status IN ('EXCLUSIVE','WITHDRAWN')), value_hash bytea NOT NULL,
 reviewed_by text NOT NULL, review_ref text NOT NULL CHECK(length(trim(review_ref)) BETWEEN 1 AND 200),
 FOREIGN KEY(workspace_id,contact_id) REFERENCES public.canonical_contact(workspace_id,id) ON DELETE CASCADE,
 FOREIGN KEY(point_id) REFERENCES public.contact_point(id) ON DELETE CASCADE,
 valid_until timestamptz(3), CHECK(status <> 'EXCLUSIVE' OR valid_until IS NOT NULL)
);
CREATE INDEX ownership_latest_idx ON public.contact_point_ownership_review(workspace_id, contact_id, point_id, seq DESC);
ALTER TABLE public.contact_point_ownership_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_point_ownership_review FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.contact_point_ownership_review FOR SELECT TO app_user USING (workspace_id=public.current_workspace_id());
REVOKE ALL ON public.contact_point_ownership_review FROM PUBLIC, app_user;
REVOKE ALL ON SEQUENCE public.contact_point_ownership_review_seq_seq FROM PUBLIC, app_user;
GRANT SELECT ON public.contact_point_ownership_review TO app_user;
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='identity_reviewer') THEN CREATE ROLE identity_reviewer NOLOGIN; END IF; END $$;
CREATE FUNCTION public.review_point_ownership_v1(ws uuid, person uuid, point uuid, decision text, ticket text, expiry timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
DECLARE digest bytea;
BEGIN
 SELECT sha256(convert_to(value,'UTF8')) INTO STRICT digest FROM public.contact_point
 WHERE workspace_id=ws AND contact_id=person AND id=point AND type IN ('phone','email','linkedin') FOR UPDATE;
 IF decision='EXCLUSIVE' AND (expiry IS NULL OR expiry <= clock_timestamp()) THEN RAISE EXCEPTION 'invalid expiry'; END IF;
 INSERT INTO public.contact_point_ownership_review(workspace_id,contact_id,point_id,status,value_hash,reviewed_by,review_ref,valid_until)
 VALUES(ws,person,point,decision,digest,session_user,ticket,expiry);
END $$;
REVOKE ALL ON FUNCTION public.review_point_ownership_v1(uuid,uuid,uuid,text,text,timestamptz) FROM PUBLIC,app_user;
GRANT EXECUTE ON FUNCTION public.review_point_ownership_v1(uuid,uuid,uuid,text,text,timestamptz) TO identity_reviewer;
-- Preserve previously corroborated registry observations at the cutover. Future
-- app_user inserts carry a tenant/row-bound proof verified by the reader.
CREATE TABLE public.contact_registry_observation (
 workspace_id uuid NOT NULL, contact_id uuid NOT NULL, value text NOT NULL, proof text NOT NULL,
 PRIMARY KEY(workspace_id,contact_id,value,proof),
 FOREIGN KEY(workspace_id,contact_id) REFERENCES public.canonical_contact(workspace_id,id) ON DELETE CASCADE
);
INSERT INTO public.contact_registry_observation
 SELECT DISTINCT p.workspace_id,p.contact_id,p.value,'migration' FROM public.contact_point p
 JOIN public.field_evidence f ON (f.workspace_id,f.entity_id)=(p.workspace_id,p.contact_id)
 WHERE p.type='external_id' AND p.value ~ '^uk-ch-officer:[A-Za-z0-9_-]{1,128}$'
 AND f.entity_type='contact' AND f.provider_key='companies_house' AND f.field='external_id' AND f.value=to_jsonb(p.value);
ALTER TABLE public.contact_registry_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_registry_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY registry_read ON public.contact_registry_observation FOR SELECT TO app_user USING(workspace_id=public.current_workspace_id());
CREATE POLICY registry_append ON public.contact_registry_observation FOR INSERT TO app_user WITH CHECK
 (workspace_id=public.current_workspace_id() AND value ~ '^uk-ch-officer:[A-Za-z0-9_-]{1,128}$'
 AND proof ~ '^bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64}$');
REVOKE ALL ON public.contact_registry_observation FROM PUBLIC,app_user;
GRANT SELECT,INSERT ON public.contact_registry_observation TO app_user;
COMMIT;
