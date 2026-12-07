-- D1: Platform-level directory source discovery catalog & topic exploration state
-- (design: 名录来源自动发现-设计-20261207.md §3.2, §4).
--
-- Platform shared reference/state tables (no workspace_id, no RLS, strictly zero PII):
--   * public.discovered_directory_source: curated & auto-discovered association/B2B directory metadata
--   * public.directory_discovery_topic_state: (country_iso, topic_key) exploration cooldown watermark
--
-- URL split (M2):
--   * fetch_url: live reachable URL preserving scheme, www., path case, index filename, and trailing slash
--   * canonical_url: deterministic dedupe key (scheme-less, www-stripped, lowercased host & path,
--     default port/index/trailing-slash/fragment/tracking params stripped, code-point sorted query params)
--   * url_sha256: sha256(canonical_url) for O(1) deduplication and dead-link avoidance
--
-- Least-privilege ACL:
--   * PUBLIC: zero access
--   * app_user: SELECT only (never INSERT/UPDATE/DELETE/TRUNCATE)
--   * execution_budget_platform_writer & platform_writer: SELECT, INSERT, UPDATE (never DELETE/TRUNCATE; soft retirement only)
--
-- Note: source_policy(domain = 'directory:public_b2b_listing') was already updated in
-- 20261207080000_unreviewed_source_personal_data_and_mixed_directory_evidence (#1329).
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1) Platform shared catalog of curated and auto-discovered directory sources (zero PII, zero workspace_id).
CREATE TABLE public."discovered_directory_source" (
  "id"                    UUID NOT NULL DEFAULT gen_random_uuid(),
  "slug"                  VARCHAR(120),
  "fetch_url"             TEXT NOT NULL,
  "canonical_url"         TEXT NOT NULL,
  "url_sha256"            CHAR(64) NOT NULL,
  "domain"                VARCHAR(255) NOT NULL,
  "registrable_domain"    VARCHAR(255) NOT NULL,
  "canonical_source_id"   UUID,
  "alias_urls"            JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Organization identity and selection tags
  "organization_name"     VARCHAR(300) NOT NULL,
  "organization_aliases"  JSONB NOT NULL DEFAULT '[]'::jsonb,
  "self_related_domains"  JSONB NOT NULL DEFAULT '[]'::jsonb,
  "country_iso"           VARCHAR(8) NOT NULL,
  "region"                VARCHAR(32),
  "language"              VARCHAR(12),
  "international_members" BOOLEAN,
  "industry_codes"        JSONB NOT NULL DEFAULT '[]'::jsonb,
  "industry_tags"         JSONB NOT NULL DEFAULT '[]'::jsonb,
  "buyer_segments"        JSONB NOT NULL DEFAULT '[]'::jsonb,
  "card_overlay"          JSONB,

  -- Discovery provenance and page structure characteristics
  "origin"                VARCHAR(32) NOT NULL,
  "manually_edited"       BOOLEAN NOT NULL DEFAULT false,
  "discovered_query"      VARCHAR(400),
  "discovered_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "structure_kind"        VARCHAR(32) NOT NULL DEFAULT 'static_cards',
  "requires_render"       BOOLEAN NOT NULL DEFAULT false,
  "charset_hint"          VARCHAR(24),
  "pagination_hint"       JSONB,

  -- Technical and data-quality telemetry (observe & rank only; no ToS review gate)
  "quality_score"         REAL NOT NULL DEFAULT 50,
  "quality_tier"          VARCHAR(16) NOT NULL DEFAULT 'MEDIUM',
  "robots_status"         VARCHAR(24) NOT NULL DEFAULT 'ALLOWS',
  "crawl_delay_ms"        INTEGER NOT NULL DEFAULT 2000,
  "last_http_status"      INTEGER,
  "gate_result"           VARCHAR(24),
  "gate_reason"           VARCHAR(64),
  "judge_method"          VARCHAR(24) NOT NULL DEFAULT 'dom_gate',
  "estimated_members"     INTEGER NOT NULL DEFAULT 0,
  "sample_cards_count"    INTEGER NOT NULL DEFAULT 0,
  "website_fill_rate"     REAL NOT NULL DEFAULT 0,
  "contact_fill_rate"     REAL NOT NULL DEFAULT 0,
  "email_fill_rate"       REAL NOT NULL DEFAULT 0,
  "phone_fill_rate"       REAL NOT NULL DEFAULT 0,
  "address_fill_rate"     REAL NOT NULL DEFAULT 0,
  "detail_has_website"    BOOLEAN,
  "detail_has_contact"    BOOLEAN,

  -- Run consumption feedback aggregates
  "runs_consumed_count"   INTEGER NOT NULL DEFAULT 0,
  "accepted_raw_total"    INTEGER NOT NULL DEFAULT 0,
  "fit_match_total"       INTEGER NOT NULL DEFAULT 0,
  "extraction_yield_ema"  REAL,
  "zero_match_streak"     INTEGER NOT NULL DEFAULT 0,

  -- Fetch lifecycle, refresh scheduling, and soft retirement
  "fetch_status"          VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  "consecutive_failures"  INTEGER NOT NULL DEFAULT 0,
  "last_error_code"       VARCHAR(64),
  "tos_url"               VARCHAR(2048),
  "audit_notes"           JSONB,
  "last_checked_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "last_success_at"       TIMESTAMPTZ(6),
  "next_refresh_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '30 days'::interval),
  "created_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"            TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "discovered_directory_source_pkey" PRIMARY KEY ("id")
);

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_canonical_source_id_fkey"
  FOREIGN KEY ("canonical_source_id")
  REFERENCES public."discovered_directory_source"("id")
  ON DELETE SET NULL ON UPDATE NO ACTION;

