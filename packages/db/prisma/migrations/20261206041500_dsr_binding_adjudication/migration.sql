BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.patent_inventor_cache ADD COLUMN dsr_observation_key text;
CREATE UNIQUE INDEX deletion_request_workspace_id_id_key ON public.deletion_request(workspace_id,id);
ALTER TABLE public.deletion_binding_review
 DROP CONSTRAINT deletion_binding_review_request_id_fkey,
 ADD CONSTRAINT binding_review_request_fk FOREIGN KEY(workspace_id,request_id)
   REFERENCES public.deletion_request(workspace_id,id) ON DELETE CASCADE,
 ADD COLUMN status text NOT NULL DEFAULT 'PENDING' CHECK(status IN
   ('PENDING','ERASE_APPROVED','CONFIRMED_ERASED','RETAINED','STRONG_ERASED')),
 ADD COLUMN due_at timestamptz(3), ADD COLUMN reviewed_at timestamptz(3),
 ADD COLUMN reviewed_by text, ADD COLUMN review_ref text,
 ADD COLUMN patent_norm text, ADD COLUMN patent_country text, ADD COLUMN patent_key text, ADD COLUMN patent_cipher_hash text;
UPDATE public.deletion_binding_review q SET due_at=r.created_at + interval '20 days'
 FROM public.deletion_request r WHERE r.id=q.request_id;
ALTER TABLE public.deletion_binding_review ALTER COLUMN due_at SET NOT NULL;
CREATE INDEX binding_review_due_idx ON public.deletion_binding_review(status,due_at);
CREATE INDEX binding_review_contact_idx ON public.deletion_binding_review(workspace_id,candidate_type,candidate_id,status);
DROP INDEX public.deletion_request_active_subject_uniq;
CREATE UNIQUE INDEX deletion_request_active_subject_uniq ON public.deletion_request(workspace_id,subject_type,subject_id)
 WHERE status IN ('RECEIVED','FROZEN','ERASING','AWAITING_BINDING_REVIEW');
REVOKE INSERT ON public.deletion_binding_review FROM app_user;
GRANT SELECT ON public.deletion_binding_review TO app_user;
CREATE POLICY tenant_review_read ON public.deletion_binding_review FOR SELECT TO app_user
 USING(workspace_id=public.current_workspace_id());
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='dsr_binding_reviewer') THEN
 CREATE ROLE dsr_binding_reviewer NOLOGIN;
END IF; END $$;

