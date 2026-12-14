// Shared identifiers — no @temporalio imports, so this is safe to import from
// both the workflow sandbox and normal Node code (the relay starts by name).
// 单 worker 单队列跑获客主线的所有 workflow；量大后可按域拆队列。
import { platformExecutionTechnicalRow } from '../platform-authority/platform-execution-contract';

const ACQ_SWEEP_CONTRACT = platformExecutionTechnicalRow('acq-sweep');
const INTENT_SWEEP_CONTRACT = platformExecutionTechnicalRow('intent-sweep');
const PATENTS_CACHE_REFRESH_CONTRACT = platformExecutionTechnicalRow(
  'patents-cache-refresh',
);
export const UNDERSTANDING_TASK_QUEUE = 'understanding';
export const UNDERSTANDING_WORKFLOW = 'understandingWorkflow';
export const DISCOVERY_WORKFLOW = 'discoveryWorkflow';
export const DISCOVERY_STREAMING_WORKFLOW = 'discoveryStreamingWorkflow';
export const DISCOVERY_STREAMING_L2_WORKFLOW = 'streamingL2EnrichmentWorkflow';
export const STREAMING_RATE_LIMIT_RETRY_WORKFLOW = 'streamingRateLimitRetryWorkflow';
export const WEBSITE_BLOCKED_RETRY_WORKFLOW = 'websiteBlockedRetryWorkflow';
export const WEBSITE_BLOCKED_RETRY_EXECUTION_TIMEOUT = '30 hours' as const;
export const QUALIFY_WORKFLOW = 'qualifyWorkflow';
export const CONTACT_PATH_LOOKUP_WORKFLOW = 'contactPathLookupWorkflow';
export const CONTACT_PATH_LOOKUP_EXECUTION_TIMEOUT = '20 minutes' as const;
export const CONTACT_PATH_LOOKUP_EVENT = 'ContactPathLookupRequested' as const;
export const REJUDGE_WORKFLOW = 'rejudgeWorkflow';
export const REJUDGE_EXECUTION_TIMEOUT = '70 minutes' as const;
export const ACQUISITION_SWEEP_WORKFLOW = ACQ_SWEEP_CONTRACT.workflowType;
export const ACQ_SWEEP_SCHEDULE_ID =
  ACQ_SWEEP_CONTRACT.scheduleId as 'acq-sweep';
export const INTENT_SWEEP_WORKFLOW = INTENT_SWEEP_CONTRACT.workflowType;
export const INTENT_SWEEP_SCHEDULE_ID =
  INTENT_SWEEP_CONTRACT.scheduleId as 'intent-sweep';
export const BACKLOG_SWEEP_WORKFLOW = 'backlogSweepWorkflow';
export const BACKLOG_SWEEP_SCHEDULE_ID = 'backlog-sweep';
export const EXTERNAL_INTENT_SWEEP_WORKFLOW = 'externalIntentSweepWorkflow';
export const EXTERNAL_INTENT_SWEEP_SCHEDULE_ID = 'external-intent-sweep';
// 专利发明人缓存刷新（scale-safe #89，第 5 个周期 Schedule）：一次共享大扫落 postgres → 逐公司零 BQ 字节读缓存
export const PATENTS_CACHE_REFRESH_WORKFLOW =
  PATENTS_CACHE_REFRESH_CONTRACT.workflowType;
export const PATENTS_CACHE_REFRESH_SCHEDULE_ID =
  PATENTS_CACHE_REFRESH_CONTRACT.scheduleId as 'patents-cache-refresh';
// 制裁名单筛查（Qualify 第五门，第 6 个周期 Schedule）：每日刷新 OFAC/EU 名单 → sanctions_entity + 重建索引
export const SANCTIONS_REFRESH_WORKFLOW = 'sanctionsRefreshWorkflow';
export const SANCTIONS_REFRESH_SCHEDULE_ID = 'sanctions-refresh';
// P1-19 / DC5a：联系人邮箱再验证（存量 UNKNOWN 队列 / VALID 90 天 TTL / catch-all 复检），
// 由 API 内 SweepSchedulerService 按 24h 调度，可用 CONTACT_REVERIFY_SWEEP_ENABLED=off 单独关闭。
export const CONTACT_REVERIFY_SWEEP_WORKFLOW = 'contactReverifySweepWorkflow';
export const CONTACT_REVERIFY_SWEEP_SCHEDULE_ID = 'contact-reverify-sweep';
// P1-17 / DC5a：联系人工程周报（指标 + 3 条告警；只读聚合 + 写入快照，由 SweepSchedulerService 按 168h 调度）。
export const CONTACT_WEEKLY_REPORT_WORKFLOW = 'contactWeeklyReportWorkflow';
export const CONTACT_WEEKLY_REPORT_SCHEDULE_ID = 'contact-weekly-report';
export const RAW_RETENTION_SWEEP_WORKFLOW = 'rawRetentionSweepWorkflow';
export const RAW_RETENTION_SWEEP_SCHEDULE_ID = 'raw-source-retention';
// 收口⑥ PR-B：删除编排（on-demand，非 Schedule；按 deletion_request 触发）
export const DELETION_WORKFLOW = 'deletionWorkflow';
/** B3（审计 F2）：stale-run 看门狗——RUNNING 超过租约+余量的 discovery_run 自动收尾。 */
export const DISCOVERY_STALE_RUN_SWEEP_WORKFLOW = 'staleRunSweepWorkflow';
export const DISCOVERY_STALE_RUN_SWEEP_SCHEDULE_ID = 'discovery-stale-run-sweep';
export const PERSONAL_ARTIFACT_CLEANUP_WORKFLOW =
  'personalArtifactCleanupWorkflow';
export const SELLER_DOCUMENT_PENDING_CLEANUP_WORKFLOW =
  'sellerDocumentPendingCleanupWorkflow';
export const SELLER_DOCUMENT_PENDING_CLEANUP_SCHEDULE_ID =
  'seller-document-pending-cleanup';
export const WORKSPACE_PURGE_WORKFLOW = 'workspacePurgeWorkflow';
