-- P0 增量 PR-1（2026-12-06）：扩展 `patent.publication` 状态与 PCT 列、新建 `patent.publication_research` 副表与权限门禁
-- 对标《P0 专利本地子集与名称归一技术规格》§8、§8.6 主控裁定及 #1311 独立审查修订：
--  1) 主表扩列（`patent.publication`，UNLOGGED）：
--     - 新增 `entity_status VARCHAR(32)`（如 small / micro / large / undiscounted，小写非空或 NULL）；
--     - 新增 `pct_number VARCHAR(32)`（PCT 国际申请号，大写非空或 NULL，配非空部分 B-Tree 索引）；
--  2) 语义增强 1:1 副表（`patent.publication_research`，UNLOGGED）：
--     - 按 §8.6 裁定首批仅存 `publication_number` 主键、前 16 个 `top_terms`（TEXT[]）与去重后前 10 个
--       `similar_pub_numbers`（TEXT[]），记录源表 `source_last_modified_ms` 与 `CC-BY-4.0` 许可，不设英译文本列、
--       零租户列、零自然人姓名或住址；数组单元素长度上限（64 / 32）与去重由增量 PR-2 导入器保证；
--     - 不设跨表外键到 `patent.publication`，以便副表按源表 `lastModifiedTime` 独立重灌，并保持与现有主表
--       `TRUNCATE` 语句向前/向后兼容；
--     - 建立 `top_terms` 与 `similar_pub_numbers` 两道 GIN 索引，支撑技术词召回与双向语义相似专利反查；
--  3) 锁模型与控费同步账本约束演进（`patent.sync_run`，LOGGED）：
--     - 本迁移在单事务内执行，对 `patent.publication`、`patent.publication_research` 与 `patent.sync_run`
--       持有 `AccessExclusiveLock` 直至 `COMMIT`，必须在停机排空换版窗口（`gctl` `step2b`）执行；
--     - 先新增并 `VALIDATE` `sync_run_job_status_v2_chk`（确认存量账目全部满足新约束）再 `DROP` 旧约束，
--       为 `job_kind` 扩充 `'RESEARCH_SYNC'`、`'COLUMN_BACKFILL'`，为 `target_scope` 扩充 `'publication_research'`、
--       `'publication_status_backfill'`，并在约束中强行禁止这两个 `job_kind` 置 `clears_unlogged_data = true`
--       （防止 3b 可用性探针将主表误判为 `rebuilding`），同时绑定专属 `target_scope`；
--  4) 权限与门禁边界（严禁使用 ALTER DEFAULT PRIVILEGES，保持 pg_default_acl 固定三行与 G5 一致）：
--     - `PUBLIC` 零权限；`app_user` 对 `patent.*` 全部 9 张表仅持有 `SELECT`；
--     - `patent_import_writer` 对 8 张 `UNLOGGED` 表持有 `SELECT, INSERT, UPDATE, DELETE, TRUNCATE`，对
--       `patent.sync_run` 仍仅持有 `SELECT, INSERT, UPDATE`（严禁 DELETE / TRUNCATE）；
--     - 末尾 `DO $$` 自检表持久性、新列类型、约束校验状态、违禁列与全角色权限矩阵。

BEGIN;

SET LOCAL lock_timeout = '5s';
-- 生产 628 万行主表位于机械盘且容器内存上限 2 GB，VALIDATE CONSTRAINT 与建部分索引各顺序扫一遍堆表
-- （每遍约 26~53 秒，全程约 1~2 分钟），30 秒可能超时；带迁移换版窗口（gctl step2b）已先停 API/Worker
-- 并等待其他连接断开，放宽至 15min 仅作用于本事务（SET LOCAL），无在线流量影响。
SET LOCAL statement_timeout = '15min';

-- 预检：确认前置 P0 PR-2 schema/表/角色已就绪，且目标表与目标列尚未存在（防手工漂移静默叠加）
DO $$
BEGIN
  IF to_regnamespace('patent') IS NULL
     OR to_regclass('patent.publication') IS NULL
     OR to_regclass('patent.sync_run') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'patent_import_writer')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')
  THEN
    RAISE EXCEPTION 'PATENT_SCHEMA_PREREQUISITES_MISSING'
      USING ERRCODE = 'P0001';
  END IF;

  IF to_regclass('patent.publication_research') IS NOT NULL THEN
    RAISE EXCEPTION 'PATENT_PUBLICATION_RESEARCH_ALREADY_EXISTS'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_attribute a
    WHERE a.attrelid = 'patent.publication'::regclass
      AND NOT a.attisdropped
      AND a.attname IN ('entity_status', 'pct_number')
  ) THEN
    RAISE EXCEPTION 'PATENT_PUBLICATION_STATUS_COLUMNS_ALREADY_EXIST'
      USING ERRCODE = 'P0001';
  END IF;
