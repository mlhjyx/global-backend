-- GainOS Wave 2: Upgrade `platform_shared.company_fact` to the 7-Layer Objective Global Entity Graph (ADR-003 v2).
-- Hard physical isolation invariants (preserved & strengthened):
--   1. Remains strictly inside `platform_shared` schema, isolated from tenant `public` tables.
--   2. ZERO natural-person PII columns (`person_name`, `personal_email`, `personal_linkedin`,
--      `workspace_id`, `raw_html`) — enforced by CHECK constraints & BEFORE INSERT OR UPDATE trigger.
--   3. `email_pattern` is restricted to a closed template-only vocabulary (e.g. `{first}.{last}`),
--      making personal name smuggling structurally impossible.
--   4. `app_user` remains strictly SELECT-only on `platform_shared.company_fact`;
--      `platform_writer` / `execution_budget_platform_writer` / `runtime_customer_worker_ops` retain scoped grants;
--      `pg_default_acl` is NEVER modified (G5 rls-catalog-gate compliant).
--   5. Additive, idempotent, lock-safe (`lock_timeout = '5s'`, `NOT VALID` + `VALIDATE CONSTRAINT`).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── Layer 1: Identity & Group ────────────────────────────────────────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS entity_id UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS alias_domains JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS legal_aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS parent_entity_domain TEXT,
  ADD COLUMN IF NOT EXISTS registry_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS operating_status TEXT NOT NULL DEFAULT 'active';

-- ── Layer 2: Commercial Scale ────────────────────────────────────────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS employee_band TEXT,
  ADD COLUMN IF NOT EXISTS revenue_band TEXT,
  ADD COLUMN IF NOT EXISTS capital_band TEXT,
  ADD COLUMN IF NOT EXISTS locations JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS domain_age_years INTEGER;

-- ── Layer 3: Supply Chain & Brands ───────────────────────────────────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS partner_brands JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS supply_chain_signals JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ── Layer 4: Product Specs & Certifications ──────────────────────────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS application_segments JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS tech_spec_tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS certifications JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS end_markets JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ── Layer 5: Signals Summary ─────────────────────────────────────────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS trade_fair_years JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS signals_summary JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ── Layer 6: Multi-Channel Technical Metadata (ZERO personal emails/names) ───────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS role_email_buckets JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS supplier_portal_url TEXT,
  ADD COLUMN IF NOT EXISTS public_whatsapp TEXT,
  ADD COLUMN IF NOT EXISTS management_page_url TEXT,
  ADD COLUMN IF NOT EXISTS mx_provider TEXT,
  ADD COLUMN IF NOT EXISTS mail_security JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS email_pattern TEXT,
  ADD COLUMN IF NOT EXISTS preferred_fetch_strategy TEXT;

-- ── Layer 7: Governance, Provenance, Decay & Retrieval Vectors ───────────────────────────────────
ALTER TABLE platform_shared.company_fact
  ADD COLUMN IF NOT EXISTS sanctions_status TEXT NOT NULL DEFAULT 'unscreened',
  ADD COLUMN IF NOT EXISTS sanctions_screened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS source_trust_tier SMALLINT NOT NULL DEFAULT 4,
  ADD COLUMN IF NOT EXISTS field_provenance JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS fact_version_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS health_status TEXT NOT NULL DEFAULT 'live',
  ADD COLUMN IF NOT EXISTS dead_signal_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hard_bounce_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS suppressed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suppressed_reason TEXT,
  ADD COLUMN IF NOT EXISTS embedding vector(1024),
  ADD COLUMN IF NOT EXISTS embed_model TEXT,
  ADD COLUMN IF NOT EXISTS embed_version TEXT,
  ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';

-- Widen source_kind allowlist to include T3 trade fair & T4 public search (still strictly public green sources).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_source_kind_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      DROP CONSTRAINT platform_shared_company_fact_source_kind_chk;
  END IF;

  ALTER TABLE platform_shared.company_fact
    ADD CONSTRAINT platform_shared_company_fact_source_kind_chk
    CHECK (
      source_kind IN (
        'public_web_streaming',
        'public_web',
        'public_registry',
        'public_directory',
        'public_trade_fair',
        'public_search'
      )
    ) NOT VALID;
  ALTER TABLE platform_shared.company_fact
    VALIDATE CONSTRAINT platform_shared_company_fact_source_kind_chk;
END
$$;

