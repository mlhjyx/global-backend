import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { CUSTOMER_COMMAND_VERSION, isCommandUuid } from '../temporal/customer-command';
import { checkContactAuthority, type ContactBinding } from './contact-authority';
import { streamingWorkAllowed } from './discovery-stop';

export function mayRequestRunContacts(ctx: RequestContext): boolean {
  return !!ctx.userId && !!ctx.scopes?.includes('acquisition:write') &&
    ctx.scopes.includes('contact-discovery:read') && ctx.scopes.includes('compliance:manage');
}

async function localBinding(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string,
): Promise<ContactBinding | null> {
  if (!isCommandUuid(workspaceId) || !isCommandUuid(runId)) return null;
  const run = await tx.discoveryRun.findFirst({
    where: { id: runId, workspaceId, executionContractVersion: CUSTOMER_COMMAND_VERSION },
    select: { executionAttemptId: true, executionRequestedBy: true, executionRequestSha256: true,
      executionExpiresAt: true, planId: true, icpId: true, status: true, phases: true, taskRef: true, confirmationId: true },
  });
  const ref = run?.taskRef;
  if (!run || !ref || typeof ref !== 'object' || Array.isArray(ref) ||
      !isCommandUuid(ref.taskId) || !isCommandUuid(ref.taskRunId) || !isCommandUuid(run.confirmationId) ||
      !isCommandUuid(run.executionRequestedBy) || !isCommandUuid(run.executionAttemptId) ||
      !isCommandUuid(run.planId) || !isCommandUuid(run.icpId) ||
      !run.executionRequestSha256 || !/^[0-9a-f]{64}$/.test(run.executionRequestSha256) ||
      !run.executionExpiresAt || !(run.executionExpiresAt.getTime() > Date.now()) || !streamingWorkAllowed(run)) return null;
  const commands = await tx.outboxEvent.findMany({
    where: { workspaceId, aggregateId: runId, aggregateType: 'DiscoveryRun', eventType: 'DiscoveryRunRequested',
      schemaVersion: CUSTOMER_COMMAND_VERSION }, select: { payload: true }, take: 2,
  });
  const grant = commands[0]?.payload;
  if (commands.length !== 1 || !grant || typeof grant !== 'object' || Array.isArray(grant) ||
      grant.contactDiscoveryAllowed !== true || grant.requestedBy !== run.executionRequestedBy ||
      grant.workspaceId !== workspaceId || grant.runId !== runId || grant.planId !== run.planId ||
      grant.icpId !== run.icpId || grant.attemptId !== run.executionAttemptId ||
      grant.requestSha256 !== run.executionRequestSha256 || grant.expiresAt !== run.executionExpiresAt.toISOString()) return null;
  return { workspaceId, engineRunId: runId, taskId: ref.taskId, taskRunId: ref.taskRunId,
    planId: run.planId, icpId: run.icpId, confirmationId: run.confirmationId, requestedBy: run.executionRequestedBy,
    attemptId: run.executionAttemptId, requestSha256: run.executionRequestSha256 };
}

/** Recheck the command and stop state inside the delivery transaction without network I/O. */
export async function runContactAllowed(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string,
): Promise<boolean> {
  return !!await localBinding(tx, workspaceId, runId);
}

/** Check current SaaS authority before taking delivery locks. A historical grant alone cannot start L2. */
export async function currentContactGrant(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string,
): Promise<boolean> {
  const binding = await localBinding(tx, workspaceId, runId);
  return !!binding && checkContactAuthority(binding);
}