END
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. 扩展主表 patent.publication：新增 entity_status 与 pct_number 列及部分索引
--    （同一事务内已持 AccessExclusiveLock 直至 COMMIT，VALIDATE 与建部分索引各顺序扫堆表一遍）
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE patent.publication
  ADD COLUMN entity_status VARCHAR(32),
  ADD COLUMN pct_number VARCHAR(32);

ALTER TABLE patent.publication
  ADD CONSTRAINT publication_status_pct_chk
  CHECK (
    (
      entity_status IS NULL
      OR (
        btrim(entity_status) <> ''
        AND entity_status = lower(btrim(entity_status))
      )
    )
    AND (
      pct_number IS NULL
      OR (
        btrim(pct_number) <> ''
        AND pct_number = upper(btrim(pct_number))
      )
    )
  ) NOT VALID;

ALTER TABLE patent.publication
  VALIDATE CONSTRAINT publication_status_pct_chk;

CREATE INDEX publication_pct_number_idx
  ON patent.publication (pct_number)
  WHERE pct_number IS NOT NULL;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. 新建 1:1 UNLOGGED 副表 patent.publication_research（仅存 top_terms 与 similar）
--    数组元素个数与非空/非 NULL 由下方 CHECK 强约束；单元素字符长度上限与去重由增量 PR-2 导入器保证。
-- ─────────────────────────────────────────────────────────────────────────────
CREATE UNLOGGED TABLE patent.publication_research (
  publication_number TEXT PRIMARY KEY,
  top_terms TEXT[] NOT NULL DEFAULT '{}'::text[],
  similar_pub_numbers TEXT[] NOT NULL DEFAULT '{}'::text[],
  source_last_modified_ms BIGINT,
  license VARCHAR(32) NOT NULL DEFAULT 'CC-BY-4.0',
  synced_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE patent.publication_research
  ADD CONSTRAINT publication_research_fields_chk
  CHECK (
    btrim(publication_number) <> ''
    AND publication_number !~ '^cache:'
    AND (cardinality(top_terms) = 0 OR array_ndims(top_terms) = 1)
    AND cardinality(top_terms) <= 16
    AND array_position(top_terms, '') IS NULL
    AND array_position(top_terms, NULL) IS NULL
    AND (cardinality(similar_pub_numbers) = 0 OR array_ndims(similar_pub_numbers) = 1)
    AND cardinality(similar_pub_numbers) <= 10
    AND array_position(similar_pub_numbers, '') IS NULL
    AND array_position(similar_pub_numbers, NULL) IS NULL
    AND (source_last_modified_ms IS NULL OR source_last_modified_ms >= 0)
    AND license = 'CC-BY-4.0'
  ) NOT VALID;

ALTER TABLE patent.publication_research
  VALIDATE CONSTRAINT publication_research_fields_chk;

CREATE INDEX publication_research_top_terms_gin_idx
  ON patent.publication_research USING gin (top_terms);

CREATE INDEX publication_research_similar_pubs_gin_idx
  ON patent.publication_research USING gin (similar_pub_numbers);

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. 演进 patent.sync_run 约束（持有 AccessExclusiveLock 直至 COMMIT；先校验新约束通过存量行再删旧约束）
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE patent.sync_run
  ADD CONSTRAINT sync_run_job_status_v2_chk
  CHECK (
    job_kind IN (
      'DRY_RUN_PROBE',
      'INITIAL_FULL',
      'MONTHLY_INCREMENTAL',
      'BENCHMARK_ANCHOR_INIT',
      'PARQUET_REBUILD',
      'RESEARCH_SYNC',
      'COLUMN_BACKFILL'
    )
    AND target_scope IN (
      'all',
      'publication',
      'citation_edge',
      'benchmark_anchor',
      'abstract_probe',
      'publication_research',
      'publication_status_backfill'
    )
    AND billing_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
    AND status IN (
      'DRY_RUN_RECORDED',
      'RUNNING',
      'REBUILDING',
      'SUCCEEDED',
      'FAILED',
      'HALTED_BUDGET_GUARD'
    )
    AND (
      NOT (status = 'REBUILDING' OR job_kind IN ('INITIAL_FULL', 'PARQUET_REBUILD'))
      OR clears_unlogged_data = true
    )
    AND NOT (
      job_kind IN ('RESEARCH_SYNC', 'COLUMN_BACKFILL')
      AND clears_unlogged_data = true
    )
    AND (job_kind <> 'RESEARCH_SYNC' OR target_scope = 'publication_research')
    AND (job_kind <> 'COLUMN_BACKFILL' OR target_scope = 'publication_status_backfill')
    AND (
      target_scope <> 'publication_research'
      OR job_kind IN ('DRY_RUN_PROBE', 'RESEARCH_SYNC')
    )
    AND (
      target_scope <> 'publication_status_backfill'
      OR job_kind IN ('DRY_RUN_PROBE', 'COLUMN_BACKFILL')
    )
    AND executed_by ~ '^[a-z0-9_.:-]{1,64}$'
  ) NOT VALID;

ALTER TABLE patent.sync_run
  VALIDATE CONSTRAINT sync_run_job_status_v2_chk;

ALTER TABLE patent.sync_run
  DROP CONSTRAINT sync_run_job_status_chk;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. 显式权限收口与授予（严禁执行 ALTER DEFAULT PRIVILEGES）
-- ─────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON TABLE patent.publication_research FROM PUBLIC;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['app_user', 'execution_budget_platform_writer', 'platform_writer']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE patent.publication_research FROM %I', r);
    END IF;
  END LOOP;
END
$$;

GRANT SELECT ON TABLE
  patent.publication,
  patent.publication_research
TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  patent.publication_research
TO patent_import_writer;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. 结构、持久性与全角色权限自检
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  schema_oid OID := 'patent'::regnamespace;
  schema_owner_oid OID;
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
  deferred_translation_col_count INTEGER;
  new_pub_col_count INTEGER;
BEGIN
  SELECT n.nspowner INTO STRICT schema_owner_oid
  FROM pg_namespace n
  WHERE n.oid = schema_oid;

  SELECT r.oid INTO STRICT writer_oid
  FROM pg_roles r
  WHERE r.rolname = 'patent_import_writer';

  SELECT r.oid INTO STRICT app_user_oid
  FROM pg_roles r
  WHERE r.rolname = 'app_user';

  -- 5.1 校验事务内 SET LOCAL statement_timeout = '15min' 与 lock_timeout = '5s' 生效
  IF current_setting('statement_timeout') <> '15min'
     OR current_setting('lock_timeout') <> '5s'
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_TIMEOUT_SETTING_MISMATCH: statement_timeout=% lock_timeout=%',
      current_setting('statement_timeout'), current_setting('lock_timeout')
      USING ERRCODE = 'P0001';
  END IF;

  -- 5.2 校验 patent.publication 新增两列已就绪且 app_user 可读不可写
  SELECT count(*)::int INTO new_pub_col_count
  FROM pg_attribute a
  WHERE a.attrelid = 'patent.publication'::regclass
    AND NOT a.attisdropped
    AND a.attname IN ('entity_status', 'pct_number');
  IF new_pub_col_count <> 2 THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_NEW_PUBLICATION_COLUMNS_MISSING: count=%', new_pub_col_count
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT has_column_privilege(app_user_oid, 'patent.publication'::regclass, 'entity_status', 'SELECT')
     OR NOT has_column_privilege(app_user_oid, 'patent.publication'::regclass, 'pct_number', 'SELECT')
     OR has_column_privilege(app_user_oid, 'patent.publication'::regclass, 'entity_status', 'UPDATE')
     OR has_column_privilege(app_user_oid, 'patent.publication'::regclass, 'pct_number', 'UPDATE')
  THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_NEW_PUBLICATION_COLUMN_PRIVILEGE_MISMATCH'
      USING ERRCODE = 'P0001';
  END IF;

  -- 5.3 校验全部约束均已 VALIDATE，无违禁租户/住址/邮箱列，且首批未误建暂缓英译列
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

  SELECT count(*)::int INTO deferred_translation_col_count
  FROM pg_attribute a
  WHERE a.attrelid = 'patent.publication_research'::regclass
    AND NOT a.attisdropped
    AND a.attnum > 0
    AND a.attname ~* '(title_translated|abstract_translated|title_en|abstract_en)';
  IF deferred_translation_col_count > 0 THEN
    RAISE EXCEPTION 'PATENT_SELF_CHECK_DEFERRED_TRANSLATION_COLUMNS_PRESENT'
      USING ERRCODE = 'P0001';
  END IF;

  -- 5.4 校验 9 张表持久性（8 张 UNLOGGED + 1 张 LOGGED sync_run）与读写权限矩阵
  FOR tbl_spec IN
    SELECT * FROM (VALUES
      ('patent.publication',          'u'::"char"),
      ('patent.publication_assignee', 'u'::"char"),
      ('patent.publication_inventor', 'u'::"char"),
      ('patent.publication_research', 'u'::"char"),
      ('patent.assignee_dict',        'u'::"char"),
      ('patent.citation_edge',        'u'::"char"),
      ('patent.benchmark_anchor',     'u'::"char"),
      ('patent.data_generation',      'u'::"char"),
      ('patent.sync_run',             'p'::"char")
    ) AS s(tbl_name, expected_persistence)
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

  -- 5.5 校验 patent_import_writer 对副表具备完整写/TRUNCATE 权限，对 sync_run 仍严禁 DELETE/TRUNCATE
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
  LOOP
    IF NOT has_table_privilege(writer_oid, 'patent.publication_research'::regclass, priv) THEN
      RAISE EXCEPTION 'PATENT_SELF_CHECK_WRITER_MISSING_RESEARCH_PRIV: priv=%', priv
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
