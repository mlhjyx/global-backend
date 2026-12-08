import {
  ApplicationFailure,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import type { WebsiteBlockedRetryWorkflowInput } from '../relay/website-blocked-retry-command';
import { decodeCustomerCommand } from './customer-command';
import type {
  WebsiteBlockedRetryActivities,
  WebsiteBlockedRetryOutcome,
} from './website-blocked-retry.activities';

const MAX_BLOCKED_RETRY_SLEEP_MS = 25 * 60 * 60 * 1_000;

const blockedRetryActivities = proxyActivities<WebsiteBlockedRetryActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '3 minutes',
  retry: { maximumAttempts: 2, initialInterval: '10s', backoffCoefficient: 2 },
});

/**
 * 第一档 ②（规格 §2.3，按主控裁定）：首次 `HTTP_BLOCKED (consecutiveFailures === 1)` 隔 6–24h 单次诚实重试工作流。
 * - 首步用 Temporal 持久化定时器 `sleep()` 等待至 `retryAt`（占 0 Worker 槽位、0 进程内存，重启自动恢复）；
 * - 到期后执行单个租户 Activity `retryBlockedCompanyWebsiteOnce`，使用同一诚实 `GlobalBot/1.0` 身份复测 1 次；
 * - 若恢复 `LIVE`，补跑 L1 官网画像与更新关联 `Lead`，仅对本空间已有匹配线索的公司补联系人；若仍被拦，落 `cf=2`（72h 冷却）即停。
 */
export async function websiteBlockedRetryWorkflow(
  input: WebsiteBlockedRetryWorkflowInput,
): Promise<WebsiteBlockedRetryOutcome> {
  const command = decodeCustomerCommand(input);
  if (!command) {
    throw ApplicationFailure.nonRetryable(
      'CUSTOMER_COMMAND_BINDING_INVALID',
      'CUSTOMER_COMMAND_BINDING_INVALID',
    );
  }
  const retryAtMs = Date.parse(input.retryAt);
  if (!Number.isFinite(retryAtMs)) {
    throw ApplicationFailure.nonRetryable(
      'WEBSITE_BLOCKED_RETRY_INVALID_TIME',
      'WEBSITE_BLOCKED_RETRY_INVALID_TIME',
    );
  }
  const waitMs = Math.max(0, Math.min(MAX_BLOCKED_RETRY_SLEEP_MS, retryAtMs - Date.now()));
  if (waitMs > 0) {
    await sleep(waitMs);
  }

  return blockedRetryActivities.retryBlockedCompanyWebsiteOnce({
    workspaceId: input.workspaceId,
    companyId: input.companyId,
    ...(input.icpId ? { icpId: input.icpId } : {}),
    sourceRunId: input.sourceRunId,
    retryAt: input.retryAt,
    ...command,
  });
}
