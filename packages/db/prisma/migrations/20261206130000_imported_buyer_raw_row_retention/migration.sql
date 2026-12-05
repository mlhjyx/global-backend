BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.imported_buyer
  ALTER COLUMN raw_row DROP NOT NULL,
  ADD CONSTRAINT imported_buyer_raw_row_fields_check CHECK (
    CASE
      WHEN raw_row IS NULL THEN true
      WHEN jsonb_typeof(raw_row) = 'object' THEN
        (raw_row - ARRAY['company', 'country', 'industry', 'website']::text[]) = '{}'::jsonb
      ELSE false
    END
  );

-- The worker can clear an expired batch and see its counts without table privileges.
CREATE FUNCTION public.clear_expired_imported_buyer_raw_rows_v1(
  p_retention_days integer,
  p_limit integer
)
RETURNS TABLE (workspace_id uuid, cleared integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- 只允许客户 Worker 运维登录直接调用；属主、应用角色和 SET ROLE 一律拒绝。
  IF current_setting('role', true) IS DISTINCT FROM 'none'
     OR session_user IN ('global', 'app_user', 'postgres')
     OR NOT pg_catalog.pg_has_role(session_user, 'runtime_customer_worker_ops', 'MEMBER') THEN
    RAISE EXCEPTION 'IMPORTED_BUYER_RETENTION_DENIED' USING ERRCODE = '42501';
  END IF;

  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 1 AND 3650
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 256
  THEN
    RAISE EXCEPTION 'IMPORTED_BUYER_RETENTION_ARGUMENTS_INVALID' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH due AS (
    SELECT buyer.id
    FROM public.imported_buyer AS buyer
    WHERE buyer.raw_row IS NOT NULL
      AND buyer.created_at <= statement_timestamp() - p_retention_days * interval '24 hours'
    ORDER BY buyer.created_at, buyer.id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ), updated AS (
    UPDATE public.imported_buyer AS buyer
    SET raw_row = NULL
    FROM due
    WHERE buyer.id = due.id
    RETURNING buyer.workspace_id
  )
  SELECT updated.workspace_id, count(*)::integer
  FROM updated
  GROUP BY updated.workspace_id;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_expired_imported_buyer_raw_rows_v1(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clear_expired_imported_buyer_raw_rows_v1(integer, integer)
  TO runtime_customer_worker_ops;

COMMIT;
