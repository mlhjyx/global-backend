import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { recordWorkspaceEmailSignal } from './workspace-email-personal-signal';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { OutreachDncService } from './outreach-dnc.service';
import {
  buildVerificationRequestHash,
  recordContactPointVerificationEvent,
} from '../discovery/contact-point-verification-event';
import {
  confidenceForState,
  transitionVerificationState,
  verifiedAtStateColumns,
  type EmailVerificationState,
} from '../discovery/contact-point-verification-state';
import {
  setEmailPointConfidence,
  setEmailPointState,
} from '../discovery/contact-point-writer';

/**
 * 发送侧 bounce/complaint 回写（P1-13 引擎侧，ch02 §2.3.6.6）：gain-saas 的 SMTP transport
 * 把每条投递结果经服务令牌回写引擎，驱动四态状态机与抑制：
 *
 *  - `hard_bounce`（5xx/无效邮箱）→ INVALID（清 catch-all）+ suppression(email, bounce, PREFERENCE)；
 *  - `soft_bounce` ×3（同一邮箱点自最近一次复验成功后累计）→ UNKNOWN + `next_reverify_at=+24h`（§2.3.6.6 明定，
 *    此处显式降级——软退是地址侧的负向事实，覆盖状态机「VALID 遇 unknown 不降级」的重试语义）；
 *  - `complaint` → 状态不变、confidence 归 0、新证据行 allowedActions 去 outreach +
 *    suppression(email, complaint, LEGAL)。
 *
 * 幂等：`messageId` 进事件账唯一键（provider=smtp_transport）。已绑定原邮箱的重放可补全全局硬退信；
 * 原始邮件地址不进证据 JSON（只有 messageId/事件/响应码）。
 */

/**
 * 允许写入平台全局硬退信表（跨空间共享）的 RFC 3463 / RFC 7505 永久「收件地址不存在」增强状态码：
 *  - 5.1.1：Bad destination mailbox address（邮箱不存在）
 *  - 5.1.2：Bad destination system address（收件域不存在/不收信）
 *  - 5.1.3：Bad destination mailbox address syntax（永久无效地址语法）
 *  - 5.1.6：Destination mailbox has moved, No forwarding address（邮箱已失效无转发）
 *  - 5.1.10：Recipient address has null MX（空 MX 拒收）
 *
 * 刻意排除 5.1.0（部分网关用于信誉/发件方拒收）、5.7.x（策略/DMARC/垃圾邮件拒收）、5.2.2（邮箱满）
 * 以及不带增强状态码的裸 550，避免单租户发信信誉或配置问题污染全平台。
 */
export const GLOBAL_HARD_BOUNCE_ENHANCED_CODES: ReadonlySet<string> = new Set([
  '5.1.1',
  '5.1.2',
  '5.1.3',
  '5.1.6',
  '5.1.10',
]);

const ENHANCED_STATUS_CODE_RE = /(?:^|[^\d.])(5\.\d{1,3}\.\d{1,3})(?:$|[^\d.])/gu;

export function extractGlobalHardBounceEnhancedCode(smtpCode?: string | null): string | null {
  if (typeof smtpCode !== 'string' || !smtpCode.trim()) return null;
  for (const match of smtpCode.matchAll(ENHANCED_STATUS_CODE_RE)) {
    const code = match[1];
    if (code && GLOBAL_HARD_BOUNCE_ENHANCED_CODES.has(code)) return code;
  }
  return null;
}

export function isGlobalHardBounceSmtpCode(smtpCode?: string | null): boolean {
  return extractGlobalHardBounceEnhancedCode(smtpCode) !== null;
}

export const CONTACT_BOUNCE_EVENTS = ['hard_bounce', 'soft_bounce', 'complaint'] as const;
export type ContactBounceEvent = (typeof CONTACT_BOUNCE_EVENTS)[number];

export const CONTACT_BOUNCE_SOFT_THRESHOLD = 3;
const PROVIDER_KEY = 'smtp_transport';

export interface ContactBounceInput {
  event: ContactBounceEvent;
  messageId: string;
  smtpCode?: string;
  receivedAt?: string;
}

