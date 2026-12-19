import { eligibleWebsiteType } from '../claim/website-claim-types';
import { randomUUID } from 'node:crypto';
import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import {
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
import {
  ExecutionBudgetAuthorityService,
} from '../execution-budget/execution-budget-authority.service';
import { operationIdentity } from '../execution-limits/operation-identity';
import { executeGrantedModelTask } from '../execution-budget/granted-model-task';
import {
  applyDomainAckConsumerTransaction,
  domainAggregateIdForReceipt,
} from '../durable-results/domain-ack-consumer-bindings';
import {
  OUTREACH_DRAFT_TRANSLATION_PENDING_TEXT,
  OUTREACH_TRANSLATION_RETRY_SCHEMA,
  buyerOutreachFacts,
  evaluateOutreachDraftStaleness,
  findLeakedExcludedProductsInDraft,
  fitOutreachFacts,
  isE164,
  outreachDraftLanguage,
  outreachDraftPrompt,
  outreachTranslationRetryPrompt,
  formatScopedSellerFacts,
  scopeSellerMaterialsForOutreach,
  record,
  replyEntryFooter,
  signalOutreachFacts,
  text,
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

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

@Injectable()
export class OutreachDraftService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly evidence: ContentEvidenceService,
    private readonly gateway: ModelGateway,
    private readonly runtimeTelemetry: LangfuseRuntimeTelemetryService,
    private readonly authority: ExecutionBudgetAuthorityService,
  ) {}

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
    compactJws?: string,
    opts?: GenerateOutreachDraftOptions,
  ): Promise<OutreachDraftRow> {
    if (opts?.preview === true) {
      return this.preview(ctx, leadId, compactJws, {
        operation: 'POST /leads/:leadId/outreach-drafts',
        attemptId: opts.attemptId,
      });
    }

    const requestBody = opts?.attemptId !== undefined ? { attemptId: opts.attemptId } : undefined;
    const draftScope = this.authority.prepareDraft({
      compactJws,
      identity: ctx,
      scope: operationIdentity({
        operation: 'POST /leads/:leadId/outreach-drafts',
        leadId,
        ...(requestBody ? { body: requestBody } : {}),
      }),
    });

    const loaded = await this.loadDraftContext(ctx, leadId);
    if (!loaded || !loaded.icp || !loaded.seller || !loaded.buyer || !loaded.preparedSeller) {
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
    if (loaded.latestDraft && !this.draftStaleness(loaded.latestDraft, preparedSeller, loaded).stale) {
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

    const generated = await this.runDraftModel(ctx, draftScope, loaded, preparedSeller);
    const { language, subject, body, bodyZh, usedFacts, model, durableReceipt, translationStatus } = generated;
    const draftId = durableReceipt
      ? domainAggregateIdForReceipt(durableReceipt, PRODUCER_ID)
      : undefined;

    for (let attempt = 1; ; attempt += 1) {
      try {
        const applied = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
          return applyDomainAckConsumerTransaction({
            transaction: tx,
            producerId: PRODUCER_ID,
            receipt: durableReceipt,
            domainAckKey: draftId ?? leadId,
            domainRevision: durableReceipt?.resultDigest ?? '1',
            apply: async (transaction) => {
              const last = await transaction.leadOutreachDraft.findFirst({
                where: { leadId },
                orderBy: { version: 'desc' },
                select: { version: true },
              });
              return transaction.leadOutreachDraft.create({
                data: {
                  ...(draftId ? { id: draftId } : {}),
                  workspaceId: ctx.workspaceId,
                  leadId,
                  version: (last?.version ?? 0) + 1,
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
        });
        if (applied.status === 'REPLAYED') {
          // The original attempt already wrote this exact receipt's draft; return it.
          const existing = draftId
            ? await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
                tx.leadOutreachDraft.findUnique({ where: { id: draftId } }),
              )
            : null;
          if (!existing) {
            throw new Error('replayed outreach draft ack without its draft row');
          }
          return toRow(existing, { stale: false, superseded: false });
        }
        if (!applied.value) {
          throw new Error('outreach draft ack applied without a draft row');
        }
        return toRow(applied.value, { stale: false, superseded: false, translationStatus });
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
    compactJws?: string,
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
    const draftScope = this.authority.prepareDraft({
      compactJws,
      identity: ctx,
      scope,
    });

    const loaded = await this.loadDraftContext(ctx, leadId);
    if (!loaded || !loaded.icp || !loaded.seller || !loaded.buyer || !loaded.preparedSeller) {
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

    const generated = await this.runDraftModel(ctx, draftScope, loaded, preparedSeller);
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

  private async sellerMaterials(tx: Prisma.TransactionClient, companyId: string | undefined, now: Date) {
    const claims = companyId
      ? await tx.claim.findMany({
          where: {
            companyId,
            status: 'APPROVED',
            AND: eligibleWebsiteType(),
            OR: [{ validUntil: null }, { validUntil: { gt: now } }],
          },
          select: {
            id: true,
            companyId: true,
            type: true,
            statement: true,
            version: true,
            status: true,
            validUntil: true,
            createdAt: true,
            updatedAt: true,
            verifiedAt: true,
            documentClaimEvidence: { select: { id: true } },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      : [];
    const offerings = companyId
      ? await tx.offering.findMany({
          where: { companyId },
          select: {
            id: true,
            companyId: true,
            name: true,
            description: true,
            attributes: true,
            createdAt: true,
            updatedAt: true,
          },
          orderBy: [{ confidence: 'desc' }, { id: 'asc' }],
        })
      : [];
    return {
      claims: claims.map(({ documentClaimEvidence, ...claim }) => ({
        ...claim, hasDocumentEvidence: documentClaimEvidence.length > 0,
      })),
      offerings,
    };
  }

  private sellerSite(tx: Prisma.TransactionClient, companyId: string) {
    return tx.site.findFirst({
      where: { companyProfileId: companyId, profile: { not: Prisma.DbNull } },
      select: { profile: true },
      orderBy: { updatedAt: 'desc' },
    });
  }

  // Resolve frozen product selection first. The same evaluator used by the
  // send gate determines claim eligibility before the model input is capped.
  private async prepareEmailSeller(
    tx: Prisma.TransactionClient, ctx: RequestContext,
    input: Parameters<typeof scopeSellerMaterialsForOutreach>[0],
  ) {
    const selection = scopeSellerMaterialsForOutreach({ ...input, claims: [] });
    if (!selection.ok && selection.reasonCode !== 'PRODUCT_EVIDENCE_MISSING') {
      return { scoped: selection, facts: [], withdrawnNames: [] };
    }
    const { result: eligible, withdrawnNames } = await this.evidence.evaluateWithScope(ctx, input.seller.id, {
      offeringIds: selection.offerings.map(item => item.id), purpose: 'email',
    }, true, tx);
    const byId = new Map(eligible.facts.map(fact => [fact.id, fact]));
    const verifiedEmailDocumentClaims = new Map<string, string | null>();
    const claims = input.claims.filter(claim => {
      const fact = byId.get(claim.id);
      if (!fact || fact.statement !== claim.statement || fact.version !== claim.version || fact.type !== claim.type) {
        return false;
      }
      if (claim.hasDocumentEvidence && fact.evidence.some(item => item.sourceType === 'seller_document' && item.bindingHash)) {
        verifiedEmailDocumentClaims.set(claim.id, fact.offeringId);
      }
      return true;
    });
    // A legacy name-only selection can use an approved product claim as its anchor.
    const scoped = scopeSellerMaterialsForOutreach({ ...input, claims }, verifiedEmailDocumentClaims);
    if (!scoped.ok) return { scoped, facts: [], withdrawnNames };
    if (!scoped.claims.length) {
      return {
        scoped: { ...scoped, ok: false, reasonCode: 'PRODUCT_EVIDENCE_MISSING' as const,
          missingReasons: ['no_approved_email_claims'], claims: [] },
        facts: [],
        withdrawnNames,
      };
    }
    // Unreviewed descriptions and summaries must not reintroduce excluded claims.
    return {
      ...formatScopedSellerFacts(input.seller, {
        ...scoped, summary: null,
        excludedProductTerms: [...new Set([...scoped.excludedProductTerms, ...withdrawnNames])],
        offerings: scoped.offerings.map(item => ({ ...item, description: null })),
      }),
      withdrawnNames,
    };
  }

  private async loadDraftContext(ctx: RequestContext, leadId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const lead = await tx.lead.findUnique({
        where: { id: leadId, AND: representativeLeadWhere() },
        select: {
          id: true,
          icpId: true,
          canonicalCompanyId: true,
          fitVerdict: true,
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
      const now = new Date();
      const icp = await tx.icpDefinition.findUnique({
        where: { id: lead.icpId },
        select: {
          id: true,
          companyId: true,
          name: true,
          version: true,
          status: true,
          targetMarkets: true,
          companyAttributes: true,
          updatedAt: true,
        },
      });
      const seller = icp
        ? await tx.companyProfile.findUnique({
            where: { id: icp.companyId },
            select: { id: true, name: true, website: true, summary: true, publicContacts: true, updatedAt: true },
          })
        : null;
      const { claims, offerings } = await this.sellerMaterials(tx, seller?.id, now);
      const site = seller ? await this.sellerSite(tx, seller.id) : null;
      const latestDraft = await tx.leadOutreachDraft.findFirst({
        where: { leadId },
        orderBy: { version: 'desc' },
      });
      const preparedSeller = seller && icp
        ? await this.prepareEmailSeller(tx, ctx, { seller, icp, claims, offerings })
        : null;
      return { lead, icp, seller, buyer, claims, offerings, site, latestDraft, preparedSeller };
    });
  }

  private async runDraftModel(
    ctx: RequestContext,
    draftScope: ReturnType<ExecutionBudgetAuthorityService['prepareDraft']>,
    loaded: NonNullable<Awaited<ReturnType<OutreachDraftService['loadDraftContext']>>>,
    preparedSeller: Awaited<ReturnType<OutreachDraftService['prepareEmailSeller']>>,
  ) {
    const binding = this.authority.bindDraft(draftScope);
    const { lead, seller, buyer } = loaded;
    const buyerFacts = buyerOutreachFacts(buyer!);
    const facts: OutreachFact[] = [
      ...preparedSeller.facts,
      ...buyerFacts,
      ...fitOutreachFacts(lead),
      ...signalOutreachFacts(buyer!.attributes),
    ];
    const language = outreachDraftLanguage(buyer!.country);
    const contract = getTask(PRODUCER_ID);
    if (!contract) {
      throw new Error('outreach.first_contact_draft task contract is missing');
    }

    const result = await executeGrantedModelTask<OutreachModelOutput>({
      workspaceId: ctx.workspaceId,
      binding,
      durableResultSchema: DURABLE_RESULT_SCHEMA,
      execute: (budgetContext) =>
        executeStructuredTaskWithRuntime<OutreachModelOutput>(
          this.gateway,
          {
            task: contract.id,
            prompt: outreachDraftPrompt(facts, language),
            system: contract.description,
            model: contract.model,
            schema: contract.outputSchema,
          },
          { workspaceId: ctx.workspaceId, userId: ctx.userId, ...budgetContext },
          { telemetry: this.runtimeTelemetry },
        ),
    });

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
      this.findDraftProductLeaks(draftTexts, preparedSeller, buyer!, buyerFacts);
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
    const footer = replyEntryFooter(sellerReplyContact(seller!, loaded.site?.profile));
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
        where: { id: leadId },
        select: { id: true, icpId: true, canonicalCompanyId: true },
      });
      if (!lead) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
      }
      const draft = await tx.leadOutreachDraft.findFirst({
        where: { leadId },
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
        where: { id: leadId },
        select: { id: true, icpId: true, canonicalCompanyId: true },
      });
      if (!lead) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'lead not found' } });
      }
      const drafts = await tx.leadOutreachDraft.findMany({
        where: { leadId },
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
    lead: { icpId: string; canonicalCompanyId: string },
    draft: Pick<LeadOutreachDraft, 'createdAt' | 'usedFacts' | 'subject' | 'body' | 'bodyZh'>,
  ) {
    const now = new Date();
    const icp = await tx.icpDefinition.findUnique({
      where: { id: lead.icpId },
      select: { id: true, companyId: true, version: true, companyAttributes: true },
    });
    const seller = icp
      ? await tx.companyProfile.findUnique({
          where: { id: icp.companyId },
          select: { id: true, name: true, website: true, summary: true, publicContacts: true },
        })
      : null;
    const buyer = await tx.canonicalCompany.findUnique({
      where: { id: lead.canonicalCompanyId },
      select: { name: true, domain: true, country: true, attributes: true },
    });
    const site = seller ? await this.sellerSite(tx, seller.id) : null;
    const { claims, offerings } = await this.sellerMaterials(tx, seller?.id, now);
    const prepared =
      seller && icp
        ? await this.prepareEmailSeller(tx, ctx, { seller, icp, claims, offerings })
        : null;
    return this.draftStaleness(draft, prepared, { claims, offerings, buyer, seller, site });
  }

  private findDraftProductLeaks(
    draftTexts: readonly string[],
    prepared: Awaited<ReturnType<OutreachDraftService['prepareEmailSeller']>>,
    buyer: Parameters<typeof buyerOutreachFacts>[0] | null,
    buyerFacts: readonly OutreachFact[],
    storedDraft = false,
  ) {
    const { scoped } = prepared;
    const facts = [...prepared.facts, ...buyerFacts];
    const companyNames = facts
      .filter(fact => fact.key === 'seller.name' || fact.key === 'buyer.name').map(fact => fact.text);
    const domains = facts
      .filter(fact => fact.key === 'seller.website' || fact.key === 'buyer.domain').map(fact => fact.text);
    const approvedFactTexts = prepared.facts.filter(fact => fact.key.startsWith('seller.claim:')).map(fact => fact.text);
    const brands = visibleBuyerBrands(buyer?.attributes, buyerFacts.find(fact => fact.key === 'buyer.carried_brands')?.text);
    return findLeakedExcludedProductsInDraft({
      draftTexts,
      buyerContextTexts: [...domains, ...brands],
      companyNames,
      approvedFactTexts,
      selectedProductTerms: scoped.selectedProductTerms,
      // Historical drafts become stale on product withdrawal or invalidation. The
      // existing used-fact checks handle active product/claim references outside the scope.
      excludedProductTerms: storedDraft ? [...prepared.withdrawnNames, ...(scoped.invalidatedFrozenProductNames ?? [])]
        : scoped.excludedProductTerms,
      modelScope: !storedDraft && scoped.isExplicitScope ? 'selected' : 'excluded',
    });
  }

  private draftStaleness(
    draft: Pick<LeadOutreachDraft, 'createdAt' | 'usedFacts' | 'subject' | 'body' | 'bodyZh'>,
    prepared: Awaited<ReturnType<OutreachDraftService['prepareEmailSeller']>> | null,
    { claims, offerings, buyer, seller, site }: Awaited<ReturnType<OutreachDraftService['sellerMaterials']>> & {
      buyer: Parameters<typeof buyerOutreachFacts>[0] | null;
      seller: Parameters<typeof sellerReplyContact>[0] | null;
      site: { profile: unknown } | null;
    },
  ) {
    if (Array.isArray(draft.usedFacts) && draft.usedFacts.includes('seller.summary')) {
      return { stale: true, reasons: ['draft_rules_updated'] };
    }
    if (prepared?.scoped.missingReasons.includes('no_approved_email_claims')) {
      return { stale: true, reasons: ['referenced_claim_changed_or_revoked'] };
    }
    if (prepared) {
      const footer = seller ? replyEntryFooter(sellerReplyContact(seller, site?.profile)) : '';
      const body = footer && draft.body.endsWith(`\n\n${footer}`) ? draft.body.slice(0, -footer.length - 2) : draft.body;
      const buyerFacts = buyer ? buyerOutreachFacts(buyer) : [];
      if (!prepared.scoped.ok || this.findDraftProductLeaks(
        [draft.subject, body, draft.bodyZh], prepared, buyer, buyerFacts, true,
      ).length > 0) {
        return { stale: true, reasons: ['referenced_offering_changed_or_removed'] };
      }
    }
    const scopedClaimIds = prepared?.scoped.ok
      ? new Set(prepared.scoped.claims.map((c) => c.id))
      : new Set<string>();
    const scopedOfferingIds = prepared?.scoped.ok
      ? new Set(prepared.scoped.offerings.map((o) => o.id))
      : new Set<string>();
    return evaluateOutreachDraftStaleness(draft, {
      claims: claims.filter((c) => scopedClaimIds.has(c.id)),
      offerings: offerings.filter((o) => scopedOfferingIds.has(o.id)),
    });
  }
}

function visibleBuyerBrands(attributes: unknown, rendered: string | undefined): string[] {
  const entries = record(record(attributes).website_profile).carried_brands;
  if (!rendered || !Array.isArray(entries)) return [];
  const brands: string[] = [];
  let offset = 0;
  for (const entry of entries) {
    const brand = record(entry);
    const name = text(brand.name);
    if (!name) continue;
    const country = text(brand.country).toUpperCase();
    const label = country ? `${name} (${country})` : name;
    const end = offset + label.length;
    if (!rendered.startsWith(label, offset) || (end < rendered.length && !rendered.startsWith('; ', end))) break;
    brands.push(name);
    offset = end + 2;
  }
  return brands;
}

function sellerReplyContact(
  seller: { name: string; website: string | null; publicContacts: unknown },
  siteProfile: unknown,
): { sellerName: string; website: string | null; email: string | null; whatsapp: string | null } {
  const site = record(siteProfile);
  const contact = record(site.contact);
  // The seller website lives on CompanyProfile only; the site profile contract has no website.
  const website = text(seller.website) || null;
  const publicContacts = Array.isArray(seller.publicContacts) ? seller.publicContacts : [];
  const publicEmail = publicContacts
    .map((entry) => record(entry))
    .find((entry) => text(entry.type) === 'email' && EMAIL.test(text(entry.value)));
  const siteEmail = (Array.isArray(contact.publicEmails) ? contact.publicEmails : [])
    .map((value) => text(value))
    .find((value) => EMAIL.test(value));
  const email = publicEmail ? text(publicEmail.value) : (siteEmail ?? null);
  const whatsapp = (Array.isArray(contact.whatsappNumbers) ? contact.whatsappNumbers : [])
    .map((value) => text(value))
    .find((value) => isE164(value));
  return { sellerName: seller.name, website, email, whatsapp: whatsapp ?? null };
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
