import { isDeepStrictEqual } from 'node:util';
import { lockCompanyProfile } from '../company/understanding-state';
import { draftRunId, OutreachDraftEvidence } from './outreach-draft-evidence';
import { randomUUID } from 'node:crypto';
import { assertManualBuyer } from './manual-buyer-access';
import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type LeadOutreachDraft, Prisma } from '@prisma/client';
import { ContentEvidenceService } from '../company/content-evidence.service';
import { RequestContext } from '../auth/request-context';
import { getTask } from '../ai-tasks/task-registry';
import { PrismaService } from '../prisma/prisma.service';
import { loadSanctionsReview } from '../sanctions/sanctions-review-store';
import { storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { ModelGateway } from '../model-gateway/model-gateway';
import { LangfuseRuntimeTelemetryService } from '../model-runtime';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { ExecutionBudgetGrantError } from '../execution-limits/execution-budget-grant-error';
import { operationIdentity, operationKey, type OperationIdentity } from '../execution-limits/operation-identity';
import { isScopeUuid } from '../execution-limits/task-call-scope';
import {
  applyDomainAckConsumerTransaction,
  domainAggregateIdForReceipt,
} from '../durable-results/domain-ack-consumer-bindings';
import {
  OUTREACH_DRAFT_TRANSLATION_PENDING_TEXT,
  OUTREACH_TRANSLATION_RETRY_SCHEMA,
  buyerOutreachFacts,
  fitOutreachFacts,
  outreachDraftLanguage,
  outreachDraftPrompt,
  outreachTranslationRetryPrompt,
  signalOutreachFacts,
  ungroundedFacts,
  type OutreachFact,
} from './outreach-draft';

const PRODUCER_ID = 'outreach.first_contact_draft';
const DURABLE_RESULT_SCHEMA = 'outreach-first-contact-draft/v1' as const;
const MAX_VERSION_ATTEMPTS = 3;

interface OutreachModelOutput {
  subject: string;
  body: string;
  body_zh: string;
  used_facts: string[];
}

export interface OutreachDraftRow {
  readonly id: string;
  readonly leadId: string;
  readonly version: number;
  readonly language: string;
  readonly subject: string;
  readonly body: string;
  readonly bodyZh: string;
  readonly usedFacts: readonly string[];
  readonly model: string;
  readonly createdAt: Date;
  /** E-186：ready=中文译文可用；pending_review=重译一次仍缺失，正文保留待人工审阅。 */
  readonly translationStatus?: 'ready' | 'pending_review';
  /** E-184：事实版本变化或被新版本替代后标记过期。 */
  readonly stale?: boolean;
  readonly staleReasons?: readonly string[];
  readonly superseded?: boolean;
  /** E-183：单条手动预览标记（未采纳线索可预览，不落库、不交付、不发送）。 */
  readonly preview?: boolean;
  readonly delivered?: boolean;
  readonly sent?: boolean;
}

export interface GenerateOutreachDraftOptions {
  readonly preview?: boolean;
  readonly attemptId?: string;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
  );
}

function draftChanged() {
  return new ConflictException({
    error: { code: 'OUTREACH_DRAFT_VERSION_CONFLICT', message: 'draft evidence changed; refresh before retrying' },
  });
}

function outreachDraftOperationKey(workspaceId: string, identity: OperationIdentity): string {
  if (!isScopeUuid(workspaceId) || typeof identity.subjectId !== 'string' || !identity.subjectId.trim()) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
  }
  try {
    return operationKey(identity);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new BadRequestException({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid outreach draft operation key.' },
    });
  }
}

@Injectable()
export class OutreachDraftService {
  private readonly draftEvidence: OutreachDraftEvidence;

  constructor(
    private readonly prisma: PrismaService,
    evidence: ContentEvidenceService,
    private readonly gateway: ModelGateway,
    private readonly runtimeTelemetry: LangfuseRuntimeTelemetryService,
  ) {
    this.draftEvidence = new OutreachDraftEvidence(evidence);
  }

