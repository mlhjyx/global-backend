BEGIN;
SET LOCAL lock_timeout = '5s';

-- Every insert into the old revocation ledger also marked its authority. Keep
-- the denial even if any historical row has a missing mark.
UPDATE public.execution_budget_authority authority
SET revoked_at = revocation.revoked_at
FROM public.execution_budget_authority_revocation revocation
WHERE authority.id = revocation.authority_id
  AND authority.scope_key = revocation.scope_key
  AND authority.revoked_at IS NULL;

-- Edit only the obsolete checks in the existing routines. CREATE OR REPLACE
-- retains their owner, ACL, SECURITY DEFINER and pinned search_path.
DO $retire_revocation$
DECLARE
  change record;
  definition text;
BEGIN
  FOR change IN
    SELECT * FROM (VALUES
      (
        'public._governed_relation_assert_operation_v1(uuid,uuid,uuid,uuid,integer,character,character)',
        $old$  LEFT JOIN public.execution_budget_authority_revocation revocation
    ON revocation.scope_key = authority.scope_key
   AND revocation.authority_id = authority.id
$old$, ''
      ), (
        'public._governed_relation_assert_operation_v1(uuid,uuid,uuid,uuid,integer,character,character)',
        $old$    AND revocation.authority_id IS NULL
$old$, ''
      ), (
        'public._governed_relation_assert_operation_v1(uuid,uuid,uuid,uuid,integer,character,character)',
        $old$  PERFORM 1 FROM public.execution_budget_authority_revocation revocation
  WHERE revocation.scope_key = p_workspace_id::text
    AND revocation.authority_id = p_authority_id;
  IF FOUND THEN
    RAISE EXCEPTION 'GOVERNED_SUBJECT_AUTHORITY_REVOKED' USING ERRCODE = 'P0001';
  END IF;
$old$, ''
      ), (
        'public._governed_relation_lock_operation_v1(uuid,uuid,uuid,uuid,integer,character,character)',
        $old$  PERFORM 1 FROM public.execution_budget_authority_revocation revocation
  WHERE revocation.scope_key = authority.scope_key
    AND revocation.authority_id = authority.id;
  IF FOUND THEN
    RAISE EXCEPTION 'GOVERNED_SUBJECT_AUTHORITY_REVOKED' USING ERRCODE = 'P0001';
  END IF;
$old$, ''
      ), (
        'public.assert_discovery_query_authorization_v1(uuid,uuid,uuid,text,integer,character)',
        $old$IF NOT FOUND OR EXISTS(SELECT 1 FROM public.execution_budget_authority_revocation revocation
      WHERE revocation.scope_key=p_workspace_id::text
        AND revocation.authority_id=p_authority_id)
  THEN$old$, 'IF NOT FOUND THEN'
      ), (
        'public.attest_discovery_query_authorization_v1(uuid,uuid,text,character)',
        $old$  LEFT JOIN public.execution_budget_authority_revocation revocation
    ON revocation.scope_key=authority.scope_key AND revocation.authority_id=authority.id
$old$, ''
      ), (
        'public.attest_discovery_query_authorization_v1(uuid,uuid,text,character)',
        ' AND revocation.authority_id IS NULL', ''
      ), (
        'public.attest_authorized_tool_budget_v1(text,uuid,text)',
        $old$ OR EXISTS (
    SELECT 1
    FROM "execution_budget_authority_revocation" revocation
    WHERE revocation."scope_key" = authority."scope_key"
      AND revocation."authority_id" = authority."id"
  )$old$, ''
      ), (
        'public.open_authorized_tool_budget_v1(text,uuid,text,boolean)',
        $old$ OR EXISTS (
    SELECT 1
    FROM "execution_budget_authority_revocation" revocation
    WHERE revocation."scope_key" = authority."scope_key"
      AND revocation."authority_id" = authority."id"
  )$old$, ''
      )
    ) AS replacements(signature, obsolete, replacement)
  LOOP
    definition := pg_get_functiondef(change.signature::regprocedure);
    IF position(change.obsolete IN definition) = 0 THEN
      RAISE EXCEPTION 'Unexpected definition for %', change.signature;
    END IF;
    EXECUTE replace(definition, change.obsolete, change.replacement);
  END LOOP;
