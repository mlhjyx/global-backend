-- PR-1 + PR-B2 (owner decision 2026-12-07):
-- 1) Allow personal data and enrichment on approved public directory, trade fair,
--    and MapYourShow source_policy rows that already allow discovery (M1/S6:
--    never opens empty/NULL/enrichment-only rows, never restores propakasia.com
--    or any SUSPENDED row, and excludes bulk_dump_stream / personalData=false
--    manifest / company_registry rows so flags match actual ingested data).
-- 2) Sync the directory:public_b2b_listing fallback blocklist in
--    raw_source_policy_binding_v3 with apps/api/src/discovery/source-policy-scope.ts:
--    17 public B2B directories/profiles released (14 + crunchbase/dnb/owler per M3),
--    41 original domains retained (including yelp/alibaba/indiamart), plus 57 S5
--    country/marketplace/data-broker domains = 98 blocked domains total.
-- 3) Extend directory card evidence and card detail triggers/ACK attestation so a
--    single discovery query may mix per-page deterministic cards
--    (`directory-listing/v1`), verified model-extracted cards with projection
--    cardKey (`directory-listing-model-verified/v1`), and degraded legacy pages
--    (`directory/v1`, no projection / no card details), while keeping identical
--    anti-tamper, anti-card-swap, and suppression guarantees.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1) Open personal_data and enrichment purpose on approved public B2B listing,
--    trade-fair crawl, and MapYourShow policies that already permit discovery.
--    M1: Only touches array allowed_purpose rows already containing 'discovery'
--        (never opens [], NULL, or enrichment-only soft-disabled rows).
--    S6: Excludes company_registry crawl rows (e.g. 11467.com) and any
--        bulk_dump_stream or manifest personalData=false channel rows so
--        personal_data stays aligned with actual ingested fields.
--    Never restores propakasia.com (or www/subdomain aliases) or any SUSPENDED row.
UPDATE public.source_policy
SET personal_data = true,
    allowed_purpose = CASE
      WHEN allowed_purpose @> '["enrichment"]'::jsonb THEN allowed_purpose
      ELSE allowed_purpose || '["enrichment"]'::jsonb
    END,
    updated_at = now()
WHERE review_status = 'APPROVED'
  AND lower(domain) NOT IN ('propakasia.com', 'www.propakasia.com')
  AND lower(domain) NOT LIKE '%.propakasia.com'
  AND jsonb_typeof(allowed_purpose) = 'array'
  AND allowed_purpose @> '["discovery"]'::jsonb
  AND (
    domain = 'directory:public_b2b_listing'
    OR domain = 'mapyourshow.com'
    OR (
      access_mode = 'crawl'
      AND source_type IN (
        'trade_fair',
        'directory',
        'directory_listing',
        'association',
        'manufacturer_directory'
      )
    )
  )
  AND coalesce(notes, '') !~* '(bulk_dump_stream|personalData\s*=\s*false)'
  AND NOT EXISTS (
    SELECT 1
    FROM public.source_channel ch
    WHERE ch.manifest IS NOT NULL
      AND (
        ch.manifest->>'driver' = 'bulk_dump_stream'
        OR ch.manifest ? 'bulkDump'
        OR ch.manifest->'governance'->>'personalData' = 'false'
      )
      AND (
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(
            CASE
              WHEN jsonb_typeof(ch.manifest->'transport'->'allowedHosts') = 'array'
                THEN ch.manifest->'transport'->'allowedHosts'
              ELSE '[]'::jsonb
            END
          ) AS host_entry
          WHERE regexp_replace(lower(host_entry), '^www\.', '')
                = regexp_replace(lower(source_policy.domain), '^www\.', '')
        )
        OR (
          ch.base_url IS NOT NULL
          AND regexp_replace(lower(split_part(split_part(ch.base_url, '://', 2), '/', 1)), '^www\.', '')
              = regexp_replace(lower(source_policy.domain), '^www\.', '')
        )
      )
  )
  AND (
    personal_data IS DISTINCT FROM true
    OR NOT allowed_purpose @> '["enrichment"]'::jsonb
  );

