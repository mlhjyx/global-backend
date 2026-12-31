BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Frozen projection dictionary (i18n-iso-countries 7.14.0 codes, existing
-- search and vocabulary aliases). Generate from the API, never edit by hand:
-- node --import tsx -p "JSON.stringify(Object.fromEntries(require('./apps/api/src/discovery/channel-catalog-query.ts').CHANNEL_CATALOG_V4_COUNTRIES))"
-- channel-catalog-v4-pg.test.mjs verifies the live SQL lookup against this source.
CREATE FUNCTION public.discovery_v4_channel_country(p_country text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT $countries$
  {
    "abw":"AW", "ad":"AD", "ae":"AE", "af":"AF", "afg":"AF", "ag":"AG", "ago":"AO", "ai":"AI",
    "aia":"AI", "al":"AL", "ala":"AX", "alb":"AL", "am":"AM", "america":"US", "and":"AD", "ao":"AO",
    "aq":"AQ", "ar":"AR", "are":"AE", "arg":"AR", "argentina":"AR", "arm":"AM", "as":"AS", "asm":"AS",
    "at":"AT", "ata":"AQ", "atf":"TF", "atg":"AG", "au":"AU", "aus":"AU", "australia":"AU", "austria":"AT",
    "aut":"AT", "aw":"AW", "ax":"AX", "az":"AZ", "aze":"AZ", "ba":"BA", "bahrain":"BH", "bangladesh":"BD",
    "bb":"BB", "bd":"BD", "bdi":"BI", "be":"BE", "bel":"BE", "belgie":"BE", "belgique":"BE", "belgium":"BE",
    "belgië":"BE", "ben":"BJ", "bes":"BQ", "bf":"BF", "bfa":"BF", "bg":"BG", "bgd":"BD", "bgr":"BG",
    "bh":"BH", "bhr":"BH", "bhs":"BS", "bi":"BI", "bih":"BA", "bj":"BJ", "bl":"BL", "blm":"BL",
    "blr":"BY", "blz":"BZ", "bm":"BM", "bmu":"BM", "bn":"BN", "bo":"BO", "bol":"BO", "bq":"BQ",
    "br":"BR", "bra":"BR", "brasil":"BR", "brazil":"BR", "brb":"BB", "brn":"BN", "bs":"BS", "bt":"BT",
    "btn":"BT", "bulgaria":"BG", "bv":"BV", "bvt":"BV", "bw":"BW", "bwa":"BW", "by":"BY", "bz":"BZ",
    "ca":"CA", "caf":"CF", "can":"CA", "canada":"CA", "cc":"CC", "cck":"CC", "cd":"CD", "cf":"CF",
    "cg":"CG", "ch":"CH", "che":"CH", "chile":"CL", "china":"CN", "chl":"CL", "chn":"CN", "ci":"CI",
    "civ":"CI", "ck":"CK", "cl":"CL", "cm":"CM", "cmr":"CM", "cn":"CN", "co":"CO", "cod":"CD",
    "cog":"CG", "cok":"CK", "col":"CO", "colombia":"CO", "com":"KM", "cpv":"CV", "cr":"CR", "cri":"CR",
    "croatia":"HR", "cu":"CU", "cub":"CU", "cuw":"CW", "cv":"CV", "cw":"CW", "cx":"CX", "cxr":"CX",
    "cy":"CY", "cym":"KY", "cyp":"CY", "cz":"CZ", "cze":"CZ", "czech republic":"CZ", "czechia":"CZ", "danmark":"DK",
    "de":"DE", "denmark":"DK", "deu":"DE", "deutschland":"DE", "dj":"DJ", "dji":"DJ", "dk":"DK", "dm":"DM",
    "dma":"DM", "dnk":"DK", "do":"DO", "dom":"DO", "dubai":"AE", "dz":"DZ", "dza":"DZ", "ec":"EC",
    "ecu":"EC", "ee":"EE", "eg":"EG", "egy":"EG", "egypt":"EG", "eh":"EH", "er":"ER", "eri":"ER",
    "es":"ES", "esh":"EH", "esp":"ES", "espana":"ES", "españa":"ES", "est":"EE", "et":"ET", "eth":"ET",
    "fi":"FI", "fin":"FI", "finland":"FI", "fj":"FJ", "fji":"FJ", "fk":"FK", "flk":"FK", "fm":"FM",
    "fo":"FO", "fr":"FR", "fra":"FR", "france":"FR", "fro":"FO", "fsm":"FM", "ga":"GA", "gab":"GA",
    "gb":"GB", "gbr":"GB", "gd":"GD", "ge":"GE", "geo":"GE", "germany":"DE", "gf":"GF", "gg":"GG",
    "ggy":"GG", "gh":"GH", "gha":"GH", "gi":"GI", "gib":"GI", "gin":"GN", "gl":"GL", "glp":"GP",
    "gm":"GM", "gmb":"GM", "gn":"GN", "gnb":"GW", "gnq":"GQ", "gp":"GP", "gq":"GQ", "gr":"GR",
    "grc":"GR", "grd":"GD", "great britain":"GB", "greece":"GR", "grl":"GL", "gs":"GS", "gt":"GT", "gtm":"GT",
    "gu":"GU", "guf":"GF", "gum":"GU", "guy":"GY", "gw":"GW", "gy":"GY", "hellas":"GR", "hk":"HK",
    "hkg":"HK", "hm":"HM", "hmd":"HM", "hn":"HN", "hnd":"HN", "holland":"NL", "hong kong":"HK", "hr":"HR",
    "hrv":"HR", "hrvatska":"HR", "ht":"HT", "hti":"HT", "hu":"HU", "hun":"HU", "hungary":"HU", "id":"ID",
    "idn":"ID", "ie":"IE", "il":"IL", "im":"IM", "imn":"IM", "in":"IN", "ind":"IN", "india":"IN",
    "indonesia":"ID", "io":"IO", "iot":"IO", "iq":"IQ", "ir":"IR", "ireland":"IE", "irl":"IE", "irn":"IR",
    "irq":"IQ", "is":"IS", "isl":"IS", "isr":"IL", "israel":"IL", "it":"IT", "ita":"IT", "italia":"IT",
    "italy":"IT", "jam":"JM", "japan":"JP", "je":"JE", "jey":"JE", "jm":"JM", "jo":"JO", "jor":"JO",
    "jp":"JP", "jpn":"JP", "kaz":"KZ", "ke":"KE", "ken":"KE", "kenya":"KE", "kg":"KG", "kgz":"KG",
    "kh":"KH", "khm":"KH", "ki":"KI", "kir":"KI", "km":"KM", "kn":"KN", "kna":"KN", "kor":"KR",
    "korea":"KR", "kp":"KP", "kr":"KR", "kuwait":"KW", "kw":"KW", "kwt":"KW", "ky":"KY", "kz":"KZ",
    "la":"LA", "lao":"LA", "lb":"LB", "lbn":"LB", "lbr":"LR", "lby":"LY", "lc":"LC", "lca":"LC",
    "li":"LI", "lie":"LI", "lk":"LK", "lka":"LK", "lr":"LR", "ls":"LS", "lso":"LS", "lt":"LT",
    "ltu":"LT", "lu":"LU", "lux":"LU", "luxembourg":"LU", "lv":"LV", "lva":"LV", "ly":"LY", "ma":"MA",
    "mac":"MO", "maf":"MF", "magyarország":"HU", "mainland china":"CN", "malaysia":"MY", "mar":"MA", "maroc":"MA", "mc":"MC",
    "mco":"MC", "md":"MD", "mda":"MD", "mdg":"MG", "mdv":"MV", "me":"ME", "mex":"MX", "mexico":"MX",
    "mf":"MF", "mg":"MG", "mh":"MH", "mhl":"MH", "mk":"MK", "mkd":"MK", "ml":"ML", "mli":"ML",
    "mlt":"MT", "mm":"MM", "mmr":"MM", "mn":"MN", "mne":"ME", "mng":"MN", "mnp":"MP", "mo":"MO",
    "morocco":"MA", "moz":"MZ", "mp":"MP", "mq":"MQ", "mr":"MR", "mrt":"MR", "ms":"MS", "msr":"MS",
    "mt":"MT", "mtq":"MQ", "mu":"MU", "mus":"MU", "mv":"MV", "mw":"MW", "mwi":"MW", "mx":"MX",
    "my":"MY", "mys":"MY", "myt":"YT", "mz":"MZ", "méxico":"MX", "na":"NA", "nam":"NA", "nc":"NC",
    "ncl":"NC", "ne":"NE", "nederland":"NL", "ner":"NE", "netherlands":"NL", "new zealand":"NZ", "nf":"NF", "nfk":"NF",
    "ng":"NG", "nga":"NG", "ni":"NI", "nic":"NI", "nigeria":"NG", "niu":"NU", "nl":"NL", "nld":"NL",
    "no":"NO", "nor":"NO", "norge":"NO", "norway":"NO", "np":"NP", "npl":"NP", "nr":"NR", "nru":"NR",
    "nu":"NU", "nz":"NZ", "nzl":"NZ", "oesterreich":"AT", "om":"OM", "oman":"OM", "omn":"OM", "pa":"PA",
    "pak":"PK", "pakistan":"PK", "pan":"PA", "pcn":"PN", "pe":"PE", "per":"PE", "peru":"PE", "perú":"PE",
    "pf":"PF", "pg":"PG", "ph":"PH", "philippines":"PH", "phl":"PH", "pk":"PK", "pl":"PL", "plw":"PW",
    "pm":"PM", "pn":"PN", "png":"PG", "pol":"PL", "poland":"PL", "polska":"PL", "portugal":"PT", "pr":"PR",
    "pri":"PR", "prk":"KP", "prt":"PT", "pry":"PY", "ps":"PS", "pse":"PS", "pt":"PT", "pw":"PW",
    "py":"PY", "pyf":"PF", "qa":"QA", "qat":"QA", "qatar":"QA", "re":"RE", "reu":"RE", "ro":"RO",
    "romania":"RO", "românia":"RO", "rou":"RO", "rs":"RS", "ru":"RU", "rus":"RU", "russia":"RU", "rw":"RW",
    "rwa":"RW", "sa":"SA", "sau":"SA", "saudi":"SA", "saudi arabia":"SA", "sb":"SB", "sc":"SC", "schweiz":"CH",
    "sd":"SD", "sdn":"SD", "se":"SE", "sen":"SN", "sg":"SG", "sgp":"SG", "sgs":"GS", "sh":"SH",
    "shn":"SH", "si":"SI", "singapore":"SG", "sj":"SJ", "sjm":"SJ", "sk":"SK", "sl":"SL", "slb":"SB",
    "sle":"SL", "slovakia":"SK", "slovenia":"SI", "slovenija":"SI", "slovensko":"SK", "slv":"SV", "sm":"SM", "smr":"SM",
    "sn":"SN", "so":"SO", "som":"SO", "south africa":"ZA", "south korea":"KR", "spain":"ES", "spm":"PM", "sr":"SR",
    "srb":"RS", "ss":"SS", "ssd":"SS", "st":"ST", "stp":"ST", "suisse":"CH", "suomi":"FI", "sur":"SR",
    "sv":"SV", "sverige":"SE", "svizzera":"CH", "svk":"SK", "svn":"SI", "swe":"SE", "sweden":"SE", "switzerland":"CH",
    "swz":"SZ", "sx":"SX", "sxm":"SX", "sy":"SY", "syc":"SC", "syr":"SY", "sz":"SZ", "taiwan":"TW",
    "tc":"TC", "tca":"TC", "tcd":"TD", "td":"TD", "tf":"TF", "tg":"TG", "tgo":"TG", "th":"TH",
    "tha":"TH", "thailand":"TH", "tj":"TJ", "tjk":"TJ", "tk":"TK", "tkl":"TK", "tkm":"TM", "tl":"TL",
    "tls":"TL", "tm":"TM", "tn":"TN", "to":"TO", "ton":"TO", "tr":"TR", "tt":"TT", "tto":"TT",
    "tun":"TN", "tur":"TR", "turkey":"TR", "turkiye":"TR", "tuv":"TV", "tv":"TV", "tw":"TW", "twn":"TW",
    "tz":"TZ", "tza":"TZ", "türkiye":"TR", "ua":"UA", "uae":"AE", "ug":"UG", "uga":"UG", "uk":"GB",
    "ukr":"UA", "ukraine":"UA", "um":"UM", "umi":"UM", "united arab emirates":"AE", "united kingdom":"GB", "united states":"US", "unk":"XK",
    "ury":"UY", "us":"US", "usa":"US", "uy":"UY", "uz":"UZ", "uzb":"UZ", "va":"VA", "vat":"VA",
    "vc":"VC", "vct":"VC", "ve":"VE", "ven":"VE", "vg":"VG", "vgb":"VG", "vi":"VI", "viet nam":"VN",
    "vietnam":"VN", "vir":"VI", "việt nam":"VN", "vn":"VN", "vnm":"VN", "vu":"VU", "vut":"VU", "wf":"WF",
    "wlf":"WF", "ws":"WS", "wsm":"WS", "xk":"XK", "xkk":"XK", "xkx":"XK", "ye":"YE", "yem":"YE",
    "yt":"YT", "za":"ZA", "zaf":"ZA", "zm":"ZM", "zmb":"ZM", "zw":"ZW", "zwe":"ZW", "österreich":"AT",
    "中国":"CN", "中国内地":"CN", "中国台湾":"TW", "中国大陆":"CN", "中国香港":"HK", "丹麦":"DK", "乌克兰":"UA", "以色列":"IL",
    "俄罗斯":"RU", "保加利亚":"BG", "克罗地亚":"HR", "加拿大":"CA", "匈牙利":"HU", "南非":"ZA", "南韩":"KR", "卡塔尔":"QA",
    "卢森堡":"LU", "印尼":"ID", "印度":"IN", "印度尼西亚":"ID", "台湾":"TW", "哥伦比亚":"CO", "土耳其":"TR", "埃及":"EG",
    "墨西哥":"MX", "奥地利":"AT", "孟加拉国":"BD", "尼日利亚":"NG", "巴基斯坦":"PK", "巴林":"BH", "巴西":"BR", "希腊":"GR",
    "德国":"DE", "意大利":"IT", "挪威":"NO", "捷克":"CZ", "摩洛哥":"MA", "斯洛伐克":"SK", "斯洛文尼亚":"SI", "新加坡":"SG",
    "新西兰":"NZ", "日本":"JP", "智利":"CL", "比利时":"BE", "沙特":"SA", "沙特阿拉伯":"SA", "法国":"FR", "波兰":"PL",
    "泰国":"TH", "澳大利亚":"AU", "澳洲":"AU", "爱尔兰":"IE", "瑞典":"SE", "瑞士":"CH", "科威特":"KW", "秘鲁":"PE",
    "罗马尼亚":"RO", "美国":"US", "肯尼亚":"KE", "芬兰":"FI", "英国":"GB", "荷兰":"NL", "菲律宾":"PH", "葡萄牙":"PT",
    "西班牙":"ES", "越南":"VN", "迪拜":"AE", "阿拉伯联合酋长国":"AE", "阿曼":"OM", "阿根廷":"AR", "阿联酋":"AE", "韩国":"KR",
    "香港":"HK", "马来西亚":"MY"
  }
  $countries$::jsonb ->> lower(normalize(btrim(p_country,
    E' \t\r\n' || U&'\000B\000C\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'), NFC))
$$;
REVOKE ALL ON FUNCTION public.discovery_v4_channel_country(text) FROM PUBLIC, app_user;

-- Preserve the operation, approval and payload checks from 20270101090000.
CREATE OR REPLACE FUNCTION public.enforce_discovery_v4_channel_catalog_raw(p_command jsonb, p_proof jsonb)
RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  projection jsonb := p_proof->'record';
  attrs jsonb := projection->'attributes';
  provenance jsonb := projection->'provenance';
  proof_hash text;
  query_ordinal integer;
  selected public.source_channel_record%ROWTYPE;
  company_name text;
  industry_text text;
  website_host text;
  frozen_query jsonb;
  plan uuid;
  expected_key text;
BEGIN
  -- The shared validator already includes bounded business terms (20261208010000).
  -- V4 additionally admits only fields projected by this adapter.
  IF NOT COALESCE(
    public.raw_source_json_keys_within_v2(p_proof,
      ARRAY['operationId','queryKey','queryOrdinal','record'], ARRAY['operationId','queryKey','queryOrdinal','record'])
    AND jsonb_typeof(p_proof->'queryOrdinal') = 'number'
    AND p_proof->>'queryOrdinal' ~ '^(0|[1-9][0-9]{0,2}|10[01][0-9]|102[0-3])$'
    AND jsonb_typeof(p_proof->'queryKey') = 'string'
    AND p_proof->>'operationId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND p_proof->>'queryKey' ~ '^[0-9a-f]{64}$'
    AND p_command->>'costCents' = '0' AND p_command->>'sourceEntityId' IS NULL
    AND p_command->>'parserVersion' = 'channel_catalog/v1'
    AND public.discovery_v3_channel_catalog_payload_valid(projection)
    AND NOT projection ? 'license'
    AND attrs - ARRAY['channel_id','record_id','source_class','products','keywords'] = '{}'::jsonb
    AND provenance->>'contentHash' = p_command->>'contentHash'
    AND provenance->>'fetchedAt' = p_command->>'fetchedAt'
    AND provenance->>'sourceUrl' = p_command->>'sourceUrl'
    AND provenance->>'parserVersion' = p_command->>'parserVersion', false)
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  proof_hash := public.raw_source_payload_hash_v2(projection);
  IF (CASE WHEN p_command->>'ingestStatus' = 'ACCEPTED'
      THEN p_command->'payload' IS DISTINCT FROM projection
      ELSE p_command #>> '{payload,originalPayloadHash}' IS DISTINCT FROM proof_hash END)
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  query_ordinal := (p_proof->>'queryOrdinal')::integer;
  SELECT run.plan_id, frozen.query INTO plan, frozen_query
  FROM public.discovery_run run
  JOIN public.execution_operation op
    ON (op.workspace_id, op.subject_id, op.attempt_id) = (run.workspace_id, run.id, run.id)
  CROSS JOIN LATERAL (
    SELECT q AS query FROM jsonb_array_elements(run.execution_plan_queries) WITH ORDINALITY AS queries(q, pos)
    ORDER BY coalesce((q->>'priority')::integer, 99), pos
    OFFSET query_ordinal LIMIT 1
  ) frozen
  WHERE run.workspace_id = (p_command->>'workspaceId')::uuid AND run.id = (p_command->>'runId')::uuid
    AND run.execution_contract_version = 4 AND run.status = 'RUNNING'
    AND op.id = (p_proof->>'operationId')::uuid AND op.producer = 'discovery.execute_query'
    AND op.state = 'IN_FLIGHT' AND op.operation_key = p_proof->>'queryKey'
    AND op.request_sha256 = op.operation_key AND frozen.query->>'source_class' = 'industry_data'
  FOR SHARE OF run, op;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  -- Match discoveryQueryKey over the stable priority order, including defaults.
  expected_key := encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_object(
    'runId', p_command->>'runId', 'planId', plan, 'queryOrdinal', query_ordinal,
    'normalizedQuery', jsonb_build_object(
      'sourceClass', frozen_query->>'source_class',
      'filters', coalesce(nullif(frozen_query->'filters', 'null'::jsonb), '{}'::jsonb),
      'keywords', coalesce(nullif(frozen_query->'keywords', 'null'::jsonb), '[]'::jsonb),
      'priority', coalesce((frozen_query->>'priority')::integer, 99)
    )
  )), 'sha256'), 'hex');
  IF expected_key IS DISTINCT FROM p_proof->>'queryKey' THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;

  SELECT source.* INTO selected
  FROM public.source_channel_record source
  JOIN public.source_channel channel ON channel.id = source.channel_id
  WHERE source.id = (attrs->>'record_id')::uuid AND channel.id = (attrs->>'channel_id')::uuid
    AND channel.status = 'ENABLED' AND source.review_status = 'APPROVED'
    AND source.content_hash = source.reviewed_content_hash AND source.content_hash = provenance->>'contentHash'
    AND source.last_seen_at = (provenance->>'fetchedAt')::timestamptz
    AND lower(substring(btrim(source.source_url) FROM '(?i)^https://([^/:?#@]+)(?::443)?(?:[/?#]|$)'))
      = substring(provenance->>'sourceUrl' FROM '^https://([^/:?#]+)')
    AND coalesce(substring(btrim(source.source_url) FROM '(?i)^https://[^/?#]+(/[^?#]*)'), '/')
      = substring(provenance->>'sourceUrl' FROM '^https://[^/?#]+(/.*)')
  FOR SHARE OF source, channel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  -- Keep the provider's typography-only substitutions separate from identity:
  -- neither a new company nor a new sector may be asserted by changing both
  -- the submitted proof and the payload.
  company_name := normalize(translate(selected.name, '´©®℠™', ''''), NFKC);
  company_name := regexp_replace(company_name, '[`ʻʼ‘’‚‛′]', '''', 'g');
  company_name := regexp_replace(company_name, '[‐‑‒–—―−|¦·•‧∙⋅]', '-', 'g');
  company_name := translate(company_name, '_"«»“”„‟‹›', ' ');
  company_name := regexp_replace(company_name, U&'[\00AD\061C\200B-\200F\202A-\202E\2060-\206F\FEFF]', '', 'g');
  company_name := regexp_replace(company_name, '(^|[[:space:](])''([^'']+)''(?=$|[[:space:]),.:/-])', '\1\2', 'g');
  company_name := btrim(regexp_replace(company_name, '[[:space:]]+', ' ', 'g'));
  industry_text := btrim(regexp_replace(normalize(btrim(selected.industry, E' \t\r\n'), NFKC), U&'[ \1680\2028\2029]+', ' ', 'g'));
  website_host := lower(btrim(selected.website, E' \t\r\n'));
  IF website_host ~ '^(mailto|tel|javascript|data|ftp|file|sms|whatsapp):' THEN
    website_host := NULL;
  ELSE
    website_host := regexp_replace(website_host, '^(https?://)?(www\.)?', '');
    website_host := regexp_replace(website_host, '[/?#].*', '');
    website_host := nullif(rtrim(regexp_replace(website_host, ':[0-9]+$', ''), '.'), '');
  END IF;
  IF projection->>'name' IS DISTINCT FROM company_name
    OR projection->>'industry' IS DISTINCT FROM (CASE
      WHEN public.raw_source_business_text_valid_v1(industry_text, 120, 480) THEN industry_text END)
    OR attrs->'products' IS DISTINCT FROM public.discovery_v4_channel_terms(selected.products)
    OR attrs->'keywords' IS DISTINCT FROM public.discovery_v4_channel_terms(selected.keywords)
    -- JSON null is distinct from an omitted key when the source is unresolved.
    OR projection->'country' IS DISTINCT FROM to_jsonb(public.discovery_v4_channel_country(selected.country))
    OR projection->>'domain' IS DISTINCT FROM website_host
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_CHANNEL_BINDING_INVALID' USING ERRCODE='23503';
  END IF;
  -- Persist only binding identifiers and the digest, including on minimal receipts.
  RETURN jsonb_build_object('operationId', p_proof->>'operationId', 'queryKey', expected_key,
    'queryOrdinal', query_ordinal, 'channelId', selected.channel_id, 'recordId', selected.id,
    'payloadHash', proof_hash);
END
$$;

REVOKE ALL ON FUNCTION public.enforce_discovery_v4_channel_catalog_raw(jsonb,jsonb) FROM PUBLIC, app_user;
COMMIT;
