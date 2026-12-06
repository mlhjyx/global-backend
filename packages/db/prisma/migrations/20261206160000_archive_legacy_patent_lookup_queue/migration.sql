-- P0 PR-1（2026-12-06）：归档 418 条遗留专利排队并下线发明人联系人源
--  1) 对 public.patent_lookup_request 两步走新增状态约束（NOT VALID -> VALIDATE），将存量 PENDING
--     归档为 ARCHIVED_LEGACY，原样保留 first_requested_at / last_requested_at / anchor / sample_name；
--  2) 收回 public.enqueue_patent_lookup_v1 的 EXECUTE 权限，并收回非属主角色在四张旧专利表上的
--     写权限（保留表结构与 app_user SELECT 权限以兼容 E5 DSR 与整空间清理），末尾做权限自检；
--  3) 将 public.data_provider(key='google_patents') 显式置为 DISABLED，同步将
--     public.source_policy(domain='bigquery.googleapis.com') 的 personal_data 统一为 false，
--     并把 public.source_compliance_matrix(source_key='google_patents') 的 approved_at 置空、更新退役备注。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public."patent_lookup_request"
  ADD CONSTRAINT "patent_lookup_request_status_check"
  CHECK ("status" IN ('PENDING', 'CACHED', 'EMPTY', 'ARCHIVED_LEGACY'))
  NOT VALID;

