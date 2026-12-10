-- N5 PR-A（③-0a）：新建官网公布号码加密表 `company_contact_number`、更新工作空间清除函数、
-- 并为 `canonical_contact` / `contact_point` / `company_contact_channel` 补齐 7 项归属列与安全默认值。
--
-- 设计与负责人决定依据：
--  - 落地设计《官网公布号码栏-落地设计-20261209》§2、§3、§4、§8.1 PR-A 及《个人数据与禁联-裁定校核-20261210》
--  - 负责人 2026-12-09 晚与 2026-12-10 决定：全号码加密档、所有号码属于公司联系方式、
--    单人手机兼公司热线标 `also_company_hotline`、保持既有渠道停联与整空间注销清理（不新增按人/按号擦除或退订拦采）。
--
-- 迁移安全与旧镜像兼容边界：
--  1. 新表 `company_contact_number` 旧镜像不访问，直接施加最严 NOT NULL + CHECK + FORCE RLS；
--     `(workspace_id, company_id, contact_id)` 外键采用 `ON DELETE CASCADE`（保障同公司关系完整性，
--     `contact_id` 为 NULL 的公司热线/未核实行不受删人影响，联系人合并先改挂，整空间注销由 `purge_workspace_tenant_data_v1` 显式清理）；
--  2. `contact_point` 与 `company_contact_channel` 新增列均为可空或常量默认值（PG16 仅元数据操作，零全表重写），
--     `legacy_backfill` 仅在 SQL 层保底旧写入形态，新代码写入门禁严禁传入 `'legacy_backfill'`；
--  3. `canonical_contact.role_status` 与 `contact_point.first_seen_at` 附加轻量 BEFORE INSERT 兼容触发器，
--     保障旧写入形态显式传 `role_status = NULL` 或历史 `last_seen_at` 时写库不报错；
--     注：应用本迁移后 `_prisma_migrations` 版本已前进，运行时回退整套旧镜像须按 RUNBOOK §2.4 恢复迁移前备份，
--     或保留本迁移版本走前向修复镜像，避免触发 `MIGRATION_REVISION_MISMATCH`；
--  4. 双事务 NOT VALID + 回填 + VALIDATE CONSTRAINT 且全段幂等可重试，最小化 ACCESS EXCLUSIVE 锁窗。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

-- 0) 为 canonical_contact 补充 (workspace_id, company_id, id) 唯一键，支撑 company_contact_number 同公司外键（幂等）
DO $add_contact_company_unique$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.canonical_contact'::regclass
      AND conname = 'canonical_contact_workspace_company_id_key'
  ) THEN
    ALTER TABLE public."canonical_contact"
      ADD CONSTRAINT "canonical_contact_workspace_company_id_key"
      UNIQUE ("workspace_id", "company_id", "id");
  END IF;
END
$add_contact_company_unique$;

