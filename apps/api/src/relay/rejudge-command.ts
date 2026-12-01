import { WorkflowIdReusePolicy } from "@temporalio/client";
import type { Duration } from "@temporalio/common";
import { CUSTOMER_COMMAND_VERSION, type CustomerCommand } from "../temporal/customer-command";
import { ICP_REJUDGE_MAX_COMPANIES_LIMIT } from "../execution-budget/icp-rejudge-budget-request";
import {
  REJUDGE_EXECUTION_TIMEOUT,
  REJUDGE_WORKFLOW,
} from "../temporal/understanding.constants";
import { formatTenantWorkflowId } from "../temporal/tenant-workflow-id";
import { resolveCustomerTaskQueue } from "../temporal/tenant-task-queues";
import { NonRetryableOutboxCommandError, readCustomerOutboxPayload } from "./discovery-run-command";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RejudgeWorkflowBatch {
  readonly index: number;
  readonly companyIds: readonly string[];
}

export interface RejudgeWorkflowInput extends CustomerCommand {
  readonly rejudgeId: string;
  readonly workspaceId: string;
  readonly icpId: string;
  readonly batches: readonly RejudgeWorkflowBatch[];
  readonly refreshCorroboration: boolean;
  readonly refreshWebsiteProfile: boolean;
}

function park(): never {
  throw new NonRetryableOutboxCommandError(
    "REJUDGE_OUTBOX_COMMAND_INVALID",
  );
}

function parseBatches(value: unknown): readonly RejudgeWorkflowBatch[] {
  if (!Array.isArray(value) || value.length === 0) park();
  let totalCompanies = 0;
  const batches: RejudgeWorkflowBatch[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) park();
    const record = item as Record<string, unknown>;
    if (
      !Number.isSafeInteger(record.index) ||
      (record.index as number) < 0 ||
      !Array.isArray(record.companyIds) ||
      record.companyIds.length === 0
    ) {
      park();
    }
    const companyIds: string[] = [];
    for (const id of record.companyIds) {
      if (typeof id !== "string" || !UUID.test(id)) park();
      companyIds.push(id.toLowerCase());
    }
    totalCompanies += companyIds.length;
    if (totalCompanies > ICP_REJUDGE_MAX_COMPANIES_LIMIT) park();
    batches.push({ index: record.index as number, companyIds });
  }
  return batches;
}

export function parseRejudgeOutboxCommand(ev: {
  eventId: string;
  schemaVersion: number;
  workspaceId: string;
  aggregateId: string;
  payload: unknown;
}): RejudgeWorkflowInput {
  const payload = readCustomerOutboxPayload(ev);
  if (
    typeof payload.rejudgeId !== "string" ||
    !UUID.test(payload.rejudgeId) ||
    payload.workspaceId !== ev.workspaceId ||
    payload.icpId !== ev.aggregateId ||
    typeof payload.refreshCorroboration !== "boolean" ||
    typeof payload.refreshWebsiteProfile !== "boolean"
  ) {
    park();
  }
  return {
    rejudgeId: payload.rejudgeId,
    workspaceId: ev.workspaceId,
    icpId: ev.aggregateId,
    executionContractVersion: CUSTOMER_COMMAND_VERSION,
    commandId: ev.eventId,
    batches: parseBatches(payload.batches),
    refreshCorroboration: payload.refreshCorroboration,
    refreshWebsiteProfile: payload.refreshWebsiteProfile,
  };
}

export async function dispatchRejudgeCommand(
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
  const command = parseRejudgeOutboxCommand(ev);
  await startWorkflow(
    REJUDGE_WORKFLOW,
    {
      taskQueue: resolveCustomerTaskQueue("batch"),
      workflowId: formatTenantWorkflowId(command.workspaceId, "rejudge", command.rejudgeId),
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      workflowExecutionTimeout: REJUDGE_EXECUTION_TIMEOUT,
      args: [command],
    },
    `rejudge workflow ${command.rejudgeId} for icp ${command.icpId}`,
  );
}
