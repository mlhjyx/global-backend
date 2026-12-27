import type { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { ApplicationFailure } from '@temporalio/activity';
import type { PrismaService } from '../prisma/prisma.service';
import type { DiscoveryExecutionContext } from '../execution-limits/discovery-execution-context';
import { readManufacturerNetworkExecutionSnapshot } from '../discovery/manufacturer-network-execution';
import { discoveryControlFailure } from './discovery-control-failure';
import { CUSTOMER_COMMAND_VERSION, isCommandUuid, isCustomerCommand, type CustomerCommand } from './customer-command';

// Only objects created after a successful tenant readback may authorize downstream I/O.
const admittedDiscoveryContexts = new WeakSet<DiscoveryExecutionContext>();

export function assertActiveDiscoveryContext(context: DiscoveryExecutionContext | undefined, workspaceId: string): asserts context is DiscoveryExecutionContext {
  if (!context || !admittedDiscoveryContexts.has(context) || context.workspaceId !== workspaceId) {
    throw discoveryControlFailure('DISCOVERY_EXECUTION_CONTEXT_INVALID');
  }
  if (context.expiresAtMs <= Date.now()) {
    throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_LEASE_EXPIRED', 'DISCOVERY_RUN_LEASE_EXPIRED');
  }
}

type CommandType =
  | 'DiscoveryRunRequested'
  | 'CompanyProfileCreated'
  | 'LeadRejudgeRequested'
  | 'WebsiteBlockedRetryScheduled';

type CommandInput = Partial<CustomerCommand> & {
  workspaceId?: string;
  runId?: string;
  planId?: string;
  companyId?: string;
  icpId?: string;
  rejudgeId?: string;
  website?: string;
  sourceRunId?: string;
  retryAt?: string;
  manufacturerNetworkExecution?: unknown;
};

function invalid(): never {
  throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
}

export async function readCustomerCommand(
  prisma: PrismaService,
  input: CommandInput,
  eventType: CommandType,
  requireSnapshotMatch = false,
) {
  const workspaceId = input.workspaceId;
  if (!workspaceId || !isCustomerCommand(input)) return invalid();

  return prisma.withWorkspace(workspaceId, (tx) =>
    readCustomerCommandInWorkspace(tx, input, eventType, requireSnapshotMatch));
}

/**
 * Validate the command and run `write` on the same tenant transaction. The
 * shape check happens before a connection is taken; the transaction is always
 * opened here, bound to the command's own workspace.
 */
export async function withCustomerCommand<T>(
  prisma: PrismaService,
  input: CommandInput,
  eventType: CommandType,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const workspaceId = input.workspaceId;
  if (!workspaceId || !isCustomerCommand(input)) return invalid();

  return prisma.withWorkspace(workspaceId, async (tx) => {
    await readCustomerCommandInWorkspace(tx, input, eventType);
    return write(tx);
  });
}

/** Validate the command on a transaction opened by this module's withWorkspace callers. */
async function readCustomerCommandInWorkspace(
  tx: Prisma.TransactionClient,
  input: CommandInput,
  eventType: CommandType,
  requireSnapshotMatch = false,
) {
  const workspaceId = input.workspaceId;
  if (!workspaceId || !isCustomerCommand(input)) return invalid();

  const event = await tx.outboxEvent.findUnique({
    where: { eventId: input.commandId },
    select: { eventId: true, aggregateId: true, eventType: true, schemaVersion: true, workspaceId: true, payload: true },
  });
  if (!event || event.workspaceId !== workspaceId || event.eventType !== eventType ||
      event.schemaVersion !== CUSTOMER_COMMAND_VERSION || event.payload === null ||
      typeof event.payload !== 'object' || Array.isArray(event.payload)) return invalid();

  if (eventType === 'DiscoveryRunRequested' && (requireSnapshotMatch || input.manufacturerNetworkExecution !== undefined) &&
      !isDeepStrictEqual(input.manufacturerNetworkExecution, event.payload.manufacturerNetworkExecution)) return invalid();

  if (eventType === 'DiscoveryRunRequested') {
    const run = await tx.discoveryRun.findFirst({
      where: { id: event.aggregateId, workspaceId, executionContractVersion: CUSTOMER_COMMAND_VERSION },
      select: { planId: true, icpId: true, executionAttemptId: true, executionRequestSha256: true, executionPlanQueries: true, executionExpiresAt: true },
    });
    if (!run || (input.runId !== undefined && input.runId !== event.aggregateId) ||
        (input.planId !== undefined && input.planId !== run.planId) ||
        (input.icpId !== undefined && input.icpId !== run.icpId) || !run.executionRequestSha256 ||
        !run.executionExpiresAt || !Array.isArray(run.executionPlanQueries)) return invalid();
    const { payload } = event;
    if (payload.workspaceId !== workspaceId || payload.runId !== event.aggregateId ||
        payload.planId !== run.planId || payload.icpId !== run.icpId ||
        !run.executionAttemptId || payload.attemptId !== run.executionAttemptId ||
        payload.requestSha256 !== run.executionRequestSha256 ||
        payload.expiresAt !== run.executionExpiresAt.toISOString()) return invalid();
    if (input.manufacturerNetworkExecution !== undefined) {
      try {
        const snapshot = readManufacturerNetworkExecutionSnapshot(input.manufacturerNetworkExecution);
        if (snapshot?.planId !== run.planId ||
            (snapshot.body.attemptId && snapshot.body.attemptId.toLowerCase() !== run.executionAttemptId)) return invalid();
      } catch {
        return invalid();
      }
    }
    return { ...event, payload, run };
  } else if (eventType === 'CompanyProfileCreated') {
    if (!input.companyId || input.companyId !== event.aggregateId ||
        typeof event.payload.website !== 'string' ||
        (input.website !== undefined && input.website !== event.payload.website) ||
        !(await tx.companyProfile.findFirst({
          where: { id: event.aggregateId, workspaceId, deletedAt: null, website: event.payload.website },
          select: { id: true },
        }))) return invalid();
  } else if (eventType === 'WebsiteBlockedRetryScheduled') {
    if (
      !input.companyId ||
      input.companyId !== event.aggregateId ||
      event.payload.workspaceId !== workspaceId ||
      event.payload.companyId !== event.aggregateId ||
      typeof event.payload.sourceRunId !== 'string' || event.payload.sourceRunId.trim() !== input.sourceRunId ||
      typeof event.payload.retryAt !== 'string' ||
      !Number.isFinite(Date.parse(event.payload.retryAt)) ||
      new Date(event.payload.retryAt).toISOString() !== input.retryAt ||
      input.icpId !== event.payload.icpId ||
      !(await tx.canonicalCompany.findFirst({
        where: { id: event.aggregateId, workspaceId, status: { not: 'SUPPRESSED' } },
        select: { id: true },
      }))
    ) {
      return invalid();
    }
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
}

/** Correlates model and tool calls with the admitted run. */
export async function loadDiscoveryOperationContext(
  prisma: PrismaService,
  input: CommandInput,
  options: { allowExpired?: boolean; requireSnapshotMatch?: boolean } = {},
) {
  const event = await readCustomerCommand(prisma, input, 'DiscoveryRunRequested', options.requireSnapshotMatch);
  if (!event.run) return invalid();
  const { executionRequestSha256, executionExpiresAt, executionPlanQueries } = event.run;
  if (!event.run.executionAttemptId || !executionRequestSha256 || !executionExpiresAt || !Array.isArray(executionPlanQueries)) return invalid();
  if (!options.allowExpired && executionExpiresAt.getTime() <= Date.now()) {
    throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_LEASE_EXPIRED', 'DISCOVERY_RUN_LEASE_EXPIRED');
  }
  const context: DiscoveryExecutionContext = Object.freeze({
    commandId: event.eventId,
    workspaceId: event.workspaceId,
    runId: event.aggregateId,
    planId: event.run.planId,
    attemptId: event.run.executionAttemptId,
    requestSha256: executionRequestSha256,
    expiresAtMs: executionExpiresAt.getTime(),
  });
  admittedDiscoveryContexts.add(context);
  const crawlCompanyProfileId = event.payload.crawlCompanyProfileId;
  if (crawlCompanyProfileId !== undefined && !isCommandUuid(crawlCompanyProfileId)) return invalid();
  return { context, queries: executionPlanQueries, icpId: event.run.icpId, crawlCompanyProfileId };
}
