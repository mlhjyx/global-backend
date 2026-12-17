import type { CommunicationRequest } from '@global/contracts';
import type { PrismaService } from '../prisma/prisma.service';
import { fail, HOUR, TIMEOUT, type Identity } from './communication-policy';

function utcDay(now: number) {
  return new Date(Math.floor(now / (24 * HOUR)) * 24 * HOUR);
}

export class CommunicationReceipts {
  constructor(private readonly db: PrismaService) {}

  reserve({ workspaceId, userId }: Identity, req: CommunicationRequest, requestHmac: string) {
    const { requestId, task, taskVersion } = req;
    return this.db.withWorkspace(workspaceId, async (tx) => {
      // Serialize admission across API instances. Never hold this lock during execution.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}::text, 12171300))`;
      const now = Date.now();
      if (now - Date.parse(req.startedAt) >= 24 * HOUR) fail(409, 'RESULT_EXPIRED');
      const previous = await tx.communicationReceipt.findUnique({
        where: { workspaceId_requestId: { workspaceId, requestId } },
      });
      if (previous) {
        if (previous.userId !== userId) fail(404, 'NOT_FOUND');
        if (previous.requestHmac !== requestHmac || previous.task !== task || previous.taskVersion !== taskVersion) {
          fail(409, 'REQUEST_CHANGED');
        }
        return previous;
      }
      const day = utcDay(now);
      const quota = await tx.communicationDailyQuota.findUnique({
        where: { workspaceId_day: { workspaceId, day } },
      });
      if ((quota?.requests ?? 0) >= 300) {
        fail(429, 'LIMIT_REACHED', Math.max(1, Math.ceil((day.getTime() + 24 * HOUR - now) / 1000)));
      }
      const member = await tx.communicationReceipt.count({
        where: { workspaceId, userId, createdAt: { gt: new Date(now - HOUR) } },
      });
      if (member >= 60) fail(429, 'LIMIT_REACHED', 60);
      const running = await tx.communicationReceipt.count({
        where: {
          workspaceId,
          status: 'running',
          createdAt: { gt: new Date(now - TIMEOUT) },
        },
      });
      if (running >= 2) fail(429, 'LIMIT_REACHED', Math.ceil(TIMEOUT / 1000));
      await tx.communicationDailyQuota.upsert({
        where: { workspaceId_day: { workspaceId, day } },
        create: { workspaceId, day, requests: 1 },
        update: { requests: { increment: 1 } },
      });
      await tx.communicationReceipt.create({
        data: {
          workspaceId,
          requestId,
          userId,
          task,
          taskVersion,
          requestHmac,
          status: 'running',
          createdAt: new Date(now),
        },
      });
      return null;
    });
  }

  finish(
    workspaceId: string,
    requestId: string,
    requestHmac: string,
    status: 'completed' | 'OUTCOME_UNKNOWN' | 'OUTPUT_INVALID',
    ciphertext: string | null = null,
  ) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      const now = Date.now();
      const { count } = await tx.communicationReceipt.updateMany({
        where: {
          workspaceId,
          requestId,
          requestHmac,
          status: 'running',
          ...(status !== 'OUTCOME_UNKNOWN' ? { createdAt: { gt: new Date(now - TIMEOUT) } } : {}),
        },
        data: {
          status,
          ciphertext,
          resultExpiresAt: ciphertext ? new Date(now + 15 * 60000) : null,
        },
      });
      if (count !== 1) fail(409, 'OUTCOME_UNKNOWN');
    });
  }

  cleanup(workspaceId: string) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      const now = Date.now();
      await tx.communicationReceipt.updateMany({
        where: {
          workspaceId,
          status: 'running',
          createdAt: { lte: new Date(now - TIMEOUT) },
        },
        data: { status: 'OUTCOME_UNKNOWN' },
      });
      await tx.communicationReceipt.updateMany({
        where: {
          workspaceId,
          resultExpiresAt: { lte: new Date(now) },
          ciphertext: { not: null },
        },
        data: { ciphertext: null },
      });
      // Include the 60 s future tolerance even if startedAt was ahead of admission.
      await tx.communicationReceipt.deleteMany({
        where: {
          workspaceId,
          createdAt: { lt: new Date(now - 24 * HOUR - 60000) },
        },
      });
      await tx.communicationDailyQuota.deleteMany({
        where: { workspaceId, day: { lt: utcDay(now - 24 * HOUR) } },
      });
    });
  }
}