-- 2) Sync raw_source_policy_binding_v3 fallback deny-list (98 blocked domains:
--    17 public B2B directories/profiles released including crunchbase/dnb/owler,
--    41 original non-directory/competitor/retail domains retained, plus 57 S5
--    country/marketplace/data-broker additions).
CREATE OR REPLACE FUNCTION public.raw_source_policy_binding_v3(
  p_provider_key text,
  p_ingest_status text,
  p_source_host text,
  p_payload jsonb,
  p_policy_id uuid,
  p_retention_days integer
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  bound_policy RECORD;
  host_key TEXT;
  bound_key TEXT;
  covering_length INTEGER;
  covering_unapproved BOOLEAN;
  purpose_allowed BOOLEAN;
BEGIN
  IF p_policy_id IS NULL THEN
    IF p_ingest_status='ACCEPTED' THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID' USING ERRCODE='23514';
    END IF;
    RETURN jsonb_build_object(
      'kind','missing','retentionDays',p_retention_days,
      'allowedPurpose','[]'::jsonb,'minimizedFields','[]'::jsonb
    );
  END IF;

  SELECT policy."id",policy."domain",policy."retention_days",
    policy."review_status",policy."updated_at",policy."allowed_purpose"
  INTO bound_policy FROM public.source_policy policy
  WHERE policy."id"=p_policy_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID' USING ERRCODE='23514';
  END IF;
  IF p_source_host IS NULL
    OR p_retention_days IS DISTINCT FROM bound_policy.retention_days
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
    USING ERRCODE='23514'; END IF;

  -- The most specific site policies covering the host: equal to it or a parent domain of it,
  -- both sides with ASCII lower case and without one leading "www.".
  host_key := regexp_replace(p_source_host, '^www\.', '');
  SELECT covering.key_length, covering.unapproved
  INTO covering_length, covering_unapproved
  FROM (
    SELECT char_length(site.site_key) AS key_length,
      bool_or(site.review_status IS DISTINCT FROM 'APPROVED') AS unapproved
    FROM (
      SELECT regexp_replace(translate(candidate."domain",
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'), '^www\.', '') AS site_key,
        candidate."review_status" AS review_status
      FROM public.source_policy candidate
      WHERE candidate."domain" NOT IN ('public_web:company_site', 'directory:public_b2b_listing')
    ) site
    WHERE site.site_key=host_key
      OR right(host_key,char_length(site.site_key)+1)='.' || site.site_key
    GROUP BY char_length(site.site_key)
    ORDER BY char_length(site.site_key) DESC
    LIMIT 1
  ) covering;

  IF bound_policy.domain='public_web:company_site' THEN
    -- The company-site policy: public_web / model_web_search only, never over a site
    -- policy, and an ACCEPTED record only on its own domain.
    IF p_provider_key NOT IN ('public_web','model_web_search')
      OR covering_length IS NOT NULL
      OR (p_ingest_status='ACCEPTED'
        AND regexp_replace(p_source_host,'^www\.','')
          IS DISTINCT FROM p_payload->>'domain')
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
      USING ERRCODE='23514'; END IF;
  ELSIF bound_policy.domain='directory:public_b2b_listing' THEN
    -- The public B2B listing fallback policy: directory only, never over a site policy,
    -- and never for social networks, search engines, encyclopedias, data-broker competitors
    -- / paid finders, consumer review/job boards, or retail/seller-side marketplaces.
    IF p_provider_key IS DISTINCT FROM 'directory'
      OR covering_length IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM unnest(ARRAY[
          'linkedin.com','facebook.com','instagram.com','x.com','twitter.com',
          'xing.com','youtube.com','tiktok.com','reddit.com','pinterest.com',
          'wikipedia.org','google.com','bing.com','duckduckgo.com',
          'zoominfo.com','apollo.io','lusha.com','rocketreach.co',
          'hunter.io','prospeo.io','clearbit.com','pitchbook.com',
          'bloomberg.com','statista.com','signalhire.com','contactout.com',
          'kaspr.io','cognism.com','seamless.ai','uplead.com',
          'snov.io','leadiq.com',
          'yelp.com','yelp.co.uk','yelp.de','yelp.fr','yelp.it',
          'yelp.es','yelp.ca','yelp.nl','yelp.com.au','yelp.co.jp',
          'trustpilot.com',
          'glassdoor.com','glassdoor.co.uk','glassdoor.de','glassdoor.fr','glassdoor.it',
          'glassdoor.es','glassdoor.ca','glassdoor.co.in','glassdoor.com.au','glassdoor.nl',
          'indeed.com','indeed.co.uk','indeed.de','indeed.fr','indeed.it',
          'indeed.es','indeed.ca','indeed.nl','indeed.co.jp','indeed.com.au','indeed.co.in',
          'amazon.com','amazon.it','amazon.de','amazon.co.uk','amazon.fr',
          'amazon.es','amazon.ca','amazon.co.jp','amazon.nl','amazon.com.au',
          'amazon.in','amazon.com.br','amazon.pl','amazon.se',
          'ebay.com','ebay.co.uk','ebay.de','ebay.fr','ebay.it',
          'ebay.es','ebay.ca','ebay.com.au','ebay.nl',
          'alibaba.com','1688.com','made-in-china.com','globalsources.com','indiamart.com',
          'aliexpress.com','dhgate.com','tradekey.com','ec21.com',
          'tradeindia.com','exportersindia.com'
        ]) AS blocked(domain)
        WHERE host_key = blocked.domain
          OR right(host_key, char_length(blocked.domain) + 1) = '.' || blocked.domain
      )
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
      USING ERRCODE='23514'; END IF;
  ELSE
    -- A site policy: one of the most specific covering the host; an ACCEPTED record also
    -- needs every equally specific one APPROVED.
    bound_key := regexp_replace(translate(bound_policy.domain,
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'), '^www\.', '');
    IF NOT (bound_key=host_key
        OR right(host_key,char_length(bound_key)+1)='.' || bound_key)
      OR char_length(bound_key) IS DISTINCT FROM covering_length
      OR (p_ingest_status='ACCEPTED' AND covering_unapproved)
    THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
      USING ERRCODE='23514'; END IF;
  END IF;

  purpose_allowed := CASE
    WHEN jsonb_typeof(bound_policy.allowed_purpose) IS DISTINCT FROM 'array' THEN false
    WHEN jsonb_array_length(bound_policy.allowed_purpose)=0 THEN false
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(bound_policy.allowed_purpose) item
      WHERE jsonb_typeof(item) <> 'string') THEN false
    ELSE bound_policy.allowed_purpose @> '["discovery"]'::jsonb
  END;
  IF p_ingest_status='ACCEPTED' AND (NOT purpose_allowed
    OR bound_policy.review_status IS DISTINCT FROM 'APPROVED')
  THEN RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID'
    USING ERRCODE='23514'; END IF;

  RETURN jsonb_build_object(
    'kind','source_policy','id',bound_policy.id,'domain',bound_policy.domain,
    'retentionDays',bound_policy.retention_days,
    'reviewStatus',bound_policy.review_status,
    'allowedPurpose',CASE WHEN purpose_allowed
      THEN '["discovery"]'::jsonb ELSE '[]'::jsonb END,
    'updatedAt',to_char(bound_policy.updated_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'minimizedFields','[]'::jsonb
  );
END
$function$;
REVOKE ALL ON FUNCTION public.raw_source_policy_binding_v3(TEXT,TEXT,TEXT,JSONB,UUID,INTEGER) FROM PUBLIC, app_user;

-- 3) Mixed-page directory evidence & card-detail verification (design §2.3).
-- S3: CREATE OR REPLACE TRIGGER (PG14+) acquires ShareRowExclusiveLock instead of
-- AccessExclusiveLock on raw_source_record, avoiding read stalls during rollout.
CREATE OR REPLACE TRIGGER bind_directory_raw_query
  BEFORE INSERT ON public.raw_source_record FOR EACH ROW
  WHEN ((NEW.provider_key = 'directory'
         AND NEW.parser_version IN ('directory-listing/v1', 'directory-listing-model-verified/v1'))
        OR NEW.directory_query_operation_id IS NOT NULL)
  EXECUTE FUNCTION public.bind_directory_raw_query_v1();

CREATE OR REPLACE FUNCTION public.directory_query_has_unbound_raw_v1(
  p_workspace uuid, p_run uuid, p_operation uuid, p_ordinal integer, p_attempt uuid
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.raw_source_record raw
    WHERE (raw.workspace_id, raw.run_id, raw.directory_query_operation_id) = (p_workspace, p_run, p_operation)
      AND raw.provider_key = 'directory'
      AND raw.parser_version IN ('directory-listing/v1', 'directory-listing-model-verified/v1')
    AND NOT EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (raw.workspace_id, raw.run_id, p_ordinal, raw.provider_key)
        AND coalesce(item.raw_record_id, suppressed.raw_record_id) = raw.id
        AND item.directory_evidence->>'attemptId' = p_attempt::text
        AND (
          (raw.parser_version = 'directory-listing/v1'
           AND item.directory_evidence->>'method' = 'deterministic')
          OR (
            raw.parser_version = 'directory-listing-model-verified/v1'
            AND item.directory_evidence->>'method' = 'model'
            AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) IS NOT NULL
          )
        )
    )
  );
$$;
REVOKE ALL ON FUNCTION public.directory_query_has_unbound_raw_v1(uuid,uuid,uuid,integer,uuid) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.bind_directory_card_detail_query_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  claim text := current_setting('app.directory_query_operation_id', true);
  page_url text;
BEGIN
  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR coalesce(claim, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR NEW.materialized_at IS NOT NULL
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  IF NEW.directory_query_operation_id IS NOT NULL AND NEW.directory_query_operation_id <> claim::uuid THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM public.execution_operation operation
  WHERE operation.workspace_id = NEW.workspace_id AND operation.id = claim::uuid
    AND operation.producer = 'discovery.execute_query' AND operation.state = 'IN_FLIGHT'
    AND operation.subject_id = NEW.run_id AND operation.attempt_id = NEW.run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_QUERY_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  SELECT raw.source_url INTO page_url FROM public.raw_source_record raw
  WHERE (raw.workspace_id, raw.id, raw.run_id) = (NEW.workspace_id, NEW.raw_record_id, NEW.run_id)
    AND raw.provider_key = 'directory'
    AND raw.parser_version IN ('directory-listing/v1', 'directory-listing-model-verified/v1')
    AND raw.ingest_status = 'ACCEPTED' AND raw.directory_query_operation_id = claim::uuid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_RAW_BINDING_REQUIRED' USING ERRCODE = '23514';
  END IF;
  -- address_json and detail_url are plaintext: no secrets, tokens or plain e-mail addresses.
  IF NEW.address_json IS NOT NULL AND public.directory_address_sanitized_v1(NEW.address_json) IS NULL THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_ADDRESS_UNSAFE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_url IS NOT NULL AND (
      NOT coalesce(public.raw_source_text_secret_safe_v2(NEW.detail_url), false)
      OR strpos(NEW.detail_url, '@') > 0
      OR NEW.detail_url ~* '%(25|40)'
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_URL_UNSAFE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_url IS NOT NULL
    AND NOT public.directory_detail_url_same_site_v1(NEW.detail_url, page_url)
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_URL_NOT_SAME_SITE' USING ERRCODE = '23514';
  END IF;
  IF NEW.detail_digest IS DISTINCT FROM public.directory_card_detail_digest_v1(
      NEW.card_key, NEW.detail_url, NEW.address_json, NEW.contacts_ciphertext, NEW.contact_count, NEW.channel_count)
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_DIGEST_MISMATCH' USING ERRCODE = '23514';
  END IF;
  -- A card whose subject was already redacted as suppressed keeps no staged contact copy.
  IF EXISTS (
    SELECT 1 FROM public.directory_suppressed_result_link link
    WHERE (link.workspace_id, link.raw_record_id) = (NEW.workspace_id, NEW.raw_record_id)
  ) THEN
    RETURN NULL;
  END IF;
  NEW.directory_query_operation_id := claim::uuid;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_directory_card_detail_query_v1() FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.attest_directory_card_detail_v1(
  p_workspace_id uuid, p_run_id uuid, p_operation_id uuid, p_query_ordinal integer, p_evidence jsonb, p_attempt uuid
) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_details integer;
BEGIN
  SELECT count(*) INTO v_details FROM public.directory_card_detail detail
  WHERE (detail.workspace_id, detail.run_id, detail.directory_query_operation_id) =
    (p_workspace_id, p_run_id, p_operation_id);

  -- Undeclared: no staged rows and no detail digests anywhere in this query.
  IF NOT (p_evidence ? 'detailVersion') THEN
    IF v_details > 0 OR p_evidence ? 'detailCount' OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
        AND (item.directory_evidence ? 'detailDigest' OR suppressed.detail_digest IS NOT NULL)
    ) OR EXISTS (
      SELECT 1 FROM public.directory_page_attempt p
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(p.evidence->'projection'->'cards') = 'array'
          THEN p.evidence->'projection'->'cards' ELSE '[]'::jsonb END
      ) AS card
      WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
        (p_workspace_id, p_run_id, p_query_ordinal, p_attempt)
        AND card ? 'detailDigest'
    ) THEN
      RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_UNDECLARED' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;

  IF p_evidence->>'detailVersion' IS DISTINCT FROM '1'
    OR coalesce(p_evidence->>'detailCount', '') !~ '^[0-9]{1,4}$'
    OR (p_evidence->>'detailCount')::int <> v_details
  THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_EVIDENCE_INVALID' USING ERRCODE = '23514';
  END IF;

  -- Every staged row of this operation is the stored form of one inserted card
  -- from either the deterministic path (`directory-listing/v1`) or the verified
  -- model path (`directory-listing-model-verified/v1`).
  IF EXISTS (
    SELECT 1 FROM public.directory_card_detail detail
    WHERE (detail.workspace_id, detail.run_id, detail.directory_query_operation_id) =
      (p_workspace_id, p_run_id, p_operation_id)
      AND (detail.detail_digest IS DISTINCT FROM public.directory_card_detail_digest_v1(
          detail.card_key, detail.detail_url, detail.address_json, detail.contacts_ciphertext,
          detail.contact_count, detail.channel_count)
        OR NOT EXISTS (
          SELECT 1 FROM public.discovery_provider_result_item item
          JOIN public.raw_source_record raw
            ON (raw.workspace_id, raw.id, raw.run_id) = (item.workspace_id, item.raw_record_id, item.run_id)
          WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
            (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
            AND item.raw_record_id = detail.raw_record_id AND item.raw_inserted
            AND NOT (item.directory_evidence ? 'redacted')
            AND item.directory_evidence->>'attemptId' = p_attempt::text
            AND item.directory_evidence->>'cardKey' = detail.card_key
            AND item.directory_evidence->>'detailDigest' = detail.detail_digest
            AND (
              (item.directory_evidence->>'method' = 'deterministic'
               AND raw.parser_version = 'directory-listing/v1')
              OR (item.directory_evidence->>'method' = 'model'
               AND raw.parser_version = 'directory-listing-model-verified/v1')
            )
        ))
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;

  -- Every result item agrees with its page projection: the card's detailDigest equals the item's
  -- (or the private link's, for a suppressed subject), both absent included. Degraded legacy pages
  -- without cardKey must carry no detailDigest and zero staged directory_card_detail rows.
  IF EXISTS (
    SELECT 1 FROM public.discovery_provider_result_item item
    LEFT JOIN public.directory_suppressed_result_link suppressed
      ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
         (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
    LEFT JOIN public.raw_source_record raw
      ON raw.workspace_id = item.workspace_id AND raw.id = coalesce(item.raw_record_id, suppressed.raw_record_id)
    LEFT JOIN public.directory_page_attempt p
      ON (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id, p.page_ordinal) =
         (item.workspace_id, item.run_id, item.query_ordinal, p_attempt, item.request_ordinal)
    WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
      (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND CASE
        WHEN suppressed.raw_record_id IS NOT NULL THEN
          EXISTS (
            SELECT 1 FROM public.directory_card_detail detail
            WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, suppressed.raw_record_id)
          )
          OR CASE WHEN suppressed.card_key IS NULL THEN suppressed.detail_digest IS NOT NULL
            ELSE NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') AS card
              WHERE card->>'key' = suppressed.card_key
                AND card->>'detailDigest' IS NOT DISTINCT FROM suppressed.detail_digest
            )
            OR (suppressed.detail_digest IS NOT NULL AND NOT (
              (item.directory_evidence->>'method' = 'deterministic'
               AND raw.parser_version = 'directory-listing/v1')
              OR (item.directory_evidence->>'method' = 'model'
               AND raw.parser_version = 'directory-listing-model-verified/v1')
            )) END
        WHEN NOT coalesce(item.directory_evidence ? 'cardKey', false) THEN
          coalesce(item.directory_evidence ? 'detailDigest', false)
          OR EXISTS (
            SELECT 1 FROM public.directory_card_detail detail
            WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, item.raw_record_id)
          )
          OR EXISTS (
            SELECT 1 FROM public.discovery_provider_result_item peer
            JOIN public.directory_card_detail detail
              ON (detail.workspace_id, detail.raw_record_id) = (peer.workspace_id, peer.raw_record_id)
            WHERE (peer.workspace_id, peer.run_id, peer.query_ordinal, peer.provider_key, peer.request_ordinal) =
              (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.request_ordinal)
          )
        ELSE
          NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') AS card
            WHERE card->>'key' = item.directory_evidence->>'cardKey'
              AND card->>'detailDigest' IS NOT DISTINCT FROM item.directory_evidence->>'detailDigest'
          )
          OR CASE WHEN item.directory_evidence ? 'detailDigest' THEN
            NOT (
              (item.directory_evidence->>'method' = 'deterministic'
               AND raw.parser_version = 'directory-listing/v1')
              OR (item.directory_evidence->>'method' = 'model'
               AND raw.parser_version = 'directory-listing-model-verified/v1')
            )
            OR raw.ingest_status IS DISTINCT FROM 'ACCEPTED'
            OR (item.raw_inserted AND NOT EXISTS (
              SELECT 1 FROM public.directory_card_detail detail
              WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, item.raw_record_id)
                AND detail.directory_query_operation_id = p_operation_id
                AND detail.card_key = item.directory_evidence->>'cardKey'
                AND detail.detail_digest = item.directory_evidence->>'detailDigest'
            ))
          ELSE item.raw_inserted AND EXISTS (
            SELECT 1 FROM public.directory_card_detail detail
            WHERE (detail.workspace_id, detail.raw_record_id) = (item.workspace_id, item.raw_record_id)
          ) END
      END
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;

  -- A projection card may declare a detailDigest only when a result item of the same page carries that card.
  IF EXISTS (
    SELECT 1 FROM public.directory_page_attempt p
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(p.evidence->'projection'->'cards') = 'array'
        THEN p.evidence->'projection'->'cards' ELSE '[]'::jsonb END
    ) AS card
    WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
      (p_workspace_id, p_run_id, p_query_ordinal, p_attempt)
      AND card ? 'detailDigest'
      AND NOT EXISTS (
        SELECT 1 FROM public.discovery_provider_result_item item
        LEFT JOIN public.directory_suppressed_result_link suppressed
          ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
             (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
        WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
          (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
          AND item.request_ordinal = p.page_ordinal
          AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) = card->>'key'
      )
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_CARD_DETAIL_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.attest_directory_card_detail_v1(uuid, uuid, uuid, integer, jsonb, uuid) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.attest_directory_query_evidence_v1(
  p_workspace_id uuid, p_run_id uuid, p_operation_id uuid, p_query_ordinal integer, p_evidence jsonb
) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_attempt uuid;
  v_rows integer;
  v_projections integer;
BEGIN
  IF p_workspace_id IS DISTINCT FROM public.current_workspace_id()
     OR p_evidence->>'version' IS DISTINCT FROM '1'
     OR coalesce(p_evidence->>'recordCount', '') !~ '^[0-9]{1,4}$'
     OR coalesce(p_evidence->>'projectionCount', '') !~ '^[0-9]{1,3}$'
     OR coalesce(p_evidence->>'attemptId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_INVALID' USING ERRCODE = '23514';
  END IF;
  v_attempt := (p_evidence->>'attemptId')::uuid;

  SELECT count(*) INTO v_projections FROM public.directory_page_attempt p
  WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id) =
    (p_workspace_id, p_run_id, p_query_ordinal, v_attempt) AND p.evidence ? 'projection';

  SELECT count(*) INTO v_rows FROM public.discovery_provider_result_item item
  WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
    (p_workspace_id, p_run_id, p_query_ordinal, 'directory');

  IF v_projections <> (p_evidence->>'projectionCount')::int OR v_rows <> (p_evidence->>'recordCount')::int
    OR public.directory_query_has_unbound_raw_v1(p_workspace_id, p_run_id, p_operation_id, p_query_ordinal, v_attempt)
    OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      LEFT JOIN public.directory_suppressed_result_link suppressed
        ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
           (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) IS NOT NULL
      GROUP BY item.request_ordinal, coalesce(item.directory_evidence->>'cardKey', suppressed.card_key)
      HAVING count(*) > 1
    )
    OR EXISTS (
      SELECT 1 FROM public.discovery_provider_result_item item
      WHERE (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key) =
        (p_workspace_id, p_run_id, p_query_ordinal, 'directory')
      AND NOT EXISTS (
        SELECT 1 FROM public.directory_page_attempt p
        LEFT JOIN public.directory_suppressed_result_link suppressed
          ON (suppressed.workspace_id, suppressed.run_id, suppressed.query_ordinal, suppressed.provider_key, suppressed.item_rank) =
             (item.workspace_id, item.run_id, item.query_ordinal, item.provider_key, item.item_rank)
        JOIN public.raw_source_record raw
          ON raw.workspace_id = item.workspace_id AND raw.id = coalesce(item.raw_record_id, suppressed.raw_record_id)
          AND raw.run_id = item.run_id AND raw.provider_key = item.provider_key
        WHERE (p.workspace_id, p.run_id, p.query_ordinal, p.attempt_id, p.page_ordinal) =
          (item.workspace_id, item.run_id, item.query_ordinal, v_attempt, item.request_ordinal)
          AND item.directory_evidence->>'attemptId' = v_attempt::text
          AND item.directory_evidence->>'pageOrdinal' = p.page_ordinal::text
          AND item.directory_evidence->>'method' = p.receipt->>'extractionMethod'
          AND p.receipt #>> '{fetch,status}' = 'page'
          AND (raw.ingest_status <> 'ACCEPTED' OR (
            encode(public.digest(raw.source_url, 'sha256'), 'hex') = p.receipt->>'sourcePageSha256'
            AND CASE
              WHEN item.directory_evidence->>'method' = 'deterministic' THEN
                raw.parser_version = 'directory-listing/v1'
                AND raw.content_hash = p.evidence->'projection'->>'pageDigest'
                AND (NOT item.raw_inserted OR raw.directory_query_operation_id = p_operation_id)
              WHEN item.directory_evidence->>'method' = 'model'
                AND coalesce(item.directory_evidence->>'cardKey', suppressed.card_key) IS NOT NULL
                AND raw.parser_version = 'directory-listing-model-verified/v1' THEN
                raw.content_hash = p.evidence->'projection'->>'pageDigest'
                AND (NOT item.raw_inserted OR raw.directory_query_operation_id = p_operation_id)
              ELSE
                item.directory_evidence->>'method' = 'model'
                AND raw.parser_version IS DISTINCT FROM 'directory-listing/v1'
                AND raw.parser_version IS DISTINCT FROM 'directory-listing-model-verified/v1'
            END
          ))
          AND CASE
            WHEN item.directory_evidence->>'redacted' = 'subject.suppressed' THEN
              item.raw_record_id IS NULL AND suppressed.raw_record_id = raw.id
              AND CASE WHEN suppressed.card_key IS NULL THEN
                item.directory_evidence->>'method' = 'model'
                AND raw.parser_version IS DISTINCT FROM 'directory-listing/v1'
                AND raw.parser_version IS DISTINCT FROM 'directory-listing-model-verified/v1'
                AND (
                  raw.payload->>'domain' IS NULL
                  OR (NOT coalesce(p.evidence ? 'projection', false) AND raw.parser_version = 'directory/v1')
                )
              ELSE EXISTS (
                SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') card
                WHERE p.evidence->'projection'->>'method' = item.directory_evidence->>'method'
                  AND card->>'key' = suppressed.card_key AND card->>'digest' = suppressed.card_digest
              ) END
            ELSE
              item.raw_record_id = raw.id AND suppressed.raw_record_id IS NULL
              AND CASE
                WHEN item.directory_evidence ? 'cardKey' THEN EXISTS (
                  SELECT 1 FROM jsonb_array_elements(p.evidence->'projection'->'cards') card
                  WHERE p.evidence->'projection'->>'method' = item.directory_evidence->>'method'
                    AND card->>'key' = item.directory_evidence->>'cardKey'
                    AND card->>'digest' = item.directory_evidence->>'cardDigest'
                    AND p.evidence->'projection'->>'pageDigest' = item.directory_evidence->>'pageDigest'
                    AND (raw.ingest_status <> 'ACCEPTED' OR (
                      encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', raw.payload->>'name'
                      )), 'sha256'), 'hex') = card->>'nameDigest'
                      AND encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', item.directory_evidence->>'websiteUrl',
                        item.directory_evidence->>'websiteBinding'
                      )), 'sha256'), 'hex') = card->>'websiteDigest'
                    ))
                    AND (
                      (item.directory_evidence->>'method' = 'model'
                       AND raw.parser_version IS DISTINCT FROM 'directory-listing-model-verified/v1')
                      OR raw.ingest_status <> 'ACCEPTED'
                      OR encode(public.digest(public.raw_source_canonical_json_v1(jsonb_build_array(
                        item.directory_evidence->>'cardKey', raw.payload->>'name', item.directory_evidence->>'websiteUrl',
                        item.directory_evidence->>'websiteBinding', raw.payload->>'country', item.directory_evidence->>'category'
                      )), 'sha256'), 'hex') = card->>'digest'
                    )
                )
                ELSE item.directory_evidence->>'method' = 'model'
                     AND item.directory_evidence->>'websiteUrl' IS NULL
                     AND (
                       item.domain IS NULL
                       OR (NOT coalesce(p.evidence ? 'projection', false)
                           AND raw.parser_version = 'directory/v1')
                     )
              END
              AND CASE WHEN raw.ingest_status = 'ACCEPTED' THEN
                raw.payload->>'domain' IS NOT DISTINCT FROM item.domain
                AND (
                  (NOT (item.directory_evidence ? 'cardKey')
                   AND NOT coalesce(p.evidence ? 'projection', false)
                   AND raw.parser_version = 'directory/v1')
                  OR item.domain IS NOT DISTINCT FROM regexp_replace(
                    rtrim(split_part(item.directory_evidence->>'websiteUrl', '://', 2), '.'), '^www\.', ''
                  )
                )
              ELSE item.domain IS NULL AND item.directory_evidence->>'websiteUrl' IS NULL
                   AND jsonb_array_length(item.directory_evidence->'failedClauses') > 0
              END
          END
      )
    ) THEN
    RAISE EXCEPTION 'DIRECTORY_QUERY_EVIDENCE_BINDING_INVALID' USING ERRCODE = '23514';
  END IF;
  PERFORM public.attest_directory_card_detail_v1(
    p_workspace_id, p_run_id, p_operation_id, p_query_ordinal, p_evidence, v_attempt);