  /**
   * BI-15 / E-183 / E-184 / E-186:
   * - 正式生成（preview=false）：要求线索已被采纳（accept），幂等返回未过期草稿；
   *   当卖方事实/产品/ICP/买家档案变化使最新草稿过期（E-184）时，允许重拟一版（version+1），旧稿保留并标过期。
   * - 手动预览（preview=true，E-183）：无需先采纳线索，仍严格执行制裁、禁联与事实验证，不写库、不交付、不发送。
   * - 译文缺失（E-186）：正文通过验证时仅重试翻译一次；若仍失败，保留正文待人工审阅（translationStatus='pending_review'）。
   */
  async generate(
    ctx: RequestContext,
    leadId: string,
    opts?: GenerateOutreachDraftOptions,
  ): Promise<OutreachDraftRow> {
    if (opts?.preview === true) {
      return this.preview(ctx, leadId, {
        operation: 'POST /leads/:leadId/outreach-drafts',
        attemptId: opts.attemptId,
      });
    }

    const requestBody = opts?.attemptId !== undefined ? { attemptId: opts.attemptId } : undefined;
    const runId = outreachDraftOperationKey(ctx.workspaceId, operationIdentity({
      operation: 'POST /leads/:leadId/outreach-drafts',
      leadId,
      ...(requestBody ? { body: requestBody } : {}),
    }));

    const loaded = await this.loadDraftContext(ctx, leadId);
    if (!loaded) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
    }
    if (loaded.lead.decisions[0]?.action !== 'accept') {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_LEAD_NOT_ACCEPTED',
          message: 'first-contact drafts are written only for leads the operator accepted',
        },
      });
    }

    const preparedSeller = loaded.preparedSeller;
    if (loaded.latestDraft && !this.draftEvidence.staleness(loaded.latestDraft, loaded, loaded.buyer).stale) {
      return toRow(loaded.latestDraft, { stale: false, superseded: false });
    }

    if (!preparedSeller.scoped.ok) {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_PRODUCT_EVIDENCE_MISSING',
          message: `cannot generate outreach draft without verified in-scope product facts (${preparedSeller.scoped.missingReasons.slice(0, 3).join(', ')})`,
          details: {
            reasonCode: preparedSeller.scoped.reasonCode,
            missingReasons: preparedSeller.scoped.missingReasons,
          },
        },
      });
    }

    const generated = await this.runDraftModel(ctx, runId, loaded, 'generate');
    const { language, subject, body, bodyZh, usedFacts, model, durableReceipt, translationStatus } = generated;
    const draftId = durableReceipt
      ? domainAggregateIdForReceipt(durableReceipt, PRODUCER_ID)
      : undefined;

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
          await lockCompanyProfile(tx, ctx.workspaceId, loaded.seller.id);
          const current = await this.recheckDraft(tx, ctx, loaded, 'generate');
          const applied = await applyDomainAckConsumerTransaction({
            transaction: tx,
            producerId: PRODUCER_ID,
            receipt: durableReceipt,
            domainAckKey: draftId ?? leadId,
            domainRevision: durableReceipt?.resultDigest ?? '1',
            apply: async (transaction) => {
              return transaction.leadOutreachDraft.create({
                data: {
                  ...(draftId ? { id: draftId } : {}),
                  workspaceId: ctx.workspaceId,
                  leadId,
                  version: (current.latestDraft?.version ?? 0) + 1,
                  language,
                  subject,
                  body,
                  bodyZh,
                  usedFacts: usedFacts as Prisma.InputJsonValue,
                  model,
                },
              });
            },
          });
          if (applied.status === 'REPLAYED') {
            const existing = current.latestDraft;
            if (!existing || existing.id !== draftId ||
                this.draftEvidence.staleness(existing, current, current.buyer).stale) {
              throw draftChanged();
            }
            return toRow(existing, { stale: false, superseded: false });
          }
          if (!applied.value) {
            throw new Error('outreach draft ack applied without a draft row');
          }
          return toRow(applied.value, { stale: false, superseded: false, translationStatus });
        });
      } catch (error) {
        // Two operators drafting the same lead concurrently: recompute the next version.
        if (isUniqueViolation(error)) {
          if (attempt < MAX_VERSION_ATTEMPTS) continue;
          throw new ConflictException({
            error: {
              code: 'OUTREACH_DRAFT_VERSION_CONFLICT',
              message: 'another draft took the next version concurrently; retry',
            },
          });
        }
        throw error;
      }
    }
  }

  /**
   * E-183：单条手动预览开发信，不需要先采纳线索；不落库、不交付、不发送。
   * 仍严格校验制裁、禁联、产品事实范围与防串品/防臆造。
   */
  async preview(
    ctx: RequestContext,
    leadId: string,
    opts?: {
      operation?: 'POST /leads/:leadId/outreach-drafts' | 'POST /leads/:leadId/outreach-drafts/preview';
      attemptId?: string;
    },
  ): Promise<OutreachDraftRow> {
    const operation = opts?.operation ?? 'POST /leads/:leadId/outreach-drafts/preview';
    const scope =
      operation === 'POST /leads/:leadId/outreach-drafts'
        ? operationIdentity({
            operation: 'POST /leads/:leadId/outreach-drafts',
            leadId,
            body: { preview: true, ...(opts?.attemptId !== undefined ? { attemptId: opts.attemptId } : {}) },
          })
        : operationIdentity({
            operation: 'POST /leads/:leadId/outreach-drafts/preview',
            leadId,
            ...(opts?.attemptId !== undefined ? { body: { attemptId: opts.attemptId } } : {}),
          });
    const runId = outreachDraftOperationKey(ctx.workspaceId, scope);

    const loaded = await this.loadDraftContext(ctx, leadId);
    if (!loaded) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
    }
    const preparedSeller = loaded.preparedSeller;
    if (!preparedSeller.scoped.ok) {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_PRODUCT_EVIDENCE_MISSING',
          message: `cannot preview outreach draft without verified in-scope product facts (${preparedSeller.scoped.missingReasons.slice(0, 3).join(', ')})`,
          details: {
            reasonCode: preparedSeller.scoped.reasonCode,
            missingReasons: preparedSeller.scoped.missingReasons,
          },
        },
      });
    }

    const generated = await this.runDraftModel(ctx, runId, loaded, 'preview');
    await this.prisma.withWorkspace(ctx.workspaceId, (tx) => this.recheckDraft(tx, ctx, loaded, 'preview'));
    return Object.freeze({
      id: randomUUID(),
      leadId,
      version: (loaded.latestDraft?.version ?? 0) + 1,
      language: generated.language,
      subject: generated.subject,
      body: generated.body,
      bodyZh: generated.bodyZh,
      usedFacts: generated.usedFacts,
      model: generated.model,
      createdAt: new Date(),
      translationStatus: generated.translationStatus,
      stale: false,
      superseded: false,
      preview: true,
      delivered: false,
      sent: false,
    });
  }

  private async loadDraftContext(ctx: RequestContext, leadId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) => this.loadInTx(tx, ctx, leadId));
  }

  // Model and translation calls can outlive a revocation. Recheck in the write
  // transaction (also on a version retry), never holding a lock over model I/O.
  private async recheckDraft(
    tx: Prisma.TransactionClient, ctx: RequestContext,
    previous: NonNullable<Awaited<ReturnType<OutreachDraftService['loadDraftContext']>>>,
    mode: 'generate' | 'preview',
  ) {
    const current = await this.loadInTx(tx, ctx, previous.lead.id);
    if (!current || (mode === 'generate' && current.lead.decisions[0]?.action !== 'accept') ||
        current.lead.canonicalCompanyId !== previous.lead.canonicalCompanyId ||
        current.runId !== previous.runId || current.icp.id !== previous.icp.id ||
        current.seller.id !== previous.seller.id || current.footer !== previous.footer ||
        !current.preparedSeller.scoped.ok ||
        current.preparedSeller.evidenceRevision !== previous.preparedSeller.evidenceRevision ||
        !isDeepStrictEqual(current.preparedSeller.facts, previous.preparedSeller.facts) ||
        !isDeepStrictEqual(current.preparedSeller.scoped.excludedProductTerms, previous.preparedSeller.scoped.excludedProductTerms)) {
      throw draftChanged();
    }
    return current;
  }

  private async loadInTx(tx: Prisma.TransactionClient, ctx: RequestContext, leadId: string) {
    const lead = await tx.lead.findUnique({
      where: { id: leadId, workspaceId: ctx.workspaceId, AND: representativeLeadWhere() },
      select: {
        id: true,
        icpId: true,
        canonicalCompanyId: true,
        fitVerdict: true,
        fitReasons: true,
        status: true,
        totalScore: true,
        queue: true,
        scores: true,
        scoreDetail: true,
        decisions: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { action: true },
        },
      },
    });
    if (!lead) return null;
    if (
      lead.queue === 'sanctions_hold' ||
      storedScreeningBlocks(await loadSanctionsReview(tx, ctx.workspaceId, lead.canonicalCompanyId))
    ) {
      throw new ConflictException({
        error: {
          code: 'SANCTIONS_HOLD_UNRESOLVED',
          message: 'sanctions screening hit — outreach blocked pending human review',
        },
      });
    }
    const buyer = await tx.canonicalCompany.findUnique({
      where: { id: lead.canonicalCompanyId },
      select: { name: true, domain: true, country: true, status: true, attributes: true, updatedAt: true },
    });
    if (buyer) {
      const suppressions = await tx.suppressionRecord.findMany({
        where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
        select: { type: true, value: true },
      });
      if (
        lead.queue === 'suppressed' ||
        buyer.status === 'SUPPRESSED' ||
        companyMatchesSuppression(suppressions, buyer)
      ) {
        throw new ConflictException({
          error: {
            code: 'SUPPRESSED',
            message: 'company is suppressed — outreach draft blocked',
          },
        });
      }
    }
    await assertManualBuyer(tx, ctx.workspaceId, lead, buyer?.domain ?? null);
    const context = await this.draftEvidence.load(tx, ctx, lead.icpId, draftRunId(lead.fitReasons));
    if (!context || !buyer) return null;
    const latestDraft = await tx.leadOutreachDraft.findFirst({
      where: { leadId, workspaceId: ctx.workspaceId },
      orderBy: { version: 'desc' },
    });
    return { lead, buyer, latestDraft, ...context };
  }

  private async runDraftModel(
    ctx: RequestContext,
    runId: string,
    loaded: NonNullable<Awaited<ReturnType<OutreachDraftService['loadDraftContext']>>>,
    mode: 'generate' | 'preview',
  ) {
    const { lead, buyer, footer, preparedSeller } = loaded;
    const buyerFacts = buyerOutreachFacts(buyer);
    const facts: OutreachFact[] = [
      ...preparedSeller.facts,
      ...buyerFacts,
      ...fitOutreachFacts(lead),
      ...signalOutreachFacts(buyer.attributes),
    ];
    const language = outreachDraftLanguage(buyer.country);
    const contract = getTask(PRODUCER_ID);
    if (!contract) {
      throw new Error('outreach.first_contact_draft task contract is missing');
    }

    const result = await executeStructuredTaskWithRuntime<OutreachModelOutput>(
      this.gateway,
      {
        task: contract.id,
        prompt: outreachDraftPrompt(facts, language),
        system: contract.description,
        model: contract.model,
        schema: contract.outputSchema,
      },
      {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        runId,
        durableResultSchema: DURABLE_RESULT_SCHEMA,
      },
      { telemetry: this.runtimeTelemetry },
    );

    const out = result.data;
    const subject = typeof out.subject === 'string' ? out.subject.trim() : '';
    const draftBody = typeof out.body === 'string' ? out.body.trim() : '';
    let bodyZh = typeof out.body_zh === 'string' ? out.body_zh.trim() : '';
    if (!subject || !draftBody) {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_UNGROUNDED',
          message: 'draft left the subject or body empty; discarded',
        },
      });
    }
    const allowedKeys = new Set(facts.map((fact) => fact.key));
    const ungrounded = ungroundedFacts(Array.isArray(out.used_facts) ? out.used_facts : [], allowedKeys);
    if (ungrounded.length > 0) {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_UNGROUNDED',
          message: `draft cited facts that were not provided (${ungrounded.slice(0, 3).join(', ')}); discarded`,
        },
      });
    }
    const findLeakedProducts = (draftTexts: readonly string[]) =>
      this.draftEvidence.findDraftProductLeaks(draftTexts, preparedSeller, buyer, buyerFacts);
    const leakedCore = findLeakedProducts([subject, draftBody]);
    if (leakedCore.length > 0) {
      throw new UnprocessableEntityException({
        error: {
          code: 'OUTREACH_DRAFT_UNGROUNDED',
          message: `draft referenced out-of-scope seller products (${leakedCore.slice(0, 3).join(', ')}); discarded`,
        },
      });
    }

    // E-186：正文已通过事实验证但译文缺失时，仅重试翻译一次；重试仍失败则保留正文待人工审阅，不丢弃草稿。
    let translationStatus: 'ready' | 'pending_review' = 'ready';
    if (!bodyZh) {
      // Do not pass a revoked draft to the separate translation call.
      await this.prisma.withWorkspace(ctx.workspaceId, (tx) => this.recheckDraft(tx, ctx, loaded, mode));
      const retried = await this.retryTranslationOnce(ctx, contract, subject, draftBody, language);
      if (retried) {
        const leakedTranslation = findLeakedProducts([retried]);
        if (leakedTranslation.length === 0) {
          bodyZh = retried;
        }
      }
      if (!bodyZh) {
        bodyZh = OUTREACH_DRAFT_TRANSLATION_PENDING_TEXT;
        translationStatus = 'pending_review';
      }
    } else {
      const leakedZh = findLeakedProducts([bodyZh]);
      if (leakedZh.length > 0) {
        throw new UnprocessableEntityException({
          error: {
            code: 'OUTREACH_DRAFT_UNGROUNDED',
            message: `draft referenced out-of-scope seller products (${leakedZh.slice(0, 3).join(', ')}); discarded`,
          },
        });
      }
    }

    const usedFacts = [...new Set(out.used_facts.map((key) => key.trim()))];
    const body = footer ? `${draftBody}\n\n${footer}` : draftBody;
    const model = result.reportedModel ?? result.model;
    return {
      language,
      subject,
      body,
      bodyZh,
      usedFacts,
      model,
      durableReceipt: result.durableReceipt,
      translationStatus,
    };
  }

  /** E-186：单次译文重试（最多一次，异常或空译文不抛错，交由调用方保留正文为待审状态）。 */
  private async retryTranslationOnce(
    ctx: RequestContext,
    contract: NonNullable<ReturnType<typeof getTask>>,
    subject: string,
    draftBody: string,
    language: string,
  ): Promise<string> {
    try {
      const translated = await executeStructuredTaskWithRuntime<{ body_zh?: string }>(
        this.gateway,
        {
          task: contract.id,
          prompt: outreachTranslationRetryPrompt(subject, draftBody, language),
          system: '你是专业外贸审校译员，只负责将给定已验证开发信正文忠实翻译为简体中文，不得新增任何事实。',
          model: contract.model,
          schema: OUTREACH_TRANSLATION_RETRY_SCHEMA,
        },
        { workspaceId: ctx.workspaceId, userId: ctx.userId },
        { telemetry: this.runtimeTelemetry },
      );
      const textZh = typeof translated.data?.body_zh === 'string' ? translated.data.body_zh.trim() : '';
      return textZh.slice(0, 4000);
    } catch {
      return '';
    }
  }

  /** 最近一版草稿；没有时返回 null，同时附带 E-184 事实过期状态与 E-186 译文状态。 */
  async latest(ctx: RequestContext, leadId: string): Promise<OutreachDraftRow | null> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const lead = await tx.lead.findUnique({
        where: { id: leadId, workspaceId: ctx.workspaceId },
        select: { id: true, icpId: true, canonicalCompanyId: true, fitReasons: true },
      });
      if (!lead) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
      }
      const draft = await tx.leadOutreachDraft.findFirst({
        where: { leadId, workspaceId: ctx.workspaceId },
        orderBy: { version: 'desc' },
      });
      if (!draft) return null;
      const staleness = await this.computeStalenessInTx(tx, ctx, lead, draft);
      return toRow(draft, {
        stale: staleness.stale,
        ...(staleness.reasons.length > 0 ? { staleReasons: staleness.reasons } : {}),
        superseded: false,
      });
    });
  }

  /** E-184：返回该线索全部历史草稿版本（最新在前），旧版本自动标记 stale=true, superseded=true。 */
  async list(ctx: RequestContext, leadId: string): Promise<OutreachDraftRow[]> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const lead = await tx.lead.findUnique({
        where: { id: leadId, workspaceId: ctx.workspaceId },
        select: { id: true, icpId: true, canonicalCompanyId: true, fitReasons: true },
      });
      if (!lead) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
      }
      const drafts = await tx.leadOutreachDraft.findMany({
        where: { leadId, workspaceId: ctx.workspaceId },
        orderBy: { version: 'desc' },
        take: 50,
      });
      if (drafts.length === 0) return [];
      const latestStaleness = await this.computeStalenessInTx(tx, ctx, lead, drafts[0]!);
      return drafts.map((draft, index) =>
        index === 0
          ? toRow(draft, {
              stale: latestStaleness.stale,
              ...(latestStaleness.reasons.length > 0 ? { staleReasons: latestStaleness.reasons } : {}),
              superseded: false,
            })
          : toRow(draft, {
              stale: true,
              staleReasons: ['superseded_by_newer_version'],
              superseded: true,
            }),
      );
    });
  }

  private async computeStalenessInTx(
    tx: Prisma.TransactionClient,
    ctx: RequestContext,
    lead: { icpId: string; canonicalCompanyId: string; fitReasons: unknown },
    draft: Pick<LeadOutreachDraft, 'createdAt' | 'usedFacts' | 'subject' | 'body' | 'bodyZh'>,
  ) {
    const seller = await this.draftEvidence.load(tx, ctx, lead.icpId, draftRunId(lead.fitReasons));
    const buyer = await tx.canonicalCompany.findUnique({
      where: { id: lead.canonicalCompanyId, workspaceId: ctx.workspaceId },
      select: { name: true, domain: true, country: true, attributes: true },
    });
    return this.draftEvidence.staleness(draft, seller, buyer);
  }
}

