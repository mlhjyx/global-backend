-- PR-1（联系方式全覆盖与人-公司关联）：
-- 扩展 contact_point 与 company_contact_channel 表结构，并收紧 contact_point.source_url /
-- canonical_contact.primary_source_url 明文溯源列防泄漏 CHECK（禁止个人社媒/IM 链接落入明文列）。
--
-- 设计依据：
--  - 已批准规格《联系方式全覆盖与人-公司关联-技术规格-20261208》§4.1.3、§5、§6 PR-1
--  - 负责人拍板（2026-12-08）：D1=B、D2=A、D3=A
--
-- 迁移纪律与锁说明（双事务 NOT VALID + VALIDATE + RENAME，零表重写、最小 ACCESS EXCLUSIVE 锁窗）：
--  1. 全部新增列均可空或带常量默认值（PG16 仅更新系统目录，不触发全表重写）；
--     `company_contact_channel.first_seen_at / last_seen_at` 已由迁移 20261108160000 建为 TIMESTAMP(3)，
--     本迁移保留既有列类型与数据含义，仅为 `last_seen_at` 补齐 `DEFAULT CURRENT_TIMESTAMP`；
--  2. TX1 先清理极少数历史遗留的个人社媒明文 source_url（若存在，通常 0 行），再加列与 NOT VALID 候选约束；
--  3. TX2 先对全部新/候选约束执行 VALIDATE CONSTRAINT（仅持 SHARE UPDATE EXCLUSIVE，不阻塞并发读写），
--     校验全部通过后再连续执行毫秒级 DROP + RENAME 切换与自检；
--  4. contact_point / canonical_contact / company_contact_channel 既有 RLS / FORCE RLS / 策略与 app_user 权限不变。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL row_security = off;

-- 1) 清理极少数历史可能遗留在明文 source_url / primary_source_url 中的个人社媒或直联 IM URL
--    （若库内无违规行则 UPDATE 命中 0 行、不产生行锁；同时避免后续 VALIDATE 或运行期 UPDATE 撞 CHECK）。
UPDATE public."contact_point"
SET "source_url" = NULL
WHERE "source_url" IS NOT NULL
  AND (
    lower("source_url") ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
    OR lower("source_url") ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR lower("source_url") ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
    OR lower("source_url") ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR lower("source_url") ~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
  );

UPDATE public."canonical_contact"
SET "primary_source_url" = NULL
WHERE "primary_source_url" IS NOT NULL
  AND (
    lower("primary_source_url") ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
    OR lower("primary_source_url") ~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
    OR replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') ~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
  );

-- 2) 新增向前兼容列（全部可空或常量默认，PG16 仅元操作，无表重写）。
ALTER TABLE public."contact_point"
  ADD COLUMN IF NOT EXISTS "phone_ext" VARCHAR(16);

ALTER TABLE public."company_contact_channel"
  ADD COLUMN IF NOT EXISTS "phone_type" VARCHAR(16),
  ADD COLUMN IF NOT EXISTS "phone_ext" VARCHAR(16),
  ADD COLUMN IF NOT EXISTS "subject_verified" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "acquisition_method" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "backfill_batch_id" VARCHAR(128),
  ALTER COLUMN "last_seen_at" SET DEFAULT CURRENT_TIMESTAMP;