END
$retire_revocation$;

DO $retire_purge_statements$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  change record;
  obsolete text;
BEGIN
  FOR change IN
    SELECT * FROM (VALUES
      ('execution_budget_authority_revocation', '"scope_key" = p_workspace_id::text'),
      ('site_build_spend_reconciliation', '"workspace_id" = p_workspace_id'),
      ('site_build_spend', '"workspace_id" = p_workspace_id'),
      ('site_build_budget_grant', '"workspace_id" = p_workspace_id'),
      ('site_build_budget', '"workspace_id" = p_workspace_id')
    ) AS tables(table_name, workspace_filter)
  LOOP
    obsolete := format($sql$  DELETE FROM public.%s WHERE %s;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object(%L, v_rows); END IF;
$sql$, '"' || change.table_name || '"', change.workspace_filter, change.table_name);
    IF position(obsolete IN definition) = 0 THEN
      RAISE EXCEPTION 'Unexpected workspace purge statement for %', change.table_name;
    END IF;
    definition := replace(definition, obsolete, '');
  END LOOP;
  EXECUTE definition;
END
$retire_purge_statements$;

DROP TABLE public.execution_budget_authority_revocation RESTRICT;
DROP FUNCTION public.mark_execution_budget_authority_revoked() RESTRICT;

ALTER TABLE public.site_build_provider_wire_attempt
  DROP CONSTRAINT site_build_provider_wire_spend_scope_fkey;

DROP FUNCTION
  public.allocate_site_build_provider_wire_v1(uuid,uuid,uuid,varchar,uuid,varchar,varchar,varchar),
  public.begin_site_build_provider_wire_v1(uuid,uuid,uuid),
  public.create_site_build_budget_from_grant(uuid,uuid),
  public.disable_site_build_paid_calls(uuid,uuid,text),
  public.lock_site_build_budget_for_publication(uuid,uuid),
  public.reconcile_site_build_spend(uuid,uuid),
  public.reconcile_site_build_spend_legacy_20260904(uuid,uuid),
  public.reserve_site_build_model_spend_v1(uuid,uuid,uuid,uuid,varchar,text,text,bigint,jsonb,varchar,varchar,varchar,varchar,varchar,varchar,integer,integer,integer,integer,integer,bigint,varchar,varchar,varchar,bigint,bigint,bigint),
  public.reserve_site_build_spend(uuid,uuid,uuid,uuid,varchar,text,text,text,bigint,jsonb),
  public.reserve_site_build_spend_legacy_20260904(uuid,uuid,uuid,uuid,varchar,text,text,text,bigint,jsonb),
  public.settle_site_build_spend(uuid,uuid,varchar,uuid,text,bigint,text,bigint,bigint,bigint,integer,integer,integer,jsonb,jsonb,text),
  public.settle_site_build_spend_legacy_20260719(uuid,uuid,varchar,uuid,text,bigint,text,bigint,bigint,bigint,integer,integer,integer,jsonb,jsonb,text),
  public.settle_unknown_site_build_spend(uuid,uuid,varchar,uuid,bigint,integer,integer,integer,jsonb,text,text)
RESTRICT;

DROP TABLE
  public.site_build_spend_reconciliation,
  public.site_build_spend,
  public.site_build_budget_grant,
  public.site_build_budget
RESTRICT;

DROP FUNCTION
  public.enforce_site_build_budget_grant_consumption(),
  public.enforce_site_build_spend_grant(),
  public.guard_site_build_provider_spend_settlement_v1()
RESTRICT;

DROP TYPE public.site_build_spend_reconciliation_status RESTRICT;

COMMIT;
