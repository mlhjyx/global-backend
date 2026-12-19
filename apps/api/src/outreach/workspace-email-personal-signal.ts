import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EmailPersonalSuppressionSignal, Prisma, SuppressionRecord } from '@prisma/client';
import { isWorkspaceSuppressionRevocable } from '../discovery/suppression-value';
import {
  assertWorkspaceSuppressionPolicyLock,
  type SuppressionPolicyLockReceipt,
} from '../discovery/suppression-policy-lock';

type SignalSource =
  | { reason: 'recipient_request'; sourceKind: 'user'; sourceEventId?: string }
  | { reason: 'unsubscribe_link' | 'unsubscribe' | 'complaint'; sourceKind: 'service'; sourceEventId?: string }
  | { reason: 'hard_bounce' | 'complaint'; sourceKind: 'smtp_transport'; sourceEventId: string };

export const EMAIL_SIGNAL_MANAGEMENT_SELECT = {
  where: { revokedAt: null },
  select: { signalType: true, id: true, actorId: true, occurredAt: true },
  orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
} satisfies Prisma.EmailPersonalSuppressionSignalFindManyArgs;

export function optionalEmailSignalId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new BadRequestException({
      error: { code: 'WORKSPACE_SUPPRESSION_INVALID_SIGNAL_ID', message: 'Signal and command identifiers must be UUIDs' },
    });
  }
  return value.toLowerCase();
}

function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

function emailParentKey(workspaceId: string, value: string) {
  return { workspaceId_type_value: { workspaceId, type: 'email', value } };
}

async function preserveLegacyPreference(tx: Prisma.TransactionClient, parent: SuppressionRecord) {
  if (!isWorkspaceSuppressionRevocable(parent)) return;
  const existing = await tx.emailPersonalSuppressionSignal.findFirst({
    where: { workspaceId: parent.workspaceId, suppressionId: parent.id, signalType: 'recipient_request',
      ...(parent.revokedAt ? {} : { revokedAt: null }) },
    select: { id: true },
  });
  if (!existing) {
    await tx.emailPersonalSuppressionSignal.create({
      data: {
        id: parent.id, workspaceId: parent.workspaceId, suppressionId: parent.id,
        signalType: 'recipient_request', sourceKind: 'legacy_suppression_record', actorId: parent.actorId,
        occurredAt: parent.updatedAt, revokedAt: parent.revokedAt, revokedBy: parent.revokedBy,
      },
    });
  }
}

export async function recordWorkspaceEmailSignal(
  tx: Prisma.TransactionClient,
  lock: SuppressionPolicyLockReceipt,
  input: SignalSource & { workspaceId: string; email: string; actorId: string; occurredAt: Date },
): Promise<{ parent: SuppressionRecord; signal: EmailPersonalSuppressionSignal }> {
  const { workspaceId, email, reason, actorId, sourceKind, sourceEventId, occurredAt } = input;
  assertWorkspaceSuppressionPolicyLock(lock, workspaceId);
  const where = emailParentKey(workspaceId, email);
  let parent = await tx.suppressionRecord.findUnique({ where });
  if (sourceEventId) {
    const replay = await tx.emailPersonalSuppressionSignal.findFirst({
      where: { workspaceId, sourceKind, sourceEventId },
    });
    if (replay) {
      if (!parent || replay.suppressionId !== parent.id || replay.signalType !== reason ||
          (sourceKind === 'user' && replay.actorId !== actorId)) {
        conflict('WORKSPACE_SUPPRESSION_SOURCE_CONFLICT', 'Source event has a different suppression target or payload');
      }
      return { parent, signal: replay };
    }
  }

  const protectionClass = reason === 'hard_bounce' || reason === 'recipient_request' ? 'PREFERENCE' : 'LEGAL';
  if (parent) {
    await preserveLegacyPreference(tx, parent);
    const signalScope = { workspaceId, suppressionId: parent.id, signalType: reason };
    if (reason === 'recipient_request') {
      const active = await tx.emailPersonalSuppressionSignal.findFirst({
        where: { ...signalScope, revokedAt: null },
      });
      if (active) {
        if (sourceEventId) {
          conflict('WORKSPACE_SUPPRESSION_PREFERENCE_ALREADY_ACTIVE', 'An independent preference is already active');
        }
        return { parent, signal: active };
      }
      if (!sourceEventId && await tx.emailPersonalSuppressionSignal.findFirst({
        where: { ...signalScope, revokedAt: { not: null } }, select: { id: true },
      })) {
        conflict('WORKSPACE_SUPPRESSION_SOURCE_REQUIRED', 'A new email preference after withdrawal requires a fresh source event ID');
      }
    } else if (!sourceEventId) {
      const existing = await tx.emailPersonalSuppressionSignal.findFirst({
        where: { ...signalScope, sourceEventId: null },
      });
      if (existing) return { parent, signal: existing };
    }

    if (isWorkspaceSuppressionRevocable(parent)) {
      parent = await tx.suppressionRecord.update({
        where: { id: parent.id },
        data: { reason, protectionClass, actorId, updatedAt: occurredAt, revokedAt: null, revokedBy: null },
      });
    }
  } else {
    parent = await tx.suppressionRecord.create({
      data: { workspaceId, type: 'email', value: email, reason, protectionClass, actorId, updatedAt: occurredAt },
    });
  }

  const signal = await tx.emailPersonalSuppressionSignal.create({
    data: { workspaceId, suppressionId: parent.id, signalType: reason, sourceKind, sourceEventId, actorId, occurredAt },
  });
  return { parent, signal };
}

