import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { TemporalClient } from '../temporal/temporal.client';
import { cancelTenantOrLegacyWorkflow, isTemporalNotFoundError } from '../temporal/tenant-workflow-id';
import { cancelQueuedDiscoveryV3 } from './discovery-v3-terminal';

export async function cancelDiscoveryRun(
  prisma: Pick<PrismaService, 'withWorkspace'>, temporal: TemporalClient | undefined, workspaceId: string, runId: string,
) {
  const run = await prisma.withWorkspace(workspaceId, (tx) =>
    tx.discoveryRun.findUnique({ where: { id: runId, workspaceId }, select: { id: true, status: true, executionContractVersion: true, stats: true } }),
  );
  if (!run) {
    throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'run not found' } });
  }
  const terminal = !['RUNNING', 'QUEUED'].includes(run.status);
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
  if (!terminal) await cancelTenantOrLegacyWorkflow(temporal.client.workflow, workspaceId, 'discovery', run.id);
  // ABANDON children outlive their parent. Only derive IDs from the workspace-scoped row.
  if (terminal || (run.stats && typeof run.stats === 'object' && 'streaming' in run.stats)) {
    await Promise.all(['streaming-l2', 'streaming-rl'].map(async (type) => {
      try {
        await temporal.client.workflow.getHandle(`${type}-${run.id}`).cancel();
      } catch (error) {
        if (!isTemporalNotFoundError(error)) throw error;
      }
    }));
  }
  if (terminal) return { runId: run.id, status: run.status };
  return { runId: run.id, status: 'CANCEL_REQUESTED' };
}