REVOKE ALL ON FUNCTION public.enqueue_patent_lookup_v1(TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, app_user, execution_budget_platform_writer;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  public."patent_lookup_request",
  public."patent_inventor_cache",
  public."patent_cache_refresh_audit",
  public."patent_inventor_tombstone"
FROM PUBLIC, app_user, execution_budget_platform_writer;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_writer') THEN
    REVOKE ALL ON FUNCTION public.enqueue_patent_lookup_v1(TEXT, TEXT, TEXT, TEXT)
      FROM platform_writer;
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
      public."patent_lookup_request",
      public."patent_inventor_cache",
      public."patent_cache_refresh_audit",
      public."patent_inventor_tombstone"
    FROM platform_writer;
  END IF;
END
$$;

UPDATE public."patent_lookup_request"
SET "status" = 'ARCHIVED_LEGACY'
WHERE "status" = 'PENDING';

INSERT INTO public."data_provider" ("id", "key", "class", "status", "cost_per_call_cents")
VALUES (gen_random_uuid(), 'google_patents', 'contact_discovery', 'DISABLED', 0)
ON CONFLICT ("key") DO UPDATE
  SET "status" = 'DISABLED'
  WHERE public."data_provider"."status" <> 'DISABLED';

INSERT INTO public."source_policy" (
  "id",
  "domain",
  "source_type",
  "access_mode",
  "robots_status",
  "terms_status",
  "personal_data",
  "allowed_purpose",
  "retention_days",
  "review_status",
  "notes",
  "updated_at"
)
VALUES (
  gen_random_uuid(),
  'bigquery.googleapis.com',
  'patent_registry',
  'api',
  'ALLOWS',
  'REVIEWED_OK',
  false,
  '["discovery", "enrichment"]'::jsonb,
  365,
  'APPROVED',
  'BigQuery Google Patents Public Data（bigquery.googleapis.com；patents-public-data.patents.publications，IFI CLAIMS 谐调，CC BY 4.0 署名义务）。旧发明人联系人源与 google_patents.search 工具已在 P0 PR-1 退役下线（data_provider.google_patents=DISABLED）；企业级专利著录项与引证子集仅走受控离线抽取（零自然人姓名与私人住址）。',
  CURRENT_TIMESTAMP
)
ON CONFLICT ("domain") DO UPDATE
  SET "personal_data" = false,
      "notes" = EXCLUDED."notes",
      "updated_at" = CURRENT_TIMESTAMP;

UPDATE public."source_compliance_matrix"
SET "approved_at" = NULL,
    "notes" = '发明人源已退役停用（2026-12-06，P0 PR-1）：专利发明人不再作为联系人或冷邮件收件人，存量 PENDING 排队已归档为 ARCHIVED_LEGACY，enqueue_patent_lookup_v1 已收回执行权限，google_patents.search 已从 ToolBroker 摘除；四张旧表仅保留结构兼容 DSR 擦除，物理删表留待波次 6。',
    "updated_at" = CURRENT_TIMESTAMP
WHERE "source_key" = 'google_patents';

-- 权限自检：断言 app_user、execution_budget_platform_writer 及任何非属主/非超管角色在四张旧专利表上
-- 无任何表级或列级写权限，app_user 保留三张兼容表的 SELECT，且 enqueue_patent_lookup_v1 对非属主不可执行。
DO $$
DECLARE
  tbl TEXT;
  tbl_oid OID;
  tbl_owner OID;
  fn_oid OID := 'public.enqueue_patent_lookup_v1(text,text,text,text)'::regprocedure;
  fn_owner OID;
  role_rec RECORD;
  priv TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.patent_inventor_cache',
    'public.patent_inventor_tombstone',
    'public.patent_lookup_request'
  ]
  LOOP
    IF NOT has_table_privilege('app_user', tbl, 'SELECT') THEN
      RAISE EXCEPTION 'APP_USER_MISSING_SELECT_ON_LEGACY_PATENT_TABLE: %', tbl
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  FOREACH tbl IN ARRAY ARRAY[
    'public.patent_lookup_request',
    'public.patent_inventor_cache',
    'public.patent_cache_refresh_audit',
    'public.patent_inventor_tombstone'
  ]
  LOOP
    tbl_oid := tbl::regclass;
    SELECT c.relowner INTO STRICT tbl_owner FROM pg_class c WHERE c.oid = tbl_oid;

    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
    LOOP
      IF has_table_privilege('public', tbl_oid, priv) THEN
        RAISE EXCEPTION 'LEGACY_PATENT_PUBLIC_WRITE_PRIVILEGE_PRESENT: table=% priv=%', tbl, priv
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;

    IF has_any_column_privilege('public', tbl_oid, 'INSERT')
       OR has_any_column_privilege('public', tbl_oid, 'UPDATE')
    THEN
      RAISE EXCEPTION 'LEGACY_PATENT_PUBLIC_COLUMN_WRITE_PRIVILEGE_PRESENT: table=%', tbl
        USING ERRCODE = 'P0001';
    END IF;

    FOR role_rec IN
      SELECT r.oid, r.rolname
      FROM pg_roles r
      WHERE NOT r.rolsuper
        AND r.rolname !~ '^pg_'
        AND r.oid <> tbl_owner
      ORDER BY r.rolname
    LOOP
      FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
      LOOP
        IF has_table_privilege(role_rec.oid, tbl_oid, priv) THEN
          RAISE EXCEPTION 'LEGACY_PATENT_TABLE_WRITE_PRIVILEGE_PRESENT: role=% table=% priv=%',
            role_rec.rolname, tbl, priv
            USING ERRCODE = 'P0001';
        END IF;
      END LOOP;

      IF has_any_column_privilege(role_rec.oid, tbl_oid, 'INSERT')
         OR has_any_column_privilege(role_rec.oid, tbl_oid, 'UPDATE')
      THEN
        RAISE EXCEPTION 'LEGACY_PATENT_COLUMN_WRITE_PRIVILEGE_PRESENT: role=% table=%',
          role_rec.rolname, tbl
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
  END LOOP;

  SELECT p.proowner INTO STRICT fn_owner FROM pg_proc p WHERE p.oid = fn_oid;

  IF has_function_privilege('public', fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'LEGACY_PATENT_ENQUEUE_PUBLIC_EXECUTE_PRESENT'
      USING ERRCODE = 'P0001';
  END IF;

  FOR role_rec IN
    SELECT r.oid, r.rolname
    FROM pg_roles r
    WHERE NOT r.rolsuper
      AND r.rolname !~ '^pg_'
      AND r.oid <> fn_owner
    ORDER BY r.rolname
  LOOP
    IF has_function_privilege(role_rec.oid, fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'LEGACY_PATENT_ENQUEUE_EXECUTE_PRIVILEGE_PRESENT: role=%',
        role_rec.rolname
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END
$$;

COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public."patent_lookup_request"
  VALIDATE CONSTRAINT "patent_lookup_request_status_check";

COMMIT;
