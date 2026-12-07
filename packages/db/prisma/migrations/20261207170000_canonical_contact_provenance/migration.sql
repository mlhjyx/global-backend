-- PR-DC1：为 canonical_contact 补齐来源、观测时间、职位最后可见时间、职位来源方式、获取方式、
-- 身份置信度、任职/职位状态、买家角色主视图与跨公司同人盲索引列（全部可空、无数据回填，保证旧代码列集合兼容）。
--
-- 设计依据：
--  - 方案《数据清洗入库-时效-人公司职位关联-现状与方案-20261207》§2.3、§3.3、§4.2（PR-DC1）
--  - 负责人 2026-12-07 决策：邮箱 90/180 天、职位 1 年未见或来源页超 3 年标「可能调岗」并降权、任何数据不删除
--  - #1327 S5 裁定：领英/Xing 个人主页 URL（含短链、变体路径与归档/缓存包装）不得明文落入 primary_source_url
--
-- 迁移纪律与锁说明：
--  - 整个迁移在单个事务内执行（SET LOCAL lock_timeout = '5s'、statement_timeout = '30s'）；
--  - ADD COLUMN / ADD CONSTRAINT / CREATE INDEX 获取的表锁会持有到 COMMIT（实测 7,500 行阻塞约 1.3s，
--    50 万行约 3.4s），按 RUNBOOK §2 在停服换版窗口执行；
--  - 存量数据由独立可重复分批回填脚本（apps/api/scripts/backfill-canonical-contact-provenance.mts）处理；
--  - canonical_contact 既有 RLS / FORCE RLS / 策略与 app_user 权限保持不变，新列自动受现有策略保护。
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 1) 新增 12 个可空底层列（兼容旧代码列集合写入，不在迁移中编造存量默认值）。
ALTER TABLE "canonical_contact"
  ADD COLUMN "primary_source_url" TEXT,
  ADD COLUMN "first_seen_at" TIMESTAMPTZ(3),
  ADD COLUMN "last_seen_at" TIMESTAMPTZ(3),
  ADD COLUMN "title_last_seen_at" TIMESTAMPTZ(3),
  ADD COLUMN "title_source_method" VARCHAR(32),
  ADD COLUMN "source_published_at" TIMESTAMPTZ(3),
  ADD COLUMN "acquisition_method" VARCHAR(32),
  ADD COLUMN "identity_confidence" SMALLINT,
  ADD COLUMN "affiliation_status" VARCHAR(24),
  ADD COLUMN "role_status" VARCHAR(24),
  ADD COLUMN "buying_role" VARCHAR(32),
  ADD COLUMN "person_cluster_key" TEXT;

