BEGIN;
SET LOCAL lock_timeout = '5s';

-- ContactPoint.value is deterministic per workspace and key generation.
-- Expose only a representative row ID for grouping within this snapshot.
-- A mixed key generation cannot prove whether two ciphertexts mean one address.
CREATE VIEW public.measurement_email_identity_v1
  WITH (security_invoker = true, security_barrier = true) AS
WITH points AS (
  SELECT workspace_id, id, value,
    CASE WHEN value ~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+={0,2}$'
         THEN split_part(value, ':', 3) END AS generation
  FROM public.contact_point WHERE type = 'email'
)
SELECT workspace_id, id AS contact_point_id,
  CASE WHEN bool_and(generation IS NOT NULL) OVER tenant
            AND min(generation) OVER tenant = max(generation) OVER tenant
       THEN min(id::text) OVER (PARTITION BY workspace_id, value)
  END AS email_key
FROM points
WINDOW tenant AS (PARTITION BY workspace_id);

REVOKE ALL ON public.measurement_email_identity_v1 FROM PUBLIC, app_user;
GRANT SELECT ON public.measurement_email_identity_v1 TO runtime_customer_worker_ops;
COMMIT;
