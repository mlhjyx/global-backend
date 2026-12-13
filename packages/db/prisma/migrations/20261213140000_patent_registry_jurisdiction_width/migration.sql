-- R09 P0-02 前向迁移（2026-12-13）：扩宽 `patent.assignee_dict.matched_registry_jurisdiction` 至 VARCHAR(40)
-- 对齐 `public.registry_entity.scheme VARCHAR(40)` 与 `public.registry_frame.scheme VARCHAR(40)`，
-- 避免任意超过 16 字符的合法登记体系标识（如 18 字符 `de_handelsregister`）在壳穿透回写阶段触发
-- PostgreSQL 22001 并中断全量重建。
--
-- 安全与锁模型说明：
--  1) 在 PostgreSQL 16 中，将 VARCHAR(16) 扩宽为 VARCHAR(40)（无依赖视图或表达式索引）属于纯元数据
--     更新，不重写堆表；仍设置 `lock_timeout = '5s'` 与 `statement_timeout = '30s'` 守住锁边界。
--  2) 不修改任何历史迁移文件，不使用 `ALTER DEFAULT PRIVILEGES`，不扩大 `patent_import_writer`、
--     `app_user` 或 `PUBLIC` 的既有权限边界（`patent_import_writer` 仍不获授 `public.registry_*` 读取权限）。
--  3) 末尾 `DO $$` 自检目标列宽度、表持久性（UNLOGGED）、约束校验状态与角色权限矩阵。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF to_regnamespace('patent') IS NULL
     OR to_regclass('patent.assignee_dict') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patent_import_writer')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')
  THEN
    RAISE EXCEPTION 'PATENT_SCHEMA_PREREQUISITES_MISSING'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_attribute a
    WHERE a.attrelid = 'patent.assignee_dict'::regclass
      AND a.attname = 'matched_registry_jurisdiction'
      AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'PATENT_MATCHED_REGISTRY_JURISDICTION_COLUMN_MISSING'
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE patent.assignee_dict
  ALTER COLUMN matched_registry_jurisdiction TYPE VARCHAR(40);

DO $$
DECLARE
  schema_oid OID := to_regnamespace('patent');
  tbl_oid REGCLASS := 'patent.assignee_dict'::regclass;
  app_user_oid OID := to_regrole('app_user');
  writer_oid OID := to_regrole('patent_import_writer');
  actual_type TEXT;
  actual_persistence "char";
  unvalidated_count INT;
  priv TEXT;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod)
  INTO STRICT actual_type
  FROM pg_attribute a
  WHERE a.attrelid = tbl_oid
    AND a.attname = 'matched_registry_jurisdiction'
    AND NOT a.attisdropped;

  IF actual_type <> 'character varying(40)' THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_MATCHED_REGISTRY_JURISDICTION_TYPE_MISMATCH: actual=%', actual_type
      USING ERRCODE = 'P0001';
  END IF;

  SELECT c.relpersistence
  INTO STRICT actual_persistence
  FROM pg_class c
  WHERE c.oid = tbl_oid;

  IF actual_persistence <> 'u'::"char" THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_ASSIGNEE_DICT_PERSISTENCE_MISMATCH: actual=%', actual_persistence
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO unvalidated_count
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  WHERE rel.relnamespace = schema_oid
    AND NOT con.convalidated;

  IF unvalidated_count > 0 THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_UNVALIDATED_CONSTRAINTS: count=%', unvalidated_count
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT has_table_privilege(app_user_oid, tbl_oid, 'SELECT')
     OR has_table_privilege(app_user_oid, tbl_oid, 'INSERT')
     OR has_table_privilege(app_user_oid, tbl_oid, 'UPDATE')
     OR has_table_privilege(app_user_oid, tbl_oid, 'DELETE')
     OR has_table_privilege(app_user_oid, tbl_oid, 'TRUNCATE')
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_APP_USER_ASSIGNEE_DICT_PRIVILEGE_MISMATCH'
      USING ERRCODE = 'P0001';
  END IF;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
  LOOP
    IF has_table_privilege('public', tbl_oid, priv) THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_PUBLIC_TABLE_PRIVILEGE_PRESENT: table=patent.assignee_dict priv=%', priv
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
  LOOP
    IF NOT has_table_privilege(writer_oid, tbl_oid, priv) THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_WRITER_ASSIGNEE_DICT_MISSING_PRIV: priv=%', priv
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END
$$;

COMMIT;
