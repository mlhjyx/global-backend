#!/usr/bin/env bash
set -euo pipefail

# Verifies that runtime service principals connect cleanly with exact
# NOSUPERUSER/NOBYPASSRLS/single-group-membership invariants and that
# app_user has zero write/delete/truncate privileges on the 16 public + up to 10 patent
# un-RLS'd platform tables (gracefully reporting skip when run pre-migration).

for var in OUTBOX_RELAY_DATABASE_URL MEMORY_OUTBOX_DATABASE_URL CUSTOMER_WORKER_OPS_DATABASE_URL; do
  if [[ -z "${!var:-}" ]]; then
    echo "${var} is required" >&2
    exit 1
  fi
done

run_psql_from_env() {
  local env_name="$1"
  shift
  local parsed
  parsed="$(node - "$env_name" <<'NODE'
const value = process.env[process.argv[2]];
let url;
try { url = new URL(value); } catch { process.exit(1); }
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password || !url.pathname) process.exit(1);
const fields = {
  PGHOST: url.hostname,
  PGPORT: url.port || '5432',
  PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password),
};
for (const [key, field] of Object.entries(fields)) {
  if (!field || /[\0\r\n]/.test(field)) process.exit(1);
  process.stdout.write(`${key}=${field}\n`);
}
NODE
)" || { echo "${env_name} is invalid" >&2; exit 1; }
  (
    while IFS= read -r line; do
      [[ "${line}" =~ ^PG(HOST|PORT|DATABASE|USER|PASSWORD)= ]] || exit 1
      export "${line}"
    done <<< "${parsed}"
    psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 "$@" >/dev/null
  )
}

verify_one() {
  local label="$1"
  local expected_group="$2"

  run_psql_from_env "${label}" -v expected_group="${expected_group}" <<'SQL'
BEGIN;
SELECT set_config('global.expected_group', :'expected_group', true);
DO $$
DECLARE
  expected_group TEXT := current_setting('global.expected_group');
  principal pg_roles%ROWTYPE;
  memberships TEXT[];
BEGIN
  SELECT * INTO principal FROM pg_roles WHERE rolname = session_user;
  IF principal.oid IS NULL THEN
    RAISE EXCEPTION 'RUNTIME_PRINCIPAL_MISSING: %', session_user;
  END IF;
  IF current_user IS DISTINCT FROM session_user OR COALESCE(current_setting('role', true), '') IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'RUNTIME_PRINCIPAL_SET_ROLE_ACTIVE: % / %', current_user, session_user;
  END IF;
  IF NOT principal.rolcanlogin
     OR NOT principal.rolinherit
     OR principal.rolsuper
     OR principal.rolbypassrls
     OR principal.rolcreatedb
     OR principal.rolcreaterole
     OR principal.rolreplication
     OR session_user IN ('global', 'app_user', 'postgres')
  THEN
    RAISE EXCEPTION 'RUNTIME_PRINCIPAL_ATTRIBUTES_INVALID: %', session_user;
  END IF;

  SELECT COALESCE(array_agg(granted.rolname::text ORDER BY granted.rolname), ARRAY[]::text[])
  INTO memberships
  FROM pg_auth_members m
  JOIN pg_roles granted ON granted.oid = m.roleid
  WHERE m.member = principal.oid;

  IF memberships IS DISTINCT FROM ARRAY[expected_group]::text[] THEN
    RAISE EXCEPTION 'RUNTIME_PRINCIPAL_MEMBERSHIP_MISMATCH: expected [%], got [%]',
      expected_group, array_to_string(memberships, ',');
  END IF;
END $$;
ROLLBACK;
SQL
  echo "[verify-runtime-service-principals] ${label} (${expected_group}) ok"
}

verify_one "OUTBOX_RELAY_DATABASE_URL" "runtime_outbox_relay_worker"
verify_one "MEMORY_OUTBOX_DATABASE_URL" "runtime_memory_outbox_reader"
verify_one "CUSTOMER_WORKER_OPS_DATABASE_URL" "runtime_customer_worker_ops"

if [[ -n "${APP_DATABASE_URL:-}" ]]; then
  run_psql_from_env "APP_DATABASE_URL" <<'SQL'
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.monitored_source',
    'public.outreach_global_suppression',
    'public.patent_inventor_cache',
    'public.patent_inventor_tombstone',
    'public.patent_lookup_request',
    'public.signal_ingest',
    'public.source_channel',
    'public.source_channel_health_event',
    'public.source_channel_probe',
    'public.source_channel_record',
    'public.source_channel_run',
    'public.source_entity',
    'public.source_entity_change',
    'public.source_fetch',
    'public.source_signal',
    'public.term_alias'
  ]
  LOOP
    IF has_table_privilege(current_user, tbl, 'INSERT')
       OR has_table_privilege(current_user, tbl, 'UPDATE')
       OR has_table_privilege(current_user, tbl, 'DELETE')
       OR has_table_privilege(current_user, tbl, 'TRUNCATE')
       OR has_any_column_privilege(current_user, tbl, 'INSERT')
       OR has_any_column_privilege(current_user, tbl, 'UPDATE')
    THEN
      RAISE EXCEPTION 'APP_USER_FORBIDDEN_WRITE_PRIVILEGE: %', tbl;
    END IF;
  END LOOP;
