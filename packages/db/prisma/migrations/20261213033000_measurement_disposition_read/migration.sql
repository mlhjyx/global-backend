SET lock_timeout = '2s';
GRANT SELECT (workspace_id, raw_record_id, effect)
  ON public.raw_source_governance_disposition TO runtime_customer_worker_ops;
CREATE POLICY raw_source_disposition_worker_restrictions
  ON public.raw_source_governance_disposition FOR SELECT TO runtime_customer_worker_ops
  USING (effect = 'RESTRICT_PROCESSING');
RESET lock_timeout;