-- 2) 两步加约束第一步：NOT VALID（所有新列对存量行均为 NULL，且约束均允许 NULL）。
--    primary_source_url 社媒个人主页拦截与 TS contact-provenance.ts 的 4 条正则及解码口径逐字一致。
ALTER TABLE "canonical_contact"
  ADD CONSTRAINT "canonical_contact_primary_source_url_check" CHECK (
    "primary_source_url" IS NULL OR (
      char_length("primary_source_url") BETWEEN 8 AND 2048
      AND "primary_source_url" LIKE 'https://%'
      AND "primary_source_url" !~ '[[:space:]]'
      AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
      AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
      AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
      AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
      AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
      AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
      AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile)(/|\?|#|\*|$)'
      AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile)(/|\?|#|\*|$)'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_seen_at_order_check" CHECK (
    "first_seen_at" IS NULL
    OR "last_seen_at" IS NULL
    OR "first_seen_at" <= "last_seen_at"
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_title_source_method_check" CHECK (
    "title_source_method" IS NULL OR "title_source_method" IN (
      'website_deterministic',
      'website_model_verified',
      'directory_deterministic',
      'directory_model_verified',
      'image_ocr_verified',
      'official_registry',
      'social_xray',
      'customer_import',
      'operator'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_acquisition_method_check" CHECK (
    "acquisition_method" IS NULL OR "acquisition_method" IN (
      'page_deterministic',
      'page_model_verified',
      'image_ocr_verified',
      'official_registry',
      'social_xray',
      'email_derived_pending',
      'pattern_inferred',
      'third_party_finder',
      'customer_import'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_identity_confidence_check" CHECK (
    "identity_confidence" IS NULL OR ("identity_confidence" BETWEEN 0 AND 100)
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_affiliation_status_check" CHECK (
    "affiliation_status" IS NULL OR "affiliation_status" IN (
      'CURRENT',
      'CONCURRENT',
      'FORMER_SUSPECTED',
      'PENDING_VERIFY'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_role_status_check" CHECK (
    "role_status" IS NULL OR "role_status" IN (
      'CONFIRMED',
      'CONTEXT_INFERRED',
      'UNKNOWN_NEEDS_ENRICH'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_buying_role_check" CHECK (
    "buying_role" IS NULL OR "buying_role" IN (
      'decision_maker',
      'economic_buyer',
      'technical_buyer',
      'technical_evaluator',
      'influencer',
      'champion',
      'user',
      'gatekeeper',
      'unknown'
    )
  ) NOT VALID,
  ADD CONSTRAINT "canonical_contact_person_cluster_key_check" CHECK (
    "person_cluster_key" IS NULL
    OR "person_cluster_key" ~ '^(bi:v1:[0-9a-f]{64}|bi:v2:[A-Za-z0-9_-]{1,32}:[0-9a-f]{64})$'
  ) NOT VALID;

-- 3) 同事务内 VALIDATE CONSTRAINT（使 pg_constraint.convalidated = true；注意本事务已持表锁至 COMMIT）。
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_primary_source_url_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_seen_at_order_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_title_source_method_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_acquisition_method_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_identity_confidence_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_affiliation_status_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_role_status_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_buying_role_check";
ALTER TABLE "canonical_contact" VALIDATE CONSTRAINT "canonical_contact_person_cluster_key_check";

-- 4) 支撑下游时效判定（DC5b/DC7）与跨公司同人聚合（DC2/DC6）的普通索引（与 schema.prisma 严格对齐）。
CREATE INDEX "canonical_contact_workspace_person_cluster_key_idx"
  ON "canonical_contact" ("workspace_id", "person_cluster_key");
CREATE INDEX "canonical_contact_workspace_last_seen_at_idx"
  ON "canonical_contact" ("workspace_id", "last_seen_at");
CREATE INDEX "canonical_contact_workspace_title_last_seen_at_idx"
  ON "canonical_contact" ("workspace_id", "title_last_seen_at");

-- 5) 自检：列、约束已 VALIDATE、RLS 与 app_user 权限保持原状。
DO $selfcheck$
DECLARE
  v_col_count integer;
  v_chk_count integer;
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
BEGIN
  SELECT count(*) INTO v_col_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'canonical_contact'
    AND column_name IN (
      'primary_source_url',
      'first_seen_at',
      'last_seen_at',
      'title_last_seen_at',
      'title_source_method',
      'source_published_at',
      'acquisition_method',
      'identity_confidence',
      'affiliation_status',
      'role_status',
      'buying_role',
      'person_cluster_key'
    );
  IF v_col_count <> 12 THEN
    RAISE EXCEPTION 'CANONICAL_CONTACT_PROVENANCE_COLUMNS_MISSING: got=%', v_col_count;
  END IF;

  SELECT count(*) INTO v_chk_count
  FROM pg_constraint
  WHERE conrelid = 'public.canonical_contact'::regclass
    AND contype = 'c'
    AND convalidated = true
    AND conname IN (
      'canonical_contact_primary_source_url_check',
      'canonical_contact_seen_at_order_check',
      'canonical_contact_title_source_method_check',
      'canonical_contact_acquisition_method_check',
      'canonical_contact_identity_confidence_check',
      'canonical_contact_affiliation_status_check',
      'canonical_contact_role_status_check',
      'canonical_contact_buying_role_check',
      'canonical_contact_person_cluster_key_check'
    );
  IF v_chk_count <> 9 THEN
    RAISE EXCEPTION 'CANONICAL_CONTACT_PROVENANCE_CHECKS_INVALID: got=%', v_chk_count;
  END IF;

  SELECT c.relrowsecurity, c.relforcerowsecurity,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid)
    INTO v_rls, v_force_rls, v_policy_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'canonical_contact';
  IF NOT v_rls OR NOT v_force_rls OR v_policy_count < 1 THEN
    RAISE EXCEPTION 'CANONICAL_CONTACT_RLS_SELF_CHECK_FAILED';
  END IF;

  IF NOT (
    has_table_privilege('app_user', 'public.canonical_contact', 'SELECT')
    AND has_table_privilege('app_user', 'public.canonical_contact', 'INSERT')
    AND has_table_privilege('app_user', 'public.canonical_contact', 'UPDATE')
    AND has_table_privilege('app_user', 'public.canonical_contact', 'DELETE')
  ) THEN
    RAISE EXCEPTION 'CANONICAL_CONTACT_APP_USER_PRIVILEGES_SELF_CHECK_FAILED';
  END IF;
END
$selfcheck$;

COMMIT;
