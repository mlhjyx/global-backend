import { discoveryControlFailure } from './discovery-control-failure';
import { loadRunIcp, runAllowsExternal, RunIcpUnavailable } from '../discovery/run-icp-snapshot';
import { enforceSourceSuspensions } from '../discovery/public-source-policy';
import { loadDiscoveryOperationContext } from './customer-command.repository';
import type { CustomerCommand } from './customer-command';
/**
 * M0④ 深挖流水线的单公司活动：每家公司一个子工作流，依次跑
 * profile（画像）→ fit（精判）→ signals（信号）→ contacts（联系人）。
 *
 * 与 run 级阶段活动的区别：这里**不依赖本 run 的 raw lineage**——Run 2.0 的公司来自公司池
 * （渠道/导入养出来的 canonical 公司），本来就没有本 run 的 raw 记录。每一步都按公司 id
 * 直接读写，落库路径复用既有提交函数（durable receipt / 治理 / 抑制门语义不变）。
 */
import type { ManufacturerNetworkExecutionSnapshot } from '../discovery/manufacturer-network-execution';
import { loadManufacturerEvidence } from '../discovery/manufacturer-network-store';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import {
  BudgetExceededError,
  BudgetOperationReplayError,
} from '../tools/budget-store';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import {
  commitCompanyEnrichmentResults,
} from '../discovery/company-enrichment-commit';
import {
  COMPANY_CONTACT_PARSER_MARKER,
  COMPANY_CONTACT_PARSER_VERSION,
  COMPANY_CONTACT_PROVIDER_KEY,
  companyContactObservation,
  persistCompanyContactPoints,
} from '../discovery/company-contact-points';
import {
  WEBSITE_PROFILE_PARSER_MARKER,
  WEBSITE_PROFILE_PARSER_VERSION,
  WEBSITE_PROFILE_PROVIDER_KEY,
  WebsiteProfileProvider,
  type WebsiteProfile,
} from '../discovery/providers/website-profile.provider';
import { readCompanyWebOrigins } from '../discovery/web-origin';
import { loadRunProjectPage, scopeRunProjectEvidence } from '../discovery/website-profile/run-project-page';
import { readProjectPageEvidence } from '../discovery/website-profile/project-page-evidence';
import { targetCountryCodes } from '../discovery/search-localization';
import { artifactSubjectSkipReason } from '../tools/artifact-subject-denial';
import { isPublicHttpTransportFailure } from '../adapters/guarded-http';
import {
  applyDomainAckConsumerTransactions,
} from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import {
  judgeFitCompany,
  loadIcpBrief,
  persistJudgmentRecordInTransaction,
  upsertLeadFit,
  type FitJudgeCompany,
} from '../discovery/fit-judge';
import { judgeContractMode } from '../discovery/fit-judge-v2';
import {
  applyGateReviewToJudgment,
  deepJudgeGateBlock,
  deepJudgeRunsL0,
  evaluateL0Gates,
} from '../discovery/judgment/gate-chain';
import type { SkillResolver } from '../skills/skill-runtime';
import { discoverRunContactsCore } from '../discovery/contact-discovery-core';
import { resolveRunPersonContactModelBudget } from '../discovery/page-person-contact-model-extractor';
import { guessEmailsForRunCompany } from '../discovery/contact-stage-email-guess';
import { stampLawfulBasis } from '../discovery/compliance/email-verification-gate';
import { parseConfiguredLawfulBasis } from './backlog.activities';
import {
  MAX_RUN_EMAIL_PROBES_PER_COMPANY,
  MAX_DISCOVERY_PROFILE_COMPANIES,
} from '../discovery/execution-envelope';
import { executeContactEnrichmentSafetyActivity } from './contact-enrichment-safety.activity';
import type { SafetyResultsPort } from '../enrichment/safety/contact-enrichment-safety.composition';
import {
  resolveConfiguredFinderProviders,
} from '../enrichment/finders/finder-pool';
import type { ExecutionContext, EnrichmentResult } from '../discovery/provider-contract';
import {
  commitCompanySignals,
  icpProductContext,
  SIGNAL_TTL_MS,
  websiteProfileEnrichment,
  websiteProfileFreshAndCurrent,
} from './discovery.activities';
import { appendRunEvent } from '../discovery/run2/run-events';
import {
  flattenSignalReceipts,
  recordCompanyJobCostCents,
  sumReceiptMicrousd,
} from '../discovery/run2/company-job-cost';
import {
  WEBSITE_PROFILE_CHANGE_REFRESH_MARKER,
  latestWebsiteChangeEvidenceAt,
} from '../discovery/website-change-evidence';
import {
  corroborateCompanyBeforeFit,
  persistWebsiteProfileMarkerInTransaction,
} from '../discovery/run2/corroboration-enrichment';
import { entriesFromStoredAttributes } from '../discovery/evidence-bundle';
import { scopeIndependentEnrichment } from '../discovery/enrichment-identity';
import { inactiveRegisteredCompany } from '../discovery/streaming/qualification-evidence';
import type { FailureStage } from '../discovery/judgment/failure-codes';
import { withClassifiedFailure } from './pipeline-failure-activity';
import {
  isActivityCancelledError,
  startActivityHeartbeat,
  withActivityHeartbeat,
} from './activity-heartbeat';
import { revisableProvisionalLeadWhere } from '../discovery/run2/pool';