END $$;
SQL

  patent_present="$(
    parsed="$(node - "APP_DATABASE_URL" <<'NODE'
const u = new URL(process.env[process.argv[2]]);
process.stdout.write(`PGHOST=${u.hostname}\nPGPORT=${u.port || '5432'}\nPGDATABASE=${decodeURIComponent(u.pathname.slice(1))}\nPGUSER=${decodeURIComponent(u.username)}\nPGPASSWORD=${decodeURIComponent(u.password)}\n`);
NODE
    )"
    while IFS= read -r line; do export "${line}"; done <<< "${parsed}"
    psql --no-psqlrc --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 \
      -c "SELECT CASE WHEN to_regnamespace('patent') IS NULL THEN 'absent' ELSE 'present' END;"
  )"

  if [[ "${patent_present}" == "absent" ]]; then
    echo "[verify-runtime-service-principals] app_user 16-table public write revocation ok (schema patent absent: pre-migration, skipped patent tables)"
  else
    run_psql_from_env "APP_DATABASE_URL" <<'SQL'
DO $$
DECLARE
  tbl_spec RECORD;
  tbl_oid OID;
  tbl_owner OID;
  actual_persistence "char";
  priv TEXT;
  role_rec RECORD;
  schema_owner_oid OID;
  writer_rec pg_roles%ROWTYPE;
  research_migration_applied BOOLEAN := false;
  recall_migration_applied BOOLEAN := false;
  logged_migration_applied BOOLEAN := false;
  require_logged BOOLEAN;