-- 1) 新建目标统一号码表 `company_contact_number`（第一步承接「官网公布号码」加密栏；幂等可重试）
CREATE TABLE IF NOT EXISTS public."company_contact_number" (
  "id"                        UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id"              UUID NOT NULL,
  "company_id"                UUID NOT NULL,

  -- 渠道与规范盲索引唯一键（同公司同号同分机物理唯一，密钥轮换期用 blindContactKeyCandidates 查重）
  "channel"                   VARCHAR(24) NOT NULL,
  "number_blind_key"          VARCHAR(112) NOT NULL,
  "phone_type"                VARCHAR(16),
  "phone_ext"                 VARCHAR(16),
  "phone_ext_key"             VARCHAR(16) NOT NULL DEFAULT '',

  -- 建议 5 数据保护与明密文物理互斥列（手机号、个人号、未核实号、号码型 WhatsApp/IM 一律加密）
  "is_encrypted"              BOOLEAN NOT NULL DEFAULT true,
  "value_ciphertext"          TEXT,
  "value_plaintext"           TEXT,

  -- 建议 6 跨空间共享独立判定列（仅 3 类强总机证据的非手机公司固话允许为 true；公布号码栏恒为 false）
  "cross_workspace_shareable" BOOLEAN NOT NULL DEFAULT false,

  -- 证据驱动归属、关联人、兼任热线标记与晋升生命周期
  "attribution_scope"         VARCHAR(24) NOT NULL,
  "contact_id"                UUID,
  "also_company_hotline"      BOOLEAN NOT NULL DEFAULT false,
  "unassigned_reason"         VARCHAR(40),
  "lifecycle_status"          VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  "promoted_at"               TIMESTAMPTZ(3),
  "promotion_method"          VARCHAR(32),

  -- 归属要素 #3：部门或页面上的标签原文状态（区分页面确无标签 vs 漏采）
  "label_status"              VARCHAR(24) NOT NULL,
  "raw_label_ciphertext"      TEXT,
  "raw_label_plaintext"       VARCHAR(160),

  -- 归属要素 #4：来源网页与页面位置
  "source_type"               VARCHAR(32) NOT NULL,
  "source_url"                TEXT,
  "page_location"             VARCHAR(32) NOT NULL,

  -- 归属要素 #5, #6, #7：发现时间、判断方式与可信度
  "first_seen_at"             TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen_at"              TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attribution_method"        VARCHAR(32) NOT NULL,
  "credibility_tier"          VARCHAR(16) NOT NULL,
  "confidence"                SMALLINT NOT NULL,

  -- 合规与运维审计元数据（不含明文 PII）
  "robots_status"             VARCHAR(16),
  "tos_status"                VARCHAR(16),
  "legal_basis"               VARCHAR(32),
  "updated_by"                VARCHAR(256),
  "ingestion_batch_id"        VARCHAR(128),
  "created_at"                TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"                TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "company_contact_number_pkey" PRIMARY KEY ("id"),

  CONSTRAINT "company_contact_number_company_fkey"
    FOREIGN KEY ("workspace_id", "company_id")
    REFERENCES public."canonical_company"("workspace_id", "id")
    ON DELETE CASCADE ON UPDATE RESTRICT,

  CONSTRAINT "company_contact_number_contact_fkey"
    FOREIGN KEY ("workspace_id", "company_id", "contact_id")
    REFERENCES public."canonical_contact"("workspace_id", "company_id", "id")
    ON DELETE CASCADE ON UPDATE RESTRICT,

  -- 1) 封闭渠道、盲索引、号码类型与分机一致性（显式判 NOT NULL，杜绝 PG 三值逻辑 UNKNOWN 绕过）
  CONSTRAINT "company_contact_number_channel_check" CHECK (
    "channel" IN ('phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao')
  ),
  CONSTRAINT "company_contact_number_blind_key_check" CHECK (
    "number_blind_key" ~ '^bi:v[12]:[A-Za-z0-9_:-]{16,96}$'
  ),
  CONSTRAINT "company_contact_number_phone_type_check" CHECK (
    ("channel" = 'phone' AND "phone_type" IS NOT NULL AND "phone_type" IN ('mobile', 'landline', 'voip', 'toll_free', 'unknown'))
    OR ("channel" <> 'phone' AND ("phone_type" IS NULL OR "phone_type" IN ('mobile', 'landline', 'voip', 'toll_free', 'unknown')))
  ),
  CONSTRAINT "company_contact_number_phone_ext_check" CHECK (
    ("phone_ext" IS NULL AND "phone_ext_key" = '')
    OR ("phone_ext" IS NOT NULL AND "phone_ext" ~ '^[0-9]{1,8}$' AND "phone_ext_key" = "phone_ext")
  ),

  -- 2) 建议 5 加密铁律与明密文互斥：个人号、未核实号、所有手机号/混编未知号、所有 WhatsApp/IM 必须加密且禁止跨空间共享
  CONSTRAINT "company_contact_number_protection_check" CHECK (
    (
      "is_encrypted" = true
      AND "value_ciphertext" IS NOT NULL
      AND "value_ciphertext" ~ '^enc:v[12]:'
      AND "value_plaintext" IS NULL
      AND "raw_label_plaintext" IS NULL
      AND "cross_workspace_shareable" = false
    )
    OR (
      "is_encrypted" = false
      AND "value_plaintext" IS NOT NULL
      AND char_length(btrim("value_plaintext")) BETWEEN 5 AND 64
      AND "value_ciphertext" IS NULL
      AND "raw_label_ciphertext" IS NULL
      AND "attribution_scope" = 'COMPANY_SWITCHBOARD'
      AND "contact_id" IS NULL
      AND "channel" = 'phone'
      AND "phone_type" IS NOT NULL
      AND "phone_type" IN ('landline', 'toll_free', 'voip')
    )
  ),

  -- 3) 建议 6 跨空间共享铁律：仅限 3 类强总机证据（JSON-LD / Impressum / 明确强总机标签）的非加密公司固话允许为 true
  CONSTRAINT "company_contact_number_shareable_check" CHECK (
    "cross_workspace_shareable" = false
    OR (
      "is_encrypted" = false
      AND "attribution_scope" = 'COMPANY_SWITCHBOARD'
      AND "channel" = 'phone'
      AND "phone_type" IS NOT NULL
      AND "phone_type" IN ('landline', 'toll_free', 'voip')
      AND "page_location" IN ('json_ld', 'impressum_body', 'header', 'document_footer', 'branch_or_dept_block')
      AND (
        "page_location" IN ('json_ld', 'impressum_body')
        OR (
          "attribution_method" = 'dom_explicit_label'
          AND "label_status" = 'explicit_label'
          AND "raw_label_plaintext" IS NOT NULL
          AND (
            "raw_label_plaintext" ~* '(^|[^[:alnum:]_])(zentrale|telefonzentrale|switchboard|reception|empfang|headquarters|hq|si[eè]ge[[:space:]]*social|main([[:space:]]*(line|office|tel(ephone)?|phone|number)([^[:alnum:]_]|$)|[[:space:]]*:)|general([[:space:]]*(enquiries|inquiries|tel|phone))|kundenservice|customer[[:space:]]*(service|support)|hotline|central(a|e|ino)?|standard|accueil|santral|toll[[:space:]-]*free|sans[[:space:]]*frais|freephone|n[uú]mero[[:space:]]*gratuito)([^[:alnum:]_]|$)'
            OR "raw_label_plaintext" ~ '(总机|前台|总部电话|代表番号|대표번호|대표전화)'
          )
        )
      )
    )
  ),

  -- 4) 归属作用域与晋升生命周期一致性
  CONSTRAINT "company_contact_number_scope_check" CHECK (
    "attribution_scope" IN ('PERSON', 'COMPANY_SWITCHBOARD', 'COMPANY_HOTLINE', 'UNVERIFIED')
    AND "lifecycle_status" IN ('ACTIVE', 'PROMOTED_TO_CONTACT', 'INVALID')
    AND (
      ("attribution_scope" = 'PERSON' AND "contact_id" IS NOT NULL)
      OR ("attribution_scope" <> 'PERSON' AND "contact_id" IS NULL)
    )
    AND (
      "lifecycle_status" <> 'PROMOTED_TO_CONTACT'
      OR (
        "attribution_scope" = 'PERSON'
        AND "contact_id" IS NOT NULL
        AND "promoted_at" IS NOT NULL
        AND "promotion_method" IN ('auto_discovery_match', 'operator_manual_claim')
      )
    )
  ),
  CONSTRAINT "company_contact_number_unassigned_reason_check" CHECK (
    "unassigned_reason" IS NULL
    OR "unassigned_reason" IN (
      'corporate_mobile',
      'shared_mobile_across_staff',
      'department_or_branch_mobile',
      'corporate_messaging_number',
      'unlabelled_body_channel',
      'model_unclear',
      'whitelist_fallback',
      'unverified_landline'
    )
  ),

  -- 5) 7 项归属信息完整性硬门禁（禁用 legacy_backfill）
  CONSTRAINT "company_contact_number_label_check" CHECK (
    (
      "label_status" = 'explicit_label'
      AND (
        ("is_encrypted" = true AND "raw_label_ciphertext" IS NOT NULL AND "raw_label_ciphertext" ~ '^enc:v[12]:' AND "raw_label_plaintext" IS NULL)
        OR ("is_encrypted" = false AND "raw_label_plaintext" IS NOT NULL AND char_length(btrim("raw_label_plaintext")) > 0 AND "raw_label_ciphertext" IS NULL)
      )
    )
    OR (
      "label_status" IN ('icon_only', 'no_label_on_page')
      AND "raw_label_ciphertext" IS NULL
      AND "raw_label_plaintext" IS NULL
    )
  ),
  CONSTRAINT "company_contact_number_location_check" CHECK (
    "page_location" IN (
      'header', 'document_footer', 'impressum_body', 'floating_widget', 'json_ld',
      'person_card', 'contact_table', 'branch_or_dept_block', 'body_text',
      'image_ocr', 'structured_api_field', 'search_snippet', 'customer_import'
    )
  ),
  CONSTRAINT "company_contact_number_source_type_check" CHECK (
    "source_type" IN (
      'impressum', 'contact_page', 'homepage', 'team_page',
      'directory', 'trade_fair', 'channel_catalog', 'tender',
      'regulatory', 'social', 'customer_import', 'operator'
    )
  ),
  -- 与 #1357 contact_point_source_url_check 一致：网页/名录/展商/招投标/监管必传 https 宿主 URL，且严禁个人领英/XING/IM 直联 URL 落明文列
  CONSTRAINT "company_contact_number_source_url_check" CHECK (
    (
      ("source_type" IN ('customer_import', 'operator', 'social') AND "source_url" IS NULL)
      OR (
        "source_url" IS NOT NULL
        AND char_length("source_url") BETWEEN 8 AND 2048
        AND "source_url" LIKE 'https://%'
        AND "source_url" !~ '[[:space:]]'
        AND lower("source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
        AND replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
        AND lower("source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
        AND replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
        AND lower("source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
        AND replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
        AND lower("source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
        AND replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
        AND lower("source_url") !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
        AND replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
      )
    )
  ),
  CONSTRAINT "company_contact_number_seen_check" CHECK (
    "first_seen_at" <= "last_seen_at"
  ),
  CONSTRAINT "company_contact_number_method_check" CHECK (
    "attribution_method" IN (
      'json_ld_structured', 'dom_explicit_label', 'dom_shared_deduction',
      'model_verified', 'model_unclear_quarantine', 'whitelist_fallback_quarantine',
      'image_ocr_verified', 'structured_source_api', 'social_xray',
      'customer_import', 'operator_manual'
    )
  ),
  CONSTRAINT "company_contact_number_credibility_check" CHECK (
    "confidence" BETWEEN 0 AND 100
    AND (
      ("credibility_tier" = 'VERIFIED' AND "confidence" BETWEEN 90 AND 100 AND "updated_by" IS NOT NULL AND "attribution_scope" <> 'UNVERIFIED')
      OR ("credibility_tier" = 'HIGH' AND "confidence" BETWEEN 75 AND 89 AND "attribution_scope" <> 'UNVERIFIED')
      OR ("credibility_tier" = 'MEDIUM' AND "confidence" BETWEEN 55 AND 74 AND "attribution_scope" <> 'UNVERIFIED')
      OR ("credibility_tier" = 'LOW' AND "confidence" BETWEEN 1 AND 54 AND ("attribution_scope" <> 'UNVERIFIED' OR "confidence" <= 49))
    )
  ),
  CONSTRAINT "company_contact_number_compliance_check" CHECK (
    ("robots_status" IS NULL OR "robots_status" IN ('allowed', 'disallowed', 'unknown'))
    AND ("tos_status" IS NULL OR "tos_status" IN ('allowed', 'restricted', 'unknown'))
    AND ("legal_basis" IS NULL OR "legal_basis" IN ('legitimate_interest', 'consent', 'contract', 'legal_obligation'))
    AND ("updated_by" IS NULL OR char_length("updated_by") BETWEEN 1 AND 256)
    AND ("ingestion_batch_id" IS NULL OR "ingestion_batch_id" ~ '^[A-Za-z0-9._:-]{1,128}$')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS "company_contact_number_identity_key"
  ON public."company_contact_number" ("workspace_id", "company_id", "number_blind_key");
CREATE INDEX IF NOT EXISTS "company_contact_number_company_scope_idx"
  ON public."company_contact_number" ("workspace_id", "company_id", "lifecycle_status", "attribution_scope");
CREATE INDEX IF NOT EXISTS "company_contact_number_contact_idx"
  ON public."company_contact_number" ("workspace_id", "contact_id");

ALTER TABLE public."company_contact_number" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."company_contact_number" FORCE ROW LEVEL SECURITY;

DO $create_rls_policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polrelid = 'public.company_contact_number'::regclass
      AND polname = 'company_contact_number_tenant_isolation'
  ) THEN
    CREATE POLICY "company_contact_number_tenant_isolation" ON public."company_contact_number"
      FOR ALL TO app_user
      USING ("workspace_id" = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
      WITH CHECK ("workspace_id" = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
  END IF;
END
$create_rls_policy$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public."company_contact_number" TO app_user;

-- 2) 同步更新整工作空间物理清除函数 `purge_workspace_tenant_data_v1`（幂等：已含删除步时安全跳过）
DO $update_purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."company_contact_channel" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF position('DELETE FROM public."company_contact_number"' IN definition) > 0 THEN
    RETURN;
  END IF;
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'COMPANY_CONTACT_NUMBER_PURGE_ANCHOR_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public."company_contact_number" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    v_counts := v_counts || jsonb_build_object('company_contact_number', v_rows);
  END IF;

$steps$ || anchor);
END
$update_purge$;

-- 3) 现有老表补齐 7 项归属列与安全默认值（PG16 常量默认零全表重写，保证回退到 ② 旧镜像也能正常写入）
ALTER TABLE public."canonical_contact"
  ALTER COLUMN "role_status" SET DEFAULT 'UNKNOWN_NEEDS_ENRICH';

ALTER TABLE public."contact_point"
  ADD COLUMN IF NOT EXISTS "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "also_company_hotline" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "label_status" VARCHAR(24) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "raw_label" TEXT,
  ADD COLUMN IF NOT EXISTS "page_location" VARCHAR(32) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "attribution_method" VARCHAR(32) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "credibility_tier" VARCHAR(16) NOT NULL DEFAULT 'MEDIUM';

ALTER TABLE public."company_contact_channel"
  ADD COLUMN IF NOT EXISTS "label_status" VARCHAR(24) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "raw_label" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "page_location" VARCHAR(32) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "attribution_method" VARCHAR(32) NOT NULL DEFAULT 'legacy_backfill',
  ADD COLUMN IF NOT EXISTS "credibility_tier" VARCHAR(16) NOT NULL DEFAULT 'MEDIUM',
  ADD COLUMN IF NOT EXISTS "confidence" SMALLINT NOT NULL DEFAULT 75;

-- 4) 旧镜像回退保护触发器（幂等可重试）：
--    a) 若旧镜像显式向 canonical_contact 写入 role_status = NULL，自动按 title 是否存在补齐合法值；
--    b) 若旧镜像向 contact_point 写入过去时刻的 last_seen_at 且未传 first_seen_at，自动令 first_seen_at <= last_seen_at。
CREATE OR REPLACE FUNCTION public.canonical_contact_default_role_status_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW."role_status" IS NULL THEN
    NEW."role_status" := CASE
      WHEN NULLIF(btrim(COALESCE(NEW."title", '')), '') IS NOT NULL THEN 'CONFIRMED'
      ELSE 'UNKNOWN_NEEDS_ENRICH'
    END;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.canonical_contact_default_role_status_v1() FROM PUBLIC, app_user;
