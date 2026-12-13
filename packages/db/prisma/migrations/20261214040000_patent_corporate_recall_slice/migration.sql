-- R09 专利冷读工程修复前向迁移（2026-12-14，纯 DDL）：
--  1) 新建按目标国物理聚簇的企业召回窄切片表 `patent.corporate_publication_recall`（UNLOGGED）：
--     - 仅保留下游企业召回准入主体（`entity_kind IN ('corporate', 'ip_holding_shell')`、`is_natural_person = false`、
--       `shell_unresolved = false`、有效国别非空）且含有效 CPC/IPC 前缀的窄投影列；
--     - 零自然人行、零标题/摘要/JSONB 宽列、零租户与住址列；
--     - 配 `corporate_publication_recall_country_idx`（B-Tree）与
--       `corporate_publication_recall_prefixes_gin_idx`（`fastupdate = off` 单 GIN）；
--  2) 扩展单行发布哨兵 `patent.data_generation`：新增 `recall_ready_sync_run_id UUID` 外键列（初始保持 NULL）；
--     迁移内不执行任何存量数据回填或长锁操作，存量库由受导入锁保护的离线命令
--     `rebuild-patent-subset.mts --refresh-recall-slice-only`（或全量重建）构建、`VACUUM FREEZE`、`ANALYZE` 并原子绑定代次；
--     置 `recall_ready_sync_run_id = NULL` 即可无损、锁隔离地回退基表查询路径；
--  3) 权限与门禁边界（严禁使用 ALTER DEFAULT PRIVILEGES，保持 pg_default_acl 固定三行与 G5 一致）：
--     - `PUBLIC` 零权限；`app_user` 对 `patent.*` 全部 10 张表仅持有 `SELECT`；
--     - `patent_import_writer` 对 9 张 `UNLOGGED` 表持有 `SELECT, INSERT, UPDATE, DELETE, TRUNCATE`，对
--       `patent.sync_run` 仍仅持有 `SELECT, INSERT, UPDATE`（严禁 DELETE / TRUNCATE）；
--     - 末尾 `DO $$` 自检超时设置、表持久性、新列与索引有效性、约束校验状态、违禁列与全角色权限矩阵。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
BEGIN
  IF to_regnamespace('patent') IS NULL
     OR to_regclass('patent.publication') IS NULL
     OR to_regclass('patent.publication_assignee') IS NULL
     OR to_regclass('patent.assignee_dict') IS NULL
     OR to_regclass('patent.data_generation') IS NULL
     OR to_regclass('patent.sync_run') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patent_import_writer')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')
  THEN
    RAISE EXCEPTION 'PATENT_SCHEMA_PREREQUISITES_MISSING'
      USING ERRCODE = 'P0001';
  END IF;

  IF to_regclass('patent.corporate_publication_recall') IS NOT NULL THEN
    RAISE EXCEPTION 'PATENT_CORPORATE_PUBLICATION_RECALL_ALREADY_EXISTS'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_attribute a
    WHERE a.attrelid = 'patent.data_generation'::regclass
      AND NOT a.attisdropped
      AND a.attname IN ('recall_ready_sync_run_id', 'recall_published_at')
  ) THEN
    RAISE EXCEPTION 'PATENT_DATA_GENERATION_RECALL_COLUMN_ALREADY_EXISTS'
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. 扩展发布哨兵表代次绑定列 recall_ready_sync_run_id（初始 NULL，零回填）
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE patent.data_generation
  ADD COLUMN recall_ready_sync_run_id UUID,
  ADD COLUMN recall_published_at TIMESTAMPTZ;

ALTER TABLE patent.data_generation
  ADD CONSTRAINT data_generation_recall_sync_run_fk
  FOREIGN KEY (recall_ready_sync_run_id)
  REFERENCES patent.sync_run(id)
  ON DELETE SET NULL
  NOT VALID;

ALTER TABLE patent.data_generation
  VALIDATE CONSTRAINT data_generation_recall_sync_run_fk;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. 新建按目标国物理聚簇的企业召回窄切片表（UNLOGGED，纯 DDL 空表与紧凑索引）
-- ─────────────────────────────────────────────────────────────────────────────
CREATE UNLOGGED TABLE patent.corporate_publication_recall (
  effective_country VARCHAR(4) NOT NULL,
  assignee_dict_id BIGINT NOT NULL,
  assignee_seq SMALLINT NOT NULL,
  recent_pub_count INTEGER NOT NULL,
  pa_filing_date INTEGER,
  pa_publication_date INTEGER,
  pub_filing_date INTEGER,
  pub_publication_date INTEGER,
  publication_number TEXT NOT NULL,
  family_key TEXT NOT NULL,
  all_prefixes TEXT[] NOT NULL
);