BEGIN
  SELECT n.nspowner INTO STRICT schema_owner_oid
  FROM pg_namespace n
  WHERE n.nspname = 'patent';

  IF has_schema_privilege(current_user, 'patent', 'CREATE') THEN
    RAISE EXCEPTION 'APP_USER_FORBIDDEN_SCHEMA_CREATE: patent';
  END IF;

  SELECT * INTO writer_rec
  FROM pg_roles
  WHERE rolname = 'patent_import_writer';

  IF writer_rec.oid IS NULL
     OR writer_rec.rolcanlogin
     OR writer_rec.rolsuper
     OR writer_rec.rolbypassrls
     OR writer_rec.rolcreatedb
     OR writer_rec.rolcreaterole
     OR writer_rec.rolreplication
     OR EXISTS (
       SELECT 1
       FROM pg_auth_members m
       JOIN pg_roles mem ON mem.oid = m.member
       WHERE m.roleid = writer_rec.oid
         AND m.member <> schema_owner_oid
         AND NOT mem.rolsuper
     )
     OR has_table_privilege(writer_rec.oid, 'patent.sync_run'::regclass, 'DELETE')
     OR has_table_privilege(writer_rec.oid, 'patent.sync_run'::regclass, 'TRUNCATE')
  THEN
    RAISE EXCEPTION 'PATENT_IMPORT_WRITER_POST_MIGRATION_DRIFT';
  END IF;

  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public._prisma_migrations
      WHERE migration_name = '20261206190000_patent_research_and_status_columns'
        AND finished_at IS NOT NULL
        AND rolled_back_at IS NULL
    ) INTO research_migration_applied;

    SELECT EXISTS (
      SELECT 1
      FROM public._prisma_migrations
      WHERE migration_name = '20261214040000_patent_corporate_recall_slice'
        AND finished_at IS NOT NULL
        AND rolled_back_at IS NULL
    ) INTO recall_migration_applied;

    SELECT EXISTS (
      SELECT 1
      FROM public._prisma_migrations
      WHERE migration_name = '20261215160000_patent_subset_logged'
        AND finished_at IS NOT NULL
        AND rolled_back_at IS NULL
    ) INTO logged_migration_applied;
  END IF;

  IF (research_migration_applied OR logged_migration_applied) AND to_regclass('patent.publication_research') IS NULL THEN
    RAISE EXCEPTION 'PATENT_PUBLICATION_RESEARCH_MISSING_POST_MIGRATION';
  END IF;

  IF (recall_migration_applied OR logged_migration_applied) AND to_regclass('patent.corporate_publication_recall') IS NULL THEN
    RAISE EXCEPTION 'PATENT_CORPORATE_PUBLICATION_RECALL_MISSING_POST_MIGRATION';
  END IF;

  FOR tbl_spec IN
    SELECT * FROM (VALUES
      ('patent.assignee_dict'),
      ('patent.benchmark_anchor'),
      ('patent.citation_edge'),
      ('patent.corporate_publication_recall'),
      ('patent.data_generation'),
      ('patent.publication'),
      ('patent.publication_assignee'),
      ('patent.publication_inventor'),
      ('patent.publication_research'),
      ('patent.sync_run')
    ) AS s(tbl_name)
    WHERE (s.tbl_name <> 'patent.publication_research'
           OR to_regclass('patent.publication_research') IS NOT NULL)
      AND (s.tbl_name <> 'patent.corporate_publication_recall'
           OR to_regclass('patent.corporate_publication_recall') IS NOT NULL)
  LOOP
    tbl_oid := tbl_spec.tbl_name::regclass;
    SELECT c.relowner, c.relpersistence
    INTO STRICT tbl_owner, actual_persistence
    FROM pg_class c
    WHERE c.oid = tbl_oid;

    -- 迁移登记完成前允许逐表手工转换，sync_run 始终必须持久化。
    require_logged := logged_migration_applied OR tbl_spec.tbl_name = 'patent.sync_run';
    IF actual_persistence NOT IN ('u', 'p') OR (require_logged AND actual_persistence <> 'p') THEN
      RAISE EXCEPTION 'PATENT_TABLE_PERSISTENCE_DRIFT: table=% expected=% actual=%',
        tbl_spec.tbl_name, CASE WHEN require_logged THEN 'p' ELSE 'u or p' END, actual_persistence;
    END IF;

    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    LOOP
      IF has_table_privilege('public', tbl_oid, priv) THEN
        RAISE EXCEPTION 'PUBLIC_FORBIDDEN_PATENT_PRIVILEGE: table=% priv=%',
          tbl_spec.tbl_name, priv;
      END IF;
    END LOOP;

    IF has_any_column_privilege('public', tbl_oid, 'SELECT')
       OR has_any_column_privilege('public', tbl_oid, 'INSERT')
       OR has_any_column_privilege('public', tbl_oid, 'UPDATE')
    THEN
      RAISE EXCEPTION 'PUBLIC_FORBIDDEN_PATENT_COLUMN_PRIVILEGE: table=%', tbl_spec.tbl_name;
    END IF;

    IF has_table_privilege(current_user, tbl_oid, 'INSERT')
       OR has_table_privilege(current_user, tbl_oid, 'UPDATE')
       OR has_table_privilege(current_user, tbl_oid, 'DELETE')
       OR has_table_privilege(current_user, tbl_oid, 'TRUNCATE')
       OR has_any_column_privilege(current_user, tbl_oid, 'INSERT')
       OR has_any_column_privilege(current_user, tbl_oid, 'UPDATE')
    THEN
      RAISE EXCEPTION 'APP_USER_FORBIDDEN_WRITE_PRIVILEGE: %', tbl_spec.tbl_name;
    END IF;

    IF NOT has_table_privilege(current_user, tbl_oid, 'SELECT') THEN
      RAISE EXCEPTION 'APP_USER_MISSING_PATENT_SELECT_PRIVILEGE: %', tbl_spec.tbl_name;
    END IF;

    FOR role_rec IN
      SELECT r.oid, r.rolname
      FROM pg_roles r
      WHERE NOT r.rolsuper
        AND r.rolname !~ '^pg_'
        AND r.oid <> tbl_owner
        AND r.oid <> writer_rec.oid
      ORDER BY r.rolname
    LOOP
      FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
      LOOP
        IF has_table_privilege(role_rec.oid, tbl_oid, priv) THEN
          RAISE EXCEPTION 'PATENT_FORBIDDEN_ROLE_WRITE_PRIVILEGE: role=% table=% priv=%',
            role_rec.rolname, tbl_spec.tbl_name, priv;
        END IF;
      END LOOP;

      IF has_any_column_privilege(role_rec.oid, tbl_oid, 'INSERT')
         OR has_any_column_privilege(role_rec.oid, tbl_oid, 'UPDATE')
      THEN
        RAISE EXCEPTION 'PATENT_FORBIDDEN_ROLE_COLUMN_WRITE_PRIVILEGE: role=% table=%',
          role_rec.rolname, tbl_spec.tbl_name;
      END IF;
    END LOOP;
  END LOOP;
END $$;
SQL
    echo "[verify-runtime-service-principals] app_user public/patent write revocation, patent read-only, persistence, and role drift check ok"
  fi
fi