DO $create_contact_role_trigger$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.canonical_contact'::regclass
      AND tgname = 'canonical_contact_default_role_status'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER canonical_contact_default_role_status
      BEFORE INSERT OR UPDATE OF "role_status" ON public."canonical_contact"
      FOR EACH ROW
      WHEN (NEW."role_status" IS NULL)
      EXECUTE FUNCTION public.canonical_contact_default_role_status_v1();
  END IF;
END
$create_contact_role_trigger$;

CREATE OR REPLACE FUNCTION public.contact_point_clamp_first_seen_at_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW."first_seen_at" > NEW."last_seen_at" THEN
    NEW."first_seen_at" := NEW."last_seen_at";
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.contact_point_clamp_first_seen_at_v1() FROM PUBLIC, app_user;
DO $create_point_seen_trigger$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.contact_point'::regclass
      AND tgname = 'contact_point_clamp_first_seen_at'
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER contact_point_clamp_first_seen_at
      BEFORE INSERT ON public."contact_point"
      FOR EACH ROW
      WHEN (NEW."first_seen_at" > NEW."last_seen_at")
      EXECUTE FUNCTION public.contact_point_clamp_first_seen_at_v1();
  END IF;
END
$create_point_seen_trigger$;

-- 5) 老表新增 NOT VALID 候选约束（放行 legacy_backfill，新代码门禁严格拦截）
DO $add_legacy_table_checks$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_label_status_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_label_status_check" CHECK (
        "label_status" IN ('explicit_label', 'icon_only', 'no_label_on_page', 'legacy_backfill')
        AND ("raw_label" IS NULL OR "raw_label" ~ '^enc:v[12]:')
        AND ("label_status" <> 'explicit_label' OR ("raw_label" IS NOT NULL AND "raw_label" ~ '^enc:v[12]:'))
        AND ("label_status" NOT IN ('icon_only', 'no_label_on_page') OR "raw_label" IS NULL)
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_page_location_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_page_location_check" CHECK (
        "page_location" IN (
          'header', 'document_footer', 'impressum_body', 'floating_widget', 'json_ld',
          'person_card', 'contact_table', 'branch_or_dept_block', 'body_text',
          'image_ocr', 'structured_api_field', 'search_snippet', 'customer_import',
          'legacy_backfill'
        )
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_attribution_method_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_attribution_method_check" CHECK (
        "attribution_method" IN (
          'json_ld_structured', 'dom_explicit_label', 'dom_shared_deduction',
          'model_verified', 'model_unclear_quarantine', 'whitelist_fallback_quarantine',
          'image_ocr_verified', 'structured_source_api', 'social_xray',
          'customer_import', 'operator_manual', 'pattern_guess', 'third_party_finder',
          'legacy_backfill'
        )
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_credibility_tier_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_credibility_tier_check" CHECK (
        "credibility_tier" IN ('VERIFIED', 'HIGH', 'MEDIUM', 'LOW')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_seen_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_seen_check" CHECK (
        "first_seen_at" <= "last_seen_at"
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_label_status_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_label_status_check" CHECK (
        "label_status" IN ('explicit_label', 'icon_only', 'no_label_on_page', 'legacy_backfill')
        AND ("label_status" <> 'explicit_label' OR ("raw_label" IS NOT NULL AND char_length(btrim("raw_label")) > 0))
        AND ("label_status" NOT IN ('icon_only', 'no_label_on_page') OR "raw_label" IS NULL)
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_page_location_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_page_location_check" CHECK (
        "page_location" IN (
          'header', 'document_footer', 'impressum_body', 'floating_widget', 'json_ld',
          'person_card', 'contact_table', 'branch_or_dept_block', 'body_text',
          'image_ocr', 'structured_api_field', 'search_snippet', 'customer_import',
          'legacy_backfill'
        )
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_attribution_method_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_attribution_method_check" CHECK (
        "attribution_method" IN (
          'json_ld_structured', 'dom_explicit_label', 'dom_shared_deduction',
          'model_verified', 'model_unclear_quarantine', 'whitelist_fallback_quarantine',
          'image_ocr_verified', 'structured_source_api', 'social_xray',
          'customer_import', 'operator_manual', 'legacy_backfill'
        )
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_credibility_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_credibility_check" CHECK (
        "confidence" BETWEEN 0 AND 100
        AND "credibility_tier" IN ('VERIFIED', 'HIGH', 'MEDIUM', 'LOW')
      ) NOT VALID;
  END IF;
