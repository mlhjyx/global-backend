import { reviewImageContact } from './image-contact-review';
import { assertCurrentIcpProducts } from '../icp/live-product-scope';
import { effectiveApprovedClaimsInTransaction } from '../claim/document-claim-basis';
import { readCanonicalContactMethods } from './published-number-detail';
import { claimPublishedNumber, type PublishedNumberTarget } from './published-number-claim';
import { isMergedContactPlaceholder } from './providers/contact-quality-filter';
import { readRunEmailCounts } from './streaming/run-email-counts';
import { readStreamingRunProgress } from './streaming/streaming-progress';
import { readFinderStops } from './finder-stop-diagnostics';
import type { PlanQueryShape } from './icp-to-cpv';
import { readProductIntent, withProductIntent } from './product-intent';
import { prepareDiscoveryExecutionMetadata } from './discovery-execution-metadata';
import { resolveDiscoveryCrawlProfile } from './discovery-crawl-subject';
import { getDiscoveryV3PlanContext } from './discovery-v3-admission';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import { resolveDiscoveryStartKnobs } from '../relay/discovery-run-command';
import { cancelDiscoveryRun } from './discovery-run-cancellation';
import {
  annotateContactsWithSuppression,
  filterDecisionMakerContacts,
  loadCanonicalCompanyChannels,
} from './company-channels';
import {
  emailDerivedNamePendingContactIdsFromEvidence,
  loadEmailDerivedNamePendingContactIds,
} from './contact-name-review';
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import { DiscoveryProviderRegistry } from './provider.registry';
import { persistDiscoveredContacts } from './contact-persist';
import { discoverContactsCore } from './contact-discovery-core';
import { createRunPersonContactModelBudget } from './page-person-contact-model-extractor';
import { EmailGuesser, GuessResult } from './email-guesser';
import { persistGuessedEmail, readbackGuessedEmail } from './email-guess-persist';
import {
  assertContactDiscoveryAdapterFanout,
  assertContactDiscoveryResultBound,
  assertEmailGuessContactBound,
  assertEmailProbeBound,
  buildGuessTargets,
} from './email-guess-targets';
import { EmailVerdict, EmailVerifyContext, LawfulBasis, ProviderContactRecord } from './provider-contract';
import { cleanEmail } from '../acquisition/clean';
import { evaluateEmailGate, isValidLawfulBasis, resolveEmailVerificationPolicy, stampLawfulBasis,
} from './compliance/email-verification-gate';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
  emailDomainMatchesSuppression,
} from './suppression-value';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import {
  catchAllClassFromEmailVerdictDetail,
  eventVerdictFromEmailVerdict,
  legacyCatchAllFromClass,
  transitionVerificationState,
  verificationMethodFromVerdictDetail,
  verifiedAtStateColumns,
  type EmailVerificationState,
} from './contact-point-verification-state';
import {
  buildVerificationRequestHash,
  recordContactPointVerificationEvent,
} from './contact-point-verification-event';
import { setEmailPointState } from './contact-point-writer';
import { companyMayUseExternalProcessing, contactMayUseExternalProcessing } from './company-suppression-gate';
import { recordPersonalDataAccess } from '../compliance/personal-data-access-audit';
import { TemporalClient } from '../temporal/temporal.client';
import { DISCOVERY_STREAMING_WORKFLOW } from '../temporal/understanding.constants';
import { type BudgetStore, TOOL_BUDGET_STORE, UnavailableBudgetStore } from '../tools/budget-store';
import {
  assertProductDiscoveryProvenance,
  isSyntheticDiscoveryProvenance,
} from './evidence-license';
import { collectProductReadPage } from './product-read-pagination';
import {
  ExecutionBudgetAuthorityService,
  assertFreshExecutionBudgetBinding,
} from '../execution-budget/execution-budget-authority.service';
import {
  discoverContactsExecutionBudgetRequestScope,
  guessEmailsExecutionBudgetRequestScope,
  verifyContactPointExecutionBudgetRequestScope,
  type GuessEmailsHttpRequestBody,
  type VerifyContactPointHttpRequestBody,
} from '../execution-budget/execution-budget-request-scope';
import {
  ExecutionControlError,
  isExecutionControlError,
} from '../execution-budget/execution-control-error';
import { applyDomainAckConsumerTransactions } from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import { DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION } from './discovery-company-materialization-ctx';

