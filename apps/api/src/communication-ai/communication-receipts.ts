import type { CommunicationRequest } from '@global/contracts';
import type { CommunicationBilling } from './communication-billing';
import type { PrismaService } from '../prisma/prisma.service';
import { fail, HOUR, TIMEOUT, type Identity } from './communication-policy';

function utcDay(now: number) {
  return new Date(Math.floor(now / (24 * HOUR)) * 24 * HOUR);
}

export class CommunicationReceipts {
  constructor(private readonly db: PrismaService) {}

  reserve({ workspaceId, userId }: Identity, req: CommunicationRequest, requestHmac: string, charge?: { billing: CommunicationBilling; model: string }) {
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
      // No fee can be held without the corresponding quota slot and running receipt.
      if (charge) await charge.billing.reserve(tx, { workspaceId, userId }, req, requestHmac, charge.model);
      return null;
    });
  }

  finish(
    workspaceId: string,
    requestId: string,
    requestHmac: string,
    status: 'completed' | 'OUTCOME_UNKNOWN' | 'OUTPUT_INVALID',
    ciphertext: string | null = null,
    revoked?: { billing: CommunicationBilling; model: string; identity: Identity; req: CommunicationRequest },
  ) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      if (revoked) {
        if (status !== 'OUTCOME_UNKNOWN' || revoked.identity.workspaceId !== workspaceId ||
            revoked.req.requestId !== requestId) fail(409, 'REQUEST_CHANGED');
      }
      // The permit UPDATE reads the receipt but only locks the charge. Serialize
      // every transition out of running with admission and beforeModelWire.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}::text, 12171300))`;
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
      if (revoked) {
        // A rejected charge update aborts PostgreSQL's transaction. Keep the
        // terminal receipt and its lock even when the hold must be retained.
        await tx.$executeRaw`SAVEPOINT communication_release`;
        try {
          await revoked.billing.releaseRevoked(tx, revoked.identity, revoked.req, requestHmac, revoked.model);
        } catch {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT communication_release`;
        }
        await tx.$executeRaw`RELEASE SAVEPOINT communication_release`;
      }
    });
  }

  redact(workspaceId: string, requestId: string, requestHmac: string) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      await tx.communicationReceipt.updateMany({
        where: { workspaceId, requestId, requestHmac, status: 'completed' },
        data: { status: 'OUTCOME_UNKNOWN', ciphertext: null, resultExpiresAt: null },
      });
    });
  }

  cleanup(workspaceId: string) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}::text, 12171300))`;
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
