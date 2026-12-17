import { discoveryStopRequested, mergeDiscoveryPhases } from './discovery-stop';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { TemporalClient } from '../temporal/temporal.client';
import { cancelTenantOrLegacyWorkflow, isTemporalNotFoundError } from '../temporal/tenant-workflow-id';
import { cancelQueuedDiscoveryV3 } from './discovery-v3-terminal';

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(['DONE', 'PARTIAL', 'FAILED', 'CANCELLED']);

function hasStreamingStats(stats: unknown): boolean {
  return Boolean(stats && typeof stats === 'object' && !Array.isArray(stats) && 'streaming' in stats);
}

export async function cancelDiscoveryRun(
  prisma: Pick<PrismaService, 'withWorkspace'>, temporal: TemporalClient | undefined, workspaceId: string, runId: string,
) {
  // Serialize with streaming progress writers. Commit before Temporal RPCs so a
  // late child also observes the request when its workflow handle did not exist yet.
  const run = await prisma.withWorkspace(workspaceId, async (tx) => {
    await tx.$queryRaw`SELECT id FROM discovery_run WHERE workspace_id = ${workspaceId}::uuid
      AND id = ${runId}::uuid FOR NO KEY UPDATE`;
    const row = await tx.discoveryRun.findUnique({
      where: { id: runId, workspaceId },
      select: { id: true, status: true, executionContractVersion: true, stats: true, phases: true },
    });
    const streamingRun = row?.executionContractVersion === CUSTOMER_COMMAND_VERSION || hasStreamingStats(row?.stats);
    if (row && streamingRun && !discoveryStopRequested(row.phases)) {
      await tx.discoveryRun.update({
        where: { id: row.id, workspaceId },
        data: {
          phases: mergeDiscoveryPhases(row.phases, { stopRequestedAt: new Date().toISOString() }) as Prisma.InputJsonValue,
        },
      });
    }
    return row;
  });
  if (!run) {
    throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'run not found' } });
  }
  const terminal = TERMINAL_RUN_STATUSES.has(run.status);
  if (terminal && !temporal) return { runId: run.id, status: run.status };
  if (run.executionContractVersion === 3 && run.status === 'QUEUED') {
    const status = await cancelQueuedDiscoveryV3(prisma, workspaceId, run.id);
    if (status !== 'RUNNING') return { runId: run.id, status };
  }
  if (!temporal) {
    throw new ConflictException({
      error: { code: 'TEMPORAL_UNAVAILABLE', message: 'temporal client is not connected' },
    });
  }
  const cancelTasks: Array<Promise<void>> = [];
  if (!terminal) {
    cancelTasks.push(cancelTenantOrLegacyWorkflow(temporal.client.workflow, workspaceId, 'discovery', run.id));
  }
  // ABANDON children outlive their parent. Only derive IDs from the workspace-scoped row,
  // and always attempt child cancellation even if parent cancellation fails.
  if (terminal || run.executionContractVersion === CUSTOMER_COMMAND_VERSION || hasStreamingStats(run.stats)) {
    for (const type of ['streaming-l2', 'streaming-rl']) {
      cancelTasks.push((async () => {
        try {
          await temporal.client.workflow.getHandle(`${type}-${run.id}`).cancel();
        } catch (error) {
          if (!isTemporalNotFoundError(error)) throw error;
        }
      })());
    }
  }
  const settled = await Promise.allSettled(cancelTasks);
  const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
  if (failed) throw failed.reason;
  if (terminal) return { runId: run.id, status: run.status };
  return { runId: run.id, status: 'CANCEL_REQUESTED' };
}