function toRow(
  row: {
    id: string;
    leadId: string;
    version: number;
    language: string;
    subject: string;
    body: string;
    bodyZh: string;
    usedFacts: unknown;
    model: string;
    createdAt: Date;
  },
  meta?: {
    stale?: boolean;
    staleReasons?: readonly string[];
    superseded?: boolean;
    translationStatus?: 'ready' | 'pending_review';
  },
): OutreachDraftRow {
  const translationStatus =
    meta?.translationStatus ??
    (row.bodyZh === OUTREACH_DRAFT_TRANSLATION_PENDING_TEXT ? 'pending_review' : 'ready');
  return Object.freeze({
    id: row.id,
    leadId: row.leadId,
    version: row.version,
    language: row.language,
    subject: row.subject,
    body: row.body,
    bodyZh: row.bodyZh,
    usedFacts: Array.isArray(row.usedFacts) ? row.usedFacts.filter((item): item is string => typeof item === 'string') : [],
    model: row.model,
    createdAt: row.createdAt,
    translationStatus,
    ...(meta?.stale !== undefined ? { stale: meta.stale } : {}),
    ...(meta?.staleReasons && meta.staleReasons.length > 0 ? { staleReasons: [...meta.staleReasons] } : {}),
    ...(meta?.superseded !== undefined ? { superseded: meta.superseded } : {}),
  });
}
