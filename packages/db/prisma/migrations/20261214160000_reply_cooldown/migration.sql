SET lock_timeout = '5s';
CREATE TABLE outreach_reply_cooldown (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE CASCADE ON UPDATE CASCADE,
  address_key char(64) NOT NULL,
  until timestamptz(3) NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL
);
CREATE UNIQUE INDEX outreach_reply_cooldown_workspace_id_address_key_key
  ON outreach_reply_cooldown(workspace_id, address_key);
ALTER TABLE outreach_reply_cooldown ENABLE ROW LEVEL SECURITY;
ALTER TABLE outreach_reply_cooldown FORCE ROW LEVEL SECURITY;
CREATE POLICY outreach_reply_cooldown_tenant ON outreach_reply_cooldown TO app_user
  USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
GRANT SELECT, INSERT, UPDATE ON outreach_reply_cooldown TO app_user;

DO $update_purge$
DECLARE
  definition text := pg_get_functiondef('public.purge_workspace_tenant_data_v1(uuid)'::regprocedure);
  anchor text := '  DELETE FROM public."company_profile" WHERE "workspace_id" = p_workspace_id;';
BEGIN
  IF position('DELETE FROM public."outreach_reply_cooldown"' IN definition) > 0 THEN
    RETURN;
  END IF;
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'OUTREACH_REPLY_COOLDOWN_PURGE_ANCHOR_MISMATCH';
  END IF;
  EXECUTE replace(definition, anchor, $steps$  DELETE FROM public."outreach_reply_cooldown" WHERE "workspace_id" = p_workspace_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT; IF v_rows > 0 THEN v_counts := v_counts || jsonb_build_object('outreach_reply_cooldown', v_rows); END IF;

$steps$ || anchor);
END
$update_purge$;

RESET lock_timeout;
