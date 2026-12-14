import type { Prisma } from '@prisma/client';

// E-280: Evidenced explicit positive/negative outreach outcomes are surfaced as
// read-only human references while keeping automatic ICP mutation strictly off
// (`eligible: false`, DB wire `learningState: 'held' | 'excluded_test'` unchanged).
export interface OutreachLearningFact {
  sourceCategory?: string | null;
  erased?: boolean;
  superseded?: boolean;
  changeKind?: string | null;
  eventType?: string | null;
  details?: { replyClass?: string; lostReason?: string; intents?: readonly string[] };
  hasEvidence?: boolean;
}

export type OutreachFeedbackSentiment = 'positive' | 'negative';

export interface OutreachHumanReferenceDecision {
  readonly available: boolean;
  readonly sentiment: OutreachFeedbackSentiment | null;
  readonly autoApplyDisabled: true;
}

export interface OutreachLearningDecision {
  readonly eligible: false;
  readonly learningState: 'held' | 'excluded_test';
  readonly reason: string;
  readonly humanReference: OutreachHumanReferenceDecision;
}

const weakEvents = new Set([
  'engagement_created', 'contact_plan_available', 'touch_attempted', 'smtp_accepted',
  'bounce_temporary', 'out_of_office', 'manual_touch_completed', 'seller_reported_reply',
  'inquiry_drafted', 'deferred', 'legacy_opportunity_created',
]);

/** 有证据的明确正向外联结果（E-280 人工参考）。 */
export const EXPLICIT_POSITIVE_OUTREACH_EVENTS: ReadonlySet<string> = new Set([
  'positive_reply',
  'opportunity_confirmed',
  'meeting_booked',
  'meeting_held',
  'sample_sent',
  'sample_received',
  'quote_issued',
  'negotiation_started',
  'trial_order',
  'won',
  'repeat_order',
]);

/**
 * 有证据的明确负向外联结果（E-280 人工参考）。
 * 退信（bounce_invalid_address / bounce_policy）反映地址或投递策略问题而非买家意向，不归入负向画像反馈。
 */
export const EXPLICIT_NEGATIVE_OUTREACH_EVENTS: ReadonlySet<string> = new Set([
  'unsubscribed',
  'complaint',
  'inquiry_rejected',
  'lost',
]);

export function classifyOutreachFeedbackSentiment(
  eventType: string | null | undefined,
): OutreachFeedbackSentiment | null {
  if (typeof eventType !== 'string') return null;
  if (EXPLICIT_POSITIVE_OUTREACH_EVENTS.has(eventType)) return 'positive';
  if (EXPLICIT_NEGATIVE_OUTREACH_EVENTS.has(eventType)) return 'negative';
  return null;
}

export function outreachLearningDecision(fact: OutreachLearningFact): OutreachLearningDecision {
  const learningState = fact.sourceCategory === 'test_or_demo' ? 'excluded_test' as const : 'held' as const;
  let reason: string;
  let sentiment: OutreachFeedbackSentiment | null = null;
  if (fact.erased || fact.superseded || fact.changeKind === 'retract') {
    reason = 'inactive';
  } else if (learningState === 'excluded_test') {
    reason = 'test_or_demo';
  } else if (!['system_observed', 'seller_confirmed'].includes(fact.sourceCategory ?? '')) {
    reason = 'unclassified';
  } else if (
    !fact.hasEvidence ||
    weakEvents.has(fact.eventType ?? '') ||
    fact.details?.replyClass === 'out_of_office'
  ) {
    reason = 'weak_signal';
  } else {
    sentiment = classifyOutreachFeedbackSentiment(fact.eventType);
    reason = sentiment !== null ? 'human_reference_only' : 'awaiting_learning_mapping';
  }
  return {
    eligible: false,
    learningState,
    reason,
    humanReference: {
      available: sentiment !== null,
      sentiment,
      autoApplyDisabled: true,
    },
  };
}

export interface OutreachHumanReferenceItem {
  readonly eventId: string;
  readonly eventType: string;
  readonly sentiment: OutreachFeedbackSentiment;
  readonly sourceCategory: string;
  readonly occurredAt: string | null;
  readonly evidenceCount: number;
  readonly companyId: string | null;
  readonly companyName: string | null;
  readonly domain: string | null;
  readonly country: string | null;
  readonly industry: string | null;
  readonly detailSummary: string | null;
}

export interface OutreachHumanReferenceSummary {
  /** E-280：明确告知前端与操作者——自动改画像保持关闭，仅作人工审阅参考。 */
  readonly autoApplyIcpChanges: false;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly items: readonly OutreachHumanReferenceItem[];
}

