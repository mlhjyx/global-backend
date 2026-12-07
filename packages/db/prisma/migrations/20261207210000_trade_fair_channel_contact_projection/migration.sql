BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Widen contact source_type constraints so projected trade-fair and channel-catalog
-- company channels and personal contact points retain exact provenance, while preserving
-- F3 (#1340) tender/regulatory values in the union set so neither migration overwrites
-- the other regardless of merge or re-run order (S1 + #1340 union compatibility).
DO $add_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_source_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%tender%'
      AND pg_get_constraintdef(oid) LIKE '%regulatory%'
      AND pg_get_constraintdef(oid) LIKE '%trade_fair%'
      AND pg_get_constraintdef(oid) LIKE '%channel_catalog%'
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.company_contact_channel'::regclass
        AND conname = 'company_contact_channel_source_check_v3'
        AND NOT (
          pg_get_constraintdef(oid) LIKE '%tender%'
          AND pg_get_constraintdef(oid) LIKE '%regulatory%'
          AND pg_get_constraintdef(oid) LIKE '%trade_fair%'
          AND pg_get_constraintdef(oid) LIKE '%channel_catalog%'
        )
    ) THEN
      ALTER TABLE public.company_contact_channel
        DROP CONSTRAINT company_contact_channel_source_check_v3;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.company_contact_channel'::regclass
        AND conname = 'company_contact_channel_source_check_v3'
    ) THEN
      ALTER TABLE public.company_contact_channel
        ADD CONSTRAINT company_contact_channel_source_check_v3
        CHECK (
          "source_type" IN (
            'impressum',
            'contact_page',
            'homepage',
            'directory',
            'operator',
            'tender',
            'regulatory',
            'trade_fair',
            'channel_catalog'
          )
        ) NOT VALID;
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_type_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%tender%'
      AND pg_get_constraintdef(oid) LIKE '%regulatory%'
      AND pg_get_constraintdef(oid) LIKE '%trade_fair%'
      AND pg_get_constraintdef(oid) LIKE '%channel_catalog%'
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.contact_point'::regclass
        AND conname = 'contact_point_source_type_check_v2'
        AND NOT (
          pg_get_constraintdef(oid) LIKE '%tender%'
          AND pg_get_constraintdef(oid) LIKE '%regulatory%'
          AND pg_get_constraintdef(oid) LIKE '%trade_fair%'
          AND pg_get_constraintdef(oid) LIKE '%channel_catalog%'
        )
    ) THEN
      ALTER TABLE public.contact_point
        DROP CONSTRAINT contact_point_source_type_check_v2;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.contact_point'::regclass
        AND conname = 'contact_point_source_type_check_v2'
    ) THEN
      ALTER TABLE public.contact_point
        ADD CONSTRAINT contact_point_source_type_check_v2
        CHECK (
          "source_type" IN (
            'impressum',
            'contact_page',
            'homepage',
            'directory',
            'social',
            'pattern_guess',
            'operator',
            'provider',
            'legacy_unclassified',
            'tender',
            'regulatory',
            'trade_fair',
            'channel_catalog'
          )
        ) NOT VALID;
    END IF;
  END IF;
END
$add_constraints$;

