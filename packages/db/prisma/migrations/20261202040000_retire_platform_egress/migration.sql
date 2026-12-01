BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION
  public.acknowledge_platform_channel_crawl_egress_v1(uuid,text),
  public.acknowledge_platform_egress_v1(uuid,text),
  public.apply_platform_revocation_fence_v1(text,uuid,text,text,uuid,text,text,bigint,text,timestamptz),
  public.authorize_platform_channel_crawl_egress_v1(uuid,uuid,uuid,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.authorize_platform_egress_v1(uuid,text,text,text,text,text),
  public.authorize_platform_egress_v2(uuid,text,text,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.claim_platform_channel_crawl_egress_send_v1(uuid,uuid,uuid,uuid,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.claim_platform_egress_send_v1(uuid,uuid,text,text,text,text,text),
  public.claim_platform_egress_send_v2(uuid,uuid,text,text,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.fence_platform_schedule_v1(text,text),
  public.inspect_platform_egress_capability_policy_v1(text),
  public.inspect_platform_egress_fence_v1(text),
  public.inspect_platform_egress_policy_v2(text),
  public.install_platform_egress_capability_policy_v1(text,bigint,text,text),
  public.install_platform_egress_policy_v2(text,bigint,text,text,bigint),
  public.lock_platform_channel_crawl_egress_budget_v1(uuid,uuid,uuid,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.lock_platform_egress_budget_v2(uuid,text,text,text,text,text,text,uuid,text,bigint,bigint,bigint,text,text),
  public.mark_unknown_platform_channel_crawl_egress_v1(uuid,text),
  public.mark_unknown_platform_egress_v1(uuid,text),
  public.read_platform_fence_ack_v1(uuid,text),
  public.reopen_platform_egress_fence_v1(text,bigint,bigint,text,uuid,uuid,text,text),
  public.store_platform_fence_ack_v1(uuid,text,text,text,text,bytea),
  public.lookup_platform_authority_target_v1(text,uuid,text,text),
  public.ingest_and_admit_platform_execution_budget_run_v2(
    text,text,uuid,text,text,execution_budget_purpose,text,text,text,text,text,text,text,text,text,bigint,bigint,bigint,
    timestamptz,timestamptz,timestamptz,execution_budget_purpose,text,text,text,text,text,text,text
  ),
  public.ingest_platform_execution_authority(
    text,text,uuid,text,text,execution_budget_purpose,text,text,text,text,text,bigint,bigint,bigint,timestamptz,timestamptz,timestamptz
  ),
  public.admit_platform_execution_budget_run_v1(execution_budget_purpose,text,text,text,text,text,text),
  public.inspect_platform_execution_authority_freshness_v1(timestamptz),
  public.revoke_platform_execution_authority_v1(uuid,text,timestamptz)
RESTRICT;

DROP TABLE
  public.platform_fence_ack_delivery,
  public.platform_egress_fence_reopen_receipt,
  public.platform_revocation_receipt,
  public.platform_channel_crawl_egress_attempt,
  public.platform_egress_capability_fence,
  public.platform_egress_attempt,
  public.platform_egress_schedule_fence
RESTRICT;

DROP FUNCTION public.reject_platform_revocation_receipt_mutation_v1() RESTRICT;
DROP TYPE public.platform_egress_attempt_state RESTRICT;

COMMIT;