function summarizeDetails(details: unknown): string | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const obj = details as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj.stage === 'string' && obj.stage.trim()) parts.push(`stage=${obj.stage.trim()}`);
  if (typeof obj.lostReason === 'string' && obj.lostReason.trim()) parts.push(`lostReason=${obj.lostReason.trim()}`);
  if (typeof obj.bounceClass === 'string' && obj.bounceClass.trim()) parts.push(`bounceClass=${obj.bounceClass.trim()}`);
  if (Array.isArray(obj.intents)) {
    const intents = obj.intents.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (intents.length > 0) parts.push(`intents=${intents.join(',')}`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/**
 * E-280：从当前空间读取本 ICP 下有证据、未擦除、未被更正/撤回、非测试来源的明确正反外联反馈，
 * 仅作人工参考（不含任何具名联系人或邮箱 PII，且绝不自动修改 ICP）。
 */
export async function loadHumanReferenceOutreachFeedback(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  icpId: string,
  limit = 30,
): Promise<OutreachHumanReferenceSummary> {
  const receiptRepo = (tx as unknown as {
    outreachOutcomeReceipt?: { findMany?: (...args: unknown[]) => Promise<unknown[]> };
  }).outreachOutcomeReceipt;
  if (typeof receiptRepo?.findMany !== 'function') {
    return { autoApplyIcpChanges: false, positiveCount: 0, negativeCount: 0, items: [] };
  }

  const rows = await tx.outreachOutcomeReceipt.findMany({
    where: {
      workspaceId,
      icpId,
      erasedAt: null,
      learningState: 'held',
    },
    select: {
      eventId: true,
      eventType: true,
      sourceCategory: true,
      changeKind: true,
      occurredAt: true,
      receivedAt: true,
      evidenceRefs: true,
      details: true,
      buyerCompanyId: true,
      corrections: { select: { id: true }, take: 1 },
    },
    orderBy: [{ occurredAt: 'desc' }, { receivedAt: 'desc' }],
    take: 100,
  });

  const qualified: Array<{
    row: (typeof rows)[number];
    sentiment: OutreachFeedbackSentiment;
    evidenceCount: number;
  }> = [];

  for (const row of rows) {
    const evidenceCount = Array.isArray(row.evidenceRefs) ? row.evidenceRefs.length : 0;
    const detailsObj =
      row.details && typeof row.details === 'object' && !Array.isArray(row.details)
        ? (row.details as { replyClass?: string; lostReason?: string; intents?: readonly string[] })
        : undefined;
    const decision = outreachLearningDecision({
      sourceCategory: row.sourceCategory,
      erased: false,
      superseded: row.corrections.length > 0,
      changeKind: row.changeKind,
      eventType: row.eventType,
      details: detailsObj,
      hasEvidence: evidenceCount > 0,
    });
    if (!decision.humanReference.available || !decision.humanReference.sentiment) continue;
    qualified.push({
      row,
      sentiment: decision.humanReference.sentiment,
      evidenceCount,
    });
  }

  const companyIds = [
    ...new Set(
      qualified
        .map((entry) => entry.row.buyerCompanyId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const companies = companyIds.length
    ? await tx.canonicalCompany.findMany({
        where: { id: { in: companyIds } },
        select: { id: true, name: true, domain: true, country: true, industry: true },
      })
    : [];
  const companyById = new Map(companies.map((c) => [c.id, c]));

  let positiveCount = 0;
  let negativeCount = 0;
  const items: OutreachHumanReferenceItem[] = [];
  for (const entry of qualified) {
    if (entry.sentiment === 'positive') positiveCount += 1;
    else negativeCount += 1;
    if (items.length >= limit) continue;
    const company = entry.row.buyerCompanyId ? companyById.get(entry.row.buyerCompanyId) : undefined;
    items.push({
      eventId: entry.row.eventId,
      eventType: entry.row.eventType ?? 'unknown',
      sentiment: entry.sentiment,
      sourceCategory: entry.row.sourceCategory ?? 'unknown',
      occurredAt: (entry.row.occurredAt ?? entry.row.receivedAt)?.toISOString() ?? null,
      evidenceCount: entry.evidenceCount,
      companyId: entry.row.buyerCompanyId ?? null,
      companyName: company?.name ?? null,
      domain: company?.domain ?? null,
      country: company?.country ?? null,
      industry: company?.industry ?? null,
      detailSummary: summarizeDetails(entry.row.details),
    });
  }

  return {
    autoApplyIcpChanges: false,
    positiveCount,
    negativeCount,
    items,
  };
}