END
$add_legacy_table_checks$;

COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

-- 6) TX2：回填存量空值，再逐一 VALIDATE CONSTRAINT 与设 role_status NOT NULL
UPDATE public."canonical_contact"
SET "role_status" = CASE
  WHEN NULLIF(btrim(COALESCE("title", '')), '') IS NOT NULL THEN 'CONFIRMED'
  ELSE 'UNKNOWN_NEEDS_ENRICH'
END
WHERE "role_status" IS NULL;

ALTER TABLE public."canonical_contact"
  ALTER COLUMN "role_status" SET NOT NULL;

UPDATE public."contact_point"
SET "first_seen_at" = LEAST("created_at", "last_seen_at")
WHERE "first_seen_at" > LEAST("created_at", "last_seen_at");

UPDATE public."contact_point"
SET "confidence" = 70,
    "credibility_tier" = 'MEDIUM'
WHERE "confidence" IS NULL
  AND "type" IN ('phone', 'whatsapp', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao');

UPDATE public."company_contact_channel"
SET
  "confidence" = CASE
    WHEN "status" = 'RISKY' THEN 50
    WHEN "source_type" = 'impressum' THEN 85
    WHEN "source_type" IN ('contact_page', 'homepage') THEN 80
    WHEN "source_type" IN ('directory', 'trade_fair', 'channel_catalog', 'tender', 'regulatory') THEN 70
    ELSE 75
  END,
  "credibility_tier" = CASE
    WHEN "status" = 'RISKY' THEN 'LOW'
    WHEN "source_type" IN ('impressum', 'contact_page', 'homepage') THEN 'HIGH'
    ELSE 'MEDIUM'
  END
WHERE "attribution_method" = 'legacy_backfill';

ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_label_status_check";
ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_page_location_check";
ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_attribution_method_check";
ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_credibility_tier_check";
ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_seen_check";

ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_label_status_check";
ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_page_location_check";
ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_attribution_method_check";
ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_credibility_check";

-- 7) 目录、约束、RLS/FORCE RLS 与 purge 函数自检
DO $selfcheck$
DECLARE
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
  v_purge_def text;
  v_chk_count integer;
