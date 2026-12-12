import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { TemporalClient } from '../temporal/temporal.client';
import { candidateWorkflowIdsForLookup } from '../temporal/tenant-workflow-id';
import { UNDERSTANDING_WORKFLOW } from '../temporal/understanding.constants';

export async function captureUnderstandingCommand(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  website: string | null,
) {
  const latest = await tx.outboxEvent.findFirst({
    where: { workspaceId, aggregateId: companyId, aggregateType: 'CompanyProfile', eventType: 'CompanyProfileCreated' },
    orderBy: { id: 'desc' },
    select: { eventId: true, payload: true, occurredAt: true, publishedAt: true, parkedAt: true },
  });
  if (!latest) return null;
  const { payload, eventId, occurredAt, publishedAt, parkedAt } = latest;
  return {
    eventId,
    occurredAt: occurredAt.toISOString(),
    delivery: parkedAt ? 'parked' : publishedAt ? 'published' : 'pending',
    websiteMatches: !!website && !!payload && typeof payload === 'object' &&
      !Array.isArray(payload) && payload.website === website,
  };
}

// 仅核验最后一次命令。结束、查无历史或无法连接都不授权重新抓取或修改档案。
export async function understandingConflict(
  temporal: TemporalClient,
  workspaceId: string,
  status: 'ENRICHING' | 'DRAFT',
  command: Awaited<ReturnType<typeof captureUnderstandingCommand>>,
): Promise<ConflictException> {
  const conflict = (recovery: string, workflowId?: string, workflowStatus?: string) =>
    new ConflictException({
      error: {
        code: 'UNDERSTANDING_IN_PROGRESS',
        message: recovery === 'active' ? '企业理解正在进行中，请稍后重试' :
          '企业理解已受理，需核对最后一次任务和档案写回，未重新启动',
        details: { status, ...command, recovery, workflowId, workflowStatus },
      },
    });
  if (!command) return conflict('command_unknown');
  const ids = candidateWorkflowIdsForLookup(workspaceId, 'understanding', command.eventId);
  const client = temporal?.client;
  if (!client) return conflict('unavailable', ids[0]);
  const deadline = Date.now() + 2000;
  for (const id of ids) {
    try {
      const run = await client.withDeadline(deadline, () => client.workflow.getHandle(id).describe());
      if (run.type !== UNDERSTANDING_WORKFLOW || run.workflowId !== id) return conflict('command_unknown', id);
      const state = run.status.name;
      if (state === 'RUNNING') return conflict('active', id, state);
      if (state === 'COMPLETED') return conflict('completed_without_writeback', id, state);
      return conflict('closed_unverified', id, state);
    } catch (error) {
      if (!(error instanceof Error && error.name === 'WorkflowNotFoundError')) return conflict('unavailable', id);
    }
  }
  return conflict('history_unknown', ids[0]);
}
