import { ConflictException } from '@nestjs/common';
import type { CompanyProfile, Prisma } from '@prisma/client';
import type { TemporalClient } from '../temporal/temporal.client';
import { candidateWorkflowIdsForLookup } from '../temporal/tenant-workflow-id';
import { resolveDeepUnderstandingWatchdogMs } from './understanding-state';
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
    publishedAt: publishedAt?.toISOString(),
    delivery: parkedAt ? 'parked' : publishedAt ? 'published' : 'pending',
    websiteMatches: !!website && !!payload && typeof payload === 'object' &&
      !Array.isArray(payload) && payload.website === website,
  };
}

/** 只读投影。重试时必须在档案行锁内重新核验，不能信任之前的预览。 */
export async function readStuckUnderstanding(
  tx: Prisma.TransactionClient,
  temporal: TemporalClient | undefined,
  company: Pick<CompanyProfile, 'id' | 'workspaceId' | 'website' | 'updatedAt' | 'status'>,
) {
  const cutoff = new Date(Date.now() - resolveDeepUnderstandingWatchdogMs());
  const client = temporal?.client;
  if (!client || company.status !== 'ENRICHING' || company.updatedAt >= cutoff) return null;

  const { workspaceId, id: companyId, website } = company;
  const command = await captureUnderstandingCommand(tx, workspaceId, companyId, website);
  if (!website || !command?.websiteMatches || command.delivery !== 'published' || !command.publishedAt ||
      new Date(command.publishedAt) >= cutoff || new Date(command.occurredAt) >= cutoff) return null;

  // E1 之前没有阶段行。若有更新的阶段，或还存在另一条在途命令，不能只凭最新命令放行。
  const blocker = await tx.understandingStageRun.findFirst({
    where: {
      workspaceId, companyId,
      OR: [
        { startedAt: { gte: cutoff } },
        { state: 'running', commandId: { not: command.eventId } },
        { state: 'running', website: { not: website } },
      ],
    },
    select: { id: true },
  });
  if (blocker) return null;

  // 旧中继以档案 ID 启动，新中继以事件 ID 启动。四种 ID 共用一个截止时间。
  const ids = [command.eventId, companyId].flatMap(key =>
    candidateWorkflowIdsForLookup(workspaceId, 'understanding', key));
  const deadline = Date.now() + 2000;
  let code: string | undefined;
  for (const id of ids) {
    try {
      const run = await client.withDeadline(deadline, () => client.workflow.getHandle(id).describe());
      if (run.type !== UNDERSTANDING_WORKFLOW || run.workflowId !== id) return null;
      const state = run.status.name;
      if (!['FAILED', 'TIMED_OUT', 'CANCELLED', 'TERMINATED', 'COMPLETED'].includes(state)) return null;
      code ??= state === 'COMPLETED' ? 'COMPLETED_WITHOUT_WRITEBACK' : state;
    } catch (error) {
      if (!(error instanceof Error && error.name === 'WorkflowNotFoundError')) return null;
    }
  }
  return { commandId: command.eventId, failure: { stage: 'workflow', code: code ?? 'NOT_FOUND' } };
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
