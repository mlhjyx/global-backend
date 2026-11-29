import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { RequestContext } from '../auth/request-context';
import { PrismaService } from '../prisma/prisma.service';
import type {
  FeedbackOutcome,
  FeedbackRejectionReason,
  OutreachOutcomeEventType,
  RecordIcpFeedbackDto,
  RecordOutreachOutcomeDto,
} from './dto/feedback-learning.dto';
import {
  applyFeedbackEvolutionToAttributes,
  applyOutreachOutcomeCalibrationToAttributes,
  buildFeedbackLearningSummary,
  normalizeFeedbackDomain,
  readOutreachOutcomeCalibration,
  scrubFeedbackPiiText,
  type IcpFeedbackLearningSummary,
} from './icp-three-layer';
import { FEEDBACK_EMA_ALPHA } from './icp-feedback.service';

export interface RecordOutreachOutcomeResult {
  readonly icpId: string;
  readonly icpVersion: number;
  readonly leadId: string | null;
  readonly canonicalCompanyId: string | null;
  readonly eventId: string;
  readonly eventType: OutreachOutcomeEventType;
  readonly deduplicated: boolean;
  readonly leadOutcomeId: string | null;
  readonly memoryRecorded: boolean;
  readonly calibration: {
    readonly positiveSignals: number;
    readonly negativeSignals: number;
    readonly replyPositiveCount: number;
    readonly opportunityCreatedCount: number;
    readonly opportunityWonCount: number;
    readonly hardBounceCount: number;
    readonly scoreDeltaApplied: number;
  };
  readonly recordedAt: string;
}

function assertNoRawEmailField(value: string | undefined, fieldName: string): void {
  if (!value) return;
  // Linear O(n) check (avoids polynomial ReDoS on untrusted strings); none of these
  // non-PII identifier/domain/tag fields may ever contain '@' or an email address.
  if (value.includes('@')) {
    throw new BadRequestException({
      error: {
        code: 'VALIDATION_ERROR',
        message: `${fieldName} must not contain personal email addresses`,
      },
    });
  }
}

function mapOutreachEventToFeedback(eventType: OutreachOutcomeEventType): {
  readonly feedbackOutcome: FeedbackOutcome;
  readonly rejectionReason: FeedbackRejectionReason | null;
  readonly leadRelevance: number;
  readonly willingToContact: boolean;
  readonly reasonCode: 'GOOD_FIT' | 'WILL_FOLLOW_UP' | 'BAD_CONTACT_PATH';
  readonly outcomeSource: 'customer' | 'operator';
  readonly emaObservation: number;
} {
  switch (eventType) {
    case 'outreach_reply_positive':
      return {
        feedbackOutcome: 'replied_positive',
        rejectionReason: null,
        leadRelevance: 5,
        willingToContact: true,
        reasonCode: 'GOOD_FIT',
        outcomeSource: 'customer',
        emaObservation: 1,
      };
    case 'opportunity_created':
      return {
        feedbackOutcome: 'booked_meeting',
        rejectionReason: null,
        leadRelevance: 5,
        willingToContact: true,
        reasonCode: 'WILL_FOLLOW_UP',
        outcomeSource: 'customer',
        emaObservation: 1,
      };
    case 'opportunity_won':
      return {
        feedbackOutcome: 'booked_meeting',
        rejectionReason: null,
        leadRelevance: 5,
        willingToContact: true,
        reasonCode: 'GOOD_FIT',
        outcomeSource: 'customer',
        emaObservation: 1,
      };
    case 'outreach_hard_bounce':
      return {
        feedbackOutcome: 'bounced',
        rejectionReason: 'bounced_unreachable',
        leadRelevance: 1,
        willingToContact: false,
        reasonCode: 'BAD_CONTACT_PATH',
        outcomeSource: 'operator',
        emaObservation: 0,
      };
  }
}

export interface RecordFeedbackResult {
  readonly icpId: string;
  readonly icpVersion: number;
  readonly recorded: {
    readonly outcome: FeedbackOutcome;
    readonly rejectionReason: FeedbackRejectionReason | null;
    readonly domain: string | null;
    readonly companyId: string | null;
    readonly leadId: string | null;
    readonly recordedAt: string;
  };
  readonly appliedRules: {
    readonly addedExcludedDomain: string | null;
    readonly addedExcludedKeywords: string[];
    readonly addedCounterExample: boolean;
  };
  readonly summary: IcpFeedbackLearningSummary;
}