END;
$$;
REVOKE ALL ON FUNCTION public.attest_directory_query_evidence_v1(uuid, uuid, uuid, integer, jsonb) FROM PUBLIC, app_user;

-- Self-check: privilege surface, propakasia.com suspension, and blocklist count preserved.
DO $selfcheck$
DECLARE
  v_fn_def text := pg_get_functiondef(
    'public.raw_source_policy_binding_v3(text, text, text, jsonb, uuid, integer)'::regprocedure
  );
  v_arr_match text[];
  v_domains text[];
  v_distinct_count integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.source_policy
    WHERE domain = 'propakasia.com' AND review_status IS DISTINCT FROM 'SUSPENDED'
  ) THEN
    RAISE EXCEPTION 'PROPAK_SUSPENSION_SELF_CHECK_FAILED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.raw_source_record'::regclass
      AND tgname = 'bind_directory_raw_query'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'DIRECTORY_RAW_BIND_TRIGGER_SELF_CHECK_FAILED';
  END IF;
  IF has_function_privilege('app_user', 'public.raw_source_policy_binding_v3(text, text, text, jsonb, uuid, integer)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.directory_query_has_unbound_raw_v1(uuid, uuid, uuid, integer, uuid)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.bind_directory_card_detail_query_v1()', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.attest_directory_card_detail_v1(uuid, uuid, uuid, integer, jsonb, uuid)', 'EXECUTE')
     OR has_function_privilege('app_user', 'public.attest_directory_query_evidence_v1(uuid, uuid, uuid, integer, jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'DIRECTORY_MIXED_EVIDENCE_PRIVILEGE_SELF_CHECK_FAILED';
  END IF;
  v_arr_match := regexp_match(v_fn_def, 'unnest\(ARRAY\[([^\]]+)\]\)');
  IF v_arr_match IS NULL THEN
    RAISE EXCEPTION 'DIRECTORY_BLOCKLIST_SELF_CHECK_MISSING';
  END IF;
  SELECT array_agg(m[1]), count(DISTINCT m[1])
  INTO v_domains, v_distinct_count
  FROM regexp_matches(v_arr_match[1], '''([^'']+)''', 'g') AS m;
  IF coalesce(array_length(v_domains, 1), 0) <> 98 OR v_distinct_count <> 98 THEN
    RAISE EXCEPTION 'DIRECTORY_BLOCKLIST_COUNT_SELF_CHECK_FAILED: got=% distinct=%',
      coalesce(array_length(v_domains, 1), 0), coalesce(v_distinct_count, 0);
  END IF;
  IF v_domains && ARRAY[
    'crunchbase.com', 'dnb.com', 'owler.com', 'europages.de', 'kompass.com', 'yellowpages.com'
  ]::text[] THEN
    RAISE EXCEPTION 'DIRECTORY_BLOCKLIST_RELEASED_DOMAIN_STILL_PRESENT';
  END IF;
  IF NOT (v_domains @> ARRAY[
    'yelp.com', 'alibaba.com', 'indiamart.com', 'amazon.co.uk', 'ebay.de',
    'indeed.co.uk', 'glassdoor.de', 'yelp.de', 'aliexpress.com', 'seamless.ai'
  ]::text[]) THEN
    RAISE EXCEPTION 'DIRECTORY_BLOCKLIST_REQUIRED_DOMAIN_MISSING';
  END IF;
END
$selfcheck$;

COMMIT;
