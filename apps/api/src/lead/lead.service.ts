import {requestAvatarRefresh} from '../contact-avatar/refresh';
import { avatarLinks } from '../contact-avatar/store';
import { buyerDecisionRevision, buyerRunId, buyerSourcesAllowed, lockedBuyerRevision, lockBuyerRun, reserveBuyerSeat } from '../discovery/delivery-binding';
import { assertWorkspaceAvailable, loadRunIcp, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import { ensureBuyerRoleForDelivery } from '../discovery/buyer-role-scope';
import { hasDepartureSignal } from '../discovery/contact-provenance';
import { lookupDiscoverySource } from './discovery-source-ref';
import { isPrivacyNoticeMailbox } from '../discovery/contact-classifier';
import { loadManufacturerProofExpiries } from './manufacturer-proof-validity';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import {
  buildLeadQualifiedSnapshot,
  classifyLeadQualified,
  qualifiedContactRefs,
  computeValidUntil,
  LEAD_QUALIFIED_SCHEMA_VERSION,
  leadCandidateBatchRef,
} from './lead-qualified-snapshot';
import { buildLeadPackage, type LeadPackage } from './lead-package';
import { packageRecommendation, type PackageRecommendation } from './lead-package-recommendation';
import { allowsUnboundBuyer, pendingBuyerGapFields, verifiedBuyerProof } from '../discovery/buyer-verification';
import { companyWebsiteDisplayAllowed, loadCompanyOverviewPublication } from '../discovery/website-profile/company-overview';
import { companyChannelEventsEnabled } from './company-channel-delivery';
import { observedLeadScores } from './scoring';
import { loadLeadChannelViews } from './lead-channel-views';
import { annotateContactsWithSuppression } from '../discovery/company-channels';
import { isMergedContactPlaceholder } from '../discovery/providers/contact-quality-filter';
import { isReachablePersonalContactPointType } from '../discovery/contact-channel-types';
import { loadCompanySignalsForLead } from '../signals/enrichment-signal-projection';
import { isOutcomeReasonCode, isRejectReasonCode, REJECT_REASON_CODES } from './reason-codes';
import { DataRightsService } from '../compliance/data-rights.service';
import { IcpFeedbackService } from '../icp/icp-feedback.service';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from '../discovery/suppression-value';
import { storageRightsContextForLead } from '../compliance/data-rights.context';
import { SanctionsScreeningService, storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { coversCurrentSanctionsLists, loadSanctionsCoverage, recordSanctionsEvidence } from '../sanctions/sanctions-evidence';
import { loadSanctionsReview, lockSanctionsReview, reviewStateForScreen } from '../sanctions/sanctions-review-store';
import { loadLeadPackageSanctions } from './lead-package-sanctions';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { loadEmailDerivedNamePendingContactIds } from '../discovery/contact-name-review';
import { isSyntheticDiscoveryProvenance } from '../discovery/evidence-license';
import { collectProductReadPage } from '../discovery/product-read-pagination';
import { isLeadScored, leadQueueBasis, summarizeLeadQueues, withQueueBasis } from './lead-queue-basis';
import { isLeadAcceptBlockedByFit } from './lead-fit-score';
import { isDuplicateBuyer, representativeLeadWhere, buildLeadCandidatesWhere, buildLeadListWhere, filterVisibleLeadRows, judgedLeadWhereFilter, projectBuyerMatches } from './lead-query-hygiene';

/** 列表/详情行的队列依据探针：只取一条 reject 裁决（有界），不把裁决历史拉进行。 */
const REJECT_DECISION_PROBE = { where: { action: 'reject' }, select: { id: true }, take: 1 } as const;

/** BI-23 outcome write-back input; every column is optional, at least one must be filled. */
export interface LeadOutcomeInput {
  readonly relevance?: number | null;
  readonly willingToContact?: boolean | null;
  readonly reasonCode?: string | null;
  readonly note?: string | null;
  readonly contacted?: boolean | null;
  readonly source?: 'customer' | 'operator';
}

// List rows and the unexpanded lead view do not need source URLs,
// evidence hashes, or model prose. Only the package resolves display
// permission. A revision here is a stale-form check, not a contact permit.
export function buyerListFields(lead: { fitVerdict: string | null; fitReasons: unknown }) {
  const raw = lead.fitReasons;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      (!Object.hasOwn(raw, 'buyerRunId') && !Object.hasOwn(raw, 'buyerVerification'))) return {};
  const runId = buyerRunId(raw);
  const revision = !isLeadAcceptBlockedByFit(lead) ? buyerDecisionRevision(raw) : undefined;
  const gaps = lead.fitVerdict === 'weak' ? pendingBuyerGapFields((raw as Record<string, unknown>).buyerVerification) : {};
  const status = lead.fitVerdict === 'mismatch' ? 'excluded' : revision ? 'verified' : 'pending';
  return { buyerRevision: revision, fitReasons: { buyerRunId: runId ?? null,
    buyerVerification: { version: 'buyer-list/v1', status, ...gaps } } };
}

/** Evidence used for a delivered buyer must still be usable for matching. */
export async function currentLeadBuyerProof(
  tx: Prisma.TransactionClient,
  lead: { fitVerdict: string | null; fitReasons: Prisma.JsonValue },
  domain: string | null,
) {
  const proof = lead.fitReasons && typeof lead.fitReasons === 'object' && !Array.isArray(lead.fitReasons)
    ? lead.fitReasons.buyerVerification : null;
  return !isLeadAcceptBlockedByFit(lead) && verifiedBuyerProof(proof) &&
    await buyerSourcesAllowed(tx, proof, domain) ? proof : undefined;
}

@Injectable()
export class LeadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dataRights: DataRightsService,
    private readonly sanctions: SanctionsScreeningService,
    @Optional() private readonly feedback?: IcpFeedbackService,
  ) {}
  private assertLeadAcceptFitEligible(action: 'accept' | 'reject', lead: { fitVerdict?: string | null; fitReasons?: unknown }): void {
    if (action !== 'accept' || !isLeadAcceptBlockedByFit(lead)) return;
    const message = '请先核实企业与目标产品的经营或采购依据，确认匹配后才能采纳。';
    throw new ConflictException({ error: { code: 'INVALID_STATE', message } });
  }

  /** 触发对某 ACTIVE ICP 的评分（异步，Temporal）。 */
  async qualify(ctx: RequestContext, icpId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId }, select: { id: true, status: true } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (icp.status !== 'ACTIVE') {
        throw new ConflictException({ error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; qualify requires ACTIVE` } });
      }
      const ev = await tx.outboxEvent.create({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: 'QualifyRequested',
          aggregateType: 'ICP',
          aggregateId: icpId,
          payload: {},
        },
      });
      return { accepted: true, eventId: ev.eventId };
    });
  }

  /**
   * QGO 步 10（候选 ≠ 线索）：机器候选**只读视图**，不复制表。候选行就是 qualify 产出的 lead，
   * 语义由 queue/fitVerdict/scoredAt 与 score_detail.candidateBatchRef 组装：
   * - `?runId=<qualify run id>` 只看该 run 的全部批次（batchRef 前缀 `qualify:<runId>:`）；
   * - `?icpId=`/`?queue=` 收窄；按 scoredAt 倒序、id 升序游标分页（与 GET /leads 同分页器）。
   * 人工接受后的线索仍可在候选视图看到——「线索」语义由 lead_decision accept 与 LeadQualified 事件承担。
   */
  listCandidates(
    ctx: RequestContext,
    opts: {
      runId?: string;
      icpId?: string;
      queue?: string;
      limit: number;
      cursor?: string;
      includeUnjudged?: boolean;
    },
  ) {
    const runPrefix = opts.runId ? `qualify:${opts.runId}:` : undefined;
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      return collectProductReadPage({
        limit: opts.limit,
        cursor: opts.cursor,
        fetchBatch: (cursor, take) =>
          tx.lead.findMany({
            where: buildLeadCandidatesWhere({ ...opts, runPrefix }),
            take,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            orderBy: [{ scoredAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
          }),
        projectProductRows: async (rows) => {
          const visible = await projectBuyerMatches(tx, ctx.workspaceId, filterVisibleLeadRows(rows, opts.includeUnjudged));
          const companies = await tx.canonicalCompany.findMany({
            where: { id: { in: visible.map((row) => row.canonicalCompanyId) } },
            select: {
              id: true,
              name: true,
              domain: true,
              country: true,
              industry: true,
              employeeCount: true,
            },
          });
          const byId = new Map(companies.map((company) => [company.id, company]));
          return visible.map((lead) => ({
            cursor: lead.id,
            value: {
              lead_id: lead.id,
              icp_id: lead.icpId,
              canonical_company_id: lead.canonicalCompanyId,
              company: byId.get(lead.canonicalCompanyId) ?? null,
              queue: lead.queue,
              fit_verdict: lead.fitVerdict,
              total_score: lead.totalScore,
              scored_at: lead.scoredAt ? lead.scoredAt.toISOString() : null,
              status: lead.status,
              candidate_batch_ref: leadCandidateBatchRef(lead.scoreDetail),
            },
          }));
        },
      });
    });
  }

  list(
    ctx: RequestContext,
    opts: {
      icpId?: string;
      queue?: string;
      status?: string;
      buyerRoleStatus?: 'unknown' | 'other';
      limit: number;
      cursor?: string;
      includeUnjudged?: boolean;
    },
  ) {
    const includeUnjudged = opts.includeUnjudged || opts.queue === 'sanctions_hold';
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      return collectProductReadPage({
        limit: opts.limit,
        cursor: opts.cursor,
        fetchBatch: (cursor, take) =>
          tx.lead.findMany({
            where: buildLeadListWhere({ ...opts, includeUnjudged }),
            take,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            // nulls last：fit 门先建的 Lead 尚无分（totalScore=null），PG 默认 DESC NULLS FIRST 会把
            // 未评分行顶到列表最前——显式压到最后，评分完成后自然按分排。
            orderBy: [{ totalScore: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
            include: { decisions: REJECT_DECISION_PROBE },
          }),
        projectProductRows: async (rows) => {
          const visible = await projectBuyerMatches(tx, ctx.workspaceId, filterVisibleLeadRows(rows, includeUnjudged));
          // 附公司摘要（跨表查询而非 include：lead 与 canonical 无 Prisma relation）
          const companies = await tx.canonicalCompany.findMany({
            where: { id: { in: visible.map((lead) => lead.canonicalCompanyId) } },
            select: { id: true, name: true, domain: true, country: true, industry: true, employeeCount: true, status: true, attributes: true, dedupeKey: true, contactDiscoveryAttemptedAt: true },
          });
          const views = await loadLeadChannelViews(
            tx, ctx.workspaceId, companies, ctx.scopes?.includes('personal-data:read') === true,
            { includePublishedNumberSummary: true },
          );
          const evidenceRows = companies.length
            ? await tx.fieldEvidence.findMany({
                where: { entityType: 'company', entityId: { in: companies.map((company) => company.id) } },
                select: { entityId: true, providerKey: true, license: true },
              })
            : [];
          const quarantinedCompanyIds = new Set(evidenceRows.filter(isSyntheticDiscoveryProvenance).map((e) => e.entityId));
          const byId = new Map(companies.map(({ status: _s, attributes: _a, dedupeKey: _key, contactDiscoveryAttemptedAt: _at, ...summary }) => [summary.id, summary]));
          return visible
            .filter((lead) => !quarantinedCompanyIds.has(lead.canonicalCompanyId))
            .map(({ decisions, ...lead }) => {
              const view = views.get(lead.canonicalCompanyId);
              return {
                cursor: lead.id,
                value: {
                  ...lead,
                  ...buyerListFields(lead),
                  scores: observedLeadScores(lead.scores, lead.scoreDetail),
                  scored: isLeadScored(lead),
                  queueBasis: leadQueueBasis(lead, Array.isArray(decisions) && decisions.length > 0),
                  company: byId.get(lead.canonicalCompanyId) ?? null,
                  hasCompanyWrittenChannel: view?.hasCompanyWrittenChannel ?? null,
                  hasNamedContactEmail: view?.hasNamedContactEmail ?? null,
                  ...(view ? { channelSummary: {
                    ...view.summary,
                    actionabilityTier: lead.fitVerdict === 'match' && lead.queue === 'recommended'
                      ? view.summary.actionabilityTier : 'other',
                  } } : {}),
                },
              };
            });
        },
      });
    }, { isolationLevel: 'RepeatableRead' });
  }

  async get(ctx: RequestContext, leadId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const found = await tx.lead.findUnique({
        where: { id: leadId },
        include: { decisions: true },
      });
      if (!found)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'lead not found' },
        });
      const [lead] = await projectBuyerMatches(tx, ctx.workspaceId, [withQueueBasis(
        found,
        found.decisions.some((decision) => decision.action === 'reject'),
      )]);
      const company = await tx.canonicalCompany.findUnique({
        where: { id: lead.canonicalCompanyId },
        include: { contacts: { include: { contactPoints: true } } },
      });
      if (company) {
        await this.assertProductProvenance(tx, [company.id, ...company.contacts.map((contact) => contact.id)]);
      }
      const visibleContacts = company?.contacts.filter((contact) => !isMergedContactPlaceholder(contact)) ?? [];
      const derivedPendingIds = await loadEmailDerivedNamePendingContactIds(tx, visibleContacts.map((contact) => contact.id));
      const annotatedContacts = company
        ? await annotateContactsWithSuppression(tx, visibleContacts, undefined, company)
        : [];
      const photos = await avatarLinks(tx,ctx,annotatedContacts.map(c=>c.id));
      const companyWithReviewFlags = company
        ? {
            ...company,
            contacts: annotatedContacts.map((contact) => ({
              ...contact,
              nameDerivedPendingReview: derivedPendingIds.has(contact.id),
              avatarUrl: derivedPendingIds.has(contact.id) || contact.suppression.suppressed ? null : photos.get(contact.id) ?? null,
            })),
          }
        : null;
      return { ...lead, ...buyerListFields(lead),
        scores: observedLeadScores(lead.scores, lead.scoreDetail), company: companyWithReviewFlags };
    });
  }

  private async hasBoundPersonalArtifacts(
    tx: Prisma.TransactionClient, workspaceId: string, companyId: string, mergedContactIds: string[],
  ): Promise<boolean> {
    const [row] = await tx.$queryRaw<Array<{ bound: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM public.find_workspace_generic_operation_artifacts_by_subject_v1(
          ${workspaceId}::uuid, 'company', ${companyId}::uuid
        )
      ) OR EXISTS (
        SELECT 1 FROM unnest(${mergedContactIds}::uuid[]) AS contact(id)
        CROSS JOIN LATERAL public.find_workspace_generic_operation_artifacts_by_subject_v1(
          ${workspaceId}::uuid, 'contact', contact.id
        )
      ) AS bound
    `;
    return row.bound;
  }

  /** 产品读一律拒绝历史合成来源（get / package / decide 共用同一条规则与错误码）。 */
  private async assertProductProvenance(tx: Prisma.TransactionClient, entityIds: readonly string[]): Promise<void> {
    const provenance = await tx.fieldEvidence.findMany({
      where: { entityId: { in: [...entityIds] } },
      select: { providerKey: true, license: true },
    });
    if (provenance.some(isSyntheticDiscoveryProvenance)) {
      throw new ConflictException({
        error: {
          code: 'SYNTHETIC_PROVENANCE_QUARANTINED',
          message: 'historical synthetic discovery evidence is quarantined from product reads',
        },
      });
    }
  }

  /**
   * 交付事实（accept 快照与 GET /leads/:id/package 共用）：公司信号与
   * 最近 100 条证据（附 raw_source_record 的来源 URL）。调用方已在事务里读过公司证据时可传入，
   * 避免同一事务里再扫一遍。
   */
  private async loadDeliveryFacts(
    tx: Prisma.TransactionClient,
    company: { id: string; name: string; domain: string | null },
    companyEvidence?: ReadonlyArray<{
      entityId: string;
      field: string;
      fetchedAt: Date;
      rawRecordId: string | null;
      sourceUrl?: string | null;
      allowedActions?: unknown;
    }>,
  ) {
    const companySignals = await loadCompanySignalsForLead(tx, company.id);
    const evidenceRows =
      companyEvidence ??
      (await tx.fieldEvidence.findMany({
        where: { entityType: 'company', entityId: company.id },
        select: { entityId: true, field: true, fetchedAt: true, rawRecordId: true, sourceUrl: true, allowedActions: true },
        orderBy: { fetchedAt: 'desc' },
        take: 100,
      }));
    const newest = [...evidenceRows]
      .filter((row) => row.entityId === company.id)
      .sort((left, right) => right.fetchedAt.getTime() - left.fetchedAt.getTime())
      .slice(0, 100);
    // L1: an evidence row's own source_url wins; only rows without one fall back to the raw join.
    const rawIds = [
      ...new Set(
        newest.flatMap((row) => (!row.sourceUrl && row.rawRecordId ? [row.rawRecordId] : [])),
      ),
    ];
    const rawSources = rawIds.length
      ? await tx.rawSourceRecord.findMany({
          where: { id: { in: rawIds } },
          select: { id: true, sourceUrl: true },
        })
      : [];
    const sourceById = new Map(rawSources.map((row) => [row.id, row.sourceUrl]));
    return {
      companySignals,
      evidence: newest.map((row) => ({
        field: row.field,
        sourceUrl: row.sourceUrl ?? (row.rawRecordId ? sourceById.get(row.rawRecordId) ?? null : null),
        fetchedAt: row.fetchedAt,
        allowedActions: row.allowedActions,
      })),
    };
  }

  /**
   * 交付读模型（设计 §2/§3）：只读事务里组装 `LeadPackage`，不含具名联系人，只要 `acquisition:read`。
   * 与 accept 快照、周报同一口径；合成来源（historical sandbox）不进产品读取。
   */
  async leadPackage(ctx: RequestContext, leadId: string): Promise<LeadPackage & PackageRecommendation> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      // 鲜度按联系人 ID 查证据；公司渠道与人员联系点重合时，交付前另作排除。
      const found = await tx.lead.findUnique({
        where: { id: leadId, AND: representativeLeadWhere() },
        include: { canonicalCompany: { include: { contacts: { select: { id: true } } } } },
      });
      if (!found) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'lead not found' },
        });
      }
      const [lead] = await projectBuyerMatches(tx, ctx.workspaceId, [found]);
      const { canonicalCompany: { contacts, ...company }, ...leadFields } = lead;
      // 与 get()/decide() 同一条规则：联系人的证据行也算在内（valid_until 同样用它们）。
      const contactIds = contacts.map((contact) => contact.id);
      await this.assertProductProvenance(tx, [company.id, ...contactIds]);
      const views = await loadLeadChannelViews(tx, ctx.workspaceId, [company], false, { includePublishedNumberSummary: true });
      const channels = views.get(company.id)!;
      const facts = await this.loadDeliveryFacts(tx, company);
      const { allowedUrls, proofs } = await loadCompanyOverviewPublication(tx, ctx.workspaceId, company);
      // L1：有效期按「每个字段取最新、字段之间取最早」——每 (entityId, field, dataClass) 取最新抓取，
      // 字段数有界（一家公司几十个字段），比旧的「每分级一行」略多但仍是小结果集。
      const freshness = await tx.fieldEvidence.groupBy({
        by: ['entityId', 'field', 'dataClass'],
        where: { entityId: { in: [company.id, ...contactIds] } },
        _max: { fetchedAt: true },
      });
      const manufacturerProofExpiresAt = (await loadManufacturerProofExpiries(tx, ctx.workspaceId, [company], freshness)).get(company.id);
      const sanctions = await loadLeadPackageSanctions(tx, ctx.workspaceId, lead.id, company);
      // 交付闸门与 decide/周报一致：禁联公司与未清的制裁命中不提供联系路径与建议，
      // 免得运营照着读模型去触达一个后端拒绝交付的主体。
      const undeliverable =
        company.status === 'SUPPRESSED' ||
        sanctions.status === 'potential_match' ||
        sanctions.status === 'confirmed_true_hit';
      const runId = buyerRunId(lead.fitReasons);
      // Matching and displaying a source are separate permissions. A
      // secondary page is part of the proof even if only the main URL is shown.
      const currentProof = runId && !undeliverable ? await currentLeadBuyerProof(tx, lead, company.domain) : undefined;
      const buyerEvidenceUnavailable = !!runId && lead.fitVerdict === 'match' && !currentProof;
      const buyerSource = currentProof && await companyWebsiteDisplayAllowed(tx, currentProof.url) &&
          (!currentProof.support || await companyWebsiteDisplayAllowed(tx, currentProof.support.url))
        ? { primaryRole: currentProof.primaryRole, observedAt: currentProof.observedAt, url: currentProof.url,
            ...(currentProof.activity ? { activity: currentProof.activity } : {}) } : undefined;
      const buyerContactEligible = !!runId && !!currentProof &&
        !['REJECTED', 'SUPPRESSED'].includes(lead.status) &&
        await lockedBuyerRevision(tx, { workspaceId: ctx.workspaceId, icpId: lead.icpId, runId },
          company.id, company.domain, lead.fitReasons);
      const pkg = buildLeadPackage({
        lead: leadFields,
        buyerContactEligible, buyerSource, buyerEvidenceUnavailable,
        company,
        contactPoints: undeliverable ? [] : channels.contactPoints,
        companyChannels: undeliverable ? [] : channels.companyChannels,
        socialProfiles: channels.socialProfiles,
        unifiedContactMethods: undeliverable ? [] : channels.unifiedContactMethods,
        publishedNumberSummary: channels.summary.published_number_summary,
        companySignals: facts.companySignals,
        omitSocials: undeliverable,
        allowedCompanyWebsiteUrls: allowedUrls,
        evidence: [...proofs, ...facts.evidence],
        sanctions,
        validUntil: computeValidUntil(
          freshness
            .filter((group) => group._max.fetchedAt != null)
            .map((group) => ({ dataClass: group.dataClass, fetchedAt: group._max.fetchedAt as Date })),
          company.attributes, manufacturerProofExpiresAt,
        ),
      });
      // Match the list's visibility check on the original row, before the
      // display-only buyer projection. Keep this out of qualification events.
      return { ...pkg, ...packageRecommendation(ctx, found, undeliverable) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  /**
   * BI-23（设计 §6）：客户/运营回写线索结果。只追加：改判就再写一行。
   * 空反馈拒绝；原因码必须是枚举；备注上限与数据库 CHECK 一致。
   */
  async recordOutcome(ctx: RequestContext, leadId: string, input: LeadOutcomeInput) {
    const source = input.source ?? 'operator';
    if (source !== 'customer' && source !== 'operator') {
      throw new UnprocessableEntityException({
        error: { code: 'VALIDATION_ERROR', message: 'source must be customer or operator' },
      });
    }
    if (input.reasonCode !== undefined && input.reasonCode !== null && !isOutcomeReasonCode(input.reasonCode)) {
      throw new UnprocessableEntityException({
        error: { code: 'VALIDATION_ERROR', message: 'reasonCode is not in the outcome enum' },
      });
    }
    const note = typeof input.note === 'string' && input.note.trim().length > 0 ? input.note : null;
    if (note !== null && note.length > 2000) {
      throw new UnprocessableEntityException({
        error: { code: 'VALIDATION_ERROR', message: 'note must be at most 2000 characters' },
      });
    }
    const relevance = input.relevance ?? null;
    if (relevance !== null && !(Number.isInteger(relevance) && relevance >= 1 && relevance <= 5)) {
      throw new UnprocessableEntityException({
        error: { code: 'VALIDATION_ERROR', message: 'relevance must be an integer from 1 to 5' },
      });
    }
    const hasValue =
      relevance !== null ||
      input.willingToContact != null ||
      input.reasonCode != null ||
      note !== null ||
      input.contacted != null;
    if (!hasValue) {
      throw new UnprocessableEntityException({
        error: { code: 'OUTCOME_EMPTY', message: 'an outcome needs at least one filled field' },
      });
    }
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      // Outcomes judge a delivered lead (same rule as the weekly feedback upload): a lead that
      // was never accepted cannot carry a customer judgement into the evaluation data.
      const lead = await tx.lead.findFirst({
        where: { id: leadId, decisions: { some: { action: 'accept' } } },
        select: { id: true },
      });
      if (!lead) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'lead not found or never delivered' },
        });
      }
      return tx.leadOutcome.create({
        data: {
          workspaceId: ctx.workspaceId,
          leadId,
          relevance,
          willingToContact: input.willingToContact ?? null,
          reasonCode: input.reasonCode ?? null,
          note,
          contacted: input.contacted ?? null,
          source,
        },
      });
    });
  }

  /**
   * 人工裁决（LED-009）：accept → QUALIFIED（发 LeadQualified，Campaign 的入口）；
   * reject → REJECTED。裁决记录留痕，重评分不覆盖人工终态。
   * BI-20：reject 必须带原因码（reason-codes.ts），accept 的原因码可选。
   */
  async decide(
    ctx: RequestContext,
    leadId: string,
    action: 'accept' | 'reject',
    reason?: string,
    reasonCodeInput?: string | null,
    expectedBuyerRevision?: string,
  ) {
    const lead = await this.applyDecision(ctx, leadId, action, reason, reasonCodeInput, undefined, expectedBuyerRevision);
    return { ...lead, scores: observedLeadScores(lead.scores, lead.scoreDetail) };
  }

  /** An L2 refresh can only target a previously emitted human acceptance. */
  async refreshAcceptedContacts(workspaceId: string, leadId: string, runId: string) {
    await this.applyDecision({ workspaceId, userId: null }, leadId, 'accept', undefined, undefined, runId);
  }

  private async applyDecision(
    ctx: { workspaceId: string; userId: string | null },
    leadId: string, action: 'accept' | 'reject', reason?: string,
    reasonCodeInput?: string | null, refreshRunId?: string, expectedBuyerRevision?: string,
  ) {
    // A JSON null from an unset optional field means "absent", not an invalid value.
    const reasonCode = reasonCodeInput ?? undefined;
    if (action === 'reject') {
      if (reasonCode === undefined) {
        throw new UnprocessableEntityException({
          error: {
            code: 'REASON_CODE_REQUIRED',
            message: 'reject requires a reasonCode (see the reject DTO for the closed list)',
          },
        });
      }
      if (!isRejectReasonCode(reasonCode)) {
        throw new UnprocessableEntityException({
          error: {
            code: 'INVALID_REASON_CODE',
            message: `reasonCode must be one of ${REJECT_REASON_CODES.join(', ')}`,
          },
        });
      }
    } else if (reasonCode !== undefined && !isOutcomeReasonCode(reasonCode)) {
      throw new UnprocessableEntityException({
        error: {
          code: 'INVALID_REASON_CODE',
          message: `reasonCode must be one of ${REJECT_REASON_CODES.join(', ')}, GOOD_FIT, WILL_FOLLOW_UP`,
        },
      });
    }
    if (action === 'accept') {
      await this.sanctions.ensureCurrentIndex();
    }
    const result = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      if (action === 'accept') {
        await lockWorkspaceSuppressionPolicy(tx, ctx.workspaceId);
        await assertWorkspaceAvailable(tx, ctx.workspaceId).catch(error => {
          if (!(error instanceof RunIcpUnavailable)) throw error;
          throw new ConflictException({ error: { code: 'WORKSPACE_PURGING', message: '工作空间正在清理，无法采纳线索' } });
        });
      }
      const observed = await tx.lead.findUnique({ where: { id: leadId } });
      let current = observed;
      if (observed && action === 'accept') {
        const observedRun = buyerRunId(observed.fitReasons);
        if (observedRun) await lockBuyerRun(tx, ctx.workspaceId, observedRun);
        await lockSanctionsReview(tx, ctx.workspaceId, observed.canonicalCompanyId);
        if (refreshRunId || observedRun) await tx.$queryRaw`SELECT id FROM lead WHERE id = ${leadId}::uuid FOR UPDATE`;
        current = await tx.lead.findUnique({ where: { id: leadId } });
        if (current && (buyerRunId(current.fitReasons) !== observedRun ||
            (!refreshRunId && (observedRun || expectedBuyerRevision !== undefined) &&
              (!expectedBuyerRevision || buyerDecisionRevision(current.fitReasons) !== expectedBuyerRevision)))) {
          throw new ConflictException({ error: { code: 'CONFLICT', message: '买家依据已更新，请刷新后再试。' } });
        }
        if (current && current.canonicalCompanyId !== observed.canonicalCompanyId) {
          throw new ConflictException({ error: { code: 'LEAD_COMPANY_CHANGED', message: 'lead company changed during decision' } });
        }
      }
      const lead = current;
      if (!lead)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'lead not found' },
        });
      if (refreshRunId && !['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status)) return withQueueBasis(lead, false);
      if (lead.status === 'SUPPRESSED') {
        throw new ConflictException({
          error: {
            code: 'SUPPRESSED',
            message: 'suppressed lead cannot be decided',
          },
        });
      }
      if (!refreshRunId && ['CONTACTED', 'CONVERTED'].includes(lead.status)) {
        throw new ConflictException({
          error: {
            code: 'INVALID_STATE',
            message: `lead is ${lead.status}; already past decision`,
          },
        });
      }
      if (isDuplicateBuyer(lead.fitReasons, lead.status)) {
        throw new ConflictException({ error: { code: 'INVALID_STATE', message: '该分支已归并，请刷新后复核当前采购代表。' } });
      }
      if (refreshRunId && (buyerRunId(lead.fitReasons) !== refreshRunId || isLeadAcceptBlockedByFit(lead))) {
        return withQueueBasis(lead, false);
      }
      this.assertLeadAcceptFitEligible(action, lead);
      const status = action === 'accept' ? 'QUALIFIED' : 'REJECTED';
      const alreadyAtTarget = lead.status === status;
      // reject 重试没有外部交棒，仍可立即幂等返回。accept 重试必须重新经过 suppression、
      // DataRights 与 sanctions 终极闸，避免首次 QUALIFIED 后新增的禁联事实被早返回绕过；
      // 通过复核后仍不建第二条 decision/outbox。
      // 评分阶段自己也写 REJECTED：只有已经有 reject 裁决的才是重试；评分写的 REJECTED 照常记下
      // 人工裁决，重评分（scoreCandidates humanFinal）与 queueBasis 都以这条裁决认人工拒绝。
      if (
        alreadyAtTarget &&
        action === 'reject' &&
        (await tx.leadDecision.findFirst({ where: { leadId, action: 'reject' }, select: { id: true } })) !== null
      ) {
        return withQueueBasis(lead, true);
      }
      const persistDecision = async (): Promise<void> => {
        if (!ctx.userId) throw new Error('HUMAN_DECISION_ACTOR_REQUIRED');
        // CAS 乐观锁（C）：accept 必须先通过 sanctions/DataRights 预检；DENY 不得留下业务状态变化。
        const cas = await tx.lead.updateMany({
          where: { id: leadId, version: lead.version },
          data: {
            status: status as never,
            queue: action === 'accept' ? 'recommended' : 'rejected',
            version: { increment: 1 },
          },
        });
        if (cas.count === 0) {
          throw new ConflictException({
            error: {
              code: 'CONFLICT',
              message: 'lead was modified concurrently; retry',
            },
          });
        }
        await tx.leadDecision.create({
          data: {
            workspaceId: ctx.workspaceId,
            leadId,
            action,
            reason: reason ?? null,
            reasonCode: reasonCode ?? null,
            decidedBy: ctx.userId,
          },
        });
      };
      if (action === 'accept') {
        // 🔴 Art.17 竞态闸（Codex PR #72）：交棒前**先对公司行加行锁**（SELECT … FOR UPDATE），
        // 与 freezeSubject 的 `status=SUPPRESSED` updateMany 串行化。两种交错都被关死：
        //  ① freeze 先提交 → 本锁在其提交后才拿到，READ COMMITTED 下随后 findUnique 读到 SUPPRESSED
        //     → 下方 rights=DENY 挡下交棒；
        //  ② 本 decide 先拿锁 → freeze 阻塞到 handoff 提交后才 suppress（合法的「冻结之前」序）。
        // 纯 findUnique 无锁：freeze 可在「读之后、本事务提交之前」落定 SUPPRESSED，旧代码仍据陈旧
        // ENRICHED 交棒——正是本 guard 要堵的 Art.17 漏网。锁行是关闭该窗口的唯一手段（重读只窄化不关闭）。
        // 行不存在（FK 保证不会）→ 返 0 行、无锁，下方 findUnique 得 null 走 NOT_FOUND 守卫。
        await tx.$queryRaw`SELECT id FROM canonical_company WHERE id = ${lead.canonicalCompanyId}::uuid FOR UPDATE`;
        // 收口③：payload = LeadQualified 快照 v2（decide 事务当刻取数的不可变副本，
        // 之后 lead/company 变化不回写）。契约 lead-qualified.v1.schema.json。
        // 加锁后再读——company.status 此刻反映 freeze 是否已提交的最新状态，快照+权利判定同基于此读。
        const company = await tx.canonicalCompany.findUnique({
          where: { id: lead.canonicalCompanyId },
          include: { contacts: { include: { contactPoints: true } } },
        });
        // FK（Lead→CanonicalCompany onDelete:Cascade）保证同事务内公司存在；此守卫仅防御性。
        if (!company) {
          throw new NotFoundException({
            error: {
              code: 'NOT_FOUND',
              message: 'canonical company not found',
            },
          });
        }
        // 合成来源守卫与产品读同一条规则；顺带把这次读取的证据行（字段 + 抓取时间 + 原始记录）
        // 交给交付事实装配，避免在同一把公司行锁里再扫一遍 field_evidence。
        const evidenceRows = await tx.fieldEvidence.findMany({
          where: {
            entityId: { in: [company.id, ...company.contacts.map((contact) => contact.id)] },
          },
          select: {
            entityId: true,
            providerKey: true,
            license: true,
            dataClass: true,
            field: true,
            fetchedAt: true,
            rawRecordId: true,
            sourceUrl: true, allowedActions: true,
          },
        });
        if (evidenceRows.some(isSyntheticDiscoveryProvenance)) {
          throw new ConflictException({
            error: {
              code: 'SYNTHETIC_PROVENANCE_QUARANTINED',
              message: 'historical synthetic discovery evidence is quarantined from product reads',
            },
          });
        }
        const suppressionRows = await tx.suppressionRecord.findMany({
          where: {
            type: { in: ['domain', 'company_name', 'email', 'phone', 'whatsapp'] },
            revokedAt: null,
          },
          select: {
            type: true,
            value: true,
            reason: true,
            protectionClass: true,
            actorId: true,
            createdAt: true,
            updatedAt: true,
            revokedAt: true,
          },
        });
        const matchedSuppression = companyMatchesSuppression(suppressionRows, company);
        if (matchedSuppression && company.status !== 'SUPPRESSED') {
          await tx.canonicalCompany.update({
            where: { id: company.id },
            data: { status: 'SUPPRESSED', version: { increment: 1 } },
          });
        }
        const suppressedDomains = canonicalizeSuppressionValues(
          'domain',
          suppressionRows.filter((row) => row.type === 'domain').map((row) => row.value),
        );
        // 本空间单邮箱/电话/WhatsApp 禁联只拦发信和联系，不踢出联系人也不阻断线索采纳；仍拦域名级禁联。
        const suppressedContactIds = new Set(
          company.contacts
            .filter((contact) => {
              return contact.contactPoints.some((point) => {
                if (point.type !== 'email') return false;
                const email = canonicalizeSuppressionValue('email', point.value);
                const emailDomain = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
                return !!email && !!emailDomain && suppressedDomains.has(emailDomain);
              });
            })
            .map((contact) => contact.id),
        );
        const unsuppressedContacts = company.contacts.filter((contact) => !suppressedContactIds.has(contact.id));
        const deliverableContacts = unsuppressedContacts.filter((contact) => !isMergedContactPlaceholder(contact));
        const hasDeliverableReachability = deliverableContacts.some((contact) =>
          !hasDepartureSignal(contact.affiliationStatus) &&
          contact.contactPoints.some(
            (point) =>
              isReachablePersonalContactPointType(point.type) &&
              !(point.type === 'email' && isPrivacyNoticeMailbox(point.value)) &&
              (point.status === 'VALID' || point.status === 'UNVERIFIED' || point.status === 'RISKY'),
          ),
        );
        if (!matchedSuppression && suppressedContactIds.size > 0 && !hasDeliverableReachability) {
          if (refreshRunId) return withQueueBasis(lead, false);
          throw new ConflictException({
            error: {
              code: 'SUPPRESSED_CONTACT_UNREACHABLE',
              message: 'all reachable contacts are suppressed; re-score or discover a permitted contact before handoff',
            },
          });
        }
        const effectiveCompany = {
          ...company,
          ...(matchedSuppression ? { status: 'SUPPRESSED' } : {}),
          contacts: deliverableContacts,
        };

        // Suppression/DataRights 必须先于任何会抛错的下游门。命中禁联时先提交公司派生状态与
        // append-only DENY 审计，再由事务外转换为 409；否则 sanctions 异常会回滚禁联状态修复和审计。
        // A retired row may still have protected evidence or a bound personal-data artifact.
        let hasPersonalData = deliverableContacts.length > 0;
        if (!hasPersonalData && unsuppressedContacts.length > 0) {
          const mergedIds = unsuppressedContacts.map((contact) => contact.id);
          const relevantIds = new Set([company.id, ...mergedIds]);
          hasPersonalData = evidenceRows.some((row) => relevantIds.has(row.entityId) && row.dataClass === 'red') ||
            await this.hasBoundPersonalArtifacts(tx, ctx.workspaceId, company.id, mergedIds);
        }
        const rightsCtx = storageRightsContextForLead({
          country: effectiveCompany.country,
          status: effectiveCompany.status,
          hasNamedContacts: hasPersonalData,
        });
        const rights = this.dataRights.evaluate(rightsCtx);
        if (!rights.allowed) {
          await this.dataRights.logDecision(tx, ctx.workspaceId, rightsCtx, rights, {
            subjectType: 'lead',
            subjectId: leadId,
            actorId: ctx.userId,
          });
          if (refreshRunId) return withQueueBasis(lead, false);
          return {
            storageRightsDenied: true as const,
            effect: rights.effect,
          };
        }

        const coverage = await loadSanctionsCoverage(tx);
        const screen = coverage.active ? this.sanctions.screen(effectiveCompany.name, effectiveCompany.country) : null;
        const currentScreen = screen && screen.status !== 'not_screened' && coversCurrentSanctionsLists({
          listStale: screen.stale, listVersions: screen.listVersions, listWatermarks: screen.listWatermarks,
        }, coverage.watermarks) ? screen : null;
        // A stored, unresolved hit still blocks with the screening gate disabled or the index out of date.
        const prior = await loadSanctionsReview(tx, ctx.workspaceId, effectiveCompany.id);
        const priorBlocking = storedScreeningBlocks(prior);
        const liveBlocking = currentScreen?.status === 'potential_match' &&
          reviewStateForScreen(prior, currentScreen) !== 'cleared_false_positive';
        if (priorBlocking || liveBlocking) {
          if (refreshRunId) return withQueueBasis(lead, false);
          throw new ConflictException({
            error: {
              code: 'SANCTIONS_HOLD_UNRESOLVED',
              message: 'sanctions screening hit — handoff blocked pending human review (fifth gate)',
            },
          });
        }
        if (coverage.active && !currentScreen) {
          if (refreshRunId) return withQueueBasis(lead, false);
          throw new ConflictException({
            error: {
              code: 'SANCTIONS_LIST_STALE',
              message: 'sanctions lists or their screening index are not current; retry after the refresh',
            },
          });
        }
        if (refreshRunId) {
          if (buyerRunId(lead.fitReasons) && !await lockedBuyerRevision(tx,
            { workspaceId: ctx.workspaceId, icpId: lead.icpId, runId: refreshRunId },
            lead.canonicalCompanyId, company.domain, lead.fitReasons, 'worker')) {
            throw new ConflictException({ error: { code: 'INVALID_STATE', message: '交付依据已变化，停止刷新联系人。' } });
          }
          const scope = { workspaceId: ctx.workspaceId, aggregateType: 'Lead', aggregateId: leadId };
          const accepted = await tx.outboxEvent.findFirst({
            where: { ...scope, eventType: 'LeadQualified' }, orderBy: { id: 'desc' }, select: { eventId: true },
          });
          if (!accepted) return withQueueBasis(lead, false);
          const refreshScope = { ...scope, eventType: 'LeadQualifiedContactsRefreshed', causationId: accepted.eventId };
          const priorRefresh = await tx.outboxEvent.findFirst({
            where: { ...refreshScope, correlationId: refreshRunId }, select: { id: true },
          });
          if (!priorRefresh) {
            const channels = companyChannelEventsEnabled()
              ? (await loadLeadChannelViews(tx, ctx.workspaceId, [company], false, { suppressions: suppressionRows, contacts: company.contacts })).get(company.id)!.projection
              : {};
            await this.dataRights.logDecision(tx, ctx.workspaceId, rightsCtx, rights, {
              subjectType: 'lead', subjectId: leadId, correlationId: refreshRunId,
            });
            const revision = await tx.lead.update({
              where: { id: leadId }, data: { version: { increment: 1 } }, select: { version: true },
            });
            await tx.outboxEvent.create({ data: {
              ...refreshScope, correlationId: refreshRunId, schemaVersion: 1, privacyClassification: 'RESTRICTED',
              payload: { lead_id: leadId, canonical_company_id: effectiveCompany.id, qualification_event_id: accepted.eventId, revision: revision.version,
                contact_refs: qualifiedContactRefs(effectiveCompany.contacts), ...channels },
            } });
          }
          return withQueueBasis(lead, false);
        }
        // accept 重试已完成所有当前安全复核；保持原 event/decision 幂等，不产生第二份交棒事实。
        if (alreadyAtTarget) return withQueueBasis(lead, false);
        const reasons = lead.fitReasons;
        const runId = reasons && typeof reasons === 'object' && !Array.isArray(reasons) ? reasons.buyerRunId : null;
        const icp = typeof runId === 'string'
          ? await loadRunIcp(tx, { workspaceId: ctx.workspaceId, icpId: lead.icpId, runId }).catch(error => {
            if (!(error instanceof RunIcpUnavailable)) throw error;
            throw new ConflictException({ error: { code: error.message, message: '原任务依据缺失或已失效，请重新核对后再采纳' } });
          })
          : await tx.icpDefinition.findUnique({
            where: { id: lead.icpId, workspaceId: ctx.workspaceId, status: 'ACTIVE', company: { deletedAt: null } },
            select: { version: true, companyAttributes: true },
          });
        if (!icp) throw new ConflictException({ error: { code: 'INVALID_STATE', message: 'lead profile unavailable' } });
        if (!runId && !allowsUnboundBuyer(icp.companyAttributes)) {
          throw new ConflictException({ error: { code: 'INVALID_STATE', message: '缺少原任务中的产品核实依据，请重新核实。' } });
        }
        await ensureBuyerRoleForDelivery(tx, icp.companyAttributes, {
          workspaceId: ctx.workspaceId, icpId: lead.icpId, companyId: lead.canonicalCompanyId, domain: company.domain,
        }, lead.fitReasons);
        // 鲜度模型（L1）：取本公司 + 其联系人 field_evidence **每个字段的最新抓取时刻**算 valid_until
        //（重抓可延长该字段的有效期），字段之间再取最早失效。groupBy 有界（每字段一行，一家公司几十行）；
        // entity_id 全局唯一 uuid + withWorkspace(RLS) 双重作用域。
        const evidenceByField = await tx.fieldEvidence.groupBy({
          by: ['entityId', 'field', 'dataClass'],
          where: {
            entityId: {
              in: [effectiveCompany.id, ...effectiveCompany.contacts.map((c) => c.id)],
            },
          },
          _max: { fetchedAt: true },
        });
        const evidence = evidenceByField
          .filter((g) => g._max.fetchedAt != null)
          .map((g) => ({
            dataClass: g.dataClass,
            fetchedAt: g._max.fetchedAt as Date,
          }));
        if (typeof runId === 'string') {
          await reserveBuyerSeat(tx, { workspaceId: ctx.workspaceId, icpId: lead.icpId, runId },
            lead.canonicalCompanyId, company.domain, lead.fitReasons, icp.companyAttributes);
        }
        const manufacturerProofExpiresAt = (await loadManufacturerProofExpiries(
          tx, ctx.workspaceId, [effectiveCompany], evidenceByField,
        )).get(effectiveCompany.id);
        await persistDecision();
        // #72 P2：存储权利判定的审计留痕（policy_decision_log，append-only）——与 LeadQualified 交棒**同事务**
        // 原子（日志与交棒共存亡，不会交棒无日志/日志无交棒）。DENY 已在上方写日志并返回
        // sentinel，由外层在事务提交后转为 409；此处只处理 ALLOW 的成功交棒。
        // 的 STORE 判定（含 effect/rule/actor/subject/Art.14 标记），补齐合规审计对"为何允许具名 refs 离开后端"的证据。
        await this.dataRights.logDecision(tx, ctx.workspaceId, rightsCtx, rights, {
          subjectType: 'lead',
          subjectId: leadId,
          actorId: ctx.userId,
        });
        // 接受前队列的依据（快照 queue_basis）：REJECTED 只凭状态分不出人工拒绝与评分拒绝，
        // 查一条 reject 裁决作证（有界；其他状态不查）。
        const humanRejected =
          lead.status === 'REJECTED' &&
          (await tx.leadDecision.findFirst({ where: { leadId, action: 'reject' }, select: { id: true } })) !== null;
        // BI-19/BI-21/BI-15（设计 §2/§3）：同一事务里组装交付读模型；快照只取其公司级字段。
        // 复用已获取的证据与禁联记录，个人联系点仅用于排除公司渠道里的同值。
        const views = await loadLeadChannelViews(tx, ctx.workspaceId, [company], false, { suppressions: suppressionRows, contacts: company.contacts });
        const channels = views.get(company.id)!;
        const { companySignals: deliverySignals, evidence: deliveryEvidence } = await this.loadDeliveryFacts(
          tx,
          effectiveCompany,
          evidenceRows,
        );
        const { allowedUrls, proofs } = await loadCompanyOverviewPublication(tx, ctx.workspaceId, effectiveCompany);
        const sanctionsScreening = currentScreen
          ? { status: 'clear' as const, screenedAt: currentScreen.screenedAt.toISOString(), listVersions: currentScreen.listVersions }
          : { status: 'not_screened' as const, screenedAt: null, listVersions: {} };
        const delivery = buildLeadPackage({
          lead,
          company: effectiveCompany,
          contactPoints: channels.deliveryContactPoints,
          companyChannels: channels.companyChannels,
          socialProfiles: channels.socialProfiles,
          companySignals: deliverySignals,
          allowedCompanyWebsiteUrls: allowedUrls,
          evidence: [...proofs, ...deliveryEvidence],
          sanctions: {
            status: currentScreen?.status === 'potential_match' ? 'cleared_false_positive' : sanctionsScreening.status,
            screened_at: sanctionsScreening.screenedAt,
          },
          validUntil: computeValidUntil(evidence, effectiveCompany.attributes, manufacturerProofExpiresAt),
        });
        const discoverySourceRef = await lookupDiscoverySource(tx, lead, leadCandidateBatchRef(lead.scoreDetail));
        const snapshot = buildLeadQualifiedSnapshot({
          discoverySourceRef,
          lead,
          humanRejected,
          company: effectiveCompany,
          icpVersion: icp?.version ?? null,
          storageRightsDecision: rights.effect,
          manufacturerProofExpiresAt,
          evidence,
          sanctionsScreening, // 第五门合规结论（clear/not_screened；命中 hold 上方已 throw 到不了这里）
          delivery,
        });
        const accepted = await tx.outboxEvent.create({
          select: { eventId: true },
          data: {
            workspaceId: ctx.workspaceId,
            eventType: 'LeadQualified',
            aggregateType: 'Lead',
            aggregateId: leadId,
            schemaVersion: LEAD_QUALIFIED_SCHEMA_VERSION,
            privacyClassification: classifyLeadQualified(snapshot, hasPersonalData),
            payload: snapshot as unknown as Prisma.InputJsonValue,
          },
        });
        await requestAvatarRefresh(tx,ctx.workspaceId,effectiveCompany.id);
        if (currentScreen) {
          await recordSanctionsEvidence(tx, {
            workspaceId: ctx.workspaceId,
            executionKey: `accept:${accepted.eventId}`,
            leadId,
            canonicalCompanyId: effectiveCompany.id,
            companyVersion: effectiveCompany.version,
            deliveryEventId: accepted.eventId,
          }, currentScreen);
        }
      }
      if (action === 'reject') await persistDecision();
      // updateMany 不返回行 → 重取 CAS 后的 lead 作为响应（同事务内读，状态一致）。
      // 响应与 GET /leads 同一个 LEAD_SCHEMA（scored/queueBasis 为 required）：reject 刚写下裁决。
      const updated = await tx.lead.findUnique({ where: { id: leadId } });
      return withQueueBasis(updated ?? lead, action === 'reject');
    });
    if ('storageRightsDenied' in result) {
      throw new ConflictException({
        error: {
          code: 'STORAGE_RIGHTS_NOT_GRANTED',
          message: `storage rights ${result.effect} — handoff blocked pending approval/lawful basis`,
        },
      });
    }
    return result;
  }

  /**
   * 五队列计数（LED-008 的工作台视图数据）+ 队列依据：`scored`（每条都有 total_score）与
   * `queueBasis` 四种依据的计数，让使用者看出计数是 fit 门预置的还是评分得出的。两条有界查询：
   * 按 (queue, status) 分组计数（`_count.totalScore` = COUNT(total_score)），再聚合「REJECTED 且有
   * reject 裁决」的条数——评分阶段自己也写 REJECTED，只凭状态分不出人工拒绝。
   */
  queueSummary(ctx: RequestContext, icpId: string, includeUnjudged?: boolean) {
    const reviewable = includeUnjudged ? {} : {
      OR: [judgedLeadWhereFilter(), { queue: 'sanctions_hold' }],
    };
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const rows = await tx.lead.groupBy({
        by: ['queue', 'status'],
        where: { icpId, AND: representativeLeadWhere(), ...reviewable },
        _count: { _all: true, totalScore: true },
      });
      const humanRejected = await tx.lead.aggregate({
        where: { icpId, status: 'REJECTED', AND: representativeLeadWhere(), ...reviewable, decisions: { some: { action: 'reject' } } },
        _count: { _all: true, totalScore: true },
      });
      return summarizeLeadQueues(rows, humanRejected._count);
    });
  }

  /**
   * 制裁筛查复核裁决（第五门人审）：`cleared_false_positive`（误报——回落正常队列，reconcile 抑制复发）
   * 或 `confirmed_true_hit`（真命中——留 sanctions_hold，永不交付）。按 lead 找公司最新筛查结果更新复核态。
   * 误报解除后，已交付线索回到推荐队列；其余线索保留拒绝状态或回到待审。
   */
  async reviewSanctions(
    ctx: RequestContext,
    leadId: string,
    decision: 'cleared_false_positive' | 'confirmed_true_hit',
    note?: string,
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const lead = await tx.lead.findUnique({
        where: { id: leadId },
        select: { id: true, canonicalCompanyId: true },
      });
      if (!lead)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'lead not found' },
        });
      await lockSanctionsReview(tx, ctx.workspaceId, lead.canonicalCompanyId);
      const result = await loadSanctionsReview(tx, ctx.workspaceId, lead.canonicalCompanyId);
      if (!result) {
        throw new NotFoundException({
          error: {
            code: 'NOT_FOUND',
            message: 'no sanctions screening result for this lead',
          },
        });
      }
      // 🔴 复审 #3：confirmed_true_hit 不可经本端点翻成 cleared——真命中不可轻易解除（需更高流程/人，非单次 API 调用）。
      if (result.reviewState === 'confirmed_true_hit' && decision === 'cleared_false_positive') {
        throw new ConflictException({
          error: {
            code: 'SANCTIONS_CONFIRMED_IMMUTABLE',
            message: 'a confirmed sanctions hit cannot be cleared via this endpoint',
          },
        });
      }
      await tx.sanctionsScreeningResult.update({
        where: { id: result.id },
        data: {
          reviewState: decision,
          reviewedBy: ctx.userId,
          reviewNote: note ?? null,
        },
      });
      if (decision === 'cleared_false_positive') {
        const held = { workspaceId: ctx.workspaceId, canonicalCompanyId: lead.canonicalCompanyId, queue: 'sanctions_hold' };
        const delivered = { in: ['QUALIFIED', 'CONTACTED', 'CONVERTED'] } satisfies Prisma.EnumLeadStatusFilter;
        await tx.lead.updateMany({
          where: { ...held, status: delivered },
          data: { queue: 'recommended', version: { increment: 1 } },
        });
        await tx.lead.updateMany({
          where: { ...held, status: 'REJECTED', decisions: { some: { action: 'reject' } } },
          data: { queue: 'rejected', version: { increment: 1 } },
        });
        await tx.lead.updateMany({
          where: { ...held, status: { not: 'SUPPRESSED' } },
          data: { queue: 'needs_review', version: { increment: 1 } },
        });
      }
      return { leadId, reviewState: decision };
    });
  }
}