-- Keep the cache, the erase operation and the insert fence on one canonical scope.
CREATE FUNCTION public.patent_company_norm_v3(label text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path=pg_catalog, pg_temp AS $$
 SELECT coalesce(string_agg(t,' ' ORDER BY n),'') FROM regexp_split_to_table(
   regexp_replace(regexp_replace(lower(normalize(coalesce(label,''))), '有限公司|株式会社|주식회사', ' ', 'g'), '\m(s\.\s*r\.\s*l(?:\.\s*s)?|s\.\s*p\.\s*a|s\.\s*n\.\s*c|b\.\s*v|n\.\s*v|v\.\s*o\.\s*f|s\.\s*a(?:\.\s*s)?|e\.\s*v)\.?', ' ', 'g'),
   '[^[:alnum:]]+') WITH ORDINALITY AS words(t,n)
 WHERE t<>'' AND t <> ALL(ARRAY['gmbh','ag','aktiengesellschaft','se','societas','europaea','kg','kgaa','ohg',
 'mbh','kommanditgesellschaft','gesellschaft','mit','beschränkter','beschrankter','haftung','co','and','und','ltd','limited','llc','llp','inc','incorporated','corp','corporation','company','holding','holdings','plc','bv','nv','pty','srl','srls','spa','sa','ab','oy','sas','snc','societa','società','responsabilita','responsabilità','limitata','azioni','unipersonale','semplificata','vof','ltda','bhd','sdn','berhad','eireli','şti','sti','ltée','ltee','ev','as'])
$$;
CREATE FUNCTION public.patent_country_v3(label text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
 SET search_path=pg_catalog, pg_temp AS $$ SELECT CASE lower(trim(coalesce(label,'')))
 WHEN 'argentina' THEN 'ar'
 WHEN 'aus' THEN 'au'
 WHEN 'australia' THEN 'au'
 WHEN 'austria' THEN 'at'
 WHEN 'aut' THEN 'at'
 WHEN 'belgique' THEN 'be'
 WHEN 'belgium' THEN 'be'
 WHEN 'belgië' THEN 'be'
 WHEN 'bra' THEN 'br'
 WHEN 'brasil' THEN 'br'
 WHEN 'brazil' THEN 'br'
 WHEN 'can' THEN 'ca'
 WHEN 'canada' THEN 'ca'
 WHEN 'che' THEN 'ch'
 WHEN 'chile' THEN 'cl'
 WHEN 'china' THEN 'cn'
 WHEN 'chn' THEN 'cn'
 WHEN 'colombia' THEN 'co'
 WHEN 'czech republic' THEN 'cz'
 WHEN 'czechia' THEN 'cz'
 WHEN 'danmark' THEN 'dk'
 WHEN 'denmark' THEN 'dk'
 WHEN 'deu' THEN 'de'
 WHEN 'deutschland' THEN 'de'
 WHEN 'egypt' THEN 'eg'
 WHEN 'england' THEN 'gb'
 WHEN 'esp' THEN 'es'
 WHEN 'espana' THEN 'es'
 WHEN 'españa' THEN 'es'
 WHEN 'finland' THEN 'fi'
 WHEN 'fra' THEN 'fr'
 WHEN 'france' THEN 'fr'
 WHEN 'gbr' THEN 'gb'
 WHEN 'germany' THEN 'de'
 WHEN 'great britain' THEN 'gb'
 WHEN 'greece' THEN 'gr'
 WHEN 'holland' THEN 'nl'
 WHEN 'hungary' THEN 'hu'
 WHEN 'ind' THEN 'in'
 WHEN 'india' THEN 'in'
 WHEN 'indonesia' THEN 'id'
 WHEN 'ireland' THEN 'ie'
 WHEN 'israel' THEN 'il'
 WHEN 'ita' THEN 'it'
 WHEN 'italia' THEN 'it'
 WHEN 'italy' THEN 'it'
 WHEN 'japan' THEN 'jp'
 WHEN 'jpn' THEN 'jp'
 WHEN 'korea' THEN 'kr'
 WHEN 'kuwait' THEN 'kw'
 WHEN 'malaysia' THEN 'my'
 WHEN 'mexico' THEN 'mx'
 WHEN 'morocco' THEN 'ma'
 WHEN 'mys' THEN 'my'
 WHEN 'méxico' THEN 'mx'
 WHEN 'nederland' THEN 'nl'
 WHEN 'netherlands' THEN 'nl'
 WHEN 'new zealand' THEN 'nz'
 WHEN 'nld' THEN 'nl'
 WHEN 'norge' THEN 'no'
 WHEN 'norway' THEN 'no'
 WHEN 'oesterreich' THEN 'at'
 WHEN 'oman' THEN 'om'
 WHEN 'peru' THEN 'pe'
 WHEN 'perú' THEN 'pe'
 WHEN 'philippines' THEN 'ph'
 WHEN 'pol' THEN 'pl'
 WHEN 'poland' THEN 'pl'
 WHEN 'polska' THEN 'pl'
 WHEN 'portugal' THEN 'pt'
 WHEN 'qatar' THEN 'qa'
 WHEN 'romania' THEN 'ro'
 WHEN 'russia' THEN 'ru'
 WHEN 'saudi arabia' THEN 'sa'
 WHEN 'schweiz' THEN 'ch'
 WHEN 'singapore' THEN 'sg'
 WHEN 'south africa' THEN 'za'
 WHEN 'south korea' THEN 'kr'
 WHEN 'spain' THEN 'es'
 WHEN 'suisse' THEN 'ch'
 WHEN 'suomi' THEN 'fi'
 WHEN 'sverige' THEN 'se'
 WHEN 'svizzera' THEN 'ch'
 WHEN 'sweden' THEN 'se'
 WHEN 'switzerland' THEN 'ch'
 WHEN 'thailand' THEN 'th'
 WHEN 'tur' THEN 'tr'
 WHEN 'turkey' THEN 'tr'
 WHEN 'turkiye' THEN 'tr'
 WHEN 'türkiye' THEN 'tr'
 WHEN 'uae' THEN 'ae'
 WHEN 'uk' THEN 'gb'
 WHEN 'united arab emirates' THEN 'ae'
 WHEN 'united kingdom' THEN 'gb'
 WHEN 'united states' THEN 'us'
 WHEN 'usa' THEN 'us'
 WHEN 'viet nam' THEN 'vn'
 WHEN 'vietnam' THEN 'vn'
 WHEN 'österreich' THEN 'at'
 WHEN '中国' THEN 'cn'
 WHEN '丹麦' THEN 'dk'
 WHEN '以色列' THEN 'il'
 WHEN '俄罗斯' THEN 'ru'
 WHEN '加拿大' THEN 'ca'
 WHEN '匈牙利' THEN 'hu'
 WHEN '南非' THEN 'za'
 WHEN '卡塔尔' THEN 'qa'
 WHEN '印尼' THEN 'id'
 WHEN '印度' THEN 'in'
 WHEN '印度尼西亚' THEN 'id'
 WHEN '哥伦比亚' THEN 'co'
 WHEN '土耳其' THEN 'tr'
 WHEN '埃及' THEN 'eg'
 WHEN '墨西哥' THEN 'mx'
 WHEN '奥地利' THEN 'at'
 WHEN '巴西' THEN 'br'
 WHEN '希腊' THEN 'gr'
 WHEN '德国' THEN 'de'
 WHEN '意大利' THEN 'it'
 WHEN '挪威' THEN 'no'
 WHEN '捷克' THEN 'cz'
 WHEN '摩洛哥' THEN 'ma'
 WHEN '新加坡' THEN 'sg'
 WHEN '新西兰' THEN 'nz'
 WHEN '日本' THEN 'jp'
 WHEN '智利' THEN 'cl'
 WHEN '比利时' THEN 'be'
 WHEN '沙特' THEN 'sa'
 WHEN '沙特阿拉伯' THEN 'sa'
 WHEN '法国' THEN 'fr'
 WHEN '波兰' THEN 'pl'
 WHEN '泰国' THEN 'th'
 WHEN '澳大利亚' THEN 'au'
 WHEN '爱尔兰' THEN 'ie'
 WHEN '瑞典' THEN 'se'
 WHEN '瑞士' THEN 'ch'
 WHEN '科威特' THEN 'kw'
 WHEN '秘鲁' THEN 'pe'
 WHEN '罗马尼亚' THEN 'ro'
 WHEN '美国' THEN 'us'
 WHEN '芬兰' THEN 'fi'
 WHEN '英国' THEN 'gb'
 WHEN '荷兰' THEN 'nl'
 WHEN '菲律宾' THEN 'ph'
 WHEN '葡萄牙' THEN 'pt'
 WHEN '西班牙' THEN 'es'
 WHEN '越南' THEN 'vn'
 WHEN '阿拉伯联合酋长国' THEN 'ae'
 WHEN '阿曼' THEN 'om'
 WHEN '阿根廷' THEN 'ar'
 WHEN '阿联酋' THEN 'ae'
 WHEN '韩国' THEN 'kr'
 WHEN '马来西亚' THEN 'my'
 ELSE lower(trim(coalesce(label,''))) END $$;
CREATE FUNCTION public.patent_scope_key_v3(n text,c text,k text) RETURNS text LANGUAGE sql IMMUTABLE STRICT
 SET search_path=pg_catalog, pg_temp AS $$
 SELECT 'scoped:v3:' || encode(sha256(convert_to(n || chr(31) || c || chr(31) || k,'UTF8')),'hex')
$$;
CREATE FUNCTION public.dsr_patent_scope_v3(req uuid)
RETURNS TABLE(n text,c text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT public.patent_company_norm_v3(co.name), CASE WHEN trim(coalesce(co.country,''))='' THEN
   coalesce(substring(lower(co.domain) from '\.(de|fr|it|at|ch|nl|be|pl|es|uk)$'),'') ELSE public.patent_country_v3(co.country) END
 FROM public.deletion_request r LEFT JOIN public.canonical_contact p ON
   (p.workspace_id,p.id)=(r.workspace_id,r.subject_id) AND r.subject_type='contact'
 JOIN public.canonical_company co ON co.workspace_id=r.workspace_id AND co.id=
  CASE WHEN r.subject_type='company' THEN r.subject_id ELSE p.company_id END
 WHERE r.id=req AND r.workspace_id=public.current_workspace_id() AND r.status IN ('FROZEN','ERASING') AND r.subject_type IN ('contact','company')
$$;
REVOKE ALL ON FUNCTION public.dsr_patent_scope_v3(uuid) FROM PUBLIC;
CREATE FUNCTION public.purge_dsr_company_patents_v3(req uuid) RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE scope record; deleted integer;
BEGIN
 SELECT s.* INTO STRICT scope FROM public.dsr_patent_scope_v3(req) s JOIN public.deletion_request r
 ON r.id=req JOIN public.canonical_company co ON (r.workspace_id,r.subject_id)=(co.workspace_id,co.id)
 WHERE r.subject_type='company' AND r.status='ERASING' AND co.status='SUPPRESSED' AND s.n<>'';
 scope.c := public.patent_country_v3(scope.c);
 PERFORM pg_advisory_xact_lock(hashtextextended('patent-assignee:'||scope.n,0));
 INSERT INTO public.patent_inventor_tombstone(id,inventor_name_key)
 VALUES(gen_random_uuid(),public.patent_scope_key_v3(scope.n,scope.c,'company')) ON CONFLICT DO NOTHING;
 DELETE FROM public.patent_inventor_cache p WHERE public.patent_company_norm_v3(p.assignee_norm)=scope.n
 AND public.patent_country_v3(p.assignee_country)=scope.c;
 GET DIAGNOSTICS deleted=ROW_COUNT;
 RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION public.purge_company_patent_names_v2(uuid,text[]) FROM app_user;
REVOKE ALL ON FUNCTION public.purge_dsr_company_patents_v3(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_dsr_company_patents_v3(uuid) TO app_user;
CREATE OR REPLACE FUNCTION public.check_patent_company_tombstone_v2() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE n text := public.patent_company_norm_v3(NEW.assignee_norm);
 c text := public.patent_country_v3(NEW.assignee_country);
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('patent-assignee:'||n,0));
 IF EXISTS(SELECT FROM public.patent_inventor_tombstone WHERE inventor_name_key IN
  (public.patent_scope_key_v3(n,c,'company'),public.patent_scope_key_v3(n,c,NEW.dsr_observation_key),
   public.patent_scope_key_v3(n,c,encode(sha256(convert_to(NEW.inventor_name,'UTF8')),'hex')),
   'scoped:v1:'||encode(sha256(convert_to(NEW.assignee_name_raw||chr(31)||NEW.assignee_country||chr(31)||NEW.inventor_name_key,'UTF8')),'hex')))
 THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE INDEX patent_dsr_scope_idx ON public.patent_inventor_cache(public.patent_company_norm_v3(assignee_norm),public.patent_country_v3(assignee_country));

CREATE FUNCTION public.register_dsr_bindings_v1(req uuid,strong_ids uuid[],weak_ids uuid[],keys text[],days integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r public.deletion_request%ROWTYPE; company uuid; scope record; due timestamptz;
BEGIN
 SELECT * INTO STRICT r FROM public.deletion_request WHERE id=req AND workspace_id=public.current_workspace_id()
 AND subject_type IN ('contact','company') AND status='ERASING' FOR UPDATE;
 IF days IS NULL OR days NOT BETWEEN 1 AND 27 THEN RAISE EXCEPTION 'invalid review duration'; END IF;
 due := (r.created_at AT TIME ZONE 'UTC') + make_interval(days=>days);
 IF r.subject_type='company' THEN company:=r.subject_id;
 ELSE SELECT company_id INTO STRICT company FROM public.canonical_contact WHERE id=r.subject_id AND workspace_id=r.workspace_id; END IF;
 IF EXISTS(SELECT FROM unnest(strong_ids||weak_ids) AS u(candidate_id) WHERE NOT EXISTS(SELECT FROM public.canonical_contact cc
 WHERE cc.id=u.candidate_id AND cc.workspace_id=r.workspace_id AND cc.company_id=company)) THEN RAISE EXCEPTION 'invalid binding scope'; END IF;
 INSERT INTO public.deletion_binding_review(workspace_id,request_id,candidate_type,candidate_id,due_at,status)
 SELECT r.workspace_id,req,'contact',i,due,'STRONG_ERASED' FROM unnest(strong_ids) i WHERE i<>r.subject_id ON CONFLICT DO NOTHING;
 INSERT INTO public.deletion_binding_review(workspace_id,request_id,candidate_type,candidate_id,due_at)
 SELECT r.workspace_id,req,'contact',i,due FROM unnest(weak_ids) i ON CONFLICT DO NOTHING;
 SELECT * INTO STRICT scope FROM public.dsr_patent_scope_v3(req);
 scope.c:=public.patent_country_v3(scope.c);
 IF scope.n<>'' THEN
 PERFORM pg_advisory_xact_lock(hashtextextended('patent-assignee:'||scope.n,0));
 INSERT INTO public.deletion_binding_review(workspace_id,request_id,candidate_type,candidate_id,due_at,patent_norm,patent_country,patent_key,patent_cipher_hash)
 SELECT r.workspace_id,req,'patent_inventor_cache',p.id,due,scope.n,public.patent_country_v3(p.assignee_country),p.dsr_observation_key,encode(sha256(convert_to(p.inventor_name,'UTF8')),'hex')
 FROM public.patent_inventor_cache p WHERE public.patent_company_norm_v3(p.assignee_norm)=scope.n AND
 ((r.subject_type='contact' AND p.inventor_name_key=ANY(keys) AND
  (scope.c='' OR public.patent_country_v3(p.assignee_country) IN ('',scope.c))) OR
  (r.subject_type='company' AND public.patent_country_v3(p.assignee_country)<>scope.c AND (scope.c='' OR p.assignee_country='')))
 ON CONFLICT DO NOTHING;
 END IF;
END $$;
REVOKE ALL ON FUNCTION public.register_dsr_bindings_v1(uuid,uuid[],uuid[],text[],integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_dsr_bindings_v1(uuid,uuid[],uuid[],text[],integer) TO app_user;

-- Legacy cache rows predate exact-observation keys. Bind the application-derived
-- blind value while the original ciphertext is still present under the assignee lock.
CREATE FUNCTION public.bind_patent_review_key_v1(req uuid,candidate uuid,blind text) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF blind IS NULL OR blind !~ '^bi:v2:platform-contact:[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid observation'; END IF;
 UPDATE public.deletion_binding_review q SET patent_key=blind
 FROM public.deletion_request r, public.patent_inventor_cache p
 WHERE q.request_id=req AND q.candidate_id=candidate AND q.candidate_type='patent_inventor_cache' AND q.status='PENDING'
 AND q.workspace_id=public.current_workspace_id() AND r.id=req AND r.workspace_id=q.workspace_id AND r.status='ERASING'
 AND p.id=candidate AND q.patent_key IS NULL AND q.patent_cipher_hash=encode(sha256(convert_to(p.inventor_name,'UTF8')),'hex');
 IF NOT FOUND THEN RAISE EXCEPTION 'patent review scope changed'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.bind_patent_review_key_v1(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bind_patent_review_key_v1(uuid,uuid,text) TO app_user;
CREATE FUNCTION public.list_dsr_reviews_v1(ws uuid)
RETURNS TABLE(request_id uuid,candidate_type text,candidate_id uuid,status text,due_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT q.request_id,q.candidate_type,q.candidate_id,q.status,q.due_at FROM public.deletion_binding_review q
 WHERE q.workspace_id=ws AND q.status IN ('PENDING','ERASE_APPROVED') ORDER BY q.due_at,q.request_id,q.candidate_type,q.candidate_id
$$;
CREATE FUNCTION public.decide_dsr_review_v1(ws uuid,req uuid,kind text,candidate uuid,verdict text,ticket text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE q public.deletion_binding_review%ROWTYPE; next_state text;
BEGIN
 IF verdict NOT IN ('erase','retain') OR verdict IS NULL OR ticket IS NULL OR length(trim(ticket)) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid decision'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('acquisition-suppression-policy:'||ws::text,0));
 SELECT * INTO STRICT q FROM public.deletion_binding_review WHERE workspace_id=ws AND request_id=req AND candidate_type=kind AND candidate_id=candidate FOR UPDATE;
 next_state:=CASE WHEN verdict='erase' THEN 'ERASE_APPROVED' ELSE 'RETAINED' END;
 IF q.status='PENDING' THEN
 UPDATE public.deletion_binding_review SET status=next_state,reviewed_by=session_user,reviewed_at=clock_timestamp(),review_ref=trim(ticket)
 WHERE request_id=req AND candidate_type=kind AND candidate_id=candidate;
 RETURN next_state;
 ELSIF (q.status=next_state OR (q.status='CONFIRMED_ERASED' AND verdict='erase')) AND q.review_ref=trim(ticket) THEN RETURN q.status;
 ELSE RAISE EXCEPTION 'conflicting decision'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.list_dsr_reviews_v1(uuid),public.decide_dsr_review_v1(uuid,uuid,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_dsr_reviews_v1(uuid),public.decide_dsr_review_v1(uuid,uuid,text,uuid,text,text) TO dsr_binding_reviewer;

-- Called only inside the transaction that also removes tenant copies and persists counts.
CREATE FUNCTION public.consume_dsr_decision_v1(req uuid,kind text,candidate uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE q public.deletion_binding_review%ROWTYPE; deleted integer:=0;
BEGIN
 UPDATE public.deletion_binding_review SET status='CONFIRMED_ERASED'
 WHERE workspace_id=public.current_workspace_id() AND request_id=req AND candidate_type=kind AND candidate_id=candidate
 AND status='ERASE_APPROVED' RETURNING * INTO STRICT q;
 IF kind='patent_inventor_cache' THEN
 IF q.patent_norm IS NULL OR q.patent_key IS NULL THEN RAISE EXCEPTION 'missing scoped patent identity'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('patent-assignee:'||q.patent_norm,0));
 INSERT INTO public.patent_inventor_tombstone(id,inventor_name_key)
 VALUES(gen_random_uuid(),public.patent_scope_key_v3(q.patent_norm,q.patent_country,q.patent_key)),
 (gen_random_uuid(),public.patent_scope_key_v3(q.patent_norm,q.patent_country,q.patent_cipher_hash)) ON CONFLICT DO NOTHING;
 DELETE FROM public.patent_inventor_cache p WHERE public.patent_company_norm_v3(p.assignee_norm)=q.patent_norm
 AND public.patent_country_v3(p.assignee_country)=q.patent_country AND (p.dsr_observation_key=q.patent_key OR encode(sha256(convert_to(p.inventor_name,'UTF8')),'hex')=q.patent_cipher_hash);
 GET DIAGNOSTICS deleted=ROW_COUNT;
 END IF;
 RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION public.consume_dsr_decision_v1(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_dsr_decision_v1(uuid,text,uuid) TO app_user;

CREATE FUNCTION public.tombstone_bound_contact_v1(req uuid, person uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE ws uuid:=public.current_workspace_id();
BEGIN
 IF NOT EXISTS(SELECT FROM public.deletion_binding_review WHERE workspace_id=ws AND request_id=req
 AND candidate_type='contact' AND candidate_id=person AND status IN ('STRONG_ERASED','CONFIRMED_ERASED'))
 THEN RAISE EXCEPTION 'unbound artifact subject'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('generic-operation-artifact-subject:'||ws::text||':contact:'||person::text,0));
 INSERT INTO public.generic_operation_artifact_subject_tombstone(workspace_id,subject_type,subject_id) VALUES(ws,'contact',person) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.tombstone_bound_contact_v1(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tombstone_bound_contact_v1(uuid,uuid) TO app_user;
CREATE FUNCTION public.dsr_artifact_subjects_v1(ws uuid,req uuid)
RETURNS TABLE(kind text,person uuid) LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT a.subject_type::text,a.subject_id FROM public.generic_operation_artifact_subject_tombstone_audit a WHERE a.workspace_id=ws AND a.deletion_request_id=req
 UNION SELECT 'contact',q.candidate_id FROM public.deletion_binding_review q WHERE q.workspace_id=ws AND q.request_id=req
 AND q.candidate_type='contact' AND q.status IN ('STRONG_ERASED','CONFIRMED_ERASED')
$$;
REVOKE ALL ON FUNCTION public.dsr_artifact_subjects_v1(uuid,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION public.enqueue_workspace_personal_artifact_cleanup_v1(p_workspace_id uuid, p_deletion_request_id uuid)
RETURNS TABLE(command_count integer, shared_hold_count integer, version_hold_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  audit_row public.generic_operation_artifact_subject_tombstone_audit%ROWTYPE;
  key_row record;
  inserted_count integer;
  shared_count integer;
  missing_version_count integer;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_workspace_id IS NULL OR p_workspace_id IS DISTINCT FROM current_workspace_id()
    OR p_deletion_request_id IS NULL
  THEN RAISE EXCEPTION 'PERSONAL_ARTIFACT_CLEANUP_DENIED' USING ERRCODE = 'P0001'; END IF;
  SELECT target.* INTO audit_row FROM public.generic_operation_artifact_subject_tombstone_audit target
  WHERE target.deletion_request_id = p_deletion_request_id AND target.workspace_id = p_workspace_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PERSONAL_ARTIFACT_CLEANUP_TOMBSTONE_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  FOR key_row IN
    SELECT DISTINCT candidate.object_key
    FROM public.dsr_artifact_subjects_v1(p_workspace_id,p_deletion_request_id) scope
    CROSS JOIN LATERAL personal_artifact_subject_keys_v2(p_workspace_id, scope.kind, scope.person) candidate
    ORDER BY candidate.object_key
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('generic-operation-artifact-object:' || key_row.object_key, 0));
  END LOOP;

  WITH candidates AS MATERIALIZED (
    SELECT DISTINCT candidate.object_key, personal_artifact_key_has_live_subject_v2(candidate.object_key) AS live,
      personal_artifact_key_has_unknown_version_v2(candidate.object_key) AS unknown_version
    FROM public.dsr_artifact_subjects_v1(p_workspace_id,p_deletion_request_id) scope
    CROSS JOIN LATERAL personal_artifact_subject_keys_v2(p_workspace_id, scope.kind, scope.person) candidate
  ), known_manifests AS (
    SELECT artifact.object_key, min(artifact.sha256) AS sha256, min(artifact.id::text)::uuid AS artifact_id
    FROM public.generic_operation_artifact_subject subject
    JOIN public.generic_operation_artifact artifact
      ON (artifact.scope_key, artifact.id) = (subject.scope_key, subject.artifact_id)
    JOIN candidates candidate ON candidate.object_key = artifact.object_key AND NOT candidate.live
    WHERE subject.workspace_id=p_workspace_id AND (subject.subject_type,subject.subject_id) IN
      (SELECT kind,person FROM public.dsr_artifact_subjects_v1(p_workspace_id,p_deletion_request_id))
      AND artifact.privacy_class = 'PERSONAL_DATA'
    GROUP BY artifact.object_key
  ), possible_commands AS (
    SELECT manifest.object_key, manifest.sha256, manifest.artifact_id, NULL::uuid AS promotion_operation_id,
      known.object_version_id
    FROM known_manifests manifest
    JOIN LATERAL (
      SELECT ledger.object_version_id FROM public.generic_operation_artifact_object_version ledger
      WHERE ledger.object_key = manifest.object_key
      UNION
      SELECT object.object_version_id FROM public.generic_operation_artifact_object object
      WHERE object.object_key = manifest.object_key AND object.object_version_id IS NOT NULL
    ) known ON true
    UNION ALL
    SELECT intent.object_key, intent.sha256, NULL::uuid, intent.operation_id, intent.object_version_id
    FROM candidates candidate
    JOIN public.discovery_v3_artifact_promotion intent ON intent.object_key = candidate.object_key
      AND intent.workspace_id = p_workspace_id
    WHERE NOT candidate.live
  ), inserted AS (
    INSERT INTO public.personal_artifact_cleanup_command (
      workspace_id, deletion_request_id, artifact_id, promotion_operation_id, object_key, sha256, object_version_id, tombstoned_at
    )
    SELECT DISTINCT ON (command.object_key, command.object_version_id)
      p_workspace_id, p_deletion_request_id, command.artifact_id, command.promotion_operation_id,
      command.object_key, command.sha256, command.object_version_id, audit_row.tombstoned_at
    FROM possible_commands command
    ORDER BY command.object_key, command.object_version_id, command.artifact_id NULLS LAST, command.promotion_operation_id
    ON CONFLICT ON CONSTRAINT personal_artifact_cleanup_command_request_object_key DO NOTHING
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM inserted), count(*) FILTER (WHERE candidate.live),
    count(*) FILTER (WHERE candidate.unknown_version)
  INTO inserted_count, shared_count, missing_version_count FROM candidates candidate;
  RETURN QUERY SELECT inserted_count, shared_count, missing_version_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.inspect_workspace_personal_artifact_cleanup_v1(p_workspace_id uuid, p_deletion_request_id uuid)
RETURNS TABLE(fence_committed boolean, shared_hold boolean, version_hold boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE audit_row public.generic_operation_artifact_subject_tombstone_audit%ROWTYPE;
BEGIN
  IF session_user IS DISTINCT FROM 'app_user' OR current_setting('role', true) IS DISTINCT FROM 'none'
    OR p_workspace_id IS DISTINCT FROM current_workspace_id()
    OR NOT EXISTS (
      SELECT 1 FROM public.deletion_request request
      WHERE request.id = p_deletion_request_id AND request.workspace_id = p_workspace_id
    )
  THEN RETURN; END IF;
  SELECT target.* INTO audit_row FROM public.generic_operation_artifact_subject_tombstone_audit target
  WHERE target.deletion_request_id = p_deletion_request_id AND target.workspace_id = p_workspace_id;
  IF NOT FOUND THEN RETURN QUERY SELECT false, false, false; RETURN; END IF;
  RETURN QUERY SELECT true,
    coalesce(bool_or(personal_artifact_key_has_live_subject_v2(candidate.object_key)), false),
    coalesce(bool_or(personal_artifact_key_has_unknown_version_v2(candidate.object_key)), false)
  FROM public.dsr_artifact_subjects_v1(p_workspace_id,p_deletion_request_id) scope
    CROSS JOIN LATERAL personal_artifact_subject_keys_v2(p_workspace_id, scope.kind, scope.person) candidate;
END;
$$;


CREATE FUNCTION public.check_dsr_review_consumed_v1() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.status IN ('STRONG_ERASED','CONFIRMED_ERASED') AND NEW.candidate_type='contact' AND (
  EXISTS (SELECT FROM public.canonical_contact WHERE workspace_id=NEW.workspace_id AND id=NEW.candidate_id) OR
  NOT EXISTS (SELECT FROM public.generic_operation_artifact_subject_tombstone WHERE workspace_id=NEW.workspace_id
   AND subject_type='contact' AND subject_id=NEW.candidate_id))
 THEN RAISE EXCEPTION 'bound contact erasure incomplete'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER dsr_bound_contact_removed AFTER INSERT OR UPDATE ON public.deletion_binding_review
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_dsr_review_consumed_v1();
CREATE FUNCTION public.check_dsr_review_complete_v1() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.status='COMPLETED' AND EXISTS (SELECT FROM public.deletion_binding_review
 WHERE request_id=NEW.id AND status IN ('PENDING','ERASE_APPROVED')) THEN RAISE EXCEPTION 'binding review outstanding'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER dsr_review_before_complete BEFORE UPDATE OF status ON public.deletion_request FOR EACH ROW
 EXECUTE FUNCTION public.check_dsr_review_complete_v1();
DO $install$
DECLARE
 body text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
 anchor text := '  DELETE FROM public."deletion_request" WHERE "workspace_id" = p_workspace_id;';
BEGIN
 IF position(anchor IN body)=0 THEN RAISE EXCEPTION 'missing deletion_request purge anchor'; END IF;
 EXECUTE replace(body,anchor,$steps$  DELETE FROM public.deletion_binding_review WHERE workspace_id=p_workspace_id;
  GET DIAGNOSTICS v_rows=ROW_COUNT;
  IF v_rows>0 THEN v_counts:=v_counts||jsonb_build_object('deletion_binding_review',v_rows); END IF;
$steps$||anchor);
END $install$;
COMMIT;