BEGIN
  SELECT c.relrowsecurity, c.relforcerowsecurity,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid)
    INTO v_rls, v_force_rls, v_policy_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'company_contact_number';

  IF NOT v_rls OR NOT v_force_rls OR v_policy_count < 1 THEN
    RAISE EXCEPTION 'N5_PR_A_RLS_SELF_CHECK_FAILED';
  END IF;

  IF NOT (
    has_table_privilege('app_user', 'public.company_contact_number', 'SELECT')
    AND has_table_privilege('app_user', 'public.company_contact_number', 'INSERT')
    AND has_table_privilege('app_user', 'public.company_contact_number', 'UPDATE')
    AND has_table_privilege('app_user', 'public.company_contact_number', 'DELETE')
  ) THEN
    RAISE EXCEPTION 'N5_PR_A_APP_USER_PRIVILEGES_FAILED';
  END IF;

  v_purge_def := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  IF position('company_contact_number' IN v_purge_def) = 0 THEN
    RAISE EXCEPTION 'N5_PR_A_PURGE_FUNCTION_MISSING_COMPANY_CONTACT_NUMBER';
  END IF;

  SELECT count(*) INTO v_chk_count
  FROM pg_constraint
  WHERE contype = 'c'
    AND convalidated = true
    AND (
      (conrelid = 'public.contact_point'::regclass AND conname IN (
        'contact_point_label_status_check',
        'contact_point_page_location_check',
        'contact_point_attribution_method_check',
        'contact_point_credibility_tier_check',
        'contact_point_seen_check'
      ))
      OR (conrelid = 'public.company_contact_channel'::regclass AND conname IN (
        'company_contact_channel_label_status_check',
        'company_contact_channel_page_location_check',
        'company_contact_channel_attribution_method_check',
        'company_contact_channel_credibility_check'
      ))
    );
  IF v_chk_count <> 9 THEN
    RAISE EXCEPTION 'N5_PR_A_LEGACY_CHECKS_INVALID: got=%', v_chk_count;
  END IF;
END
$selfcheck$;

COMMIT;
