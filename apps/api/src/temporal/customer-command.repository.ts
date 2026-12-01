import { isDeepStrictEqual } from 'node:util';
import { ApplicationFailure } from '@temporalio/activity';
import type { PrismaService } from '../prisma/prisma.service';
import type { ExecutionBudgetBinding } from '../execution-budget/execution-budget-binding';
import { CUSTOMER_COMMAND_VERSION, isCustomerCommand, type CustomerCommand } from './customer-command';

type CommandType = 'DiscoveryRunRequested' | 'CompanyProfileCreated' | 'LeadRejudgeRequested';

type CommandInput = Partial<CustomerCommand> & {
  workspaceId?: string;
  runId?: string;
  planId?: string;
  companyId?: string;
  icpId?: string;
  rejudgeId?: string;
  website?: string;
  manufacturerNetworkExecution?: unknown;
};

function invalid(): never {
  throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
}

export async function readCustomerCommand(prisma: PrismaService, input: CommandInput, eventType: CommandType) {
  const workspaceId = input.workspaceId;
  if (!workspaceId || !isCustomerCommand(input)) return invalid();

  return prisma.withWorkspace(workspaceId, async (tx) => {
    const event = await tx.outboxEvent.findUnique({
      where: { eventId: input.commandId },
      select: { eventId: true, aggregateId: true, eventType: true, schemaVersion: true, workspaceId: true, payload: true },
    });
    if (!event || event.workspaceId !== workspaceId || event.eventType !== eventType ||
        event.schemaVersion !== CUSTOMER_COMMAND_VERSION || event.payload === null ||
        typeof event.payload !== 'object' || Array.isArray(event.payload)) return invalid();

    if (eventType === 'DiscoveryRunRequested' && input.manufacturerNetworkExecution !== undefined &&
        !isDeepStrictEqual(input.manufacturerNetworkExecution, event.payload.manufacturerNetworkExecution)) return invalid();

    if (eventType === 'DiscoveryRunRequested') {
      const run = await tx.discoveryRun.findFirst({
        where: { id: event.aggregateId, workspaceId, executionContractVersion: CUSTOMER_COMMAND_VERSION },
        select: { planId: true, icpId: true, executionRequestSha256: true, executionPlanQueries: true, executionExpiresAt: true },
      });
      if (!run || (input.runId && input.runId !== event.aggregateId) ||
          (input.planId && input.planId !== run.planId) ||
          (input.icpId && input.icpId !== run.icpId) || !run.executionRequestSha256 ||
          !run.executionExpiresAt || !Array.isArray(run.executionPlanQueries)) return invalid();
      return { ...event, payload: event.payload, run };
    } else if (eventType === 'CompanyProfileCreated') {
      if (!input.companyId || input.companyId !== event.aggregateId ||
          typeof event.payload.website !== 'string' ||
          (input.website !== undefined && input.website !== event.payload.website) ||
          !(await tx.companyProfile.findFirst({
            where: { id: event.aggregateId, workspaceId, deletedAt: null, website: event.payload.website },
            select: { id: true },
          }))) return invalid();
    } else {
      if (input.icpId !== event.aggregateId || input.rejudgeId !== event.payload.rejudgeId ||
          !(await tx.icpDefinition.findFirst({
            where: { id: event.aggregateId, workspaceId, status: 'ACTIVE' },
            select: { id: true },
          }))) return invalid();
      const batches = event.payload.batches;
      if (input.companyId && (!Array.isArray(batches) || !batches.some((batch) =>
        batch && typeof batch === 'object' && !Array.isArray(batch) &&
        Array.isArray(batch.companyIds) && batch.companyIds.includes(input.companyId!)))) return invalid();
    }

    return { ...event, payload: event.payload, run: null };
  });
}


/** Correlates model and tool calls with the admitted run. */
export async function loadDiscoveryOperationContext(
  prisma: PrismaService,
  input: CommandInput,
  allowExpired = false,
) {
  const event = await readCustomerCommand(prisma, input, 'DiscoveryRunRequested');
  if (!event.run) return invalid();
  const { executionRequestSha256, executionExpiresAt, executionPlanQueries } = event.run;
  if (!executionRequestSha256 || !executionExpiresAt || !Array.isArray(executionPlanQueries)) return invalid();
  if (!allowExpired && executionExpiresAt.getTime() <= Date.now()) {
    throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_LEASE_EXPIRED', 'DISCOVERY_RUN_LEASE_EXPIRED');
  }
  const binding: ExecutionBudgetBinding = {
    authorityId: event.eventId,
    scopeKey: event.workspaceId,
    accountKey: event.aggregateId,
    purpose: 'discovery.run',
    subjectType: 'discovery_run',
    subjectId: event.aggregateId,
    requestSha256: executionRequestSha256,
    replay: false,
  };
  return { binding, queries: executionPlanQueries, expiresAt: executionExpiresAt };
}