-- Additive structural & closed-vocabulary CHECK constraints (lock-safe NOT VALID + VALIDATE).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_schema_version_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_schema_version_chk
      CHECK (
        schema_version IN ('adr003-green-company-fact/v1', 'adr003-entity-graph/v2')
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_schema_version_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_operating_status_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_operating_status_chk
      CHECK (
        operating_status IN ('active', 'dormant', 'liquidation', 'dissolved', 'unknown')
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_operating_status_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_scale_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_scale_chk
      CHECK (
        (employee_band IS NULL OR employee_band IN ('1-9', '10-49', '50-249', '250-999', '1000+', 'unknown'))
        AND (revenue_band IS NULL OR revenue_band IN ('micro', 'small', 'midmarket', 'enterprise', 'unknown'))
        AND (capital_band IS NULL OR char_length(capital_band) <= 64)
        AND (domain_age_years IS NULL OR (domain_age_years >= 0 AND domain_age_years <= 60))
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_scale_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_email_pattern_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_email_pattern_chk
      CHECK (
        email_pattern IS NULL
        OR email_pattern IN (
          '{first}.{last}',
          '{f}.{last}',
          '{first}{last}',
          '{f}{last}',
          '{first}',
          '{last}.{first}',
          '{first}_{last}',
          '{first}-{last}',
          '{last}',
          '{first}.{l}'
        )
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_email_pattern_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_fetch_strategy_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_fetch_strategy_chk
      CHECK (
        preferred_fetch_strategy IS NULL
        OR preferred_fetch_strategy IN ('raw_http', 'crawl4ai', 'raw_http_www', 'skipped')
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_fetch_strategy_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_governance_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_governance_chk
      CHECK (
        sanctions_status IN ('unscreened', 'clear', 'potential_match', 'confirmed_hit')
        AND source_trust_tier BETWEEN 1 AND 4
        AND health_status IN ('live', 'dead_domain', 'hard_bounce_suppressed', 'parked', 'spam_rejected')
        AND dead_signal_count >= 0
        AND hard_bounce_count >= 0
        AND (fact_version_hash IS NULL OR fact_version_hash ~ '^[0-9a-f]{64}$')
        AND (mx_provider IS NULL OR char_length(mx_provider) <= 64)
        AND (suppressed_reason IS NULL OR char_length(suppressed_reason) <= 160)
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_governance_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_public_whatsapp_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_public_whatsapp_chk
      CHECK (
        public_whatsapp IS NULL
        OR public_whatsapp ~ '^(\+[0-9]{7,18}|https://wa\.me/[0-9]{7,18})$'
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_public_whatsapp_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_parent_domain_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_parent_domain_chk
      CHECK (
        parent_entity_domain IS NULL
        OR (
          parent_entity_domain = lower(parent_entity_domain)
          AND char_length(parent_entity_domain) BETWEEN 4 AND 253
          AND parent_entity_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
          AND parent_entity_domain !~ '^[0-9.]+$'
        )
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_parent_domain_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_shared_company_fact_v2_json_shapes_chk'
      AND conrelid = 'platform_shared.company_fact'::regclass
  ) THEN
    ALTER TABLE platform_shared.company_fact
      ADD CONSTRAINT platform_shared_company_fact_v2_json_shapes_chk
      CHECK (
        jsonb_typeof(alias_domains) = 'array' AND jsonb_array_length(alias_domains) <= 20
        AND jsonb_typeof(legal_aliases) = 'array' AND jsonb_array_length(legal_aliases) <= 12
        AND jsonb_typeof(registry_ids) = 'object'
        AND jsonb_typeof(locations) = 'array' AND jsonb_array_length(locations) <= 20
        AND jsonb_typeof(partner_brands) = 'array' AND jsonb_array_length(partner_brands) <= 40
        AND jsonb_typeof(supply_chain_signals) = 'object'
        AND jsonb_typeof(application_segments) = 'array' AND jsonb_array_length(application_segments) <= 16
        AND jsonb_typeof(tech_spec_tags) = 'array' AND jsonb_array_length(tech_spec_tags) <= 24
        AND jsonb_typeof(certifications) = 'array' AND jsonb_array_length(certifications) <= 24
        AND jsonb_typeof(end_markets) = 'array' AND jsonb_array_length(end_markets) <= 30
        AND jsonb_typeof(trade_fair_years) = 'array' AND jsonb_array_length(trade_fair_years) <= 30
        AND jsonb_typeof(signals_summary) = 'object'
        AND jsonb_typeof(role_email_buckets) = 'object'
        AND jsonb_typeof(mail_security) = 'object'
        AND jsonb_typeof(field_provenance) = 'object'
      ) NOT VALID;
    ALTER TABLE platform_shared.company_fact
      VALIDATE CONSTRAINT platform_shared_company_fact_v2_json_shapes_chk;
  END IF;
END
$$;

-- Helper: validate strict departmental role email against primary domain (or alias domains).
CREATE OR REPLACE FUNCTION platform_shared.assert_strict_role_email(
  email_raw TEXT,
  primary_domain TEXT,
  alias_domains JSONB DEFAULT '[]'::jsonb
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  item TEXT;
  at_pos INTEGER;
  local_part TEXT;
  host_part TEXT;
  parts TEXT[];
  alias_dom TEXT;
  domain_matched BOOLEAN := FALSE;
  allowed_prefixes CONSTANT TEXT[] := ARRAY[
    'info','sales','contact','export','import','procurement','purchasing','buyer','buying',
    'commercial','commerciale','vendite','vertrieb','einkauf','anfrage','kontakt','office',
    'hello','b2b','wholesale','distribution','distribuzione','grosshandel','partner','partners',
    'support','service','enquiries','inquiries','inquiry','rfq','tender','orders','order',
    'mail','trade','marketing','admin','general','help','billing','accounts','logistics',
    'supply','sourcing','press','media','legal','compliance','privacy','impressum','datenschutz'
  ];
  allowed_suffixes CONSTANT TEXT[] := ARRAY[
    'de','eu','us','uk','it','fr','es','nl','at','ch','pl','se','no','dk','be',
    'jp','cn','au','ca','br','mx','apac','emea','dach','na','latam','intl','global',
    'b2b','team','dept','desk','hq','office','sales','export','support','service',
    'wholesale','orders','inquiry','info'
  ];
BEGIN
  item := lower(btrim(email_raw));
  at_pos := strpos(item, '@');
  IF at_pos <= 1 OR strpos(substring(item FROM at_pos + 1), '@') > 0 THEN
    RAISE EXCEPTION 'ADR003_INVALID_ROLE_EMAIL' USING ERRCODE = '23514';
  END IF;
  local_part := substring(item FROM 1 FOR at_pos - 1);
  host_part := substring(item FROM at_pos + 1);

  IF host_part = primary_domain OR host_part LIKE ('%.' || primary_domain) THEN
    domain_matched := TRUE;
  ELSIF alias_domains IS NOT NULL AND jsonb_typeof(alias_domains) = 'array' THEN
    FOR alias_dom IN SELECT jsonb_array_elements_text(alias_domains)
    LOOP
      IF host_part = alias_dom OR host_part LIKE ('%.' || alias_dom) THEN
        domain_matched := TRUE;
        EXIT;
      END IF;
    END LOOP;
  END IF;

  IF NOT domain_matched THEN
    RAISE EXCEPTION 'ADR003_OFFDOMAIN_ROLE_EMAIL_FORBIDDEN' USING ERRCODE = '23514';
  END IF;

  IF NOT (local_part = ANY(allowed_prefixes)) THEN
    parts := regexp_split_to_array(local_part, '[._+-]');
    IF array_length(parts, 1) IS DISTINCT FROM 2
      OR NOT (parts[1] = ANY(allowed_prefixes))
      OR NOT (parts[2] = ANY(allowed_suffixes) OR parts[2] ~ '^[0-9]{1,2}$')
    THEN
      RAISE EXCEPTION 'ADR003_PERSONAL_EMAIL_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

-- Upgraded 7-layer physical DB PII guard & search_text normalizer trigger.
CREATE OR REPLACE FUNCTION platform_shared.assert_company_fact_no_pii()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  item TEXT;
  k TEXT;
  v JSONB;
  text_blob TEXT;
  allowed_registry_keys CONSTANT TEXT[] := ARRAY[
    'lei','eu_vat','uk_crn','fr_siren','fr_siret','de_hrb','au_abn',
    'br_cnpj','us_uei','jp_cn','nl_kvk','it_rea','es_cif','other_corporate_id'
  ];
  allowed_email_buckets CONSTANT TEXT[] := ARRAY['procurement','sales','general','other'];
  forbidden_keys_re CONSTANT TEXT := '"(workspace_?id|tenant_?id|company_?id|lead_?id|run_?id|icp_?id|user_?id|owner_?id|imported_?buyer|person_?name|contact_?name|full_?name|first_?name|last_?name|personal_?email|personal_?linkedin|raw_?html|raw_?page_?text)"\s*:';
  email_re CONSTANT TEXT := '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}';
  personal_li_re CONSTANT TEXT := 'linkedin\.com/(in|pub)/';
BEGIN
  -- 1. Legal name check (exact legacy error code preserved).
  IF NEW.legal_name IS NOT NULL AND (
    NEW.legal_name ~* email_re OR NEW.legal_name ~* personal_li_re
  ) THEN
    RAISE EXCEPTION 'ADR003_PII_FORBIDDEN_IN_LEGAL_NAME' USING ERRCODE = '23514';
  END IF;

  -- 2. Product categories check (exact legacy error code preserved).
  FOR item IN SELECT jsonb_array_elements_text(NEW.product_categories)
  LOOP
    IF item ~* email_re OR item ~* personal_li_re THEN
      RAISE EXCEPTION 'ADR003_PII_FORBIDDEN_IN_PRODUCT_CATEGORIES' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- 3. Alias domains validation (normalized corporate hostnames only).
  FOR item IN SELECT jsonb_array_elements_text(NEW.alias_domains)
  LOOP
    IF item <> lower(item)
      OR char_length(item) NOT BETWEEN 4 AND 253
      OR item !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
      OR item ~ '^[0-9.]+$'
    THEN
      RAISE EXCEPTION 'ADR003_INVALID_ALIAS_DOMAIN' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- 4. Validate strict role_emails array.
  FOR item IN SELECT jsonb_array_elements_text(NEW.role_emails)
  LOOP
    PERFORM platform_shared.assert_strict_role_email(item, NEW.domain, NEW.alias_domains);
  END LOOP;

  -- 5. Validate role_email_buckets object: only closed departmental bucket keys, every email strictly role-checked.
  FOR k, v IN SELECT key, value FROM jsonb_each(NEW.role_email_buckets)
  LOOP
    IF NOT (k = ANY(allowed_email_buckets)) THEN
      RAISE EXCEPTION 'ADR003_FORBIDDEN_ROLE_EMAIL_BUCKET' USING ERRCODE = '23514';
    END IF;
    IF jsonb_typeof(v) <> 'array' OR jsonb_array_length(v) > 10 THEN
      RAISE EXCEPTION 'ADR003_INVALID_ROLE_EMAIL_BUCKET_SHAPE' USING ERRCODE = '23514';
    END IF;
    FOR item IN SELECT jsonb_array_elements_text(v)
    LOOP
      PERFORM platform_shared.assert_strict_role_email(item, NEW.domain, NEW.alias_domains);
    END LOOP;
  END LOOP;

  -- 6. Validate corporate registry_ids keys & values (zero PII / zero personal IDs).
  FOR k, v IN SELECT key, value FROM jsonb_each(NEW.registry_ids)
  LOOP
    IF NOT (k = ANY(allowed_registry_keys)) THEN
      RAISE EXCEPTION 'ADR003_FORBIDDEN_REGISTRY_ID_KEY' USING ERRCODE = '23514';
    END IF;
    IF jsonb_typeof(v) <> 'string' OR char_length(v #>> '{}') > 80 THEN
      RAISE EXCEPTION 'ADR003_INVALID_REGISTRY_ID_VALUE' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- 7. Validate supplier_portal_url and management_page_url (no personal LinkedIn, no emails, http/https only).
  IF NEW.supplier_portal_url IS NOT NULL AND (
    NEW.supplier_portal_url !~* '^https?://'
    OR NEW.supplier_portal_url ~* email_re
    OR NEW.supplier_portal_url ~* personal_li_re
  ) THEN
    RAISE EXCEPTION 'ADR003_PII_OR_INVALID_SUPPLIER_PORTAL_URL' USING ERRCODE = '23514';
  END IF;

  IF NEW.management_page_url IS NOT NULL AND (
    NEW.management_page_url !~* '^https?://'
    OR NEW.management_page_url ~* email_re
    OR NEW.management_page_url ~* personal_li_re
  ) THEN
    RAISE EXCEPTION 'ADR003_PII_OR_INVALID_MANAGEMENT_PAGE_URL' USING ERRCODE = '23514';
  END IF;

  -- 8. Scan all remaining v1 & v2 objective JSON/URL/text fields for inline emails, personal LinkedIn, or forbidden PII/tenant keys.
  text_blob := concat_ws(
    ' ',
    COALESCE(NEW.homepage_url, ''),
    COALESCE(NEW.inquiry_form_url, ''),
    COALESCE(NEW.contact_page_url, ''),
    COALESCE(NEW.impressum_url, ''),
    NEW.switchboard_phones::text,
    COALESCE(NEW.capital_band, ''),
    COALESCE(NEW.mx_provider, ''),
    COALESCE(NEW.suppressed_reason, ''),
    NEW.legal_aliases::text,
    NEW.registry_ids::text,
    NEW.locations::text,
    NEW.partner_brands::text,
    NEW.supply_chain_signals::text,
    NEW.application_segments::text,
    NEW.tech_spec_tags::text,
    NEW.certifications::text,
    NEW.end_markets::text,
    NEW.trade_fair_years::text,
    NEW.signals_summary::text,
    NEW.mail_security::text,
    NEW.field_provenance::text
  );

  IF text_blob ~* email_re OR text_blob ~* personal_li_re THEN
    RAISE EXCEPTION 'ADR003_PII_FORBIDDEN_IN_OBJECTIVE_FIELD' USING ERRCODE = '23514';
  END IF;

  IF text_blob ~* forbidden_keys_re OR NEW.role_email_buckets::text ~* forbidden_keys_re THEN
    RAISE EXCEPTION 'ADR003_FORBIDDEN_TENANT_OR_PII_KEY' USING ERRCODE = '23514';
  END IF;

  -- 9. Maintain normalized, zero-PII search_text for pg_trgm GIN recall.
  NEW.search_text := left(
    lower(
      btrim(
        regexp_replace(
          concat_ws(
            ' ',
            NEW.domain,
            COALESCE(NEW.legal_name, ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.alias_domains) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.legal_aliases) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.partner_brands) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.product_categories) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.tech_spec_tags) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.certifications) AS val), ''),
            COALESCE((SELECT string_agg(val, ' ') FROM jsonb_array_elements_text(NEW.application_segments) AS val), '')
          ),
          '\s+',
          ' ',
          'g'
        )
      )
    ),
    2000
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_platform_shared_company_fact_no_pii ON platform_shared.company_fact;

CREATE TRIGGER trg_platform_shared_company_fact_no_pii
  BEFORE INSERT OR UPDATE ON platform_shared.company_fact
  FOR EACH ROW
  EXECUTE FUNCTION platform_shared.assert_company_fact_no_pii();

-- Backfill trust tier, freshness anchor, and search_text for any pre-existing v1 rows.
UPDATE platform_shared.company_fact
SET
  source_trust_tier = CASE source_kind
    WHEN 'public_registry' THEN 1
    WHEN 'public_web' THEN 2
    WHEN 'public_web_streaming' THEN 2
    WHEN 'public_directory' THEN 3
    WHEN 'public_trade_fair' THEN 3
    ELSE 4
  END,
  last_verified_at = observed_at
WHERE search_text = '';

-- ── Indexes for L0 Shared-Pool Recall (scalar filters, JSONB GIN, pg_trgm GIN, 1024d HNSW) ───────
CREATE UNIQUE INDEX IF NOT EXISTS platform_shared_company_fact_entity_id_uidx
  ON platform_shared.company_fact (entity_id);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_recall_filter_idx
  ON platform_shared.company_fact (health_status, operating_status, sanctions_status, country, trade_role, last_verified_at DESC);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_last_verified_idx
  ON platform_shared.company_fact (last_verified_at DESC);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_partner_brands_gin_idx
  ON platform_shared.company_fact USING gin (partner_brands jsonb_path_ops);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_certifications_gin_idx
  ON platform_shared.company_fact USING gin (certifications jsonb_path_ops);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_product_cats_gin_idx
  ON platform_shared.company_fact USING gin (product_categories jsonb_path_ops);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_search_trgm_idx
  ON platform_shared.company_fact USING gin (search_text gin_trgm_ops);

CREATE INDEX IF NOT EXISTS platform_shared_company_fact_embedding_hnsw_idx
  ON platform_shared.company_fact USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops);

-- Re-assert strict physical role separation (never mutate pg_default_acl; app_user remains SELECT-only).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE platform_shared.company_fact FROM app_user;
    GRANT USAGE ON SCHEMA platform_shared TO app_user;
    GRANT SELECT ON TABLE platform_shared.company_fact TO app_user;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_writer') THEN
    GRANT USAGE ON SCHEMA platform_shared TO platform_writer;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform_shared.company_fact TO platform_writer;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'execution_budget_platform_writer') THEN
    GRANT USAGE ON SCHEMA platform_shared TO execution_budget_platform_writer;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE platform_shared.company_fact TO execution_budget_platform_writer;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'runtime_customer_worker_ops') THEN
    GRANT USAGE ON SCHEMA platform_shared TO runtime_customer_worker_ops;
    GRANT SELECT, INSERT, UPDATE ON TABLE platform_shared.company_fact TO runtime_customer_worker_ops;
  END IF;
END
$$;

COMMIT;