@Injectable()
export class DiscoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: DiscoveryProviderRegistry,
    private readonly authority: ExecutionBudgetAuthorityService,
    @Optional() @Inject(TOOL_BUDGET_STORE) private readonly budgetStore?: BudgetStore,
    @Optional() private readonly temporal?: TemporalClient,
  ) {}

  getV3PlanContext(ctx: RequestContext, planId: string) {
    return getDiscoveryV3PlanContext(this.prisma, ctx.workspaceId, planId);
  }

  private budgets(): BudgetStore {
    return this.budgetStore ?? new UnavailableBudgetStore('DiscoveryService requires an authoritative BudgetStore');
  }

  /** Record the attempt and its command in the same tenant transaction. */
  async executePlan(
    ctx: RequestContext,
    planId: string,
    taskRef?: { taskId: string; taskRunId: string },
    attemptId?: string,
    manufacturerNetworkRevision?: 'manufacturer-network/v1' | 'manufacturer-network/v2',
  ) {
    const { executeBody, executionSnapshot } = prepareDiscoveryExecutionMetadata(planId.toLowerCase(), attemptId, manufacturerNetworkRevision, taskRef);
    const attemptKey = attemptId?.toLowerCase() ?? taskRef?.taskRunId.toLowerCase();
    const requestSha256 = createHash('sha256').update(JSON.stringify([
      ctx.workspaceId, ctx.userId, planId, attemptKey ?? null,
      taskRef?.taskId ?? null, taskRef?.taskRunId ?? null, executeBody?.manufacturerNetworkRevision ?? null,
    ])).digest('hex');

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM public.discovery_query_plan
        WHERE id = ${planId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid FOR UPDATE
      `;
      const plan = await tx.discoveryQueryPlan.findUnique({ where: { id: planId, workspaceId: ctx.workspaceId } });
      if (!plan) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'query plan not found' } });
      if (attemptKey) {
        const existing = await tx.discoveryRun.findFirst({
          where: { workspaceId: ctx.workspaceId, planId, executionAttemptId: attemptKey },
        });
        if (existing) {
          if (existing.executionRequestSha256 !== requestSha256) {
            throw new ConflictException({ error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', message: 'attempt already binds a different request' } });
          }
          return existing;
        }
      }
      const activeIcp = await tx.icpDefinition.findFirst({
        where: { id: plan.icpId, workspaceId: ctx.workspaceId, status: 'ACTIVE' },
        select: { companyId: true, companyAttributes: true },
      });
      if (!activeIcp || !['READY', 'EXECUTED'].includes(plan.status) || !Array.isArray(plan.queries)) {
        throw new ConflictException({ error: { code: 'INVALID_STATE', message: 'confirm the query plan and activate its ICP before executing' } });
      }
      await assertCurrentIcpProducts(tx, ctx.workspaceId, activeIcp);
      // E-179 / E-260：预览与假设阶段放开后，真正执行寻源前仍强制校验至少有 1 条有效已核准事实。
      const approvedClaims = await effectiveApprovedClaimsInTransaction(tx, ctx, activeIcp.companyId, {}, 'icp');
      if (approvedClaims.claims.length === 0) {
        throw new ConflictException({
          error: {
            code: 'NO_APPROVED_CLAIMS',
            message: '执行寻源计划前需至少核准 1 条企业事实',
          },
        });
      }
      const active = await tx.discoveryRun.findFirst({
        where: { workspaceId: ctx.workspaceId, planId, status: { notIn: ['DONE', 'PARTIAL', 'FAILED', 'CANCELLED'] } },
        select: { id: true },
      });
      if (active) {
        throw new ConflictException({ error: { code: 'DISCOVERY_EXECUTION_IN_PROGRESS', message: 'this plan already has an active run' } });
      }
      if (plan.status === 'EXECUTED' && !attemptKey) {
        throw new ConflictException({ error: { code: 'RERUN_REQUIRES_ATTEMPT', message: 'rerun requires a new attemptId' } });
      }
      const crawlCompanyProfileId = await resolveDiscoveryCrawlProfile(tx, ctx.workspaceId, activeIcp.companyId);
      if (!crawlCompanyProfileId) {
        throw new ConflictException({ error: {
          code: 'DISCOVERY_CRAWL_SUBJECT_MISSING',
          message: 'A seller company profile is required before starting discovery',
        } });
      }
      const workflowType = DISCOVERY_STREAMING_WORKFLOW;
      const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT statement_timestamp() AS now`;
      const expiresAt = new Date(clock.now.getTime() + 3 * 60 * 60_000);
      const icpIntent = readProductIntent(activeIcp.companyAttributes);
      const executionQueries = (plan.queries as unknown as PlanQueryShape[]).map((query) => {
        const intent = readProductIntent(query.filters);
        return withProductIntent(query, intent.confirmed_products.length ? intent : icpIntent);
      });
      const run = await tx.discoveryRun.create({ data: {
        workspaceId: ctx.workspaceId,
        planId,
        icpId: plan.icpId,
        materializationContractVersion: DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION,
        executionContractVersion: CUSTOMER_COMMAND_VERSION,
        executionAttemptId: attemptKey ?? randomUUID(),
        executionRequestSha256: requestSha256,
        executionRequestedBy: ctx.userId,
        executionExpiresAt: expiresAt,
        executionPlanQueries: executionQueries as unknown as Prisma.InputJsonArray,
        ...(taskRef ? { taskRef } : {}),
      } });
      await tx.outboxEvent.create({ data: {
        workspaceId: ctx.workspaceId,
        eventType: 'DiscoveryRunRequested',
        schemaVersion: CUSTOMER_COMMAND_VERSION,
        aggregateType: 'DiscoveryRun',
        aggregateId: run.id,
        payload: {
          workspaceId: ctx.workspaceId,
          runId: run.id,
          planId: plan.id,
          icpId: plan.icpId,
          crawlCompanyProfileId,
          attemptId: run.executionAttemptId,
          requestSha256,
          expiresAt: expiresAt.toISOString(),
          workflowType,
          knobs: resolveDiscoveryStartKnobs(workflowType, (message) => console.warn(message)),
          run2QuickScan: /^(1|true|on|yes)$/i.test(process.env.DISCOVERY_RUN2_QUICK_SCAN ?? ''),
          run2Shadow: /^(1|true|on|yes)$/i.test(process.env.DISCOVERY_RUN2_SHADOW ?? ''),
          ...(executionSnapshot ? { manufacturerNetworkExecution: { ...executionSnapshot, body: { ...executionSnapshot.body } } } : {}),
        },
      } });
      return run;
    });
  }

  /**
   * Run 2.0（M0④/⑤）：「停止深挖」。向 Temporal 发 RequestCancel（机器身份只被允许 Start/Describe/
   * History/RequestCancel——不发信号）。工作流在不可取消作用域里把未完成公司标 skipped(DEEP_STOPPED)
   * 并以 CANCELLED 收尾；已完成/部分完成的名单与结果保留，下一次 run 会把这批公司重新排队（可续）。
   */
  cancelRun(ctx: RequestContext, runId: string) {
    return cancelDiscoveryRun(this.prisma, this.temporal, ctx.workspaceId, runId);
  }

  /** M0⑤：run 的进度事件，按 seq 增量拉取（after=已拉到的最大 seq）。 */
  async listRunEvents(ctx: RequestContext, runId: string, after?: number, limit = 200) {
    const take = Math.min(Math.max(limit, 1), 500);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const run = await tx.discoveryRun.findUnique({
        where: { id: runId },
        select: { id: true, status: true },
      });
      if (!run) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'run not found' } });
      }
      const events = await tx.runEvent.findMany({
        where: { runId, ...(after !== undefined ? { seq: { gt: BigInt(after) } } : {}) },
        orderBy: { seq: 'asc' },
        take,
        select: { seq: true, at: true, level: true, type: true, payload: true },
      });
      return {
        status: run.status,
        events: events.map((event) => ({
          seq: Number(event.seq),
          at: event.at.toISOString(),
          level: event.level,
          type: event.type,
          payload: (event.payload ?? null) as Record<string, unknown> | null,
        })),
        nextAfter: events.length > 0 ? Number(events[events.length - 1]!.seq) : (after ?? 0),
      };
    });
  }

  /** M0⑤：run 的公司级 job 队列（快扫名单 + 深挖逐家状态），游标分页。 */
  async listRunJobs(
    ctx: RequestContext,
    runId: string,
    opts: { limit: number; cursor?: string },
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const run = await tx.discoveryRun.findUnique({
        where: { id: runId },
        select: { id: true },
      });
      if (!run) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'run not found' } });
      }
      const rows = await tx.discoveryCompanyJob.findMany({
        where: { runId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: opts.limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      });
      const page = rows.slice(0, opts.limit);
      const companies = page.length
        ? await tx.canonicalCompany.findMany({
            where: { id: { in: page.map((job) => job.canonicalCompanyId) } },
            select: { id: true, name: true, domain: true, country: true },
          })
        : [];
      const byId = new Map(companies.map((company) => [company.id, company]));
      return {
        data: page.map((job) => {
          const company = byId.get(job.canonicalCompanyId);
          return {
            id: job.id,
            companyId: job.canonicalCompanyId,
            name: company?.name ?? null,
            domain: company?.domain ?? null,
            country: company?.country ?? null,
            stage: job.stage,
            verdictQuick: job.verdictQuick,
            verdictDeep: job.verdictDeep,
            lastErrorCode: job.lastErrorCode,
            costCents: job.costCents,
            startedAt: job.startedAt?.toISOString() ?? null,
            finishedAt: job.finishedAt?.toISOString() ?? null,
          };
        }),
        nextCursor: rows.length > opts.limit ? (page[page.length - 1]?.id ?? null) : null,
        hasMore: rows.length > opts.limit,
      };
    });
  }

  async streamingProgress(ctx: RequestContext, runId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async tx => {
      const run = await tx.discoveryRun.findUnique({ where: { id: runId } });
      if (!run) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'run not found' } });
      const progress = readStreamingRunProgress(run);
      const counts = await readRunEmailCounts(tx, progress, ctx.scopes?.includes('personal-data:read') === true);
      return { ...progress, stages: { ...progress.stages, l2TopKEnrich: { ...progress.stages.l2TopKEnrich, ...counts } } };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async getRun(ctx: RequestContext, runId: string, includeFinderDiagnostics = false) {
    const run = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const row = await tx.discoveryRun.findUnique({ where: { id: runId } });
      if (!row || !includeFinderDiagnostics) return row;
      const finder = await readFinderStops(tx, runId);
      if (!finder) return row;
      const stats = row.stats && typeof row.stats === 'object' && !Array.isArray(row.stats) ? row.stats : {};
      return { ...row, stats: { ...stats, finderAvailability: finder } };
    });
    if (!run)
      throw new NotFoundException({
        error: { code: 'NOT_FOUND', message: 'run not found' },
      });
    return run;
  }

  listCanonicalCompanies(ctx: RequestContext, opts: { status?: string; limit: number; cursor?: string }) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      return collectProductReadPage({
        limit: opts.limit,
        cursor: opts.cursor,
        fetchBatch: (cursor, take) =>
          tx.canonicalCompany.findMany({
            where: opts.status ? { status: opts.status } : {},
            take,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
        projectProductRows: async (rows) => {
          const provenance = await tx.fieldEvidence.findMany({
            where: {
              entityType: 'company',
              entityId: { in: rows.map((company) => company.id) },
            },
            select: { entityId: true, providerKey: true, license: true },
          });
          const quarantinedIds = new Set(
            provenance
              .filter(isSyntheticDiscoveryProvenance)
              .map((evidence) => evidence.entityId),
          );
          return rows
            .filter((company) => !quarantinedIds.has(company.id))
            .map((company) => ({ cursor: company.id, value: company }));
        },
      });
    });
  }

  async getCanonicalCompany(ctx: RequestContext, id: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.canonicalCompany.findUnique({
        where: { id },
        include: { contacts: { include: { contactPoints: true } } },
      });
      if (!company)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      const evidence = await tx.fieldEvidence.findMany({
        where: {
          entityId: {
            in: [company.id, ...company.contacts.map((contact) => contact.id)],
          },
        },
        orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
      });
      if (evidence.some(isSyntheticDiscoveryProvenance)) {
        throw new ConflictException({
          error: {
            code: 'SYNTHETIC_PROVENANCE_QUARANTINED',
            message: 'historical synthetic discovery evidence is quarantined from product reads',
          },
        });
      }
      const derivedPendingIds = emailDerivedNamePendingContactIdsFromEvidence(evidence);
      const mergedIds = new Set(company.contacts.filter(isMergedContactPlaceholder).map(c => c.id));
      const contactsWithReviewFlags = company.contacts.filter(c => !mergedIds.has(c.id)).map((contact) => ({
        ...contact,
        nameDerivedPendingReview: derivedPendingIds.has(contact.id),
      }));
      const sanctionsHold = !!await tx.sanctionsScreeningResult.findFirst({
        where: { workspaceId: ctx.workspaceId, canonicalCompanyId: company.id,
          status: 'potential_match', reviewState: { not: 'cleared_false_positive' } },
        select: { id: true },
      });
      const { activeSuppressions, storedChannels, numberBlock, ...channels } =
        await loadCanonicalCompanyChannels(tx, company, sanctionsHold);
      const annotatedContacts = await annotateContactsWithSuppression(
        tx,
        filterDecisionMakerContacts(contactsWithReviewFlags),
        activeSuppressions,
        company, sanctionsHold,
      );
      const detail = await readCanonicalContactMethods(tx, ctx, {
        company, storedChannels, numberBlock,
        companyChannels: channels.contactChannels,
        contacts: annotatedContacts,
        suppressions: activeSuppressions,
      });
      return {
        company: { ...company, contacts: annotatedContacts },
        evidence: evidence.filter(e => !mergedIds.has(e.entityId)),
        ...channels,
        ...detail,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  reviewImageContact(ctx: RequestContext, leadId: string, body: unknown) {
    return this.prisma.withWorkspace(ctx.workspaceId, tx => reviewImageContact(tx, ctx, leadId, body));
  }

  assignPublishedNumberContact(ctx: RequestContext, companyId: string, numberId: string, target: PublishedNumberTarget) {
    return this.prisma.withWorkspace(ctx.workspaceId, tx => claimPublishedNumber(tx, ctx, companyId, numberId, target));
  }

  /**
   * Waterfall 第 5 步（PRD 7.4.8）：仅对已选中的高价值企业按需发现联系人。
   * Suppression 在写入前检查（PRD 12.6 最小化：被禁邮箱直接不入库）。
   * 短事务①载入 → **事务外**网络发现（decision_maker 抓多页 + LLM，可达数分钟，绝不持 DB 事务跨这段）
   * → 短事务②持久化（与 verifyContactPoint 同一纪律）。
   */
  async discoverContacts(
    ctx: RequestContext,
    companyId: string,
    opts?: { lawfulBasis?: LawfulBasis; attemptId?: string; leadId?: string },
    compactJws?: string,
  ) {
    if (!isValidLawfulBasis(opts?.lawfulBasis)) {
      throw new ForbiddenException({
        error: {
          code: 'CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED',
          message: 'an explicit lawful basis is required for named-contact discovery',
        },
      });
    }
    const recordedBasis = stampLawfulBasis(
      opts.lawfulBasis,
      ctx.userId,
      new Date().toISOString(),
    );
    const binding = await this.authority.consumeWorkspaceGrant({
      compactJws,
      identity: ctx,
      scope: discoverContactsExecutionBudgetRequestScope(companyId, {
        attemptId: opts.attemptId,
        leadId: opts.leadId,
      }),
    });
    assertFreshExecutionBudgetBinding(binding);
    const runPersonModelBudget = createRunPersonContactModelBudget();
    return discoverContactsCore(
      { prisma: this.prisma, providers: this.providers, budgetStore: this.budgets() },
      {
        workspaceId: ctx.workspaceId,
        companyId,
        leadId: opts.leadId,
        lawfulBasis: recordedBasis,
        binding,
        runPersonModelBudget,
        audit: {
          actorId: ctx.userId,
          actorKind: 'user',
          purpose: 'contact_discovery',
          correlationId: opts?.attemptId ?? null,
        },
      },
    );
  }

  /**
   * 选项 B · P0.3：对某公司**缺邮箱的具名决策人**批量猜测邮箱并落库。
   * 复用 discoverContacts 纪律：短事务①载入（公司+联系人+已知样本+禁联）→ **事务外**网络
   * （EmailGuesser 逐人 SMTP 验证，可数分钟，绝不持 DB 事务）→ 短事务②落库（persistGuessedEmail）。
   *
   * 🔴 合规：猜出的都是人名邮箱，需 lawfulBasis 或显式开关（否则 guesser 返回 blocked、零探测）；
   *    RISKY 未证实猜测落库但 allowedActions 不含 outreach；suppression 命中不落。
   */
  async guessEmailsForCompany(
    ctx: RequestContext,
    companyId: string,
    opts?: {
      lawfulBasis?: LawfulBasis;
      allowPersonalWithoutBasis?: boolean;
      maxContacts?: number;
      maxProbe?: number;
    },
    compactJws?: string,
    publicRequestBody?: GuessEmailsHttpRequestBody,
  ) {
    // Controller DTO 不是唯一入口：内部调用也必须在 grant、DB 或 SMTP 之前接受同一上界。
    assertEmailGuessContactBound(opts?.maxContacts);
    assertEmailProbeBound(opts?.maxProbe);
    const binding = await this.authority.consumeWorkspaceGrant({
      compactJws,
      identity: ctx,
      scope: guessEmailsExecutionBudgetRequestScope(
        companyId,
        publicRequestBody,
      ),
    });
    assertFreshExecutionBudgetBinding(binding);
    const loaded = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.canonicalCompany.findUnique({
        where: { id: companyId },
      });
      if (!company)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      const companySuppressions = await tx.suppressionRecord.findMany({
        where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
        select: { type: true, value: true },
      });
      if (company.status === 'SUPPRESSED' || companyMatchesSuppression(companySuppressions, company)) {
        throw new ConflictException({
          error: {
            code: 'SUPPRESSED',
            message: 'company suppressed; email guessing blocked',
          },
        });
      }
      if (!company.domain) {
        throw new ConflictException({
          error: {
            code: 'NO_DOMAIN',
            message: 'company has no domain; cannot guess emails',
          },
        });
      }
      const adapters = await this.providers.routeEmailVerification(tx as never);
      if (!adapters.length) {
        throw new ConflictException({
          error: {
            code: 'NO_PROVIDER',
            message: 'no email verification provider enabled',
          },
        });
      }
      const contacts = await tx.canonicalContact.findMany({
        where: { companyId },
        include: { contactPoints: true },
      });
      const derivedPendingIds = await loadEmailDerivedNamePendingContactIds(
        tx,
        contacts.map((contact) => contact.id),
      );
      // 单邮箱禁联仅拦发信，不拦猜邮探测与落库。
      const suppressedEmails = new Set<string>();
      return {
        company,
        domain: company.domain,
        adapter: adapters[0],
        contacts: contacts.map((contact) => ({
          ...contact,
          nameDerivedPendingReview: derivedPendingIds.has(contact.id),
        })),
        suppressedEmails,
      };
    });

    const domain = loaded.domain;
    // 格式学习样本（同域非-RISKY，全公司合并）+ 缺邮箱决策人（有界，默认 25）——与 backlog 阶段⑤b 共用
    // 纯件 buildGuessTargets（复审 MEDIUM：消 service/backlog 逐字重复漂移 + 统一 per-company cap）。
    const {
      knownSamples,
      emailless: targets,
      emaillessTotal,
    } = buildGuessTargets(loaded.contacts, domain, opts?.maxContacts);

    // 事务外：逐人 SMTP 猜测（adapter 单例不绑 tx）
    const guesser = new EmailGuesser(loaded.adapter);
    const results: {
      contactId: string;
      fullName: string;
      result: GuessResult;
      durableReceipts: DurableExecutionReceipt[];
    }[] = [];
    const accountKey = binding.accountKey;
    const budgets = this.budgets();
    await budgets.attestAuthorized({
      authorityId: binding.authorityId,
      scopeKey: binding.scopeKey,
      accountKey,
    });
    for (const c of targets) {
        const authorized = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
          contactMayUseExternalProcessing(tx, {
            workspaceId: binding.scopeKey,
            contactId: c.contactId,
          }),
        );
        if (!authorized) {
          results.push({
            contactId: c.contactId,
            fullName: c.fullName,
            result: {
              status: 'blocked',
              triedCount: 0,
              candidates: [],
              reason: 'suppression_action_gate',
            },
            durableReceipts: [],
          });
          continue;
        }
        const durableReceipts: DurableExecutionReceipt[] = [];
        const result = await guesser.guess(
          { fullName: c.fullName, domain, knownSamples },
          {
            workspaceId: ctx.workspaceId,
            runId: accountKey,
            lawfulBasis: opts?.lawfulBasis,
            allowPersonalWithoutBasis: opts?.allowPersonalWithoutBasis,
            actor: ctx.userId,
            maxProbe: opts?.maxProbe,
            suppressedEmails: loaded.suppressedEmails,
            authorizeCandidate: (email) =>
              this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
                contactMayUseExternalProcessing(tx, {
                  workspaceId: ctx.workspaceId,
                  contactId: c.contactId,
                  email,
                }),
              ),
            onDurableReceipt: (producerId, receipt) => {
              if (producerId !== 'smtp.rcpt_probe') {
                throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
              }
              durableReceipts.push(receipt);
            },
          },
        );
        results.push({
          contactId: c.contactId,
          fullName: c.fullName,
          result,
          durableReceipts,
        });
    }

    // 短事务②：落库
    const now = new Date();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const summary = {
        emaillessContacts: emaillessTotal,
        attempted: targets.length,
        persisted: 0,
        verified: 0,
        unverified: 0,
        blocked: 0,
        perContact: [] as {
          fullName: string;
          status: GuessResult['status'];
          email: string | null;
          pointStatus: string | null;
        }[],
      };
      for (const r of results) {
        const out = await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: r.durableReceipts.map((receipt) => ({
            producerId: 'smtp.rcpt_probe',
            receipt,
            domainAckKey:
              `contact-guess:${r.contactId}:${receipt.operationId}`,
            domainRevision: receipt.resultDigest,
          })),
          apply: (transaction) => persistGuessedEmail(transaction, {
            workspaceId: ctx.workspaceId,
            contactId: r.contactId,
            result: r.result,
            suppressedEmails: loaded.suppressedEmails,
            // 用门**实际采用**的（已 stamp）依据，而非调用方原始入参——开关合成的 override 依据也在此，
            // 否则 allowPersonalWithoutBasis 路径会 personal_data=true 却 lawful_basis=null（复审 HIGH）。
            lawfulBasis: r.result.lawfulBasis ?? opts?.lawfulBasis,
            now,
          }),
          readback: (transaction) => readbackGuessedEmail(transaction, {
            workspaceId: ctx.workspaceId,
            contactId: r.contactId,
            result: r.result,
          }),
        });
        if (out.value.persisted) {
          summary.persisted += 1;
          if (out.value.status === 'VALID') summary.verified += 1;
          else summary.unverified += 1;
        }
        if (r.result.status === 'blocked') summary.blocked += 1;
        summary.perContact.push({
          fullName: r.fullName,
          status: r.result.status,
          email: out.value.email ?? null,
          pointStatus: out.value.status ?? null,
        });
      }
      // Q25：人名/邮箱访问审计，与落库同事务（谁/何时/公司/字段类/用途）。
      await recordPersonalDataAccess(tx, {
        workspaceId: ctx.workspaceId,
        actorId: ctx.userId,
        actorKind: 'user',
        purpose: 'email_guess',
        companyId,
        fieldClasses: ['person_name', 'email'],
        subjectCount: summary.attempted,
        lawfulBasisRef: opts?.lawfulBasis?.ref ?? null,
      });
      return summary;
    });
  }

  /**
   * Waterfall 第 7 步：发送前邮箱验证（按需触发，状态回写 ContactPoint）。
   *
   * 🔴 合规门：探测**人名邮箱**=处理个人数据（GDPR）。职能邮箱默认自动验证；人名邮箱需显式
   * `lawfulBasis`（LIA/同意/合同）或开关 `allowPersonalWithoutBasis` 才探测，否则 BLOCKED（不触网）。
   * 禁联名单命中一律 BLOCKED。门在**服务层、先于选择/调用任何验证器**裁决（provider 无关，防 kill-switch
   * 落到忽略 ctx 的 public_web/sandbox 绕过）。每次验证写 field_evidence 留痕（含所依据的合法性基础）。
   */
  async verifyContactPoint(
    ctx: RequestContext,
    pointId: string,
    opts?: { lawfulBasis?: LawfulBasis; allowPersonalWithoutBasis?: boolean },
    compactJws?: string,
    publicRequestBody?: VerifyContactPointHttpRequestBody,
  ) {
    const binding = await this.authority.consumeWorkspaceGrant({
      compactJws,
      identity: ctx,
      scope: verifyContactPointExecutionBudgetRequestScope(
        pointId,
        publicRequestBody,
      ),
    });
    assertFreshExecutionBudgetBinding(binding);
    // 短事务①：载入 point + 分级 + 禁联命中 + 选定验证器。**不**在事务内做网络验证——邮箱验证可能经
    // ToolBroker 走 SMTP 出网（含限流等待 + 最长 8s 探测），持 DB 连接跨这段会拖垮连接池/触发事务超时。
    const loaded = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const point = await tx.contactPoint.findUnique({
        where: { id: pointId },
        select: {
          value: true,
          type: true,
          contactId: true,
          contact: {
            select: {
              company: {
                select: { id: true, name: true, domain: true, status: true },
              },
            },
          },
        },
      });
      if (!point)
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'contact point not found' },
        });
      if (point.type !== 'email') {
        throw new ConflictException({
          error: {
            code: 'INVALID_TYPE',
            message: 'only email points can be verified',
          },
        });
      }
      const emailKey = canonicalizeSuppressionValue('email', point.value);
      const domainKey = emailKey ? canonicalizeSuppressionValue('domain', emailKey.split('@')[1]) : null;
      const suppressionRows = await tx.suppressionRecord.findMany({
        where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
        select: { type: true, value: true },
      });
      const suppressedDomains = canonicalizeSuppressionValues(
        'domain',
        suppressionRows.filter((row) => row.type === 'domain').map((row) => row.value),
      );
      const company = point.contact.company;
      const matchedCompanySuppression = companyMatchesSuppression(suppressionRows, company);
      if (matchedCompanySuppression && company.status !== 'SUPPRESSED') {
        await tx.canonicalCompany.update({
          where: { id: company.id },
          data: { status: 'SUPPRESSED', version: { increment: 1 } },
        });
      }
      const suppressed =
        company.status === 'SUPPRESSED' ||
        matchedCompanySuppression ||
        (!!domainKey && suppressedDomains.has(domainKey));
      // 禁联先于 provider 路由和任何外部处理；BLOCKED 路径不需要发现/选择 SMTP adapter。
      const adapters = suppressed ? [] : await this.providers.routeEmailVerification(tx as never);
      return {
        pointValue: point.value,
        contactId: point.contactId,
        companyId: company.id,
        kind: cleanEmail(point.value)?.kind,
        suppressed,
        adapter: adapters[0] as (typeof adapters)[number] | undefined,
      };
    });

    // 🔴 合规门裁决（纯逻辑，先于任何网络/验证器调用）。
    const gate = evaluateEmailGate({
      email: loaded.pointValue,
      kind: loaded.kind,
      lawfulBasis: opts?.lawfulBasis,
      suppressed: loaded.suppressed,
      policy: resolveEmailVerificationPolicy({
        allowPersonalWithoutBasis: opts?.allowPersonalWithoutBasis,
      }),
    });
    const gateKind = gate.kind === 'invalid' ? undefined : gate.kind;
    // 将被落库的合法性基础统一补断言人/时间——覆盖操作者显式断言的**与开关合成的**（后者无 who/when），
    // 否则 override 路径的审计记录缺断言人（Codex #13 P2）。
    const recordedBasis = gate.lawfulBasis
      ? stampLawfulBasis(gate.lawfulBasis, ctx.userId, new Date().toISOString())
      : undefined;

    // 事务外：门放行才做网络验证（adapter 单例，不绑 tx，失败诚实降级为 verdict，不抛，§5 fail-safe）；
    // 门拦截则合成 BLOCKED，**不路由/不触任何验证器**（即便 smtp_self 被 kill-switch 关掉也不绕过）。
    let verdict: EmailVerdict;
    let providerKey: string;
    const smtpReceipts: DurableExecutionReceipt[] = [];
    const captureSmtpReceipt = (
      producerId: string,
      receipt: DurableExecutionReceipt,
    ): void => {
      if (producerId !== 'smtp.rcpt_probe') {
        throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
      }
      smtpReceipts.push(receipt);
    };
    const actionAuthorized = gate.allowed
      ? await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
          contactMayUseExternalProcessing(tx, {
            workspaceId: ctx.workspaceId,
            contactId: loaded.contactId,
            email: loaded.pointValue,
          }),
        )
      : false;
    if (!gate.allowed || !actionAuthorized) {
      verdict = {
        status: 'BLOCKED',
        detail: `lawful_basis_gate:${gate.reason}`,
        costCents: 0,
        kind: gateKind,
      };
      if (gate.allowed && !actionAuthorized) verdict.detail = 'suppression_action_gate';
      providerKey = 'compliance_gate';
    } else {
      if (!loaded.adapter) {
        throw new ConflictException({
          error: {
            code: 'NO_PROVIDER',
            message: 'no email verification provider enabled',
          },
        });
      }
      assertProductDiscoveryProvenance({ providerKey: loaded.adapter.key });
      const verifyCtx: EmailVerifyContext = {
        workspaceId: ctx.workspaceId,
        runId: binding.accountKey,
        kind: loaded.kind,
        lawfulBasis: recordedBasis,
        allowPersonalWithoutBasis: opts?.allowPersonalWithoutBasis,
        suppressed: loaded.suppressed,
        authorizeExternalAction: () =>
          this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
            contactMayUseExternalProcessing(tx, {
              workspaceId: ctx.workspaceId,
              contactId: loaded.contactId,
              email: loaded.pointValue,
            }),
          ),
        onDurableReceipt: captureSmtpReceipt,
      };
      const accountKey = binding.accountKey;
      const budgets = this.budgets();
      await budgets.attestAuthorized({
        authorityId: binding.authorityId,
        scopeKey: binding.scopeKey,
        accountKey,
      });
      verdict = await loaded.adapter.verifyEmail(loaded.pointValue, verifyCtx);
      providerKey = loaded.adapter.key;
    }
    assertProductDiscoveryProvenance({ providerKey });

    // 短事务②：审计留痕（裁决 + 合法性基础）+ 回写状态。返回 point + verification 元数据供前端判断。
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const persisted = await applyDomainAckConsumerTransactions({
        transaction: tx,
        acknowledgements: smtpReceipts.map((receipt) => ({
          producerId: 'smtp.rcpt_probe',
          receipt,
          domainAckKey: `contact-point:${pointId}:${receipt.operationId}`,
          domainRevision: receipt.resultDigest,
        })),
        apply: async (transaction) => {
      await lockWorkspaceSuppressionPolicy(transaction, ctx.workspaceId);
      const currentPoint = await transaction.contactPoint.findUnique({
        where: { id: pointId },
        select: {
          value: true,
          verificationState: true,
          validSince: true,
          nextReverifyAt: true,
          contact: {
            select: {
              company: {
                select: { id: true, name: true, domain: true, status: true },
              },
            },
          },
        },
      });
      if (!currentPoint) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'contact point not found' },
        });
      }
      const currentSuppressions = await transaction.suppressionRecord.findMany({
        where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
        select: { type: true, value: true },
      });
      const currentCompany = currentPoint.contact.company;
      const currentCompanySuppressed = companyMatchesSuppression(currentSuppressions, currentCompany);
      if (currentCompanySuppressed && currentCompany.status !== 'SUPPRESSED') {
        await transaction.canonicalCompany.update({
          where: { id: currentCompany.id },
          data: { status: 'SUPPRESSED', version: { increment: 1 } },
        });
      }
      const currentlySuppressed =
        currentCompany.status === 'SUPPRESSED' ||
        currentCompanySuppressed ||
        emailDomainMatchesSuppression(currentSuppressions, currentPoint.value);
      const committedVerdict: EmailVerdict = currentlySuppressed
        ? {
            status: 'BLOCKED',
            detail: 'suppression_committed_before_verification_write',
            costCents: verdict.costCents,
            kind: verdict.kind ?? gateKind ?? loaded.kind,
            lawfulBasis: verdict.lawfulBasis ?? recordedBasis,
          }
        : verdict;
      const committedProviderKey = currentlySuppressed ? 'compliance_gate' : providerKey;
      // P1 四态：同一事务里推进状态机 + 写验证事件账（幂等键含本次尝试时间——事件账以
      // 「每次尝试一行」为准，预算层 replay 不会重跑本段）。BLOCKED 只记事件、不改四态。
      const attemptedAt = new Date();
      const eventVerdict = eventVerdictFromEmailVerdict(
        committedVerdict.status,
        committedVerdict.detail ?? null,
      );
      const catchAllClass = catchAllClassFromEmailVerdictDetail(committedVerdict.detail ?? null);
      const transition = transitionVerificationState(
        {
          state: currentPoint.verificationState as EmailVerificationState,
          validSince: currentPoint.validSince,
          nextReverifyAt: currentPoint.nextReverifyAt,
        },
        { verdict: eventVerdict, catchAllClass: catchAllClass ?? undefined },
        attemptedAt,
      );
      const projection = verifiedAtStateColumns(transition);
      // legacy status：非 BLOCKED 一律用四态投影（防「valid 判决打在粘性 INVALID 点上」
      // 把旧列翻成 VALID 而四态仍是 INVALID 的分叉）；BLOCKED 保留原产品语义——
      // 它是本次尝试的合规处置，旧列同步置 BLOCKED 让既有读侧继续保守。
      const effectiveStatus = eventVerdict === 'blocked' ? 'BLOCKED' : projection.status;
      await transaction.fieldEvidence.create({
        data: {
          workspaceId: ctx.workspaceId,
          entityType: 'contact',
          entityId: loaded.contactId,
          field: 'email.verification',
          value: {
            status: committedVerdict.status,
            detail: committedVerdict.detail ?? null,
            kind: committedVerdict.kind ?? gateKind ?? loaded.kind ?? null,
            lawfulBasis: committedVerdict.lawfulBasis ?? recordedBasis ?? null,
            suppressed: currentlySuppressed || loaded.suppressed,
          } as unknown as Prisma.InputJsonValue,
          providerKey: committedProviderKey,
          license: 'public',
          allowedActions: allowedActionsFor(effectiveStatus) as unknown as Prisma.InputJsonValue,
        },
      });
      // 「方法」如实记录是否真的做过 SMTP 探测：反枚举短路/不可达/MAIL FROM 被拒/source_policy
      // 拒绝都**没有触网**，与 email-guess-persist 同口径记 pattern_guess（D3 审计诚实性）。
      const verificationMethod = verificationMethodFromVerdictDetail(committedVerdict.detail ?? null);
      const verificationEvent = await recordContactPointVerificationEvent(transaction, {
        workspaceId: ctx.workspaceId,
        contactPointId: pointId,
        providerKey: committedProviderKey,
        method: verificationMethod,
        verdict: eventVerdict,
        detail: committedVerdict.detail ?? null,
        catchAll: legacyCatchAllFromClass(catchAllClass),
        catchAllClass,
        score: projection.confidence,
        costMicrousd: Math.round((committedVerdict.costCents ?? 0) * 10_000),
        lawfulBasis: (recordedBasis ?? null) as Record<string, unknown> | null,
        actorId: ctx.userId,
        requestHash: buildVerificationRequestHash(
          pointId,
          committedProviderKey,
          `${binding.requestSha256}|${attemptedAt.toISOString()}`,
        ),
      });
      const updated = await setEmailPointState(transaction, {
        pointId,
        state: projection.verificationState,
        status: effectiveStatus,
        validSince: projection.validSince,
        verifiedAt: attemptedAt,
        nextReverifyAt: projection.nextReverifyAt,
        confidence: projection.confidence,
        ...(eventVerdict === 'blocked'
          ? { dispositionOnly: true }
          : {
              verificationProvider: committedProviderKey,
              verificationMethod,
              ...(eventVerdict === 'invalid'
                ? { catchAll: 'unknown' as const, catchAllClass: null }
                : catchAllClass
                  ? {
                      catchAll: legacyCatchAllFromClass(catchAllClass),
                      catchAllClass,
                    }
                  : {}),
            }),
        ...(verificationEvent.id ? { lastVerificationEventId: verificationEvent.id } : {}),
      });
      // Q25：邮箱验证访问审计（与状态回写同事务）。
      await recordPersonalDataAccess(transaction, {
        workspaceId: ctx.workspaceId,
        actorId: ctx.userId,
        actorKind: 'user',
        purpose: 'email_verification',
        companyId: loaded.companyId,
        fieldClasses: ['email'],
        subjectCount: 1,
        lawfulBasisRef: recordedBasis?.ref ?? opts?.lawfulBasis?.ref ?? null,
      });
      return {
        ...updated,
        verification: {
          status: committedVerdict.status,
          detail: committedVerdict.detail ?? null,
          kind: committedVerdict.kind ?? gateKind ?? loaded.kind ?? null,
          providerKey: committedProviderKey,
          lawfulBasis: committedVerdict.lawfulBasis ?? recordedBasis ?? null,
        },
      };
        },
        readback: async (transaction) => {
          const replayedPoint = await transaction.contactPoint.findUnique({
            where: { id: pointId },
          });
          if (!replayedPoint) {
            throw new NotFoundException({
              error: { code: 'NOT_FOUND', message: 'contact point not found' },
            });
          }
          return {
            ...replayedPoint,
            verification: {
              status: verdict.status,
              detail: verdict.detail ?? null,
              kind: verdict.kind ?? gateKind ?? loaded.kind ?? null,
              providerKey,
              lawfulBasis: verdict.lawfulBasis ?? recordedBasis ?? null,
            },
          };
        },
      });
      return persisted.value;
    });
  }



  listProviders(ctx: RequestContext) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) => tx.dataProvider.findMany({ orderBy: { key: 'asc' } }));
  }
}

/** 验证裁决 → field_evidence.allowed_actions（诚实：BLOCKED 不授予任何动作；仅 VALID 授 outreach）。 */
function allowedActionsFor(status: string): string[] {
  if (status === 'BLOCKED') return [];
  if (status === 'VALID') return ['display', 'match', 'outreach'];
  return ['display', 'match'];
}
