-- F3（招投标和监管公告联系人来源分类扩展）：
-- 为 contact_point.source_type 与 company_contact_channel.source_type 增加
-- 'tender'（TED / SAM.gov）与 'regulatory'（openFDA）枚举值。
--
-- 设计要点（M10 幂等可重跑 + 最小 ACCESS EXCLUSIVE 锁窗）：
--  1. 双事务 NOT VALID + VALIDATE + RENAME 切换，避免大表长锁；
--  2. TX1 按 pg_constraint 幂等建候选约束：若 TX2 因并发读锁超时回滚，按 RUNBOOK 执行
--     `prisma migrate resolve --rolled-back` 后重跑本迁移时，TX1 直接跳过已就位的候选约束，不会因重名失败；
--  3. TX2 先完成两张表的 VALIDATE CONSTRAINT（仅持 SHARE UPDATE EXCLUSIVE，不阻塞并发读写），
--     再连续执行毫秒级 DROP + RENAME 切换，将 ACCESS EXCLUSIVE 持锁时间压缩到最低；
--  4. 不改动任何 raw_source_provider_payload_valid_v2* 或 canonical 清洗镜像函数（留给 F1 统一处理）；
--  5. 同时收录 #1341（F2）的 'trade_fair' / 'channel_catalog'：两条迁移改的是同一对约束，
--     不论谁先合并，最终约束都是两边取值的并集，后合并的一方不会删掉先合并一方的取值。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $add_constraints$
BEGIN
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
END
$add_constraints$;

COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 先完成两张表的 VALIDATE（SHARE UPDATE EXCLUSIVE，不阻塞并发读写），再执行短窗切换。
DO $validate_constraints$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_type_check_v2'
  ) THEN
    ALTER TABLE public.contact_point
      VALIDATE CONSTRAINT contact_point_source_type_check_v2;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_source_check_v3'
  ) THEN
    ALTER TABLE public.company_contact_channel
      VALIDATE CONSTRAINT company_contact_channel_source_check_v3;
  END IF;
END
$validate_constraints$;

-- 两张表均已校验完毕，快速切换约束名（最小化 ACCESS EXCLUSIVE 持锁时间）。
DO $swap_constraints$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.contact_point'::regclass
      AND conname = 'contact_point_source_type_check_v2'
  ) THEN
    ALTER TABLE public.contact_point
      DROP CONSTRAINT IF EXISTS contact_point_source_type_check;
    ALTER TABLE public.contact_point
      RENAME CONSTRAINT contact_point_source_type_check_v2 TO contact_point_source_type_check;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.company_contact_channel'::regclass
      AND conname = 'company_contact_channel_source_check_v3'
  ) THEN
    ALTER TABLE public.company_contact_channel
      DROP CONSTRAINT IF EXISTS company_contact_channel_source_check;
    ALTER TABLE public.company_contact_channel
      RENAME CONSTRAINT company_contact_channel_source_check_v3 TO company_contact_channel_source_check;
  END IF;
END
$swap_constraints$;

DO $selfcheck$
BEGIN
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
    RAISE EXCEPTION 'CONTACT_POINT_SOURCE_TYPE_SELF_CHECK_FAILED';
  END IF;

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
    RAISE EXCEPTION 'COMPANY_CONTACT_CHANNEL_SOURCE_SELF_CHECK_FAILED';
  END IF;
END
$selfcheck$;

COMMIT;
