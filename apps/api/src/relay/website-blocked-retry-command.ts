import { WorkflowIdReusePolicy } from '@temporalio/client';
import type { Duration } from '@temporalio/common';
import {
  CUSTOMER_COMMAND_VERSION,
  type CustomerCommand,
} from '../temporal/customer-command';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import { resolveCustomerTaskQueue } from '../temporal/tenant-task-queues';
import {
  WEBSITE_BLOCKED_RETRY_EXECUTION_TIMEOUT,
  WEBSITE_BLOCKED_RETRY_WORKFLOW,
} from '../temporal/understanding.constants';
import { WEBSITE_BLOCKED_RETRY_EVENT } from '../temporal/website-blocked-retry-enqueue';
import {
  NonRetryableOutboxCommandError,
  readCustomerOutboxPayload,
} from './discovery-run-command';

export { WEBSITE_BLOCKED_RETRY_EVENT };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WebsiteBlockedRetryWorkflowInput extends CustomerCommand {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly icpId?: string;
  readonly sourceRunId: string;
  readonly retryAt: string;
}

function park(): never {
  throw new NonRetryableOutboxCommandError(
    'WEBSITE_BLOCKED_RETRY_OUTBOX_COMMAND_INVALID',
  );
}

/** 严格零 PII 校验 `WebsiteBlockedRetryScheduled` 内部命令负载。 */
export function parseWebsiteBlockedRetryOutboxCommand(ev: {
  eventId: string;
  schemaVersion: number;
  workspaceId: string;
  aggregateId: string;
  payload: unknown;
}): WebsiteBlockedRetryWorkflowInput {
  const payload = readCustomerOutboxPayload(ev);
  if (
    payload.workspaceId !== ev.workspaceId ||
    payload.companyId !== ev.aggregateId ||
    !UUID.test(ev.workspaceId) ||
    !UUID.test(ev.aggregateId) ||
    typeof payload.sourceRunId !== 'string' ||
    !payload.sourceRunId.trim() ||
    payload.sourceRunId.length > 120 ||
    typeof payload.retryAt !== 'string' ||
    !Number.isFinite(Date.parse(payload.retryAt))
  ) {
    park();
  }
  const icpId =
    payload.icpId === undefined
      ? undefined
      : typeof payload.icpId === 'string' && UUID.test(payload.icpId)
        ? payload.icpId
        : park();

  return {
    workspaceId: ev.workspaceId,
    companyId: ev.aggregateId,
    ...(icpId ? { icpId } : {}),
    sourceRunId: payload.sourceRunId.trim(),
    retryAt: new Date(Date.parse(payload.retryAt)).toISOString(),
    executionContractVersion: CUSTOMER_COMMAND_VERSION,
    commandId: ev.eventId,
  };
}

export function websiteBlockedRetryDateBucket(retryAt: string): string {
  const ms = Date.parse(retryAt);
  const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
  return iso.slice(0, 10);
}

export function buildWebsiteBlockedRetryWorkflowId(
  workspaceId: string,
  companyId: string,
  retryAt: string,
): string {
  const dateBucket = websiteBlockedRetryDateBucket(retryAt);
  return formatTenantWorkflowId(
    workspaceId,
    'website-blocked-retry',
    `${companyId.toLowerCase()}:${dateBucket}`,
  );
}

export async function dispatchWebsiteBlockedRetryCommand(
  ev: {
    eventId: string;
    schemaVersion: number;
    workspaceId: string;
    aggregateId: string;
    payload: unknown;
  },
  startWorkflow: (
    workflowType: string,
    options: {
      taskQueue: string;
      workflowId: string;
      args: unknown[];
      workflowIdReusePolicy?: WorkflowIdReusePolicy;
      workflowExecutionTimeout?: Duration;
    },
    what: string,
  ) => Promise<void>,
): Promise<void> {
  const command = parseWebsiteBlockedRetryOutboxCommand(ev);
  const workflowId = buildWebsiteBlockedRetryWorkflowId(
    command.workspaceId,
    command.companyId,
    command.retryAt,
  );
  await startWorkflow(
    WEBSITE_BLOCKED_RETRY_WORKFLOW,
    {
      taskQueue: resolveCustomerTaskQueue('batch'),
      workflowId,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      workflowExecutionTimeout: WEBSITE_BLOCKED_RETRY_EXECUTION_TIMEOUT,
      args: [command],
    },
    `website blocked retry workflow for company ${command.companyId}`,
  );
}
