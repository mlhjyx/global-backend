import { WorkflowIdReusePolicy } from '@temporalio/client';
import type { Duration } from '@temporalio/common';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import type { ContactPathLookupInput } from '../temporal/qualify.activities';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import { resolveCustomerTaskQueue } from '../temporal/tenant-task-queues';
import {
  CONTACT_PATH_LOOKUP_EVENT,
  CONTACT_PATH_LOOKUP_EXECUTION_TIMEOUT,
  CONTACT_PATH_LOOKUP_WORKFLOW,
} from '../temporal/understanding.constants';
import {
  NonRetryableOutboxCommandError,
  readCustomerOutboxPayload,
} from './discovery-run-command';

export { CONTACT_PATH_LOOKUP_EVENT };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_COMPANY_IDS_IN_OUTBOX = 200;

function park(): never {
  throw new NonRetryableOutboxCommandError('CONTACT_PATH_LOOKUP_OUTBOX_COMMAND_INVALID');
}

/** 严格零 PII 校验 `ContactPathLookupRequested` 内部命令负载。 */
export function parseContactPathLookupOutboxCommand(ev: {
  eventId: string;
  schemaVersion: number;
  workspaceId: string;
  aggregateId: string;
  payload: unknown;
}): ContactPathLookupInput {
  const payload = readCustomerOutboxPayload(ev);
  if (
    payload.workspaceId !== ev.workspaceId ||
    payload.icpId !== ev.aggregateId ||
    !UUID.test(ev.workspaceId) ||
    !UUID.test(ev.aggregateId) ||
    !Array.isArray(payload.companyIds) ||
    payload.companyIds.length === 0 ||
    payload.companyIds.length > MAX_COMPANY_IDS_IN_OUTBOX
  ) {
    park();
  }
  const companyIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of payload.companyIds) {
    if (typeof rawId !== 'string' || !UUID.test(rawId)) park();
    const id = rawId.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    companyIds.push(rawId);
  }
  if (companyIds.length === 0) park();

  const discoveryRunId =
    payload.discoveryRunId === undefined
      ? undefined
      : typeof payload.discoveryRunId === 'string' && UUID.test(payload.discoveryRunId)
        ? payload.discoveryRunId
        : park();
  const runRef =
    payload.runRef === undefined
      ? undefined
      : typeof payload.runRef === 'string' && payload.runRef.trim().length > 0 && payload.runRef.length <= 160
        ? payload.runRef.trim()
        : park();

  return {
    workspaceId: ev.workspaceId,
    icpId: ev.aggregateId,
    companyIds,
    ...(discoveryRunId ? { discoveryRunId } : {}),
    ...(runRef ? { runRef } : {}),
    executionContractVersion: CUSTOMER_COMMAND_VERSION,
    commandId: ev.eventId,
  };
}

/**
 * 独立于 `ws:<ws>:qualify:<icpId>` 的联系路径补查工作流 ID。
 * 同一画像补查运行期间，不会拦截或吞掉任何新的 `QualifyRequested` 评分工作流。
 */
export function buildContactPathLookupWorkflowId(workspaceId: string, icpId: string): string {
  return formatTenantWorkflowId(workspaceId, 'contact-lookup', icpId.toLowerCase());
}

export async function dispatchContactPathLookupCommand(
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
  const command = parseContactPathLookupOutboxCommand(ev);
  const workflowId = buildContactPathLookupWorkflowId(command.workspaceId, command.icpId);
  await startWorkflow(
    CONTACT_PATH_LOOKUP_WORKFLOW,
    {
      taskQueue: resolveCustomerTaskQueue('batch'),
      workflowId,
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      workflowExecutionTimeout: CONTACT_PATH_LOOKUP_EXECUTION_TIMEOUT,
      args: [command],
    },
    `contact path lookup workflow for icp ${command.icpId} (${command.companyIds.length} companies)`,
  );
}