ALTER TABLE patent.corporate_publication_recall
  ADD CONSTRAINT corporate_publication_recall_fields_chk
  CHECK (
    btrim(effective_country) <> ''
    AND effective_country ~ '^[A-Z]{2,4}$'
    AND assignee_dict_id > 0
    AND assignee_seq >= 0
    AND recent_pub_count >= 0
    AND (pa_filing_date IS NULL OR pa_filing_date BETWEEN 18000101 AND 21001231)
    AND (pa_publication_date IS NULL OR pa_publication_date BETWEEN 18000101 AND 21001231)
    AND (pub_filing_date IS NULL OR pub_filing_date BETWEEN 18000101 AND 21001231)
    AND (pub_publication_date IS NULL OR pub_publication_date BETWEEN 18000101 AND 21001231)
    AND btrim(publication_number) <> ''
    AND publication_number !~ '^cache:'
    AND btrim(family_key) <> ''
    AND array_ndims(all_prefixes) = 1
    AND cardinality(all_prefixes) > 0
    AND array_position(all_prefixes, '') IS NULL
    AND array_position(all_prefixes, NULL) IS NULL
  ) NOT VALID;

ALTER TABLE patent.corporate_publication_recall
  VALIDATE CONSTRAINT corporate_publication_recall_fields_chk;

CREATE INDEX corporate_publication_recall_country_idx
  ON patent.corporate_publication_recall (effective_country);

CREATE INDEX corporate_publication_recall_prefixes_gin_idx
  ON patent.corporate_publication_recall USING gin (all_prefixes)
  WITH (fastupdate = off);

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. 显式权限收口与授予（严禁执行 ALTER DEFAULT PRIVILEGES）
-- ─────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON TABLE patent.corporate_publication_recall FROM PUBLIC;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['app_user', 'execution_budget_platform_writer', 'platform_writer']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE patent.corporate_publication_recall FROM %I', r);
    END IF;
  END LOOP;
END
$$;

GRANT SELECT ON TABLE
  patent.data_generation,
  patent.corporate_publication_recall
TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  patent.data_generation,
  patent.corporate_publication_recall
TO patent_import_writer;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. 结构、索引、持久性与全角色权限自检
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  schema_oid OID := 'patent'::regnamespace;
  writer_oid OID;
  app_user_oid OID;
  tbl_spec RECORD;
  tbl_oid OID;
  tbl_owner OID;
  actual_persistence "char";
  role_rec RECORD;
  priv TEXT;
  unvalidated_count INTEGER;
  forbidden_col_count INTEGER;
  valid_idx_count INTEGER;
