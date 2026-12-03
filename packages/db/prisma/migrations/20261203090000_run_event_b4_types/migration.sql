-- #1260（B4）在代码里新增了两种运行事件：补域名计时 company_domain_lookup_completed、
-- 工商档案名额预占 registry_profile_reserved，但没有同步放宽 run_event_type_check。
-- 生产写这两种事件会被约束拒绝：L1 补域名的事务和工商来源的预占事务都会失败。
-- 本迁移只在原取值清单后追加这两个值，不改其他取值；现有行全部满足新约束。
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.run_event DROP CONSTRAINT run_event_type_check;
ALTER TABLE public.run_event ADD CONSTRAINT run_event_type_check CHECK (
  type IN ('phase_started','phase_completed','company_entered_stage','company_done',
    'company_failed','company_enrichment_observed','budget_exhausted','lease_skipped',
    'pool_cap_reached','run_finished','qualification_batch_scored',
    'company_domain_lookup_completed','registry_profile_reserved')
);
COMMIT;