export interface ContactBounceOutcome {
  action: 'invalidated' | 'recorded' | 'rescheduled' | 'suppressed' | 'duplicate';
  duplicate: boolean;
}

const EVENT_VERDICT = {
  hard_bounce: 'invalid',
  soft_bounce: 'unknown',
  complaint: 'blocked',
} as const;

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

@Injectable()
export class ContactBounceService {
  private clock: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly dnc?: OutreachDncService,
  ) {}

  /** 测试注入时钟（不走构造参数——Nest 会把函数类型当 provider 解析）。 */
  withClock(clock: () => Date): this {
    this.clock = clock;
    return this;
  }

  async record(
    workspaceId: string,
    pointId: string,
    input: ContactBounceInput,
  ): Promise<ContactBounceOutcome> {
    if (!CONTACT_BOUNCE_EVENTS.includes(input.event)) {
      invalid('OUTREACH_BOUNCE_INVALID_EVENT', 'event must be hard_bounce|soft_bounce|complaint');
    }
    const messageId = input.messageId?.trim();
    if (!messageId || messageId.length > 256) {
      invalid('OUTREACH_BOUNCE_INVALID_MESSAGE_ID', 'messageId must be 1..256 characters');
    }
    if (input.receivedAt !== undefined && Number.isNaN(Date.parse(input.receivedAt))) {
      invalid('OUTREACH_BOUNCE_INVALID_RECEIVED_AT', 'receivedAt must be an ISO timestamp');
    }
    const attemptedAt = this.clock();
    const occurredAt = input.receivedAt ? new Date(input.receivedAt) : attemptedAt;
    workspaceId = workspaceId.toLowerCase();

    let hardBounceEmailToGlobalize: string | null = null;
    const shouldGlobalizeHardBounce =
      input.event === 'hard_bounce' && isGlobalHardBounceSmtpCode(input.smtpCode);
    const outcome = await this.prisma.withWorkspace(workspaceId, async (tx): Promise<ContactBounceOutcome> => {
      const suppressionLock = input.event === 'soft_bounce' ? null : await lockWorkspaceSuppressionPolicy(tx, workspaceId);
      if (input.event === 'soft_bounce') {
        // 串行化同一邮箱的计数与降级，避免并发回写各自只看见两次退信。
        await tx.$queryRaw`
          SELECT id FROM public.contact_point
          WHERE workspace_id = ${workspaceId}::uuid AND id = ${pointId}::uuid
          FOR NO KEY UPDATE`;
      }
      const point = await tx.contactPoint.findUnique({
        where: { id: pointId, workspaceId },
        select: {
          id: true,
          type: true,
          value: true,
          contactId: true,
          verificationState: true,
          validSince: true,
          nextReverifyAt: true,
        },
      });
      if (!point) {
        throw new NotFoundException({
          error: { code: 'CONTACT_POINT_NOT_FOUND', message: 'contact point not found' },
        });
      }
      if (point.type !== 'email') {
        throw new ConflictException({
          error: { code: 'CONTACT_BOUNCE_NOT_EMAIL', message: 'bounce events apply to email points only' },
        });
      }

      const requestHash = buildVerificationRequestHash(pointId, PROVIDER_KEY, messageId);
      const detail = `bounce_event:${input.event}${input.smtpCode ? `:${input.smtpCode}` : ''}`;
      // 迟到的软退信按实际发生时间归档，避免计入复验后的新周期。
      const softAt = occurredAt < attemptedAt ? occurredAt : attemptedAt;
      const event = await recordContactPointVerificationEvent(tx, {
        ...(input.event === 'soft_bounce' ? { createdAt: softAt } : {}),
        workspaceId,
        contactPointId: pointId,
        providerKey: PROVIDER_KEY,
        method: 'import',
        verdict: EVENT_VERDICT[input.event],
        detail,
        costMicrousd: 0,
        actorId: 'gain-saas:smtp_transport',
        requestHash,
      });
      const canonicalEmail = canonicalizeSuppressionValue('email', point.value);
      if (event.duplicate) {
        const original = event.id && await tx.contactPointVerificationEvent.findFirst({
          where: { id: event.id, workspaceId, contactPointId: pointId, providerKey: PROVIDER_KEY, requestHash },
          select: { detail: true, verdict: true },
        });
        if (!original || original.detail !== detail || original.verdict !== EVENT_VERDICT[input.event]) {
          throw new ConflictException({ error: {
            code: 'OUTREACH_BOUNCE_REPLAY_CONFLICT', message: 'Delivery event could not be matched to the recorded payload',
          } });
        }
        if (suppressionLock) {
          const originalSignal = await tx.emailPersonalSuppressionSignal.findFirst({
            where: { workspaceId, sourceKind: PROVIDER_KEY, sourceEventId: event.id! },
            select: {
              signalType: true, occurredAt: true, revokedAt: true,
              suppression: { select: { value: true, revokedAt: true } },
            },
          });
          // The legacy event ledger authenticates receipt but has no address binding.
          // A hold on the current mutable point's address cannot establish original protection.
          if (!canonicalEmail || !originalSignal || originalSignal.signalType !== input.event ||
              originalSignal.revokedAt || originalSignal.suppression.revokedAt ||
              originalSignal.suppression.value !== canonicalEmail) {
            throw new ConflictException({ error: {
              code: 'OUTREACH_BOUNCE_REPLAY_TARGET_UNVERIFIED', message: 'Original delivery address and active protection could not be confirmed',
            } });
          }
          let timeMatches = originalSignal.occurredAt.getTime() === occurredAt.getTime();
          if (input.receivedAt === undefined) {
            // The stored occurrence time alone cannot tell whether the sender originally supplied it.
            const receipts = await tx.fieldEvidence.findMany({
              where: {
                workspaceId, entityType: 'contact', entityId: point.contactId,
                field: 'email.delivery', providerKey: PROVIDER_KEY,
                value: { path: ['message_id'], equals: messageId },
              },
              select: { value: true }, take: 2,
            });
            const payload = receipts[0]?.value as Prisma.JsonObject | undefined;
            timeMatches = receipts.length === 1 && payload?.event === input.event &&
              payload.smtp_code === (input.smtpCode ?? null) && payload.received_at === null;
          }
          if (!timeMatches) {
            throw new ConflictException({ error: {
              code: 'OUTREACH_BOUNCE_REPLAY_CONFLICT', message: 'Delivery event occurrence time does not match the original',
            } });
          }
          if (shouldGlobalizeHardBounce) hardBounceEmailToGlobalize = canonicalEmail;
        }
        return { action: 'duplicate', duplicate: true };
      }

      const current: EmailVerificationState = point.verificationState as EmailVerificationState;
      let action: ContactBounceOutcome['action'];
      let resultingState: EmailVerificationState = current;
      let resultingConfidence = confidenceForState(current);

      if (input.event === 'hard_bounce') {
        const transition = transitionVerificationState(
          { state: current, validSince: point.validSince, nextReverifyAt: point.nextReverifyAt },
          { verdict: 'invalid' },
          attemptedAt,
        );
        const columns = verifiedAtStateColumns(transition);
        await setEmailPointState(tx, {
          pointId,
          state: columns.verificationState,
          status: columns.status,
          validSince: columns.validSince,
          verifiedAt: columns.verifiedAt,
          nextReverifyAt: columns.nextReverifyAt,
          confidence: columns.confidence,
          verificationProvider: PROVIDER_KEY,
          verificationMethod: 'import',
          catchAll: 'unknown',
          catchAllClass: null,
          lastVerificationEventId: event.id,
        });
        resultingState = columns.verificationState;
        resultingConfidence = columns.confidence;
        action = 'invalidated';
      } else if (input.event === 'soft_bounce') {
        // 旧投递证据只关联联系人。使用按邮箱点去重的验证事件账（已包含本次事件）。
        // VALID 连续复验不更新 validSince；失败尝试也会更新 verifiedAt，不能据此清零。
        // 同一轮的供应商单步结果可能与最终裁决不同。只采用复验终态或明确的人工/导入确认。
        const lastResolved = await tx.contactPointVerificationEvent.findFirst({
          where: {
            workspaceId,
            contactPointId: pointId,
            providerKey: { not: PROVIDER_KEY },
            OR: [
              { detail: { contains: ';resolved=VALID/' } },
              { detail: { contains: ';resolved=CATCH_ALL_RISKY/' } },
              { method: { in: ['operator', 'import'] }, verdict: 'valid' },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const since = lastResolved && (!point.validSince || lastResolved.createdAt > point.validSince)
          ? lastResolved.createdAt : point.validSince;
        const softBounces = current === 'INVALID' || (since && softAt <= since)
          ? 0
          : await tx.contactPointVerificationEvent.count({
              where: {
                workspaceId,
                contactPointId: pointId,
                providerKey: PROVIDER_KEY,
                verdict: 'unknown',
                OR: [
                  { detail: 'bounce_event:soft_bounce' },
                  { detail: { startsWith: 'bounce_event:soft_bounce:' } },
                ],
                ...(since ? { createdAt: { gt: since } } : {}),
              },
            });
        if (softBounces >= CONTACT_BOUNCE_SOFT_THRESHOLD) {
          // §2.3.6.6：软退 ×3 → UNKNOWN（显式降级，覆盖状态机的 VALID 保留语义）+ 24h 重验。
          resultingState = 'UNKNOWN';
          resultingConfidence = Math.max(0, confidenceForState('UNKNOWN') - 10);
          await setEmailPointState(tx, {
            pointId,
            state: resultingState,
            status: 'UNVERIFIED',
            validSince: null,
            verifiedAt: attemptedAt,
            nextReverifyAt: new Date(attemptedAt.getTime() + 24 * 3_600_000),
            confidence: resultingConfidence,
            verificationProvider: PROVIDER_KEY,
            verificationMethod: 'import',
            lastVerificationEventId: event.id,
          });
          action = 'rescheduled';
        } else {
          action = 'recorded';
        }
      } else {
        // complaint：状态不变、confidence 归 0、可触达动作由新证据行收敛到 display/match。
        await setEmailPointConfidence(tx, {
          pointId,
          confidence: 0,
          lastVerificationEventId: event.id,
        });
        resultingConfidence = 0;
        action = 'suppressed';
      }

      // Appending the SMTP fact also updates the exact-address projection in this transaction.
      if (canonicalEmail && suppressionLock && event.id && input.event !== 'soft_bounce') {
        await recordWorkspaceEmailSignal(tx, suppressionLock, {
          workspaceId, email: canonicalEmail, reason: input.event, sourceKind: PROVIDER_KEY,
          sourceEventId: event.id, actorId: 'service:gain-saas:smtp_transport', occurredAt,
        });
        if (shouldGlobalizeHardBounce) hardBounceEmailToGlobalize = canonicalEmail;
      }

      // 投递证据（无 PII：只有事件/响应码/messageId/时间）。
      await tx.fieldEvidence.create({
        data: {
          workspaceId,
          entityType: 'contact',
          entityId: point.contactId,
          field: 'email.delivery',
          value: {
            event: input.event,
            smtp_code: input.smtpCode ?? null,
            message_id: messageId,
            received_at: input.receivedAt ?? null,
            resulting_state: resultingState,
          } as unknown as Prisma.InputJsonValue,
          providerKey: PROVIDER_KEY,
          license: 'public',
          allowedActions: (input.event === 'complaint'
            ? ['display', 'match']
            : resultingState === 'VALID'
              ? ['display', 'match', 'outreach']
              : ['display', 'match']) as unknown as Prisma.InputJsonValue,
          confidence: resultingConfidence / 100,
          dataClass: 'green',
        },
      });

      return { action, duplicate: false };
    });

    if (hardBounceEmailToGlobalize && this.dnc) {
      await this.dnc.suppressGlobal({
        email: hardBounceEmailToGlobalize,
        reason: 'hard_bounce',
        source: 'engine:smtp_hard_bounce',
      });
    }
    return outcome;
  }
}