-- Helper: extract registrable domain (handling common 2-label public suffixes) for
-- M3 shared-domain protection inside read_workspace_source_entity_contacts_v1.
CREATE OR REPLACE FUNCTION public.registrable_domain_v1(p_domain text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_host text := regexp_replace(regexp_replace(lower(btrim(p_domain)), '^www\.', ''), '\.+$', '');
  v_parts text[];
  v_len int;
  v_last_two text;
BEGIN
  IF v_host = '' OR position('.' IN v_host) = 0 THEN
    RETURN NULL;
  END IF;
  v_parts := string_to_array(v_host, '.');
  v_len := array_length(v_parts, 1);
  IF v_len IS NULL OR v_len < 2 THEN
    RETURN NULL;
  END IF;
  v_last_two := v_parts[v_len - 1] || '.' || v_parts[v_len];
  IF v_len >= 3 AND v_last_two = ANY (ARRAY[
    'co.uk', 'org.uk', 'me.uk',
    'com.br', 'net.br', 'org.br',
    'com.mx', 'com.au', 'net.au',
    'co.jp', 'ne.jp', 'or.jp',
    'co.kr', 'com.cn', 'com.hk', 'com.tw', 'com.sg', 'com.tr',
    'co.in', 'co.za', 'com.ar', 'com.co', 'com.pe', 'com.sa', 'com.eg', 'co.il', 'co.nz'
  ]) THEN
    RETURN v_parts[v_len - 2] || '.' || v_last_two;
  END IF;
  RETURN v_last_two;
END;
$$;

REVOKE ALL ON FUNCTION public.registrable_domain_v1(text) FROM PUBLIC, app_user;

-- Helper: detect shared/non-company domains (public webmail, social networks, marketplaces,
-- B2B platforms, data brokers, and multi-tenant site builders) aligned with TS M3 lists.
CREATE OR REPLACE FUNCTION public.is_shared_non_company_domain_v1(p_domain text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_host text := regexp_replace(regexp_replace(lower(btrim(p_domain)), '^www\.', ''), '\.+$', '');
  v_reg text;
  v_blocked text[] := ARRAY[
    -- Social & messaging
    'facebook.com', 'fb.com', 'fb.me', 'linkedin.com', 'instagram.com', 'x.com', 'twitter.com',
    'xing.com', 'youtube.com', 'youtu.be', 'tiktok.com', 'reddit.com', 'pinterest.com',
    'vimeo.com', 'threads.net', 'bsky.app', 'wa.me', 't.me', 'vk.com', 'weibo.com',
    'wechat.com', 'line.me', 'linktr.ee', 'carrd.co',
    -- Public webmail
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'yahoo.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com',
    'gmx.de', 'gmx.net', 'gmx.at', 'gmx.ch', 'web.de', 't-online.de', 'freenet.de',
    'libero.it', 'virgilio.it', 'tiscali.it', 'alice.it', 'tin.it', 'pec.it',
    'orange.fr', 'wanadoo.fr', 'free.fr', 'sfr.fr', 'laposte.net',
    'uol.com.br', 'bol.com.br', 'terra.com.br', 'ig.com.br',
    'qq.com', '163.com', '126.com', 'sina.com', 'foxmail.com', 'yeah.net',
    'yandex.ru', 'mail.ru', 'naver.com', 'daum.net', 'zoho.com',
    -- Marketplaces, search engines & data-broker platforms
    'alibaba.com', '1688.com', 'made-in-china.com', 'globalsources.com', 'indiamart.com',
    'aliexpress.com', 'dhgate.com', 'tradekey.com', 'ec21.com', 'tradeindia.com',
    'exportersindia.com', 'etsy.com', 'mercadolibre.com', 'mercadolivre.com.br',
    'rakuten.co.jp', 'walmart.com', 'wikipedia.org', 'wikidata.org', 'wikimedia.org',
    'bing.com', 'duckduckgo.com', 'baidu.com', 'trustpilot.com',
    'zoominfo.com', 'apollo.io', 'lusha.com', 'rocketreach.co', 'hunter.io', 'prospeo.io',
    'clearbit.com', 'pitchbook.com', 'bloomberg.com', 'statista.com', 'signalhire.com',
    'contactout.com', 'kaspr.io', 'cognism.com', 'seamless.ai', 'uplead.com', 'snov.io',
    'leadiq.com',
    -- Multi-tenant website builders, hosting subdomains & shorteners
    'wix.com', 'wixsite.com', 'wixstudio.io', 'wordpress.com', 'wordpress.org',
    'wp.me', 'wp.com', 'blogspot.com', 'squarespace.com', 'weebly.com',
    'jimdo.com', 'jimdosite.com', 'jimdofree.com', 'webnode.com', 'webnode.page',
    'myshopify.com', 'shopify.com', 'mybigcommerce.com', 'bigcommerce.com',
    'odoo.com', 'company.site', 'sites.google.com', 'business.site',
    'github.io', 'github.com', 'gitlab.io', 'pages.dev', 'netlify.app', 'vercel.app',
    'herokuapp.com', 'web.app', 'firebaseapp.com', 'godaddysites.com', 'godaddy.com',
    'strikingly.com', 'canva.site', 'notion.site', 'substack.com', 'medium.com',
    'tumblr.com', 'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'cloudfront.net',
    'amazonaws.com', 'azurewebsites.net'
  ];
  v_item text;
BEGIN
  IF v_host = '' THEN
    RETURN false;
  END IF;
  v_reg := public.registrable_domain_v1(v_host);
  IF v_host ~ '^(?:amazon|ebay|yahoo|hotmail|outlook|live|blogspot|google|yelp|glassdoor|indeed)\.[a-z]{2,3}(?:\.[a-z]{2})?$'
     OR (v_reg IS NOT NULL AND v_reg ~ '^(?:amazon|ebay|yahoo|hotmail|outlook|live|blogspot|google|yelp|glassdoor|indeed)\.[a-z]{2,3}(?:\.[a-z]{2})?$') THEN
    RETURN true;
  END IF;
  FOREACH v_item IN ARRAY v_blocked LOOP
    IF v_host = v_item OR right(v_host, length(v_item) + 1) = '.' || v_item THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.is_shared_non_company_domain_v1(text) FROM PUBLIC, app_user;

-- Controlled tenant-scoped read fence for platform source_entity_contact (PR-4).
-- app_user still holds zero direct table privileges on source_entity_contact and
-- platform_contact_tombstone. This RPC returns unexpired, non-tombstoned trade-fair
-- contact ciphertexts ONLY for a non-suppressed canonical_company owned by the
-- caller's active app.current_workspace_id AND matched to the source_entity.
-- M3: shared/non-company domains return 0 rows; registrable domains shared by >=3
-- distinct active exhibitor entities disable domain matching and require exact
-- identity_link or name+country match.
CREATE OR REPLACE FUNCTION public.read_workspace_source_entity_contacts_v1(
  p_company_id uuid,
  p_source_entity_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  source_entity_id uuid,
  source_id uuid,
  source_key text,
  provider_key text,
  source_url text,
  ciphertext text,
  observed_at timestamptz(3)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_workspace_raw text := nullif(btrim(current_setting('app.current_workspace_id', true)), '');
  v_workspace_id uuid;
  v_company_domain text;
  v_registrable_domain text;
  v_company_name text;
  v_company_country text;
  v_allow_domain_match boolean := false;
BEGIN
  IF p_company_id IS NULL THEN
    RETURN;
  END IF;

  IF v_workspace_raw IS NULL
     OR v_workspace_raw !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RAISE EXCEPTION 'WORKSPACE_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  v_workspace_id := v_workspace_raw::uuid;

  SELECT
    nullif(regexp_replace(lower(btrim(cc.domain)), '^www\.', ''), ''),
    nullif(lower(regexp_replace(btrim(cc.name), '\s+', ' ', 'g')), ''),
    nullif(upper(btrim(cc.country)), '')
  INTO v_company_domain, v_company_name, v_company_country
  FROM public.canonical_company cc
  WHERE cc.id = p_company_id
    AND cc.workspace_id = v_workspace_id
    AND cc.status <> 'SUPPRESSED';

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- M3: shared domains (social, webmail, marketplaces, site builders) never project platform contacts.
  IF v_company_domain IS NOT NULL AND public.is_shared_non_company_domain_v1(v_company_domain) THEN
    RETURN;
  END IF;

  -- S10: normalize www. prefix on domain suppression records during SQL pre-check.
  IF EXISTS (
    SELECT 1
    FROM public.suppression_record sr
    WHERE sr.workspace_id = v_workspace_id
      AND sr.revoked_at IS NULL
      AND (
        (
          sr.type = 'domain'
          AND v_company_domain IS NOT NULL
          AND regexp_replace(lower(btrim(sr.value)), '^www\.', '') = v_company_domain
        )
        OR (
          sr.type = 'company_name'
          AND v_company_name IS NOT NULL
          AND lower(regexp_replace(btrim(sr.value), '\s+', ' ', 'g')) = v_company_name
        )
      )
  ) THEN
    RETURN;
  END IF;

  -- M3: when >=3 distinct active exhibitor entities share the same registrable domain,
  -- disable domain-based matching and require exact identity_link or name+country match.
  IF v_company_domain IS NOT NULL THEN
    v_registrable_domain := public.registrable_domain_v1(v_company_domain);
    SELECT count(*) < 3 INTO v_allow_domain_match
    FROM (
      SELECT DISTINCT lower(regexp_replace(btrim(se_cnt.name), '\s+', ' ', 'g'))
      FROM public.source_entity se_cnt
      WHERE se_cnt.entity_kind = 'company'
        AND se_cnt.withdrawn_at IS NULL
        AND se_cnt.domain IS NOT NULL
        AND (
          se_cnt.domain = v_company_domain
          OR (
            v_registrable_domain IS NOT NULL
            AND public.registrable_domain_v1(se_cnt.domain) = v_registrable_domain
          )
        )
      LIMIT 3
    ) distinct_entities;
  END IF;

  RETURN QUERY
  SELECT
    sec.source_entity_id,
    se.source_id,
    ms.source_key,
    ms.provider_key,
    CASE
      WHEN ms.provider_key = 'trade_fair'
        AND length(coalesce(ms.config #>> '{exhibitorUrl}', '')) BETWEEN 8 AND 2048
        AND (ms.config #>> '{exhibitorUrl}') ~ '^https://\S+$'
        THEN ms.config #>> '{exhibitorUrl}'
      WHEN ms.provider_key = 'trade_fair'
        AND length(coalesce(lower(btrim(ms.config #>> '{algolia,appId}')), '')) BETWEEN 1 AND 128
        AND lower(btrim(ms.config #>> '{algolia,appId}')) ~ '^[a-z0-9-]+$'
        AND length(coalesce(btrim(ms.config #>> '{algolia,indexName}'), '')) BETWEEN 1 AND 256
        AND btrim(ms.config #>> '{algolia,indexName}') ~ '^[A-Za-z0-9._-]+$'
        THEN format(
          'https://%s-dsn.algolia.net/1/indexes/%s',
          lower(btrim(ms.config #>> '{algolia,appId}')),
          btrim(ms.config #>> '{algolia,indexName}')
        )
      WHEN ms.provider_key = 'mapyourshow'
        AND length(coalesce(lower(btrim(ms.config #>> '{host}')), '')) BETWEEN 4 AND 253
        AND lower(btrim(ms.config #>> '{host}')) ~ '^[a-z0-9.-]+\.mapyourshow\.com$'
        THEN format(
          'https://%s/8_0/explore/exhibitor-gallery.cfm',
          lower(btrim(ms.config #>> '{host}'))
        )
      ELSE NULL
    END AS source_url,
    sec.ciphertext,
    sec.observed_at
  FROM public.source_entity_contact sec
  JOIN public.source_entity se
    ON se.id = sec.source_entity_id
  JOIN public.monitored_source ms
    ON ms.id = se.source_id
  WHERE se.entity_kind = 'company'
    AND se.withdrawn_at IS NULL
    AND ms.provider_key IN ('trade_fair', 'mapyourshow')
    AND sec.expires_at > statement_timestamp()
    AND NOT EXISTS (
      SELECT 1
      FROM public.platform_contact_tombstone pct
      WHERE pct.blind_key = ANY(sec.erasure_keys)
    )
    AND (
      p_source_entity_ids IS NULL
      OR sec.source_entity_id = ANY(p_source_entity_ids)
    )
    AND (
      EXISTS (
        SELECT 1
        FROM public.raw_source_record rsr
        JOIN public.identity_link il
          ON il.raw_record_id = rsr.id
         AND il.workspace_id = v_workspace_id
         AND il.canonical_type = 'company'
         AND il.canonical_id = p_company_id
        WHERE rsr.workspace_id = v_workspace_id
          AND rsr.source_entity_id = se.id
      )
      OR (
        v_allow_domain_match
        AND v_company_domain IS NOT NULL
        AND (
          se.domain = v_company_domain
          OR regexp_replace(nullif(lower(btrim(se.domain)), ''), '^www\.', '') = v_company_domain
        )
      )
      OR (
        (
          (v_company_domain IS NULL AND nullif(btrim(se.domain), '') IS NULL)
          OR (v_company_domain IS NOT NULL AND NOT v_allow_domain_match)
        )
        AND v_company_name IS NOT NULL
        AND v_company_country IS NOT NULL
        AND lower(regexp_replace(btrim(se.name), '\s+', ' ', 'g')) = v_company_name
        AND upper(btrim(coalesce(se.country, ''))) = v_company_country
      )
    )
  ORDER BY sec.observed_at DESC, sec.source_entity_id ASC
  LIMIT 32;
END;
$$;

REVOKE ALL ON FUNCTION public.read_workspace_source_entity_contacts_v1(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_workspace_source_entity_contacts_v1(uuid, uuid[]) TO app_user;

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- S1: validate BOTH staging constraints BEFORE acquiring ACCESS EXCLUSIVE locks for DROP/RENAME,
-- and make the swap block idempotent so re-running the migration (or running after #1340) never fails.
DO $validate_constraints$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_source_check_v3'
  ) THEN
    ALTER TABLE public.company_contact_channel
      VALIDATE CONSTRAINT company_contact_channel_source_check_v3;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_type_check_v2'
  ) THEN
    ALTER TABLE public.contact_point
      VALIDATE CONSTRAINT contact_point_source_type_check_v2;
  END IF;
END
$validate_constraints$;

DO $swap_constraints$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_source_check_v3'
  ) THEN
    ALTER TABLE public.company_contact_channel
      DROP CONSTRAINT IF EXISTS company_contact_channel_source_check;
    ALTER TABLE public.company_contact_channel
      RENAME CONSTRAINT company_contact_channel_source_check_v3
      TO company_contact_channel_source_check;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_type_check_v2'
  ) THEN
    ALTER TABLE public.contact_point
      DROP CONSTRAINT IF EXISTS contact_point_source_type_check;
    ALTER TABLE public.contact_point
      RENAME CONSTRAINT contact_point_source_type_check_v2
      TO contact_point_source_type_check;
  END IF;
END
$swap_constraints$;

DO $selfcheck$
DECLARE
  channel_def text;
  point_def text;
  priv text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO channel_def
  FROM pg_constraint
  WHERE conrelid = 'public.company_contact_channel'::regclass
    AND conname = 'company_contact_channel_source_check'
    AND convalidated;
  IF channel_def IS NULL
     OR channel_def NOT LIKE '%tender%'
     OR channel_def NOT LIKE '%regulatory%'
     OR channel_def NOT LIKE '%trade_fair%'
     OR channel_def NOT LIKE '%channel_catalog%' THEN
    RAISE EXCEPTION 'COMPANY_CONTACT_CHANNEL_SOURCE_CHECK_SELF_CHECK_FAILED';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO point_def
  FROM pg_constraint
  WHERE conrelid = 'public.contact_point'::regclass
    AND conname = 'contact_point_source_type_check'
    AND convalidated;
  IF point_def IS NULL
     OR point_def NOT LIKE '%tender%'
     OR point_def NOT LIKE '%regulatory%'
     OR point_def NOT LIKE '%trade_fair%'
     OR point_def NOT LIKE '%channel_catalog%' THEN
    RAISE EXCEPTION 'CONTACT_POINT_SOURCE_TYPE_CHECK_SELF_CHECK_FAILED';
  END IF;

  IF NOT has_function_privilege(
       'app_user',
       'public.read_workspace_source_entity_contacts_v1(uuid, uuid[])',
       'EXECUTE'
     )
     OR has_function_privilege(
       'public',
       'public.read_workspace_source_entity_contacts_v1(uuid, uuid[])',
       'EXECUTE'
     )
     OR has_function_privilege(
       'public',
       'public.is_shared_non_company_domain_v1(text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'public',
       'public.registrable_domain_v1(text)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'READ_WORKSPACE_SOURCE_ENTITY_CONTACTS_PRIV_SELF_CHECK_FAILED';
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('app_user', 'public.source_entity_contact'::regclass, priv)
       OR has_table_privilege('app_user', 'public.platform_contact_tombstone'::regclass, priv) THEN
      RAISE EXCEPTION 'PLATFORM_CONTACT_DIRECT_PRIVILEGE_SELF_CHECK_FAILED %', priv;
    END IF;
  END LOOP;
END
$selfcheck$;

COMMIT;