-- 3) 幂等挂载全部新增及候选 CHECK 约束（NOT VALID；TS contact-provenance.ts 与下列正则逐字一致）。
DO $add_constraints$
BEGIN
  -- 3a) contact_point.phone_ext
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_phone_ext_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_phone_ext_check" CHECK (
        "phone_ext" IS NULL OR "phone_ext" ~ '^[0-9]{1,8}$'
      ) NOT VALID;
  END IF;

  -- 3b) contact_point.type（18 类封闭枚举）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_type_check'
  ) THEN
    ALTER TABLE public."contact_point"
      ADD CONSTRAINT "contact_point_type_check" CHECK (
        "type" IN (
          'email', 'phone', 'whatsapp', 'linkedin', 'xing',
          'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao',
          'instagram', 'facebook', 'x', 'tiktok', 'youtube', 'vk',
          'external_id'
        )
      ) NOT VALID;
  END IF;

  -- 3c) contact_point.phone_type（扩充至 5 类：+ toll_free）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_phone_type_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%toll_free%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.contact_point'::regclass
        AND conname = 'contact_point_phone_type_check_v2'
    ) THEN
      ALTER TABLE public."contact_point"
        ADD CONSTRAINT "contact_point_phone_type_check_v2" CHECK (
          "phone_type" IS NULL
          OR "phone_type" IN ('mobile', 'landline', 'voip', 'toll_free', 'unknown')
        ) NOT VALID;
    END IF;
  END IF;

  -- 3d) contact_point.source_url（禁止个人社媒/直联 IM URL 明文落库）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_url_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%whatsapp%'
      AND pg_get_constraintdef(oid) LIKE '%tiktok%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.contact_point'::regclass
        AND conname = 'contact_point_source_url_check_v2'
    ) THEN
      ALTER TABLE public."contact_point"
        ADD CONSTRAINT "contact_point_source_url_check_v2" CHECK (
          "source_url" IS NULL OR (
            char_length("source_url") BETWEEN 8 AND 2048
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
        ) NOT VALID;
    END IF;
  END IF;

  -- 3e) canonical_contact.primary_source_url（同步扩充个人社媒/IM 防泄漏 CHECK）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.canonical_contact'::regclass
      AND conname = 'canonical_contact_primary_source_url_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%whatsapp%'
      AND pg_get_constraintdef(oid) LIKE '%tiktok%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.canonical_contact'::regclass
        AND conname = 'canonical_contact_primary_source_url_check_v2'
    ) THEN
      ALTER TABLE public."canonical_contact"
        ADD CONSTRAINT "canonical_contact_primary_source_url_check_v2" CHECK (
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
            AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
            AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?(/|\?|#|\*|$)'
            AND lower("primary_source_url") !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
            AND replace(replace(replace(lower("primary_source_url"), '%2f', '/'), '%3a', ':'), '%2e', '.') !~ '^https://([^/?#@]+@)?(([^/?#:]*\.)?archive\.(org|ph|is|today|md|li|vn|fo)|webcache\.googleusercontent\.com)\.?(:[0-9]+)?(/|/.*(/|:|=|&))(https?://)?([^/?#:@]+@)?(([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)|([^/?#:]*\.)?lnkd\.in\.?(:[0-9]+)?|([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile|([^/?#:]*\.)?(wa\.me|whatsapp\.com|t\.me|telegram\.me|line\.me|lin\.ee|zalo\.me|viber\.com|kakao\.com|wechat\.com|weixin\.qq\.com|vk\.com|instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me|m\.me|x\.com|twitter\.com|t\.co|tiktok\.com)\.?(:[0-9]+)?)(/|\?|#|\*|$)'
          )
        ) NOT VALID;
    END IF;
  END IF;

  -- 3f) company_contact_channel 新增列 CHECK
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_phone_type_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_phone_type_check" CHECK (
        "phone_type" IS NULL
        OR "phone_type" IN ('mobile', 'landline', 'voip', 'toll_free', 'unknown')
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_phone_ext_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_phone_ext_check" CHECK (
        "phone_ext" IS NULL OR "phone_ext" ~ '^[0-9]{1,8}$'
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_acquisition_method_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_acquisition_method_check" CHECK (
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
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_backfill_batch_id_check'
  ) THEN
    ALTER TABLE public."company_contact_channel"
      ADD CONSTRAINT "company_contact_channel_backfill_batch_id_check" CHECK (
        "backfill_batch_id" IS NULL OR "backfill_batch_id" ~ '^[A-Za-z0-9._-]{1,128}$'
      ) NOT VALID;
  END IF;

  -- 3g) company_contact_channel.channel（19 类封闭枚举）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_channel_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%supplier_portal%'
      AND pg_get_constraintdef(oid) LIKE '%whatsapp%'
      AND pg_get_constraintdef(oid) LIKE '%vk%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.company_contact_channel'::regclass
        AND conname = 'company_contact_channel_channel_check_v2'
    ) THEN
      ALTER TABLE public."company_contact_channel"
        ADD CONSTRAINT "company_contact_channel_channel_check_v2" CHECK (
          "channel" IN (
            'email', 'phone', 'whatsapp', 'form_url', 'supplier_portal',
            'linkedin', 'xing', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao',
            'instagram', 'facebook', 'x', 'tiktok', 'youtube', 'vk'
          )
        ) NOT VALID;
    END IF;
  END IF;

  -- 3h) company_contact_channel_class_check（email=amber，其余 18 类公司公开渠道=green 且 email_type IS NULL）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_class_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%supplier_portal%'
      AND pg_get_constraintdef(oid) LIKE '%whatsapp%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.company_contact_channel'::regclass
        AND conname = 'company_contact_channel_class_check_v2'
    ) THEN
      ALTER TABLE public."company_contact_channel"
        ADD CONSTRAINT "company_contact_channel_class_check_v2" CHECK (
          ("channel" = 'email' AND "data_class" = 'amber' AND "email_type" IS NOT NULL
            AND "email_type" IN ('role', 'generic_sales', 'procurement', 'management', 'finance', 'support', 'other'))
          OR ("channel" IN (
            'phone', 'whatsapp', 'form_url', 'supplier_portal',
            'linkedin', 'xing', 'wechat', 'telegram', 'line', 'zalo', 'viber', 'kakao',
            'instagram', 'facebook', 'x', 'tiktok', 'youtube', 'vk'
          ) AND "data_class" = 'green' AND "email_type" IS NULL)
        ) NOT VALID;
    END IF;
  END IF;

  -- 3i) company_contact_channel_value_check（19 类公司渠道格式校验，且禁止领英/XING 个人主页落公司层）
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_value_check'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%supplier_portal%'
      AND pg_get_constraintdef(oid) LIKE '%whatsapp%'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.company_contact_channel'::regclass
        AND conname = 'company_contact_channel_value_check_v2'
    ) THEN
      ALTER TABLE public."company_contact_channel"
        ADD CONSTRAINT "company_contact_channel_value_check_v2" CHECK (
          char_length("value") BETWEEN 5 AND 512
          AND CASE "channel"
            WHEN 'email' THEN "value" ~ '^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$'
            WHEN 'phone' THEN "value" ~ '^\+?[0-9()/ -]{5,32}$'
            WHEN 'whatsapp' THEN (
              "value" ~ '^\+[1-9][0-9]{6,14}$'
              OR ("value" ~ '^https://wa\.me/message/[A-Za-z0-9_-]{4,128}$' AND "value" !~ '[[:space:]]')
            )
            WHEN 'form_url' THEN "value" LIKE 'https://%' AND strpos("value", '?') = 0
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'supplier_portal' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'wechat' THEN "value" LIKE 'wechat:%' AND char_length("value") BETWEEN 8 AND 128
              AND "value" !~ '[[:space:]]'
            WHEN 'telegram' THEN "value" LIKE 'https://t.me/%' AND strpos("value", '#') = 0
              AND "value" !~ '[[:space:]]'
            WHEN 'line' THEN (
              "value" LIKE 'https://line.me/%'
              OR "value" LIKE 'https://lin.ee/%'
              OR ("value" LIKE 'line:%' AND char_length("value") BETWEEN 6 AND 128)
            ) AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'zalo' THEN "value" LIKE 'https://zalo.me/%' AND strpos("value", '#') = 0
              AND "value" !~ '[[:space:]]'
            WHEN 'viber' THEN (
              "value" ~ '^\+[1-9][0-9]{6,14}$'
              OR ("value" LIKE 'viber:%' AND char_length("value") BETWEEN 7 AND 128)
              OR "value" LIKE 'https://%'
            ) AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'kakao' THEN (
              "value" LIKE 'https://pf.kakao.com/%'
              OR "value" LIKE 'https://open.kakao.com/%'
              OR ("value" LIKE 'kakao:%' AND char_length("value") BETWEEN 7 AND 128)
            ) AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'linkedin' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
              AND lower("value") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?linkedin\.(com|cn)\.?(:[0-9]+)?/+([^?#]*/\.\./+)?(in|pub|mwlite/+in|profile/+view|sales/+(people|lead)|talent/+profile)(/|\?|#|\*|$)'
            WHEN 'xing' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
              AND lower("value") !~ '^https://([^/?#@]+@)?([^/?#:]*\.)?xing\.com\.?(:[0-9]+)?/+([^?#]*/\.\./+)?profile(/|\?|#|\*|$)'
            WHEN 'instagram' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'facebook' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'x' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'tiktok' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'youtube' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            WHEN 'vk' THEN char_length("value") >= 8 AND "value" LIKE 'https://%'
              AND strpos("value", '#') = 0 AND "value" !~ '[[:space:]]'
            ELSE false
          END
        ) NOT VALID;
    END IF;
  END IF;
END
$add_constraints$;

COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 4) 先完成全部新/候选约束的 VALIDATE（SHARE UPDATE EXCLUSIVE，不阻塞并发读写）。
DO $validate_constraints$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_phone_ext_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_phone_ext_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_type_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_type_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_phone_type_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_phone_type_check_v2";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_url_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."contact_point" VALIDATE CONSTRAINT "contact_point_source_url_check_v2";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.canonical_contact'::regclass
      AND conname = 'canonical_contact_primary_source_url_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."canonical_contact" VALIDATE CONSTRAINT "canonical_contact_primary_source_url_check_v2";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_phone_type_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_phone_type_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_phone_ext_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_phone_ext_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_acquisition_method_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_acquisition_method_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_backfill_batch_id_check' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_backfill_batch_id_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_channel_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_channel_check_v2";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_class_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_class_check_v2";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_value_check_v2' AND NOT convalidated
  ) THEN
    ALTER TABLE public."company_contact_channel" VALIDATE CONSTRAINT "company_contact_channel_value_check_v2";
  END IF;