export async function revokeWorkspaceEmailPreference(
  tx: Prisma.TransactionClient,
  lock: SuppressionPolicyLockReceipt,
  input: { workspaceId: string; email: string; actorId: string; targetSignalId: string; revokeCommandId: string; now: Date },
) {
  const { workspaceId, email, actorId, targetSignalId, revokeCommandId, now } = input;
  assertWorkspaceSuppressionPolicyLock(lock, workspaceId);
  let parent = await tx.suppressionRecord.findUnique({ where: emailParentKey(workspaceId, email) });
  const command = await tx.emailPersonalSuppressionSignal.findFirst({
    where: { workspaceId, revokeCommandId }, select: { id: true },
  });
  if (command && command.id !== targetSignalId) {
    conflict('WORKSPACE_SUPPRESSION_COMMAND_CONFLICT', 'Withdrawal command already has a different target');
  }
  if (!parent) {
    throw new NotFoundException({ error: { code: 'WORKSPACE_SUPPRESSION_NOT_FOUND', message: 'Email suppression record not found' } });
  }
  if (parent.id === targetSignalId) await preserveLegacyPreference(tx, parent);
  const target = await tx.emailPersonalSuppressionSignal.findFirst({
    where: { id: targetSignalId, workspaceId, suppressionId: parent.id },
  });
  if (!target || target.signalType !== 'recipient_request') {
    conflict('WORKSPACE_SUPPRESSION_NOT_REVOCABLE', 'Withdrawal must target a preference at this email address');
  }
  const alreadyRevoked = target.revokedAt !== null;
  if (alreadyRevoked && target.revokeCommandId !== revokeCommandId) {
    conflict('WORKSPACE_SUPPRESSION_COMMAND_CONFLICT', 'Preference was already withdrawn by a different command');
  }
  if (!alreadyRevoked) {
    await tx.emailPersonalSuppressionSignal.update({
      where: { id: target.id }, data: { revokedAt: now, revokedBy: actorId, revokeCommandId },
    });
    if (isWorkspaceSuppressionRevocable(parent)) {
      parent = await tx.suppressionRecord.update({
        where: { id: parent.id }, data: { revokedAt: now, revokedBy: actorId, updatedAt: now },
      });
    }
  }
  const activeSignals = await tx.emailPersonalSuppressionSignal.findMany({
    ...EMAIL_SIGNAL_MANAGEMENT_SELECT,
    where: { workspaceId, suppressionId: parent.id, revokedAt: null },
  });
  return { parent, activeSignals, alreadyRevoked };
}