BEGIN
  SELECT r.oid INTO STRICT writer_oid
  FROM pg_roles r
  WHERE r.rolname = 'patent_import_writer';

  SELECT r.oid INTO STRICT app_user_oid
  FROM pg_roles r
  WHERE r.rolname = 'app_user';

  IF current_setting('statement_timeout') <> '30s'
     OR current_setting('lock_timeout') <> '5s'
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_TIMEOUT_SETTING_MISMATCH: statement_timeout=% lock_timeout=%',
      current_setting('statement_timeout'), current_setting('lock_timeout')
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT has_column_privilege(app_user_oid, 'patent.data_generation'::regclass, 'recall_ready_sync_run_id', 'SELECT')
     OR NOT has_column_privilege(app_user_oid, 'patent.data_generation'::regclass, 'recall_published_at', 'SELECT')
     OR has_column_privilege(app_user_oid, 'patent.data_generation'::regclass, 'recall_ready_sync_run_id', 'UPDATE')
     OR has_column_privilege(app_user_oid, 'patent.data_generation'::regclass, 'recall_published_at', 'UPDATE')
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_RECALL_GENERATION_COLUMN_PRIVILEGE_MISMATCH'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::int INTO valid_idx_count
  FROM pg_index ix
  JOIN pg_class i ON i.oid = ix.indexrelid
  WHERE ix.indrelid = 'patent.corporate_publication_recall'::regclass
    AND ix.indisvalid
    AND i.relname IN (
      'corporate_publication_recall_country_idx',
      'corporate_publication_recall_prefixes_gin_idx'
    );
  IF valid_idx_count <> 2 THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_RECALL_INDEXES_MISSING_OR_INVALID: count=%', valid_idx_count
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

  SELECT count(*)::int INTO forbidden_col_count
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  WHERE c.relnamespace = schema_oid
    AND c.relkind = 'r'
    AND NOT a.attisdropped
    AND a.attnum > 0
    AND a.attname ~* '(workspace_id|canonical_company_id|lead_id|contact_id|inventor_address|street_address|postal_code|email|phone|linkedin)';
  IF forbidden_col_count > 0 THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_FORBIDDEN_TENANT_OR_ADDRESS_COLUMN_PRESENT'
      USING ERRCODE = 'P0001';
  END IF;

  FOR tbl_spec IN
    SELECT * FROM (VALUES
      ('patent.publication',                  'u'::"char"),
      ('patent.publication_assignee',         'u'::"char"),
      ('patent.publication_inventor',         'u'::"char"),
      ('patent.publication_research',         'u'::"char"),
      ('patent.corporate_publication_recall', 'u'::"char"),
      ('patent.assignee_dict',                'u'::"char"),
      ('patent.citation_edge',                'u'::"char"),
      ('patent.benchmark_anchor',             'u'::"char"),
      ('patent.data_generation',              'u'::"char"),
      ('patent.sync_run',                     'p'::"char")
    ) AS s(tbl_name, expected_persistence)
    WHERE s.tbl_name <> 'patent.publication_research'
       OR to_regclass('patent.publication_research') IS NOT NULL
  LOOP
    tbl_oid := tbl_spec.tbl_name::regclass;
    SELECT c.relowner, c.relpersistence
    INTO STRICT tbl_owner, actual_persistence
    FROM pg_class c
    WHERE c.oid = tbl_oid;

    IF actual_persistence IS DISTINCT FROM tbl_spec.expected_persistence THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_PERSISTENCE_MISMATCH: table=% expected=% actual=%',
        tbl_spec.tbl_name, tbl_spec.expected_persistence, actual_persistence
        USING ERRCODE = 'P0001';
    END IF;

    IF NOT has_table_privilege(app_user_oid, tbl_oid, 'SELECT') THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_APP_USER_MISSING_SELECT: table=%', tbl_spec.tbl_name
        USING ERRCODE = 'P0001';
    END IF;

    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    LOOP
      IF has_table_privilege('public', tbl_oid, priv) THEN
        RAISE EXCEPTION 'PATENT_SELF_CHECK_PUBLIC_TABLE_PRIVILEGE_PRESENT: table=% priv=%',
          tbl_spec.tbl_name, priv
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;

    IF has_any_column_privilege('public', tbl_oid, 'SELECT')
       OR has_any_column_privilege('public', tbl_oid, 'INSERT')
       OR has_any_column_privilege('public', tbl_oid, 'UPDATE')
    THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_PUBLIC_COLUMN_PRIVILEGE_PRESENT: table=%', tbl_spec.tbl_name
        USING ERRCODE = 'P0001';
    END IF;

    FOR role_rec IN
      SELECT r.oid, r.rolname
      FROM pg_roles r
      WHERE NOT r.rolsuper
        AND r.rolname !~ '^pg_'
        AND r.oid <> tbl_owner
        AND r.oid <> writer_oid
      ORDER BY r.rolname
    LOOP
      FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
      LOOP
        IF has_table_privilege(role_rec.oid, tbl_oid, priv) THEN
          RAISE EXCEPTION 'PATENT_SELF_CHECK_FORBIDDEN_TABLE_WRITE_PRIVILEGE: role=% table=% priv=%',
            role_rec.rolname, tbl_spec.tbl_name, priv
            USING ERRCODE = 'P0001';
        END IF;
      END LOOP;

      IF has_any_column_privilege(role_rec.oid, tbl_oid, 'INSERT')
         OR has_any_column_privilege(role_rec.oid, tbl_oid, 'UPDATE')
      THEN
        RAISE EXCEPTION 'PATENT_SELF_CHECK_FORBIDDEN_COLUMN_WRITE_PRIVILEGE: role=% table=%',
          role_rec.rolname, tbl_spec.tbl_name
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
  END LOOP;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
  LOOP
    IF NOT has_table_privilege(writer_oid, 'patent.corporate_publication_recall'::regclass, priv) THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_WRITER_MISSING_RECALL_PRIV: priv=%', priv
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  IF has_table_privilege(writer_oid, 'patent.sync_run'::regclass, 'DELETE')
     OR has_table_privilege(writer_oid, 'patent.sync_run'::regclass, 'TRUNCATE')
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_WRITER_FORBIDDEN_SYNC_RUN_DELETE_OR_TRUNCATE'
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

COMMIT;