END
$validate_constraints$;

-- 5) 全部候选约束已校验完毕，连续执行毫秒级 DROP + RENAME 切换（最小化 ACCESS EXCLUSIVE 持锁时间）。
DO $swap_constraints$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_phone_type_check_v2'
  ) THEN
    ALTER TABLE public."contact_point" DROP CONSTRAINT IF EXISTS "contact_point_phone_type_check";
    ALTER TABLE public."contact_point" RENAME CONSTRAINT "contact_point_phone_type_check_v2" TO "contact_point_phone_type_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_url_check_v2'
  ) THEN
    ALTER TABLE public."contact_point" DROP CONSTRAINT IF EXISTS "contact_point_source_url_check";
    ALTER TABLE public."contact_point" RENAME CONSTRAINT "contact_point_source_url_check_v2" TO "contact_point_source_url_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.canonical_contact'::regclass
      AND conname = 'canonical_contact_primary_source_url_check_v2'
  ) THEN
    ALTER TABLE public."canonical_contact" DROP CONSTRAINT IF EXISTS "canonical_contact_primary_source_url_check";
    ALTER TABLE public."canonical_contact" RENAME CONSTRAINT "canonical_contact_primary_source_url_check_v2" TO "canonical_contact_primary_source_url_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_channel_check_v2'
  ) THEN
    ALTER TABLE public."company_contact_channel" DROP CONSTRAINT IF EXISTS "company_contact_channel_channel_check";
    ALTER TABLE public."company_contact_channel" RENAME CONSTRAINT "company_contact_channel_channel_check_v2" TO "company_contact_channel_channel_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_class_check_v2'
  ) THEN
    ALTER TABLE public."company_contact_channel" DROP CONSTRAINT IF EXISTS "company_contact_channel_class_check";
    ALTER TABLE public."company_contact_channel" RENAME CONSTRAINT "company_contact_channel_class_check_v2" TO "company_contact_channel_class_check";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_value_check_v2'
  ) THEN
    ALTER TABLE public."company_contact_channel" DROP CONSTRAINT IF EXISTS "company_contact_channel_value_check";
    ALTER TABLE public."company_contact_channel" RENAME CONSTRAINT "company_contact_channel_value_check_v2" TO "company_contact_channel_value_check";
  END IF;