@Injectable()
export class FeedbackLearningService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(ctx: RequestContext, icpId: string): Promise<IcpFeedbackLearningSummary> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({
        where: { id: icpId },
        select: { id: true, name: true, version: true, exclusions: true, companyAttributes: true },
      });
      if (!icp) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      }
      return buildFeedbackLearningSummary(icp);
    });
  }

  async recordFeedback(
    ctx: RequestContext,
    icpId: string,
    input: RecordIcpFeedbackDto,
  ): Promise<RecordFeedbackResult> {
    const recordedAt = new Date().toISOString();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM icp_definition WHERE id = ${icpId}::uuid FOR UPDATE`;
      const icp = await tx.icpDefinition.findUnique({
        where: { id: icpId },
        select: { id: true, name: true, version: true, exclusions: true, companyAttributes: true },
      });
      if (!icp) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      }

      const resolved = await this.resolveCompanyContext(tx, input);
      const evolution = applyFeedbackEvolutionToAttributes({
        existingAttributes: icp.companyAttributes,
        exclusions: icp.exclusions,
        outcome: input.outcome,
        rejectionReason: input.rejectionReason ?? null,
        domain: resolved.domain,
        companyName: resolved.companyName,
        industry: resolved.industry,
        excludedKeywords: input.excludedKeywords,
        note: input.note ?? null,
        recordedAt,
      });

      const updated = await tx.icpDefinition.update({
        where: { id: icpId },
        data: {
          companyAttributes: evolution.nextAttributes as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
        select: { id: true, name: true, version: true, exclusions: true, companyAttributes: true },
      });

      const summary = buildFeedbackLearningSummary(updated);
      return {
        icpId: updated.id,
        icpVersion: updated.version,
        recorded: {
          outcome: input.outcome,
          rejectionReason: input.rejectionReason ?? null,
          domain: resolved.domain,
          companyId: resolved.companyId,
          leadId: input.leadId ?? null,
          recordedAt,
        },
        appliedRules: evolution.appliedRules,
        summary,
      };
    });
  }

  private async resolveCompanyContext(
    tx: Prisma.TransactionClient,
    input: RecordIcpFeedbackDto,
  ): Promise<{
    companyId: string | null;
    domain: string | null;
    companyName: string | null;
    industry: string | null;
  }> {
    let companyId = input.companyId ?? null;
    if (!companyId && input.leadId) {
      const lead = await tx.lead.findUnique({
        where: { id: input.leadId },
        select: { canonicalCompanyId: true },
      });
      companyId = lead?.canonicalCompanyId ?? null;
    }

    let dbCompany: { name: string; domain: string | null; industry: string | null } | null = null;
    if (companyId && (!input.domain || !input.companyName || !input.industry)) {
      dbCompany = await tx.canonicalCompany.findUnique({
        where: { id: companyId },
        select: { name: true, domain: true, industry: true },
      });
    }

    return {
      companyId,
      domain: normalizeFeedbackDomain(input.domain ?? dbCompany?.domain ?? null),
      companyName: (input.companyName ?? dbCompany?.name ?? '').trim().slice(0, 200) || null,
      industry: (input.industry ?? dbCompany?.industry ?? '').trim().slice(0, 120) || null,
    };
  }

  /**
   * Wave 4 Pillar 5.3：接收来自 gain-saas 外联正向回复、商机推进或硬退信信号，
   * 按 eventId 幂等落库 `lead_outcome`、校准 ICP 打分权重（`outreach_outcome_calibration` +
   * `fit_positive_examples` + `icp_query_performance` EMA），并写入零 PII `OutreachOutcomeRecorded`
   * outbox 事件与 `mem_run_episode` 记忆回写（零新迁移、严守 RLS 租户隔离）。
   */
  async recordOutreachOutcome(
    ctx: RequestContext,
    input: RecordOutreachOutcomeDto,
  ): Promise<RecordOutreachOutcomeResult> {
    if (!input.icpId && !input.leadId) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'at least one of icpId or leadId is required',
        },
      });
    }
    assertNoRawEmailField(input.eventId, 'eventId');
    assertNoRawEmailField(input.companyDomain, 'companyDomain');
    assertNoRawEmailField(input.intent, 'intent');
    assertNoRawEmailField(input.stage, 'stage');

    const occurredDate = input.occurredAt ? new Date(input.occurredAt) : new Date();
    if (Number.isNaN(occurredDate.getTime())) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'occurredAt must be a valid ISO-8601 date-time' },
      });
    }
    const recordedAt = occurredDate.toISOString();
    const mapped = mapOutreachEventToFeedback(input.eventType);
    const trimmedEventId = input.eventId.trim();

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const { lead, icp } = await this.resolveOutreachTarget(tx, input);
      const existingCalibration = readOutreachOutcomeCalibration(icp.companyAttributes);
      const canonicalCompanyId = input.canonicalCompanyId ?? lead?.canonicalCompanyId ?? null;
      if (existingCalibration.processedEventIds.includes(trimmedEventId)) {
        return buildOutreachOutcomeResponse({
          icpId: icp.id,
          icpVersion: icp.version,
          leadId: lead?.id ?? null,
          canonicalCompanyId,
          eventId: trimmedEventId,
          eventType: input.eventType,
          deduplicated: true,
          leadOutcomeId: null,
          memoryRecorded: false,
          calibration: existingCalibration,
          scoreDeltaApplied: 0,
          recordedAt,
        });
      }

      const companyFacts = await this.loadOutreachCompanyContext(tx, canonicalCompanyId, input);
      const evolution = applyFeedbackEvolutionToAttributes({
        existingAttributes: icp.companyAttributes,
        exclusions: icp.exclusions,
        outcome: mapped.feedbackOutcome,
        rejectionReason: mapped.rejectionReason,
        domain: companyFacts.domain,
        companyName: companyFacts.companyName,
        industry: companyFacts.industry,
        note: companyFacts.safeNote,
        recordedAt,
      });
      const calibrated = applyOutreachOutcomeCalibrationToAttributes({
        existingAttributes: evolution.nextAttributes,
        eventId: trimmedEventId,
        eventType: input.eventType,
        industry: companyFacts.industry,
        country: companyFacts.country,
        recordedAt,
      });
      const updatedIcp = await tx.icpDefinition.update({
        where: { id: icp.id },
        data: {
          companyAttributes: calibrated.nextAttributes as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
        select: { id: true, version: true },
      });

      const leadOutcomeId = await this.persistOutreachLeadOutcome(tx, {
        workspaceId: ctx.workspaceId,
        leadId: lead?.id ?? null,
        eventId: trimmedEventId,
        eventType: input.eventType,
        mapped,
        safeNote: companyFacts.safeNote,
        safeIntent: companyFacts.safeIntent,
        safeStage: companyFacts.safeStage,
      });
      await this.updateOutreachQueryPerformanceEma(tx, {
        workspaceId: ctx.workspaceId,
        icpId: icp.id,
        canonicalCompanyId,
        emaObservation: mapped.emaObservation,
      });
      const memoryRecorded = await this.emitOutreachMemoryArtifacts(tx, {
        workspaceId: ctx.workspaceId,
        icpId: icp.id,
        leadId: lead?.id ?? null,
        canonicalCompanyId,
        eventId: trimmedEventId,
        eventType: input.eventType,
        occurredDate,
        companyFacts,
        calibration: calibrated.calibration,
        scoreDeltaApplied: calibrated.scoreDeltaApplied,
      });

      return buildOutreachOutcomeResponse({
        icpId: updatedIcp.id,
        icpVersion: updatedIcp.version,
        leadId: lead?.id ?? null,
        canonicalCompanyId,
        eventId: trimmedEventId,
        eventType: input.eventType,
        deduplicated: false,
        leadOutcomeId,
        memoryRecorded,
        calibration: calibrated.calibration,
        scoreDeltaApplied: calibrated.scoreDeltaApplied,
        recordedAt,
      });
    });
  }

  private async resolveOutreachTarget(
    tx: Prisma.TransactionClient,
    input: RecordOutreachOutcomeDto,
  ) {
    let lead: { id: string; icpId: string; canonicalCompanyId: string } | null = null;
    if (input.leadId) {
      lead = await tx.lead.findUnique({
        where: { id: input.leadId },
        select: { id: true, icpId: true, canonicalCompanyId: true },
      });
      if (!lead) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
      }
      if (input.icpId && lead.icpId !== input.icpId) {
        throw new ConflictException({
          error: {
            code: 'ICP_LEAD_MISMATCH',
            message: 'lead does not belong to the specified icpId',
          },
        });
      }
    }
    const effectiveIcpId = input.icpId ?? lead!.icpId;
    await tx.$queryRaw`SELECT id FROM icp_definition WHERE id = ${effectiveIcpId}::uuid FOR UPDATE`;
    const icp = await tx.icpDefinition.findUnique({
      where: { id: effectiveIcpId },
      select: { id: true, name: true, version: true, exclusions: true, companyAttributes: true },
    });
    if (!icp) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
    }
    return { lead, icp };
  }

  private async loadOutreachCompanyContext(
    tx: Prisma.TransactionClient,
    canonicalCompanyId: string | null,
    input: RecordOutreachOutcomeDto,
  ) {
    const dbCompany = canonicalCompanyId
      ? await tx.canonicalCompany.findUnique({
          where: { id: canonicalCompanyId },
          select: { name: true, domain: true, industry: true, country: true },
        })
      : null;
    return {
      domain: normalizeFeedbackDomain(input.companyDomain ?? dbCompany?.domain ?? null),
      companyName: (dbCompany?.name ?? '').trim().slice(0, 200) || null,
      industry: (dbCompany?.industry ?? '').trim().slice(0, 120) || null,
      country: (dbCompany?.country ?? '').trim().toUpperCase().slice(0, 16) || null,
      safeNote: scrubFeedbackPiiText(input.note, 240),
      safeIntent: scrubFeedbackPiiText(input.intent, 64),
      safeStage: scrubFeedbackPiiText(input.stage, 64),
    };
  }

  private async persistOutreachLeadOutcome(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      leadId: string | null;
      eventId: string;
      eventType: OutreachOutcomeEventType;
      mapped: ReturnType<typeof mapOutreachEventToFeedback>;
      safeNote: string | null;
      safeIntent: string | null;
      safeStage: string | null;
    },
  ): Promise<string | null> {
    if (!params.leadId || typeof tx.leadOutcome?.create !== 'function') return null;
    const parts = [
      `[${params.eventType}]`,
      params.safeStage ? `stage=${params.safeStage}` : null,
      params.safeIntent ? `intent=${params.safeIntent}` : null,
      params.safeNote,
      `eventId=${params.eventId}`,
    ].filter(Boolean);
    const created = await tx.leadOutcome.create({
      data: {
        workspaceId: params.workspaceId,
        leadId: params.leadId,
        relevance: params.mapped.leadRelevance,
        willingToContact: params.mapped.willingToContact,
        reasonCode: params.mapped.reasonCode,
        note: parts.join(' | ').slice(0, 1000),
        contacted: true,
        source: params.mapped.outcomeSource,
      },
      select: { id: true },
    });
    return created.id;
  }

  private async updateOutreachQueryPerformanceEma(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      icpId: string;
      canonicalCompanyId: string | null;
      emaObservation: number;
    },
  ): Promise<void> {
    if (
      !params.canonicalCompanyId ||
      typeof tx.identityLink?.findFirst !== 'function' ||
      typeof tx.rawSourceRecord?.findUnique !== 'function' ||
      typeof tx.icpQueryPerformance?.upsert !== 'function'
    ) {
      return;
    }
    const link = await tx.identityLink.findFirst({
      where: { canonicalType: 'company', canonicalId: params.canonicalCompanyId },
      select: { rawRecordId: true },
      orderBy: { rawRecordId: 'asc' },
    });
    const raw = link
      ? await tx.rawSourceRecord.findUnique({
          where: { id: link.rawRecordId },
          select: { sourceClass: true },
        })
      : null;
    if (!raw?.sourceClass) return;
    const queryFamily = `source:${raw.sourceClass}`;
    const prev = await tx.icpQueryPerformance.findUnique({
      where: {
        workspaceId_icpId_queryFamily: {
          workspaceId: params.workspaceId,
          icpId: params.icpId,
          queryFamily,
        },
      },
      select: { samples: true, accepted: true, qualityEma: true },
    });
    const nextSamples = (prev?.samples ?? 0) + 1;
    const nextAccepted = (prev?.accepted ?? 0) + (params.emaObservation > 0 ? 1 : 0);
    const nextEma =
      FEEDBACK_EMA_ALPHA * params.emaObservation +
      (1 - FEEDBACK_EMA_ALPHA) * (prev?.qualityEma ?? params.emaObservation);
    await tx.icpQueryPerformance.upsert({
      where: {
        workspaceId_icpId_queryFamily: {
          workspaceId: params.workspaceId,
          icpId: params.icpId,
          queryFamily,
        },
      },
      update: { samples: nextSamples, accepted: nextAccepted, qualityEma: nextEma },
      create: {
        workspaceId: params.workspaceId,
        icpId: params.icpId,
        queryFamily,
        samples: nextSamples,
        accepted: nextAccepted,
        qualityEma: nextEma,
      },
    });
  }

  private async emitOutreachMemoryArtifacts(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      icpId: string;
      leadId: string | null;
      canonicalCompanyId: string | null;
      eventId: string;
      eventType: OutreachOutcomeEventType;
      occurredDate: Date;
      companyFacts: {
        domain: string | null;
        industry: string | null;
        country: string | null;
        safeStage: string | null;
        safeIntent: string | null;
      };
      calibration: ReturnType<typeof readOutreachOutcomeCalibration>;
      scoreDeltaApplied: number;
    },
  ): Promise<boolean> {
    const memoryPayload = {
      eventId: params.eventId,
      eventType: params.eventType,
      icpId: params.icpId,
      ...(params.leadId ? { leadId: params.leadId } : {}),
      ...(params.canonicalCompanyId ? { canonicalCompanyId: params.canonicalCompanyId } : {}),
      ...(params.companyFacts.domain ? { companyDomain: params.companyFacts.domain } : {}),
      ...(params.companyFacts.industry ? { industry: params.companyFacts.industry } : {}),
      ...(params.companyFacts.country ? { country: params.companyFacts.country } : {}),
      ...(params.companyFacts.safeStage ? { stage: params.companyFacts.safeStage } : {}),
      ...(params.companyFacts.safeIntent ? { intent: params.companyFacts.safeIntent } : {}),
      positiveSignals: params.calibration.positiveSignals,
      negativeSignals: params.calibration.negativeSignals,
      scoreDeltaApplied: params.scoreDeltaApplied,
    };

    let outboxEventId: string | null = null;
    if (typeof tx.outboxEvent?.create === 'function') {
      const ev = await tx.outboxEvent.create({
        data: {
          workspaceId: params.workspaceId,
          eventType: 'OutreachOutcomeRecorded',
          aggregateType: 'ICP',
          aggregateId: params.icpId,
          schemaVersion: 1,
          privacyClassification: 'INTERNAL',
          occurredAt: params.occurredDate,
          payload: memoryPayload as unknown as Prisma.InputJsonValue,
        },
        select: { eventId: true },
      });
      outboxEventId = ev.eventId;
    }

    let memoryRecorded = Boolean(outboxEventId);
    if (
      outboxEventId &&
      typeof tx.discoveryRun?.findFirst === 'function' &&
      typeof tx.memRunEpisode?.createMany === 'function'
    ) {
      const latestRun = await tx.discoveryRun.findFirst({
        where: { icpId: params.icpId, completedAt: { not: null } },
        select: { id: true },
        orderBy: { completedAt: 'desc' },
      });
      if (latestRun) {
        const ep = await tx.memRunEpisode.createMany({
          data: [
            {
              workspaceId: params.workspaceId,
              // Matches MEMORY_WORKFLOW_OUTREACH_FEEDBACK without adding an icp -> memory G16 edge.
              workflowType: 'outreach_feedback',
              runId: latestRun.id,
              phase: 'results_backfilled',
              occurredAt: params.occurredDate,
              sourceEventId: outboxEventId,
              payload: memoryPayload as unknown as Prisma.InputJsonValue,
              provenance: {
                eventType: 'OutreachOutcomeRecorded',
                schemaVersion: 1,
                producer: 'global-backend',
                eventId: outboxEventId,
                correlationId: null,
                causationId: null,
              } as unknown as Prisma.InputJsonValue,
              privacyClassification: 'INTERNAL',
            },
          ],
          skipDuplicates: true,
        });
        memoryRecorded = ep.count > 0 || memoryRecorded;
      }
    }
    return memoryRecorded;
  }
}

function buildOutreachOutcomeResponse(params: {
  icpId: string;
  icpVersion: number;
  leadId: string | null;
  canonicalCompanyId: string | null;
  eventId: string;
  eventType: OutreachOutcomeEventType;
  deduplicated: boolean;
  leadOutcomeId: string | null;
  memoryRecorded: boolean;
  calibration: ReturnType<typeof readOutreachOutcomeCalibration>;
  scoreDeltaApplied: number;
  recordedAt: string;
}): RecordOutreachOutcomeResult {
  return {
    icpId: params.icpId,
    icpVersion: params.icpVersion,
    leadId: params.leadId,
    canonicalCompanyId: params.canonicalCompanyId,
    eventId: params.eventId,
    eventType: params.eventType,
    deduplicated: params.deduplicated,
    leadOutcomeId: params.leadOutcomeId,
    memoryRecorded: params.memoryRecorded,
    calibration: {
      positiveSignals: params.calibration.positiveSignals,
      negativeSignals: params.calibration.negativeSignals,
      replyPositiveCount: params.calibration.replyPositiveCount,
      opportunityCreatedCount: params.calibration.opportunityCreatedCount,
      opportunityWonCount: params.calibration.opportunityWonCount,
      hardBounceCount: params.calibration.hardBounceCount,
      scoreDeltaApplied: params.scoreDeltaApplied,
    },
    recordedAt: params.recordedAt,
  };
}