export interface CompanyPipelineActivityInput extends Partial<CustomerCommand> {
  manufacturerNetworkExecution?: ManufacturerNetworkExecutionSnapshot;
  workspaceId: string;
  runId: string;
  icpId: string;
  companyId: string;
  enrichmentSlot?: number;
}

function projectPageWithinQuotedSlots(slot: number | undefined): boolean {
  return slot !== undefined && Number.isInteger(slot) && slot >= 0 && slot < MAX_DISCOVERY_PROFILE_COMPANIES;
}

/**
 * Deep jobs are fetched in pages.  This is an activity/query batch size, not a
 * business delivery ceiling.  The workflow asks for another page until the
 * persisted candidate set is exhausted when the controlled uncapped mode is on.
 */
const DEEP_JOB_PAGE_SIZE = 500;

/**
 * 单公司活动（profile/signals）的失败边界：账本/预算/回执类失败必须上抛——同一 operation
 * 重放必撞同一行，或整个 run 的账目状态未知；其余失败（单站抓取被反爬/502/超时、模型
 * 上游不可用、单条记录持久化受挫）只是**这一家**的事实缺口，软失败继续跑其余公司。
 * 2026-11-10 run 7a616c8a：crawl4ai 对个别站点反爬的抓取失败被放大成活动失败，
 * deep 阶段 11 个目标 7 个连带失败（PARTIAL failure_rate_high）。
 */
const RUN_LEVEL_FAILURE_TOKENS =
  /EXECUTION_BUDGET_|BUDGET_|BUDGETEXCEEDED|PAIDOPERATIONUNKNOWN|DOMAIN_ACK|DOMAINACK|DURABLE_EXECUTION|DURABLEEXECUTION|ARTIFACT|REPLAY|EXECUTIONCONTROLERROR|SETTLEMENT|LEASE/iu;

function isRunLevelPipelineFailure(error: unknown): boolean {
  if (!isExecutionControlError(error)) return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown; type?: unknown };
  const evidence = [record?.name, record?.code, record?.message, record?.type]
    .filter((value): value is string => typeof value === 'string')
    .join('|');
  return RUN_LEVEL_FAILURE_TOKENS.test(evidence);
}