END
$swap_constraints$;

-- 6) 自检：列、约束（convalidated = true）、RLS / FORCE RLS 与 app_user 权限完好。
DO $selfcheck$
DECLARE
  v_col_count integer;
  v_chk_count integer;
  v_tbl text;
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
BEGIN
  SELECT count(*) INTO v_col_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND (
      (table_name = 'contact_point' AND column_name = 'phone_ext')
      OR (
        table_name = 'company_contact_channel'
        AND column_name IN ('phone_type', 'phone_ext', 'subject_verified', 'acquisition_method', 'backfill_batch_id', 'first_seen_at', 'last_seen_at')
      )
    );
  IF v_col_count <> 8 THEN
    RAISE EXCEPTION 'CONTACT_CHANNELS_PR1_COLUMNS_MISSING: got=%', v_col_count;
  END IF;

  SELECT count(*) INTO v_chk_count
  FROM pg_constraint
  WHERE contype = 'c'
    AND convalidated = true
    AND (
      (conrelid = 'public.contact_point'::regclass AND conname IN (
        'contact_point_phone_ext_check',
        'contact_point_type_check',
        'contact_point_phone_type_check',
        'contact_point_source_url_check'
      ))
      OR (conrelid = 'public.canonical_contact'::regclass AND conname = 'canonical_contact_primary_source_url_check')
      OR (conrelid = 'public.company_contact_channel'::regclass AND conname IN (
        'company_contact_channel_phone_type_check',
        'company_contact_channel_phone_ext_check',
        'company_contact_channel_acquisition_method_check',
        'company_contact_channel_backfill_batch_id_check',
        'company_contact_channel_channel_check',
        'company_contact_channel_class_check',
        'company_contact_channel_value_check'
      ))
    );
  IF v_chk_count <> 12 THEN
    RAISE EXCEPTION 'CONTACT_CHANNELS_PR1_CHECKS_INVALID: got=%', v_chk_count;
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY['contact_point', 'canonical_contact', 'company_contact_channel'] LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity,
           (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid)
      INTO v_rls, v_force_rls, v_policy_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_tbl;
    IF NOT v_rls OR NOT v_force_rls OR v_policy_count < 1 THEN
      RAISE EXCEPTION 'CONTACT_CHANNELS_PR1_RLS_SELF_CHECK_FAILED: %', v_tbl;
    END IF;
    IF NOT (
      has_table_privilege('app_user', 'public.' || v_tbl, 'SELECT')
      AND has_table_privilege('app_user', 'public.' || v_tbl, 'INSERT')
      AND has_table_privilege('app_user', 'public.' || v_tbl, 'UPDATE')
      AND has_table_privilege('app_user', 'public.' || v_tbl, 'DELETE')
    ) THEN
      RAISE EXCEPTION 'CONTACT_CHANNELS_PR1_APP_USER_PRIVILEGES_FAILED: %', v_tbl;
    END IF;
  END LOOP;
END
$selfcheck$;

COMMIT;
