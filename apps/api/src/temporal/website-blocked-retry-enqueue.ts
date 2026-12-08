import type { Prisma } from '@prisma/client';
import { CUSTOMER_COMMAND_VERSION, isCommandUuid } from './customer-command';

export const WEBSITE_BLOCKED_RETRY_EVENT = 'WebsiteBlockedRetryScheduled' as const;

export interface WebsiteBlockedRetryOutboxPayload {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly icpId?: string;
  readonly sourceRunId: string;
  readonly retryAt: string;
}

export interface EnqueueWebsiteBlockedRetryInput {
  readonly workspaceId: string;
  readonly companyId: string;
  readonly retryAt: string;
  readonly icpId?: string;
  readonly sourceRunId: string;
  readonly producer?: string;
}

function sanitizeSourceRunId(raw: string): string {
  const cleaned = raw.trim().slice(0, 120);
  return cleaned || 'unknown';
}

/**
 * 第一档 ②（规格 §2.3）：在当前租户 `withWorkspace` 事务内原子写入单次隔时复测内部 Outbox 命令。
 * - 负载严格零 PII，仅包含 `{ workspaceId, companyId, icpId?, sourceRunId, retryAt }`；
 * - 仅由首次 `HTTP_BLOCKED (consecutiveFailures === 1)` 调用，且同公司已有未发布待派发命令时幂等去重；
 * - 使用 `CUSTOMER_COMMAND_VERSION`（v4），便于到期唤醒后经 `withCustomerCommand` 核验授权。
 */
export async function enqueueWebsiteBlockedRetryInTx(
  tx: Prisma.TransactionClient,
  input: EnqueueWebsiteBlockedRetryInput,
): Promise<boolean> {
  if (!isCommandUuid(input.workspaceId) || !isCommandUuid(input.companyId)) {
    return false;
  }
  const retryAtMs = Date.parse(input.retryAt);
  if (!Number.isFinite(retryAtMs)) {
    return false;
  }
  if (typeof tx.outboxEvent?.create !== 'function') {
    return false;
  }

  const normalizedRetryAt = new Date(retryAtMs).toISOString();
  const icpId = input.icpId && isCommandUuid(input.icpId) ? input.icpId : undefined;
  const sourceRunId = sanitizeSourceRunId(input.sourceRunId);

  if (typeof tx.outboxEvent.findFirst === 'function') {
    const pending = await tx.outboxEvent.findFirst({
      where: {
        workspaceId: input.workspaceId,
        eventType: WEBSITE_BLOCKED_RETRY_EVENT,
        aggregateType: 'CanonicalCompany',
        aggregateId: input.companyId,
        publishedAt: null,
        parkedAt: null,
      },
      select: { id: true },
    });
    if (pending) return false;
  }

  const payload: WebsiteBlockedRetryOutboxPayload = {
    workspaceId: input.workspaceId,
    companyId: input.companyId,
    ...(icpId ? { icpId } : {}),
    sourceRunId,
    retryAt: normalizedRetryAt,
  };

  await tx.outboxEvent.create({
    data: {
      workspaceId: input.workspaceId,
      eventType: WEBSITE_BLOCKED_RETRY_EVENT,
      schemaVersion: CUSTOMER_COMMAND_VERSION,
      aggregateType: 'CanonicalCompany',
      aggregateId: input.companyId,
      producer: input.producer ?? 'web-origin-resolver',
      correlationId: sourceRunId,
      privacyClassification: 'INTERNAL',
      payload: payload as unknown as Prisma.InputJsonValue,
    },
  });
  return true;
}