CREATE UNIQUE INDEX "discovered_directory_source_slug_key"
  ON public."discovered_directory_source"("slug");

CREATE UNIQUE INDEX "discovered_directory_source_canonical_url_key"
  ON public."discovered_directory_source"("canonical_url");

CREATE UNIQUE INDEX "discovered_directory_source_url_sha256_key"
  ON public."discovered_directory_source"("url_sha256");

CREATE INDEX "discovered_dir_active_country_score_idx"
  ON public."discovered_directory_source"("country_iso", "quality_score" DESC)
  WHERE "fetch_status" IN ('ACTIVE', 'DEGRADED');

CREATE INDEX "discovered_dir_domain_idx"
  ON public."discovered_directory_source"("domain");

CREATE INDEX "discovered_dir_registrable_domain_idx"
  ON public."discovered_directory_source"("registrable_domain");

CREATE INDEX "discovered_dir_refresh_idx"
  ON public."discovered_directory_source"("next_refresh_at")
  WHERE "fetch_status" IN ('ACTIVE', 'DEGRADED', 'COOLDOWN');

-- 2) Background exploration cooldown watermark per (country_iso, topic_key).
CREATE TABLE public."directory_discovery_topic_state" (
  "country_iso"          VARCHAR(8) NOT NULL,
  "topic_key"            VARCHAR(160) NOT NULL,
  "active_sources_count" INTEGER NOT NULL DEFAULT 0,
  "last_explored_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "next_explore_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '14 days'::interval),
  "last_status"          VARCHAR(24) NOT NULL DEFAULT 'DONE',

  CONSTRAINT "directory_discovery_topic_state_pkey" PRIMARY KEY ("country_iso", "topic_key")
);