function describeSoftFailure(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message.slice(0, 200)}`;
  return String(error).slice(0, 200);
}

function shouldRethrowSignalEnricherError(error: unknown): boolean {
  return (
    isActivityCancelledError(error) ||
    isExecutionControlError(error) ||
    error instanceof BudgetExceededError ||
    error instanceof BudgetOperationReplayError
  );
}

export function createRun2PipelineActivities(deps: {
  prisma: PrismaService;
  providers: DiscoveryProviderRegistry;
  gateway: ModelGateway;
  broker?: ExecutionBroker;
  runtimeTelemetry?: RuntimeTelemetry;
  websiteProfile?: Pick<WebsiteProfileProvider, 'profile'>;
  /** S0 技能运行时：生产由 worker 注入 DB resolver；缺省为内置目录直通。 */
  skills?: SkillResolver;
  /** Frozen safety lane for contact enrichment; absence keeps the original waterfall lane. */
  contactEnrichmentSafety?: Pick<SafetyResultsPort, 'executeRun'>;
}) {

  const requireRun = async (args: CompanyPipelineActivityInput) =>
    (await loadDiscoveryOperationContext(deps.prisma, args, { requireSnapshotMatch: true })).context;

  const mayUse = (workspaceId: string, companyId: string): Promise<boolean> =>
    deps.prisma.withWorkspace(workspaceId, (tx) =>
      companyMayUseExternalProcessing(tx, workspaceId, companyId),
    );

  const authorizeCompany = (workspaceId: string, companyId: string, runId: string) => () =>
    deps.prisma.withWorkspace(workspaceId, async tx =>
      await runAllowsExternal(tx, workspaceId, runId) && companyMayUseExternalProcessing(tx, workspaceId, companyId));

  const activities = {
    /**
     * 深挖目标分页。500 是数据库读取批次大小，不是业务上限。cursor 是
     * 同一 run 不变结果集上的非负 offset，避免把 UUID 主键误当作排序游标。
     */
    async listDeepTargets(args: {
      workspaceId: string;
      runId: string;
      cursor?: string;
      limit?: number;
    }): Promise<{ companyIds: string[]; nextCursor?: string }> {
      const take = Math.max(1, Math.min(Math.trunc(args.limit ?? DEEP_JOB_PAGE_SIZE), DEEP_JOB_PAGE_SIZE));
      const jobs = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.discoveryCompanyJob.findMany({
          where: {
            runId: args.runId,
            verdictQuick: { in: ['match', 'weak'] },
          },
          orderBy: [
            { verdictQuick: 'asc' },
            { createdAt: 'asc' },
            { canonicalCompanyId: 'asc' },
            { id: 'asc' },
          ],
          ...(args.cursor ? { skip: Number.parseInt(args.cursor, 10) } : {}),
          take,
          select: { id: true, canonicalCompanyId: true },
        }),
      );
      return {
        companyIds: [...new Set(jobs.map((job) => job.canonicalCompanyId))],
        ...(jobs.length === take
          ? { nextCursor: String((args.cursor ? Number.parseInt(args.cursor, 10) : 0) + jobs.length) }
          : {}),
      };
    },

    /** 深挖完成度汇总（finalize 用）：done / failed / skipped / 仍在途。 */
    async deepStageSummary(args: {
      workspaceId: string;
      runId: string;
    }): Promise<{ done: number; failed: number; skipped: number; remaining: number }> {
      const rows = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.discoveryCompanyJob.groupBy({
          by: ['stage'],
          where: { runId: args.runId, verdictQuick: { in: ['match', 'weak'] } },
          _count: { _all: true },
        }),
      );
      const count = (stage: string): number =>
        rows.find((row) => row.stage === stage)?._count._all ?? 0;
      return {
        done: count('done'),
        failed: count('failed'),
        skipped: count('skipped'),
        remaining: count('profiling') + count('fitting') + count('signals') + count('contacts') + count('quick_judged'),
      };
    },

    /** 停止深挖（工作流被取消）时把未完成的公司标成 skipped（可续：下次 run 会重新排队）。 */
    async skipUnfinishedDeepJobs(args: {
      workspaceId: string;
      runId: string;
      errorCode: string;
    }): Promise<{ skipped: number }> {
      return deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const jobs = await tx.discoveryCompanyJob.findMany({
          where: {
            runId: args.runId,
            stage: { in: ['quick_judged', 'profiling', 'fitting', 'signals', 'contacts'] },
          },
          select: { id: true, canonicalCompanyId: true },
        });
        for (const job of jobs) {
          await tx.discoveryCompanyJob.update({
            where: { id: job.id },
            data: { stage: 'skipped', lastErrorCode: args.errorCode, finishedAt: new Date() },
          });
        }
        // Keep every job update ahead of the sequence lock, including cancellation.
        for (const job of jobs) {
          await appendRunEvent(tx as never, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            level: 'warn',
            type: 'company_failed',
            payload: { companyId: job.canonicalCompanyId, stage: 'skipped', error: args.errorCode },
          });
        }
        return { skipped: jobs.length };
      });
    },

    /** 单公司流水线的阶段写回（job.stage + RunEvent，同一事务）。 */
    async updateCompanyJobStage(args: {
      workspaceId: string;
      runId: string;
      companyId: string;
      stage: 'profiling' | 'fitting' | 'signals' | 'contacts' | 'done' | 'failed' | 'skipped';
      verdictDeep?: 'match' | 'weak' | 'mismatch';
      errorCode?: string;
      /** P3 J02 W1：失败分类 stage（闭集），只进 run_event payload，不落 DB 列。 */
      failureStage?: FailureStage;
    }): Promise<void> {
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const job = await tx.discoveryCompanyJob.findUnique({
          where: {
            workspaceId_runId_canonicalCompanyId: {
              workspaceId: args.workspaceId,
              runId: args.runId,
              canonicalCompanyId: args.companyId,
            },
          },
          select: { id: true, startedAt: true },
        });
        if (!job) return;
        const finished = args.stage === 'done' || args.stage === 'failed' || args.stage === 'skipped';
        await tx.discoveryCompanyJob.update({
          where: { id: job.id },
          data: {
            stage: args.stage,
            ...(args.verdictDeep ? { verdictDeep: args.verdictDeep } : {}),
            ...(args.errorCode ? { lastErrorCode: args.errorCode } : {}),
            ...(job.startedAt ? {} : { startedAt: new Date() }),
            ...(finished ? { finishedAt: new Date() } : {}),
          },
        });
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          ...(args.stage === 'failed' ? { level: 'warn' as const } : {}),
          type:
            args.stage === 'failed'
              ? 'company_failed'
              : args.stage === 'done' || args.stage === 'skipped'
                ? 'company_done'
                : 'company_entered_stage',
          payload: {
            companyId: args.companyId,
            stage: args.stage,
            ...(args.verdictDeep ? { verdict: args.verdictDeep } : {}),
            ...(args.errorCode ? { error: args.errorCode } : {}),
            ...(args.failureStage ? { failureStage: args.failureStage } : {}),
          },
        });
      });
    },

    /** 画像：官网首页 + Impressum → website_profile 命名空间（30 天 TTL，联系路径按开关）；随后执行独立 T1/T2 核验（使新提 P.IVA 当轮即可进 VIES）。 */
    async profileCompanyOnce(args: CompanyPipelineActivityInput): Promise<{
      profiled: boolean;
      matched: boolean;
      unclassified: boolean;
      reason?: string;
    }> {
      return withActivityHeartbeat(
        { stage: 'profiling', runId: args.runId, companyId: args.companyId },
        async (_activityCtx, checkpoint) => {
      const context = await requireRun(args);
      const runCorroboration = async (): Promise<void> => {
        checkpoint('corroborate');
        await corroborateCompanyBeforeFit(deps, args, context);
      };
      checkpoint('setup');
      const setup = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const icp = await loadRunIcp(tx, args).catch(error => {
          if (error instanceof RunIcpUnavailable) throw discoveryControlFailure('DISCOVERY_EXECUTION_CONTEXT_INVALID');
          throw error;
        });
        const source = await tx.dataProvider.findUnique({
          where: { key: WEBSITE_PROFILE_PROVIDER_KEY },
          select: { status: true },
        });
        if (source?.status !== 'ENABLED') return null;
        const contactSource = await tx.dataProvider.findUnique({
          where: { key: COMPANY_CONTACT_PROVIDER_KEY },
          select: { status: true },
        });
        const company = await tx.canonicalCompany.findUnique({
          where: { id: args.companyId },
          select: { id: true, name: true, domain: true, country: true, attributes: true },
        });
        const projectUrl = company?.domain && projectPageWithinQuotedSlots(args.enrichmentSlot) && judgeContractMode() === 'enforce'
          ? await loadRunProjectPage(tx, { ...args, domain: company.domain, now: new Date() })
          : undefined;
        return { contactPaths: contactSource?.status === 'ENABLED', icp, company, projectUrl };
      });
      if (!setup?.company?.domain) {
        await runCorroboration();
        return { profiled: false, matched: false, unclassified: false, reason: 'no_domain_or_provider' };
      }
      const nowMs = Date.now();
      const storedProfile = (setup.company.attributes as { website_profile?: { project_evidence?: unknown } } | null)?.website_profile;
      const sameProject = !setup.projectUrl ||
        readProjectPageEvidence(storedProfile?.project_evidence, setup.company.domain)?.source_url === setup.projectUrl;
      if (sameProject && websiteProfileFreshAndCurrent(setup.company.attributes, setup.contactPaths, nowMs)) {
        await runCorroboration();
        return { profiled: false, matched: false, unclassified: false, reason: 'fresh' };
      }
      if (!(await mayUse(args.workspaceId, args.companyId))) {
        return { profiled: false, matched: false, unclassified: false, reason: 'suppressed' };
      }
      const provider =
        deps.websiteProfile ??
        (deps.broker
          ? new WebsiteProfileProvider({
              gateway: deps.gateway,
              broker: deps.broker,
              runtimeTelemetry: deps.runtimeTelemetry,
            })
          : null);
      if (!provider) {
        await runCorroboration();
        return { profiled: false, matched: false, unclassified: false, reason: 'no_provider' };
      }

      const icpHomeCountry = targetCountryCodes({ filters: { country: setup.icp?.targetMarkets } })[0] ?? '';
      const homeCountry =
        targetCountryCodes({ filters: { country: setup.company.country } })[0] ?? icpHomeCountry;
      checkpoint('profile_fetch');
      const durableReceipts: Array<{ producerId: string; receipt: DurableExecutionReceipt }> = [];
      let profile: WebsiteProfile | null = null;
      let conflictingWebsiteIdentity = false;
      try {
        profile = await provider.profile(
          {
            domain: setup.company.domain,
            homeCountry,
            icpContext: icpProductContext(setup.icp?.companyAttributes),
            contactPaths: setup.contactPaths,
            ...(setup.projectUrl ? { projectUrl: setup.projectUrl } : {}),
            webOrigins: readCompanyWebOrigins(setup.company.attributes),
            webOriginPrisma: deps.prisma,
            onConflictingRegisterNumbers: () => {
              conflictingWebsiteIdentity = true;
            },
          },
          {
            workspaceId: args.workspaceId,
            runId: context.runId,
            correlationId: context.runId,
            authorizeExternalAction: authorizeCompany(args.workspaceId, args.companyId, args.runId),
            onDurableReceipt: (producerId, receipt) => durableReceipts.push({ producerId, receipt }),
            artifactSubject: { subjectType: 'company', subjectId: args.companyId },
          },
        );
      } catch (error) {
        if (isActivityCancelledError(error)) throw error;
        if (artifactSubjectSkipReason(error)) {
          return { profiled: false, matched: false, unclassified: false, reason: 'suppressed' };
        }
        // 账本/预算类失败上抛；单家公司的站点抓取/模型上游失败软失败并留日志
        // （见文件头 RUN_LEVEL_FAILURE_TOKENS 注释）。
        if (isRunLevelPipelineFailure(error)) throw error;
        console.warn(
          `[profileCompanyOnce] soft-failed ${args.companyId} at profile: ${describeSoftFailure(error)}`,
        );
        profile = null;
      }

      const websiteChangeMs = latestWebsiteChangeEvidenceAt(setup.company.attributes);
      const fetchedAt = new Date(Math.max(nowMs, Date.now()));
      const hits: Array<{ key: string; result: EnrichmentResult }> = profile
        ? [{ key: WEBSITE_PROFILE_PROVIDER_KEY, result: websiteProfileEnrichment(profile, fetchedAt) }]
        : [];
      const profileReceipts = durableReceipts.filter(({ producerId }) => producerId !== 'crawl4ai.render');
      const contactReceipts = durableReceipts.filter(({ producerId }) => producerId === 'crawl4ai.render');

      let committed: boolean;
      try {
        committed = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const result = await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: profileReceipts.map(({ producerId, receipt }) => ({
            producerId,
            receipt,
            domainAckKey: `${args.companyId}:${receipt.operationId}:website-profile`,
            domainRevision: receipt.resultDigest,
          })),
          apply: async (transaction) => {
            if (hits.length) {
              return commitCompanyEnrichmentResults(transaction, {
                workspaceId: args.workspaceId,
                companyId: args.companyId,
                hits,
                signalTimestamp: fetchedAt,
                namespaceMarkers: {
                  [WEBSITE_PROFILE_PARSER_MARKER]: WEBSITE_PROFILE_PARSER_VERSION,
                  ...(setup.contactPaths
                    ? { [COMPANY_CONTACT_PARSER_MARKER]: COMPANY_CONTACT_PARSER_VERSION }
                    : {}),
                  ...(websiteChangeMs !== null
                    ? { [WEBSITE_PROFILE_CHANGE_REFRESH_MARKER]: fetchedAt.toISOString() }
                    : {}),
                },
              });
            }
            if (websiteChangeMs !== null) {
              await persistWebsiteProfileMarkerInTransaction(
                transaction,
                args.workspaceId,
                args.companyId,
                WEBSITE_PROFILE_CHANGE_REFRESH_MARKER,
                fetchedAt.toISOString(),
              );
            }
            return false;
          },
          readback: async (transaction) => {
            const current = await transaction.canonicalCompany.findUnique({
              where: { id: args.companyId },
              select: { attributes: true },
            });
            const namespace = ((current?.attributes ?? {}) as Record<string, unknown>)[
              WEBSITE_PROFILE_PROVIDER_KEY
            ] as { _ts?: unknown } | undefined;
            return hits.length > 0 && typeof namespace?._ts === 'string';
          },
        });
        if (setup.contactPaths && (contactReceipts.length > 0 || profile?.contactPaths)) {
          await applyDomainAckConsumerTransactions({
            transaction: tx,
            acknowledgements: contactReceipts.map(({ producerId, receipt }) => ({
              producerId,
              receipt,
              domainAckKey: `${args.companyId}:${receipt.operationId}:company-contact`,
              domainRevision: receipt.resultDigest,
            })),
            apply: (transaction) =>
              profile?.contactPaths
                ? persistCompanyContactPoints(transaction, {
                    workspaceId: args.workspaceId,
                    companyId: args.companyId,
                    observation: companyContactObservation(profile.contactPaths),
                    seenAt: new Date(),
                  })
                : Promise.resolve(null),
            readback: async () => null,
          });
        }
        await recordCompanyJobCostCents(tx as never, args, sumReceiptMicrousd(durableReceipts.map((r) => r.receipt)));
        return result.value;
        });
      } catch (error) {
        // 单家公司档案/联系人持久化受挫不连坐其余公司；账本类失败仍上抛。
        if (isRunLevelPipelineFailure(error)) throw error;
        console.warn(
          `[profileCompanyOnce] soft-failed ${args.companyId} at commit: ${describeSoftFailure(error)}`,
        );
        await runCorroboration();
        return { profiled: false, matched: false, unclassified: false, reason: 'persist_failed' };
      }

      await runCorroboration();
      if (profile === null) {
        if (!conflictingWebsiteIdentity && (await mayUse(args.workspaceId, args.companyId))) {
          const reloaded = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            tx.canonicalCompany.findUnique({
              where: { id: args.companyId },
              select: { country: true, domain: true, status: true, attributes: true },
            }),
          );
          if (reloaded && reloaded.status !== 'SUPPRESSED' && !inactiveRegisteredCompany(reloaded.attributes)) {
            const scoped = scopeIndependentEnrichment(reloaded);
            // A failed website cannot serve as independent proof for its own fallback.
            const entries = entriesFromStoredAttributes(scoped).filter(entry => entry.tier !== 'T3');
            const hasVerifiedT1OrT2 = entries.some((entry) => entry.tier === 'T1' || entry.tier === 'T2');
            const isCorroborated = new Set(entries.map((entry) => entry.tier)).size >= 2;
            const hasSubstantiveT1OrT2 = entries.some(
              (entry) =>
                (entry.tier === 'T1' || entry.tier === 'T2') &&
                (entry.facts.sic_codes !== undefined ||
                  entry.facts.naf_code !== undefined ||
                  entry.facts.cpv_prefixes !== undefined ||
                  entry.facts.product_codes !== undefined ||
                  entry.facts.industry_labels !== undefined ||
                  entry.facts.wikidata_products !== undefined ||
                  entry.facts.naics_codes !== undefined ||
                  entry.facts.cpc_codes !== undefined ||
                  entry.facts.ipc_codes !== undefined),
            );
            if (hasVerifiedT1OrT2 && (isCorroborated || hasSubstantiveT1OrT2)) {
              return {
                profiled: false,
                matched: false,
                unclassified: false,
                reason: 'fallback_corroborated',
              };
            }
          }
        }
        return {
          profiled: false,
          matched: false,
          unclassified: false,
          reason: 'profile_failed',
        };
      }
      return {
        profiled: true,
        matched: committed,
        unclassified: profile.tradeRoleSource === null,
      };
        },
      );
    },

    /** 精判：单公司四门判定 → Lead（fitVerdict/fitReasons）。 */
    async fitCompanyOnce(args: CompanyPipelineActivityInput): Promise<{
      judged: boolean;
      verdict: 'match' | 'weak' | 'mismatch' | null;
      skipped?: boolean;
    }> {
      return withActivityHeartbeat(
        { stage: 'fitting', runId: args.runId, companyId: args.companyId },
        async (_activityCtx, checkpoint) => {
      const context = await requireRun(args);
      checkpoint('load');
      // P3 J07（W8）：L0 门链与 J03b 的契约模式协同——off 保持旧行为（不评估 L0）；
      // shadow 评估但只记录（v1 产出照旧）；enforce 下 FAIL 在模型调用前拦截（NOT_FIT）。
      const mode = judgeContractMode();
      const loaded = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const icpBrief = await loadIcpBrief(tx, args.icpId, args.runId);
        const company = await tx.canonicalCompany.findUnique({
          where: { id: args.companyId },
          select: {
            id: true,
            name: true,
            domain: true,
            country: true,
            industry: true,
            attributes: true,
          },
        });
        const scene = icpBrief.procurement_scenario?.id;
        const projectUrl = company?.domain && projectPageWithinQuotedSlots(args.enrichmentSlot) && mode === 'enforce' && (scene === 'factory_direct' || scene === 'equipment_integration')
          ? await loadRunProjectPage(tx, { ...args, domain: company.domain, now: new Date() })
          : undefined;
        const attributes = scopeRunProjectEvidence(company ? scopeIndependentEnrichment(company) : undefined, projectUrl);
        const manufacturerEvidence = company && args.manufacturerNetworkExecution && mode === 'enforce' && scene === 'distribution' ? await loadManufacturerEvidence(tx,args,company) : undefined;
        return { icpBrief, company: company ? { ...company, attributes, ...(manufacturerEvidence ? { manufacturerEvidence } : {}) } : null };
      });
      if (!loaded.company) return { judged: false, verdict: null, skipped: true };
      if (!(await mayUse(args.workspaceId, args.companyId))) {
        return { judged: false, verdict: null, skipped: true };
      }
      checkpoint('l0_gates');
      const gate = deepJudgeRunsL0(mode)
        ? await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            evaluateL0Gates(tx, {
              runId: args.runId,
              workspaceId: args.workspaceId,
              icpId: args.icpId,
              companyId: args.companyId,
              now: new Date(),
            }),
          )
        : null;
      const blocked = gate ? deepJudgeGateBlock(mode, gate) : null;
      if (blocked) {
        // L0 FAIL（enforce）：不调用模型、不新建 Lead；但若此前快扫曾为本公司建过暂定 weak Lead，
        // 同步降级为 REJECTED/mismatch，避免旧暂定 Lead 滞留 needs_review 并在下轮重扫死循环。
        await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          const leadRepo = tx.lead as { updateMany?: (input: unknown) => Promise<unknown> };
          if (typeof leadRepo?.updateMany !== 'function') return;
          await leadRepo.updateMany({
            where: {
              workspaceId: args.workspaceId,
              icpId: args.icpId,
              canonicalCompanyId: args.companyId,
              ...revisableProvisionalLeadWhere(),
            },
            data: {
              fitVerdict: 'mismatch',
              fitReasons: { source: 'l0_gate', gateId: blocked.gateId, reasonCode: blocked.reasonCode },
              queue: 'rejected',
              status: 'REJECTED',
              version: { increment: 1 },
            },
          });
        });
        return { judged: false, verdict: 'mismatch', skipped: true };
      }
      checkpoint('judge');
      const judgment = await judgeFitCompany(
        deps.gateway,
        args.workspaceId,
        loaded.icpBrief,
        loaded.company as FitJudgeCompany,
        {
          runId: context.runId,
          runtimeTelemetry: deps.runtimeTelemetry,
          authorizeExternalAction: authorizeCompany(args.workspaceId, args.companyId, args.runId),
          skills: deps.skills,
          judgeContractMode: mode,
        },
      );
      if (!judgment) return { judged: false, verdict: null };
      // E-121 / E-122：命中 L0 复核门（国家冲突有目标市场经营证据 / 估算规模边界 ≤20%）时转复核，不自动推荐。
      applyGateReviewToJudgment(judgment, gate);
      // P3 J07：yellow/red 不拦截，只把 stale 标记注入判定结果（随 fitReasons 落 Lead）。
      if (gate?.sanctions.staleMarker) {
        judgment.sanctionsStale = gate.sanctions.staleMarker;
      }
      // P3 J03b：judgment_record（v2, shadow/enforce）与 Lead 投影同一事务；透传真实 discovery_run.id 供账本/precision@k 关联。
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        await persistJudgmentRecordInTransaction(tx, args.icpId, judgment, args.runId);
        await upsertLeadFit(tx, args.workspaceId, args.icpId, args.companyId, judgment);
        await recordCompanyJobCostCents(tx as never, args, sumReceiptMicrousd([judgment.durableReceipt]));
      });
      return { judged: true, verdict: judgment.verdict };
        },
      );
    },

    /** 信号：单公司数字足迹/结构化收割（7 天 TTL，SUSPENDED 域名跳过）。 */
    async signalsCompanyOnce(args: CompanyPipelineActivityInput): Promise<{
      matched: number;
      provider: string | null;
      skipped?: string;
    }> {
      const hb = startActivityHeartbeat({ stage: 'signals', runId: args.runId, companyId: args.companyId });
      try {
      const context = await requireRun(args);
      const enrichers = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        deps.providers.routeSignalEnrichment(tx as never),
      );
      if (!enrichers.length) return { matched: 0, provider: null, skipped: 'no_provider' };
      const suspended = new Set(!enforceSourceSuspensions() ? [] :
        (
          await deps.prisma.sourcePolicy.findMany({
            where: { reviewStatus: 'SUSPENDED' },
            select: { domain: true },
          })
        ).map((row) => row.domain.toLowerCase()),
      );
      const company = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.canonicalCompany.findUnique({
          where: { id: args.companyId },
          select: { id: true, name: true, domain: true, country: true, region: true, attributes: true },
        }),
      );
      if (!company) return { matched: 0, provider: null, skipped: 'not_found' };
      if (company.domain && suspended.has(company.domain.toLowerCase())) {
        return { matched: 0, provider: null, skipped: 'suspended' };
      }
      const nowMs = Date.now();
      const existing = ((company.attributes as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
      const receipts: Map<string, Map<string, { producerId: string; receipt: DurableExecutionReceipt }>> = new Map();
      const capture = (
        enricherKey: string,
        producerId: string,
        receipt: DurableExecutionReceipt,
      ): void => {
        const owned = receipts.get(enricherKey) ?? new Map();
        if (!owned.has(receipt.operationId)) owned.set(receipt.operationId, { producerId, receipt });
        receipts.set(enricherKey, owned);
      };
      const ctx: ExecutionContext = {
        workspaceId: args.workspaceId,
        runId: context.runId,
        correlationId: context.runId,
        authorizeExternalAction: authorizeCompany(args.workspaceId, args.companyId, args.runId),
        artifactSubject: { subjectType: 'company', subjectId: args.companyId },
      };
      const hits: Array<{ key: string; result: EnrichmentResult }> = [];
      let subjectDenied = false;
      for (const enricher of enrichers) {
        hb.checkpoint(`enricher:${enricher.key}`);
        const prev = existing[enricher.key] as { _ts?: string } | undefined;
        if (prev?._ts && nowMs - Date.parse(prev._ts) < SIGNAL_TTL_MS) continue;
        if (!(await mayUse(args.workspaceId, args.companyId))) {
          subjectDenied = true;
          break;
        }
        try {
          const result = await enricher.enrichCompany(
            {
              name: company.name,
              domain: company.domain ?? undefined,
              country: company.country ?? undefined,
              region: company.region ?? undefined,
              webOrigins: readCompanyWebOrigins(company.attributes),
            },
            {
              ...ctx,
              onDurableReceipt: (producerId, receipt) => capture(enricher.key, producerId, receipt),
            },
          );
          if (result.matched) hits.push({ key: enricher.key, result });
        } catch (error) {
          if (artifactSubjectSkipReason(error)) {
            subjectDenied = true;
            break;
          }
          if (isPublicHttpTransportFailure(error)) {
            console.warn(
              `[run2-pipeline] signal ${enricher.key} read company ${args.companyId} failed (${String((error as { code?: unknown }).code ?? 'UNKNOWN')}); skipping this source`,
            );
            continue;
          }
          if (shouldRethrowSignalEnricherError(error)) throw error;
          /* 单信号源失败不影响其余 */
        }
      }
      if (!hits.length && receipts.size === 0) {
        return { matched: 0, provider: null, ...(subjectDenied ? { skipped: 'suppressed' } : {}) };
      }
      const committed = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const result = await commitCompanySignals(tx, {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          hits: subjectDenied ? [] : hits,
          receipts,
          signalTimestamp: new Date(nowMs),
        });
        await recordCompanyJobCostCents(tx as never, args, sumReceiptMicrousd(flattenSignalReceipts(receipts)));
        return result;
      });
      return {
        matched: committed.length,
        provider: committed.length ? committed.join('+') : null,
        ...(subjectDenied ? { skipped: 'suppressed' } : {}),
      };
      } finally {
        hb.stop();
      }
    },

    /** 联系人：单公司决策人发现 + 可选邮箱补全（M3 双闸语义不变）。 */
    async contactsCompanyOnce(args: CompanyPipelineActivityInput): Promise<{
      skipped: boolean;
      reason?: string;
      people: number;
      emails: number;
      phones: number;
      emailGuess?: Record<string, number> | null;
    }> {
      return withActivityHeartbeat(
        { stage: 'contacts', runId: args.runId, companyId: args.companyId },
        async (_activityCtx, checkpoint) => {
      const context = await requireRun(args);
      checkpoint('discover_contacts');
      const providerRow = await deps.prisma.dataProvider.findUnique({
        where: { key: 'decision_maker' },
        select: { config: true },
      });
      const configured = parseConfiguredLawfulBasis(providerRow?.config);
      if (!configured) {
        return { skipped: true, reason: 'no_lawful_basis_configured', people: 0, emails: 0, phones: 0 };
      }
      const lawfulBasis = stampLawfulBasis(
        configured,
        `discovery-run:${args.runId}`,
        new Date().toISOString(),
      );
      const runPersonModelBudget = await resolveRunPersonContactModelBudget({
        prisma: deps.prisma,
        workspaceId: args.workspaceId,
        runId: args.runId,
      });
      const result = await discoverRunContactsCore(
        { prisma: deps.prisma, providers: deps.providers },
        {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          lawfulBasis,
          context,
          runPersonModelBudget,
          audit: {
            actorId: `discovery-run:${args.runId}`,
            actorKind: 'system',
            purpose: 'run_contact_materialization',
            correlationId: args.runId,
          },
        },
      );
      let emails = 0;
      let phones = 0;
      for (const contact of result.contacts) {
        for (const point of contact.contactPoints) {
          if (point.type === 'email') emails += 1;
          if (point.type === 'phone') phones += 1;
        }
      }

      let emailGuess: Record<string, number> | null = null;
      const company = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.canonicalCompany.findUnique({ where: { id: args.companyId }, select: { domain: true } }),
      );
      const emailGuessRow = await deps.prisma.dataProvider.findUnique({
        where: { key: 'email_guess' },
        select: { status: true },
      });
      if (emailGuessRow?.status === 'ENABLED' && company?.domain) {
        checkpoint('email_guess');
        const verifiers = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
          deps.providers.routeEmailVerification(tx as never),
        );
        const verifier = verifiers.find((entry) => entry.key === 'smtp_self');
        if (verifier) {
          const guess = await guessEmailsForRunCompany(
            { prisma: deps.prisma },
            {
              workspaceId: args.workspaceId,
              runId: args.runId,
              companyId: args.companyId,
              domain: company.domain,
              contacts: result.contacts.map((contact) => ({
                id: contact.id,
                fullName: contact.fullName,
                nameDerivedPendingReview: contact.nameDerivedPendingReview,
                contactPoints: contact.contactPoints.map((point) => ({
                  type: point.type,
                  value: point.value,
                  status: point.status,
                })),
              })),
              lawfulBasis,
              maxProbes: MAX_RUN_EMAIL_PROBES_PER_COMPANY,
              verifier,
            },
          );
          emailGuess = { ...guess };
          emails += guess.persisted;
        }
      }

      return {
        skipped: false,
        people: result.contacts.length,
        emails,
        phones,
        ...(emailGuess ? { emailGuess } : {}),
      };
        },
      );
    },

    /**
     * P1-10b：公司级邮箱富集（付费 finder 瀑布，计划 §2.3.4.7）。由子工作流在 contacts 阶段后
     * 仅对 fit=match 公司触发；本活动再做数据面守卫：
     *  - 无已配置凭据或 data_provider 全 DISABLED → 直接跳过（不触碰联系人、不写 attempt 账，
     *    避免 kill switch 期间给每个联系人刷 skipped_compliance 行）；
     *  - 无 lawful basis 配置（decision_maker.config，与联系人发现同一配置面）→ 跳过；
     *  - 每公司联系人数、finder 和验证调用次数上限见 execution-envelope.ts。
     */
    async enrichContactsForCompany(args: CompanyPipelineActivityInput, acceptedOnly = false): Promise<{
      skipped: boolean;
      reason?: string;
      tier?: 'A' | 'B';
      attempted?: number;
      costMicrousd?: number;
      operationRef?: string;
    }> {
      return withActivityHeartbeat(
        { stage: 'enrich_contacts', runId: args.runId, companyId: args.companyId },
        async (_activityCtx, checkpoint) => {
      const finders = resolveConfiguredFinderProviders();
      if (finders.length === 0) return { skipped: true, reason: 'no_configured_finder' };
      const enabled = await deps.prisma.dataProvider.findMany({
        where: { key: { in: finders.map((finder) => finder.key) }, status: 'ENABLED' },
        select: { key: true },
      });
      if (enabled.length === 0) return { skipped: true, reason: 'no_enabled_finder' };
      const providerRow = await deps.prisma.dataProvider.findUnique({
        where: { key: 'decision_maker' },
        select: { config: true },
      });
      const configured = parseConfiguredLawfulBasis(providerRow?.config);
      if (!configured) return { skipped: true, reason: 'no_lawful_basis_configured' };
      const lawfulBasis = stampLawfulBasis(
        configured,
        `discovery-run:${args.runId}`,
        new Date().toISOString(),
      );
      await requireRun(args);
      if (acceptedOnly) {
        const acceptedLead = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          const job = await tx.discoveryCompanyJob.findFirst({
            where: { runId: args.runId, canonicalCompanyId: args.companyId, stage: 'contacts' },
            select: { id: true },
          });
          if (!job) return null;
          return tx.lead.findFirst({
            where: {
              icpId: args.icpId,
              canonicalCompanyId: args.companyId,
              status: { in: ['QUALIFIED', 'CONTACTED', 'CONVERTED'] },
              decisions: { some: { action: 'accept' } },
            },
            select: { id: true },
          });
        });
        if (!acceptedLead) return { skipped: true, reason: 'no_accepted_lead' };
      }
      if (deps.contactEnrichmentSafety) {
        checkpoint('safety_enrich');
        const safety = await executeContactEnrichmentSafetyActivity(deps.contactEnrichmentSafety, {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          runId: args.runId,
          lawfulBasis,
        });
        if (safety.skipped) return { skipped: true, ...(safety.reason ? { reason: safety.reason } : {}) };
        if (typeof safety.costMicrousd === 'number' && safety.costMicrousd > 0) {
          await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            recordCompanyJobCostCents(tx as never, args, BigInt(Math.trunc(safety.costMicrousd!))),
          );
        }
        return {
          skipped: false,
          ...(safety.tier ? { tier: safety.tier } : {}),
          ...(safety.attempted === undefined ? {} : { attempted: safety.attempted }),
          ...(safety.costMicrousd === undefined ? {} : { costMicrousd: safety.costMicrousd }),
          ...(safety.operationRef ? { operationRef: safety.operationRef } : {}),
        };
      }
      return { skipped: true, reason: 'source_control_pending' };
        },
      );
    },
  };

  // P3 J02 W2：四个阶段活动在边界把异常换成带稳定 failure code 的 ApplicationFailure
  //（type 穿过 DiagnosticFailureConverter 的脱敏），workflow 据此写具体 last_error_code。
  return {
    ...activities,
    profileCompanyOnce: withClassifiedFailure(activities.profileCompanyOnce),
    fitCompanyOnce: withClassifiedFailure(activities.fitCompanyOnce),
    signalsCompanyOnce: withClassifiedFailure(activities.signalsCompanyOnce),
    contactsCompanyOnce: withClassifiedFailure(activities.contactsCompanyOnce),
    enrichContactsForCompany: withClassifiedFailure(activities.enrichContactsForCompany),
    // 独立活动名，旧 worker 不会把超出名额的请求按普通找邮执行。
    enrichAcceptedCompanyContacts: withClassifiedFailure((args: CompanyPipelineActivityInput) =>
      activities.enrichContactsForCompany(args, true)),
  };
}

export type Run2PipelineActivities = ReturnType<typeof createRun2PipelineActivities>;