-- 3) Two-step lock-safe CHECK constraints: ADD ... NOT VALID, then VALIDATE CONSTRAINT.
ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_origin_chk"
  CHECK (
    "origin" IN ('catalog_seed', 'curated_seed', 'auto_search', 'subpage_expansion', 'run_opportunistic')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_structure_kind_chk"
  CHECK (
    "structure_kind" IN ('static_cards', 'rendered_cards', 'unstructured_list', 'list_with_detail', 'category_hub')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_quality_tier_chk"
  CHECK (
    "quality_tier" IN ('HIGH', 'MEDIUM', 'LOW', 'UNUSABLE')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_robots_status_chk"
  CHECK (
    "robots_status" IN ('ALLOWS', 'DISALLOWS', 'UNAVAILABLE', 'UNREVIEWED')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_gate_result_chk"
  CHECK (
    "gate_result" IS NULL
    OR "gate_result" IN ('pass_website', 'pass_detail', 'fail_need_model', 'neutral_empty')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_judge_method_chk"
  CHECK (
    "judge_method" IN ('curated', 'dom_gate', 'struct_rule', 'model_flash')
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_fetch_status_chk"
  CHECK (
    "fetch_status" IN (
      'ACTIVE',
      'DEGRADED',
      'COOLDOWN',
      'BLOCKED_TECHNICAL',
      'RETIRED_DEAD',
      'MIRROR_DEDUPED',
      'OPERATOR_SUSPENDED'
    )
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_identity_chk"
  CHECK (
    "fetch_url" ~* '^https?://'
    AND char_length("fetch_url") <= 2048
    AND "canonical_url" !~* '^https?://'
    AND "canonical_url" !~ '^www\.'
    AND char_length("canonical_url") BETWEEN 3 AND 2048
    AND "url_sha256" ~ '^[0-9a-f]{64}$'
    AND "domain" = lower("domain")
    AND char_length("domain") BETWEEN 3 AND 255
    AND "domain" !~ '^www\.'
    AND "registrable_domain" = lower("registrable_domain")
    AND char_length("registrable_domain") BETWEEN 3 AND 255
    AND "registrable_domain" !~ '^www\.'
    AND "country_iso" = upper("country_iso")
    AND "country_iso" ~ '^[A-Z]{2,8}$'
    AND char_length(btrim("organization_name")) BETWEEN 1 AND 300
    AND ("canonical_source_id" IS NULL OR "canonical_source_id" <> "id")
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_metrics_chk"
  CHECK (
    "quality_score" >= 0 AND "quality_score" <= 100
    AND "crawl_delay_ms" >= 0 AND "crawl_delay_ms" <= 600000
    AND ("last_http_status" IS NULL OR "last_http_status" BETWEEN 100 AND 599)
    AND "estimated_members" >= 0
    AND "sample_cards_count" >= 0
    AND "website_fill_rate" >= 0 AND "website_fill_rate" <= 1
    AND "contact_fill_rate" >= 0 AND "contact_fill_rate" <= 1
    AND "email_fill_rate" >= 0 AND "email_fill_rate" <= 1
    AND "phone_fill_rate" >= 0 AND "phone_fill_rate" <= 1
    AND "address_fill_rate" >= 0 AND "address_fill_rate" <= 1
    AND "runs_consumed_count" >= 0
    AND "accepted_raw_total" >= 0
    AND "fit_match_total" >= 0
    AND ("extraction_yield_ema" IS NULL OR ("extraction_yield_ema" >= 0 AND "extraction_yield_ema" <= 1))
    AND "zero_match_streak" >= 0
    AND "consecutive_failures" >= 0
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_json_arrays_chk"
  CHECK (
    jsonb_typeof("alias_urls") = 'array'
    AND jsonb_typeof("organization_aliases") = 'array'
    AND jsonb_typeof("self_related_domains") = 'array'
    AND jsonb_typeof("industry_codes") = 'array'
    AND jsonb_typeof("industry_tags") = 'array'
    AND jsonb_typeof("buyer_segments") = 'array'
  ) NOT VALID;

ALTER TABLE public."discovered_directory_source"
  ADD CONSTRAINT "discovered_directory_source_no_pii_chk"
  CHECK (
    "fetch_url" !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
    AND "canonical_url" !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
    AND ("discovered_query" IS NULL OR "discovered_query" !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}')
    AND ("gate_reason" IS NULL OR "gate_reason" !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}')
    AND "alias_urls"::text !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
    AND ("audit_notes" IS NULL OR "audit_notes"::text !~* '[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}')
  ) NOT VALID;

ALTER TABLE public."directory_discovery_topic_state"
  ADD CONSTRAINT "directory_discovery_topic_state_last_status_chk"
  CHECK (
    "last_status" IN ('RUNNING', 'DONE', 'PARTIAL')
  ) NOT VALID;

ALTER TABLE public."directory_discovery_topic_state"
  ADD CONSTRAINT "directory_discovery_topic_state_bounds_chk"
  CHECK (
    "country_iso" = upper("country_iso")
    AND "country_iso" ~ '^[A-Z]{2,8}$'
    AND char_length(btrim("topic_key")) BETWEEN 1 AND 160
    AND "active_sources_count" >= 0
  ) NOT VALID;

-- Validate newly added constraints on the empty tables so convalidated = true.
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_origin_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_structure_kind_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_quality_tier_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_robots_status_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_gate_result_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_judge_method_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_fetch_status_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_identity_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_metrics_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_json_arrays_chk";
ALTER TABLE public."discovered_directory_source"
  VALIDATE CONSTRAINT "discovered_directory_source_no_pii_chk";
ALTER TABLE public."directory_discovery_topic_state"
  VALIDATE CONSTRAINT "directory_discovery_topic_state_last_status_chk";
ALTER TABLE public."directory_discovery_topic_state"
  VALIDATE CONSTRAINT "directory_discovery_topic_state_bounds_chk";

-- 4) Least-privilege ACLs:
--   * PUBLIC: none
--   * app_user: SELECT only
--   * execution_budget_platform_writer & platform_writer: SELECT, INSERT, UPDATE (never DELETE/TRUNCATE)
REVOKE ALL ON TABLE public."discovered_directory_source" FROM PUBLIC;
REVOKE ALL ON TABLE public."directory_discovery_topic_state" FROM PUBLIC;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  public."discovered_directory_source",
  public."directory_discovery_topic_state"
FROM app_user;

GRANT SELECT ON TABLE
  public."discovered_directory_source",
  public."directory_discovery_topic_state"
TO app_user;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public."discovered_directory_source",
  public."directory_discovery_topic_state"
TO execution_budget_platform_writer;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_writer') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public."discovered_directory_source",
      public."directory_discovery_topic_state"
    TO platform_writer;
  END IF;
END
$$;

-- 5) Fail-closed migration privilege self-checks.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.discovered_directory_source',
    'public.directory_discovery_topic_state'
  ]
  LOOP
    IF has_table_privilege('public', tbl, 'SELECT')
      OR has_table_privilege('public', tbl, 'INSERT')
      OR has_table_privilege('public', tbl, 'UPDATE')
      OR has_table_privilege('public', tbl, 'DELETE')
      OR has_table_privilege('public', tbl, 'TRUNCATE')
    THEN
      RAISE EXCEPTION 'DISCOVERED_DIRECTORY_PUBLIC_PRIVILEGE_FORBIDDEN: %', tbl;
    END IF;

    IF NOT has_table_privilege('app_user', tbl, 'SELECT')
      OR has_table_privilege('app_user', tbl, 'INSERT')
      OR has_table_privilege('app_user', tbl, 'UPDATE')
      OR has_table_privilege('app_user', tbl, 'DELETE')
      OR has_table_privilege('app_user', tbl, 'TRUNCATE')
    THEN
      RAISE EXCEPTION 'DISCOVERED_DIRECTORY_APP_USER_PRIVILEGE_INVALID: %', tbl;
    END IF;

    IF NOT has_table_privilege('execution_budget_platform_writer', tbl, 'SELECT')
      OR NOT has_table_privilege('execution_budget_platform_writer', tbl, 'INSERT')
      OR NOT has_table_privilege('execution_budget_platform_writer', tbl, 'UPDATE')
      OR has_table_privilege('execution_budget_platform_writer', tbl, 'DELETE')
      OR has_table_privilege('execution_budget_platform_writer', tbl, 'TRUNCATE')
    THEN
      RAISE EXCEPTION 'DISCOVERED_DIRECTORY_PLATFORM_WRITER_PRIVILEGE_INVALID: %', tbl;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_writer') THEN
      IF NOT has_table_privilege('platform_writer', tbl, 'SELECT')
        OR NOT has_table_privilege('platform_writer', tbl, 'INSERT')
        OR NOT has_table_privilege('platform_writer', tbl, 'UPDATE')
        OR has_table_privilege('platform_writer', tbl, 'DELETE')
        OR has_table_privilege('platform_writer', tbl, 'TRUNCATE')
      THEN
        RAISE EXCEPTION 'DISCOVERED_DIRECTORY_PLATFORM_WRITER_ROLE_PRIVILEGE_INVALID: %', tbl;
      END IF;
    END IF;
  END LOOP;
END
$$;

COMMIT;
