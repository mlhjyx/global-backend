import { loadRunIcp, runAllowsExternal } from '../discovery/run-icp-snapshot';
import { employeeRunStopped, recoveryScoringStopped } from '../discovery/employee-run-protection';
import { scoringBuyerRoleStatus } from '../discovery/buyer-role-scope';
import { verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { buyerRunId } from '../discovery/delivery-binding';
import { readProductRequirements } from '../icp/product-requirements';
import { setTimeout as delay } from 'node:timers/promises';
import { loadExcludedBuyerRoles } from '../enrichment/buyer-contact';
import { Context } from '@temporalio/activity';
import { CUSTOMER_COMMAND_VERSION, type CustomerCommand } from './customer-command';
import { CONTACT_PATH_LOOKUP_EVENT } from './understanding.constants';
import { loadDiscoveryOperationContext } from './customer-command.repository';
import type { LeadService } from '../lead/lead.service';
import { Prisma } from '@prisma/client';
import { currentStreamingGrant, recordStreamingL2Restriction, streamingL2Allowed } from './streaming-delivery';
import { PrismaService } from '../prisma/prisma.service';
import { isDuplicateBuyer, representativeLeadWhere } from '../lead/lead-query-hygiene';
import { scoreLead } from '../lead/scoring';
import { leadCandidateBatchRef, QUALIFICATION_RULE_VERSION } from '../lead/lead-qualified-snapshot';
import { RuleLike } from '../icp/rule-engine';
import {
  SanctionsScreeningService,
  storedScreeningBlocks,
} from '../sanctions/sanctions-screening.service';
import { qualifySanctionsExecutionKey, recordSanctionsEvidence } from '../sanctions/sanctions-evidence';
import {
  loadSanctionsReview, lockSanctionsReview, recordSanctionsHit, reviewStateForScreen,
} from '../sanctions/sanctions-review-store';
import { syntheticDiscoveryEntityIds } from '../discovery/evidence-license';
import {
  COMPANY_CONTACT_PROVIDER_KEY,
  companyContactObservation,
  contactPathAttempt,
  contactPathAttemptCooling,
  nextContactPathAttempt,
  persistCompanyContactPoints,
  reachableCompanyContactPoints,
  recordContactPathAttempt,
} from '../discovery/company-contact-points';
import { companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import { WebsiteProfileProvider } from '../discovery/providers/website-profile.provider';
import { targetCountryCodes } from '../discovery/search-localization';
import { readCompanyWebOrigins } from '../discovery/web-origin';
import type { ModelGateway } from '../model-gateway/model-gateway';
import { ExternalActionDeniedError } from '../model-gateway/providers/provider-output-error';
import type { RuntimeTelemetry } from '../model-runtime/types';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { artifactSubjectSkipReason } from '../tools/artifact-subject-denial';
import { BudgetExceededError } from '../tools/budget-store';
import type { ExecutionBroker, ToolContext, ToolResult } from '../tools/tool-contract';
import { ToolPolicyDenied } from '../tools/tool-policy-denied';
import { icpProductContext } from './discovery.activities';
import { loadCompanyContactChannelsByCompany, reachableChannelsForCompany } from '../discovery/company-channels';
import { loadPublishedNumberSummaries } from '../discovery/published-number-summary';
import {
  appendRunEvent,
  QUALIFICATION_BATCH_SCORED_EVENT,
} from '../discovery/run2/run-events';
import { loadEliminatedCompanyIdsForIcp } from './qualify-elimination-filter';

export interface QualifyRunInput {
  workspaceId: string;
  icpId: string;
  /**
   * 触发本次 qualify 的工作流 run id（qualifyWorkflow 以 workflowInfo().runId 传入）。
   * 用途：CandidateBatchCompleted 事件的 run 引用，以及 lead.score_detail.candidateBatchRef
   * 的批次前缀（QGO 提升时把候选批次证据带进 LeadQualified 快照）。
   * 缺省（直接调用活动的测试/工具路径）→ 批次引用记 `qualify:direct:<n>`，事件 run_ref=null。
   */
  runRef?: string;
  /**
   * 触发本次评分的 DiscoveryRun id（relay 从 QualifyRequested.payload.runId 透传）。
   * 仅当它确实是本 workspace 的 run 时，才按批追加 `qualification_batch_scored` run_event；
   * 手工/删除触发的重评分没有它，绝不伪造 run 级历史归属。
   */
  discoveryRunId?: string;
  /** Rejudge commands have a separate identity. Follow their causation for protection only. */
  sourceRejudgeId?: string;
}

export interface ContactPathLookupInput extends QualifyRunInput {
  companyIds: string[];
  executionContractVersion?: number;
  commandId?: string;
}

export interface ContactPathLookupBatchResult {
  attempted: number;
  found: number;
  rescored: number;
  skippedControlOrPolicy: number;
  stoppedByControlLimit: boolean;
}

const MAX_CONTACT_LOOKUP_BATCH_SIZE = 10;
const MAX_CONTACT_LOOKUP_OUTBOX_COMPANIES = 200;

function safeActivityHeartbeat(details: Record<string, unknown>): void {
  try {
    Context.current().heartbeat(details);
  } catch {
    // 非 Temporal 活动直接调用（如脚本/离线验证）无活动上下文，忽略心跳。
  }
}

/**
 * 判断错误是否属于「尚未真正发出抓取即被策略/预算/调用上限拦截」的控制类拒绝。
 * 这类错误绝不能写入 7 天联系路径重试冷却（E-98 / E-135 审查修正）。
 */
export function isNonFetchControlOrPolicyError(error: unknown): boolean {
  if (!error) return false;
  if (
    isExecutionControlError(error) ||
    error instanceof ToolPolicyDenied ||
    error instanceof BudgetExceededError ||
    error instanceof ExternalActionDeniedError ||
    Boolean(artifactSubjectSkipReason(error))
  ) {
    return true;
  }
  const errObj = error as { code?: unknown; name?: unknown };
  const code = typeof errObj.code === 'string' ? errObj.code.toUpperCase() : '';
  const name = typeof errObj.name === 'string' ? errObj.name : '';
  if (
    /^(BUDGET_|TOOL_POLICY_|POLICY_|EXECUTION_CONTROL|RATE_LIMIT|CALL_LIMIT|QUOTA_|DOMAIN_SUSPENDED|EXTERNAL_ACTION_DENIED)/u.test(
      code,
    ) ||
    name === 'ToolPolicyDenied' ||
    name === 'BudgetExceededError' ||
    name === 'ExternalActionDeniedError' ||
    name === 'ExecutionControlError'
  ) {
    return true;
  }
  return false;
}

function isRunWideControlLimitError(error: unknown): boolean {
  if (error instanceof BudgetExceededError || isExecutionControlError(error)) return true;
  const code = typeof (error as { code?: unknown } | null)?.code === 'string'
    ? String((error as { code?: unknown }).code).toUpperCase()
    : '';
  return /^(BUDGET_|CALL_LIMIT|QUOTA_|RATE_LIMIT)/u.test(code);
}

/**
 * 透明包装 broker：精确观测是否真正向网站发出了页面抓取请求（crawl4ai.fetch）。
 * 若调用在发出抓取前即被预算/上限/策略拦截（ToolPolicyDenied / BudgetExceededError / ExecutionControlError 等），
 * 绝不标记为已尝试，从而不污染 7 天重试冷却。
 */
function createFetchObservingBroker(
  broker: ExecutionBroker,
  onActualFetch: () => void,
  onControlOrPolicyDenial: (error: unknown) => void,
): ExecutionBroker {
  return {
    checkSourcePolicy: (toolId, targetUrl, purpose) =>
      broker.checkSourcePolicy(toolId, targetUrl, purpose),
    async invoke<I, O>(toolId: string, input: I, ctx: ToolContext): Promise<ToolResult<O>> {
      try {
        const result = await broker.invoke<I, O>(toolId, input, ctx);
        if (toolId === 'crawl4ai.fetch' || toolId === 'crawl4ai.render') {
          onActualFetch();
        }
        return result;
      } catch (error) {
        if (isNonFetchControlOrPolicyError(error)) {
          onControlOrPolicyDenial(error);
        } else if (toolId === 'crawl4ai.fetch' || toolId === 'crawl4ai.render') {
          // 目标站点本身网络错误/超时/4xx/5xx 属于已真实发出抓取。
          onActualFetch();
        }
        throw error;
      }
    },
  };
}

type CompanyRefreshInput = CustomerCommand & { deliveryPosition?: number; workspaceId: string; runId: string; icpId: string; companyId: string };
type CompanyRefreshMarker = 'streamingL2RunId' | 'companyPipelineRunId';

/** 只有本 workspace 可见的 DiscoveryRun 才接受 run 级评分留痕（外键不能拖垮整批评分）。 */
/** PR-06b：每批一条不可变评分快照；无 DiscoveryRun 时 no-op，按 batchRef 去重。 */
async function recordScoredBatch(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    icpId: string;
    discoveryRunId: string | null;
    batchNo: number;
    batchRef: string;
    items: Array<Record<string, unknown>>;
  },
): Promise<void> {
  if (!input.discoveryRunId) return;
  const alreadyRecorded = await tx.runEvent.findFirst({
    where: {
      runId: input.discoveryRunId,
      type: QUALIFICATION_BATCH_SCORED_EVENT,
      payload: { path: ['batchRef'], equals: input.batchRef },
    },
    select: { id: true },
  });
  if (alreadyRecorded) return;
  await appendRunEvent(tx as never, {
    workspaceId: input.workspaceId,
    runId: input.discoveryRunId,
    type: QUALIFICATION_BATCH_SCORED_EVENT,
    payload: {
      runRef: input.discoveryRunId,
      icpId: input.icpId,
      batchNo: input.batchNo,
      ruleVersion: QUALIFICATION_RULE_VERSION,
      scoredAt: new Date().toISOString(),
      batchRef: input.batchRef,
      items: input.items,
    },
  });
}

// A concurrent lead update invalidates a PostgreSQL REPEATABLE READ writer.
// Retry the whole uncommitted batch so both contact facts and the human decision
// are read again. Publish counts and advance the cursor only after commit.
async function scoreBatchTransaction<T>(prisma: PrismaService, workspaceId: string,
  score: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.withWorkspace(workspaceId, score, {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 10_000, timeout: 60_000,
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || attempt >= 3) throw error;
      // A concurrent registration can invalidate the snapshot while the run lock waits.
      const conflict = error.code === 'P2010' && (error.meta?.code === '40P01' || error.meta?.code === '40001');
      if (!conflict && !['P2034', 'P2002', 'P2025'].includes(error.code)) throw error;
      // The transaction has rolled back. Let the competing writers finish before
      // taking another snapshot, and stagger simultaneous scoring retries.
      const backoffMs = 60 * 2 ** (attempt - 1);
      await delay(backoffMs + Math.floor(Math.random() * backoffMs));
    }
  }
}

// The relay can reuse runRef for later refreshes of the same discovery run.
// Only retries of the same scheduled activity may consume its committed pages.
function scoringAttempt(args: QualifyRunInput): string | undefined {
  let info: Context['info'];
  try {
    info = Context.current().info;
  } catch {
    return undefined; // Direct, non-Temporal invocations have no retry identity.
  }
  return info.workflowExecution && JSON.stringify([info.workflowExecution.runId, info.activityId, args.icpId]);
}

type ScoredPage = {
  lastId: string;
  final: boolean;
  count: number;
  queues: Record<string, number>;
  needsContactCompanyIds?: string[];
};

const SCORE_STOPPED = 'score-stopped' as const;

async function scoringStopped(tx: Prisma.TransactionClient, args: QualifyRunInput, lock = false) {
  const { workspaceId, icpId, discoveryRunId, sourceRejudgeId } = args;
  if (discoveryRunId !== undefined) {
    if (sourceRejudgeId !== undefined) return true;
    return employeeRunStopped(tx, { workspaceId, icpId, runId: discoveryRunId }, lock);
  }
  return sourceRejudgeId !== undefined && recoveryScoringStopped(tx, { workspaceId, icpId, sourceRejudgeId }, lock);
}

function scoreOnce<T extends ScoredPage | { complete: true }>(
  prisma: PrismaService, args: QualifyRunInput, attempt: string | undefined,
  step: number | 'complete', write: (tx: Prisma.TransactionClient) => Promise<T | null>,
): Promise<T | null | typeof SCORE_STOPPED> {
  const { workspaceId } = args;
  return scoreBatchTransaction<T | null | typeof SCORE_STOPPED>(prisma, workspaceId, async (tx) => {
    const identity = attempt && { workspaceId, endpoint: 'qualify/score/v1', key: JSON.stringify([attempt, step]) };
    if (identity) {
      const receipt = await tx.idempotencyKey.findUnique({
        where: { workspaceId_endpoint_key: identity }, select: { response: true },
      });
      if (receipt) return (receipt.response as { result: T | null }).result;
    }
    // Check each new page, the final outbox and single-company refreshes under the
    // original run lock before taking any company or lead lock. Never receipt a refusal.
    if (await scoringStopped(tx, args, true)) return SCORE_STOPPED;
    const result = await write(tx);
    // This unique insert and the scoring/outbox writes share the same transaction.
    // A concurrent loser rolls back and rereads the winner in scoreBatchTransaction.
    if (identity) await tx.idempotencyKey.create({ data: { ...identity, response: { result } } });
    return result;
  });
}

/**
 * Qualify 处理链（PRD 5.6）：canonical 候选 → 确定性评分 → Lead + 四队列。
 * 幂等：lead 按 (workspace, icp, company) upsert，重跑刷新分数不重复建。
 */
export function createQualifyActivities(deps: {
  prisma: PrismaService;
  sanctionsScreening?: SanctionsScreeningService;
  leadService?: LeadService;
  broker?: ExecutionBroker;
  gateway?: ModelGateway;
  runtimeTelemetry?: RuntimeTelemetry;
  websiteProfile?: WebsiteProfileProvider;
}) {
  const scoring = {
    async scoreCandidates(args: QualifyRunInput & { batchSize?: number }, target?: {
      companyId: string; marker?: CompanyRefreshMarker;
    }): Promise<{
      scored: number;
      queues: Record<string, number>;
      needsContactCompanyIds: string[];
    }> {
      const companyId = target?.companyId;
      const batchSize = args.batchSize ?? 100;
      const attempt = companyId ? undefined : scoringAttempt(args);
      // Only an uncommitted, admitted page needs the profile. A late retry can
      // read its receipts even if the original profile has since been withdrawn.
      const loadProfile = async (tx: Prisma.TransactionClient) => {
        const icp = args.discoveryRunId
          ? await loadRunIcp(tx, { workspaceId: args.workspaceId, icpId: args.icpId, runId: args.discoveryRunId })
          : await tx.icpDefinition.findUnique({
            where: { id: args.icpId },
            include: { rules: true, roles: true },
          });
        if (!icp) throw new Error(`icp ${args.icpId} not found`);
        if (!args.discoveryRunId && icp.status !== 'ACTIVE') throw new Error(`icp is ${icp.status}; qualify requires ACTIVE`);
        const icpAttrs =
          icp.companyAttributes && typeof icp.companyAttributes === 'object' && !Array.isArray(icp.companyAttributes)
            ? (icp.companyAttributes as Record<string, unknown>)
            : {};
        const run = args.discoveryRunId ? await tx.discoveryRun.findUnique({
          where: { id: args.discoveryRunId, workspaceId: args.workspaceId, icpId: args.icpId },
          select: { id: true, stats: true, companyJobs: { take: 1, select: { id: true } } },
        }) : null;
        // 流式任务即使召回为空也不得回退到整个空间。手工重评和没有任务行的旧流程沿用原范围。
        if (args.discoveryRunId && !run) throw new Error('QUALIFY_RUN_SCOPE_MISMATCH');
        const streaming = run?.stats && typeof run.stats === 'object' && 'streaming' in run.stats;
        return {
          icpAttributes: icpAttrs,
          requiresSpecification: readProductRequirements(icpAttrs).length > 0,
          icpForScoring: {
            rules: icp.rules.map(
              (r): RuleLike => ({
                id: r.id,
                kind: r.kind as RuleLike['kind'],
                field: r.field,
                operator: r.operator,
                value: r.value,
                weight: r.weight,
              }),
            ),
            triggerSignals: Array.isArray(icp.triggerSignals) ? (icp.triggerSignals as string[]) : [],
            committeeRoles: icp.roles.map((r) => ({ role: r.role, title: r.title })),
            strictSizeGate: icpAttrs.strict_size_gate === true || icpAttrs.hard_size_gate === true,
          },
          discoveryRunId: run?.id ?? null,
          fromJobs: !!streaming || !!run?.companyJobs.length,
        };
      };
      let profile: Awaited<ReturnType<typeof loadProfile>> | undefined;

      // 第五门：每 qualify run 重建一次制裁索引（worker 长驻进程与每日名单刷新间保持新鲜；
      // DISABLED 时空索引→screen 恒 not_screened→no-op，不阻断）。
      if (!companyId) await deps.sanctionsScreening?.rebuildIndex().catch(() => undefined);

      // ch08 §3.1.12 制裁陈旧门：名单年龄超阈值时不得自动放行。
      //  - stale（>SANCTIONS_LIST_MAX_AGE_DAYS 或任一源 FAILED）：不产 recommended（降 needs_review）；
      //  - blocked（>SANCTIONS_LIST_BLOCK_AGE_DAYS 或源从未刷新）：本批全部 sanctioned_hold（禁联优先）。
      // 无 ENABLED 源 → active=false，维持现行 fail-open 行为。
      const freshness =
        typeof deps.sanctionsScreening?.listFreshness === 'function'
          ? await deps.sanctionsScreening.listFreshness()
          : undefined;

      let cursor: string | undefined;
      let scored = 0;
      let batchNo = 0;
      const queues: Record<string, number> = {
        recommended: 0,
        needs_review: 0,
        rejected: 0,
        suppressed: 0,
        sanctions_hold: 0,
      };
      const needsContactCompanyIds = new Set<string>();
      for (;;) {
        const page = await scoreOnce<ScoredPage>(deps.prisma, args, attempt, batchNo, async (tx) => {
          profile ??= await loadProfile(tx);
          const { icpForScoring, discoveryRunId, fromJobs, icpAttributes, requiresSpecification } = profile;
          // Job rows can outlive a removed company. Page over surviving companies only.
          const jobs = !companyId && fromJobs && discoveryRunId
            ? await tx.$queryRaw<Array<{ id: string }>>`
                SELECT j.canonical_company_id AS id
                FROM discovery_company_job j
                JOIN canonical_company c ON c.workspace_id = j.workspace_id AND c.id = j.canonical_company_id
                WHERE j.workspace_id = ${args.workspaceId}::uuid AND j.run_id = ${discoveryRunId}::uuid
                  ${cursor ? Prisma.sql`AND j.canonical_company_id > ${cursor}::uuid` : Prisma.empty}
                ORDER BY j.canonical_company_id LIMIT ${batchSize}`
            : null;
          if (jobs?.length === 0) return null;
          const pageIds = jobs ? { in: jobs.map(job => job.id) } : cursor ? { gt: cursor } : undefined;
          const companies = await tx.canonicalCompany.findMany({
            take: batchSize,
            where: { id: companyId ?? pageIds },
            orderBy: { id: 'asc' },
            include: {
              contacts: { include: { contactPoints: true } },
              // 评分规则 v3：公司级联系路径（BI-14 company_contact_point）进可达性。只读 VALID / UNVERIFIED
              //（INVALID 不是渠道）；禁联不是状态，在下面读时过滤（设计 §4.5）。
              companyContactPoints: {
                where: { status: { in: ['VALID', 'UNVERIFIED'] } },
                select: { kind: true, value: true, status: true },
              },
            },
          });
          if (!companies.length) return null;
          // QGO 步 10：本批的候选批次引用与候选清单（CandidateBatchCompleted 事件载荷 +
          // 写进每条 lead 的 score_detail.candidateBatchRef，供提升 QGO 时回溯证据批次）。
          const batchRef = `qualify:${args.runRef ?? 'direct'}:${batchNo}`;
          const batchCandidates: Array<{
            lead_id: string | null;
            canonical_company_id: string;
            queue: string;
            fit_verdict: string | null;
            total_score: number | null;
          }> = [];
          const batchQueues: Record<string, number> = {
            recommended: 0,
            needs_review: 0,
            rejected: 0,
            suppressed: 0,
            sanctions_hold: 0,
          };
          const batchNeedsContact: string[] = [];
          // PR-06b：本批的不可变评分快照（只有 run 触发的评分才写入 run_event）。
          const batchScoredItems: Array<Record<string, unknown>> = [];
          // 一批一次：公司 / 域名禁联事实，用于联系路径的读时过滤（公司被禁联 → 无点；被禁联域名覆盖的点剔除）。
          const suppressionRows = await tx.suppressionRecord.findMany({
            where: { type: { in: ['domain', 'company_name', 'phone', 'whatsapp'] }, revokedAt: null },
            select: { type: true, value: true },
          });
          const suppressions = suppressionRows.filter((row) => row.type === 'domain' || row.type === 'company_name');
          const channelsByCompany = await loadCompanyContactChannelsByCompany(
            tx,
            companies.map((company) => company.id),
          );
          const evidenceEntityOwners = new Map<string, string>();
          for (const company of companies) {
            evidenceEntityOwners.set(company.id, company.id);
            for (const contact of company.contacts) evidenceEntityOwners.set(contact.id, company.id);
          }
          const evidenceRows = await tx.fieldEvidence.findMany({
            where: { entityId: { in: [...evidenceEntityOwners.keys()] } },
            select: { entityId: true, providerKey: true, license: true },
          });
          const quarantinedEntityIds = syntheticDiscoveryEntityIds(evidenceRows);
          const quarantinedCompanyIds = new Set(
            [...quarantinedEntityIds]
              .map((entityId) => evidenceEntityOwners.get(entityId))
              .filter((companyId): companyId is string => companyId !== undefined),
          );
          const scoredCompanies = companies.filter((company) => !quarantinedCompanyIds.has(company.id));
          const excludedRoles = await loadExcludedBuyerRoles(tx, args.workspaceId, scoredCompanies.flatMap(c => c.contacts));
          // 第五门制裁筛查（召回优先，内存索引）先对整批算完：这次没有命中的公司，要一次读出库里的命中。
          const screens = new Map(
            scoredCompanies.map((company) => [company.id, deps.sanctionsScreening?.screen(company.name, company.country)]),
          );
          // (q) 这次 live 无命中（clear / not_screened / 未接筛查服务）的公司，库里若还留着未清白的命中，
          // accept 与周报导出照拦（复审 #1 的跨进程兜底），队列要与之一致：lead 进 sanctions_hold，等人在
          // 复核端点清白。qualify 不改写记录——命中只由人关闭（#665 复审：自动改写在索引覆盖不全时会误放）。
          // 批首读一次：同一批里若复核人刚清白了某家，这一批仍可能把它的 lead 写回 sanctions_hold，
          // 下次 qualify 读到已清白就回落；方向只会多拦（accept 读库里的最新复核态，照常放行）。
          const unmatchedIds = scoredCompanies
            .filter((company) => screens.get(company.id)?.status !== 'potential_match')
            .map((company) => company.id);
          const storedHits = unmatchedIds.length
            ? await tx.sanctionsScreeningResult.findMany({
                where: { workspaceId: args.workspaceId, canonicalCompanyId: { in: unmatchedIds }, status: 'potential_match' },
                select: { canonicalCompanyId: true, status: true, reviewState: true },
              })
            : [];
          const storedHitByCompany = new Map(storedHits.map((row) => [row.canonicalCompanyId, row]));
          const heldCompanyIds = new Set(storedHits.filter(storedScreeningBlocks).map((row) => row.canonicalCompanyId));
          const publishedNumberSummaries = await loadPublishedNumberSummaries(
            tx, args.workspaceId, freshness?.blocked ? [] : scoredCompanies, suppressionRows, heldCompanyIds,
          );
          const eliminatedCompanyIds = await loadEliminatedCompanyIdsForIcp(
            tx,
            args.workspaceId,
            args.icpId,
            scoredCompanies.map((company) => company.id),
          );
          for (const c of scoredCompanies) {
            // 该 (icpId, company) 的既有 Lead——资格门① 写在这里（fitVerdict/fitReasons），是 CandidateAssessment。
            // 权威 Fit 来自**本 ICP 的 Lead**（不再读 canonical，那是「上一个判定该公司的 ICP」的值 → 串 ICP 的根 bug）。
            const existing = await tx.lead.findUnique({
              where: {
                workspaceId_icpId_canonicalCompanyId: {
                  workspaceId: args.workspaceId,
                  icpId: args.icpId,
                  canonicalCompanyId: c.id,
                },
              },
              // 一条 reject 裁决作证人工拒绝（有界：只探一条），判据与 API 的 queueBasis=human_reject 相同。
              select: {
                id: true,
                status: true,
                queue: true,
                version: true,
                fitVerdict: true,
                fitReasons: true,
                scoreDetail: true,
                decisions: { where: { action: 'reject' }, select: { id: true }, take: 1 },
              },
            });
            // Run 2.0 预筛淘汰、快扫/深判 mismatch、L0 门控拦截或 NOT_FIT 判定未建 Lead 的公司，
            // 评分阶段绝不得把它们复活进 needs_review。
            if (isDuplicateBuyer(existing?.fitReasons, existing?.status)) continue;
            if (existing === null && (companyId || eliminatedCompanyIds.has(c.id))) continue;
            if (target?.marker && existing?.scoreDetail && typeof existing.scoreDetail === 'object' &&
                !Array.isArray(existing.scoreDetail) && existing.scoreDetail[target.marker] === args.discoveryRunId) continue;
            // A non-streaming rejudge has no new product evidence. Its match
            // cannot promote the lead or enqueue an independent contact lookup.
            const reasons = existing?.fitReasons;
            const boundToRun = reasons && typeof reasons === 'object' && !Array.isArray(reasons) &&
              (Object.hasOwn(reasons, 'buyerRunId') || Object.hasOwn(reasons, 'buyerVerification'));
            const unverified = (requiresSpecification || boundToRun) && existing?.fitVerdict === 'match' &&
              (!buyerRunId(reasons) || !reasons || typeof reasons !== 'object' || Array.isArray(reasons) ||
                !verifiedBuyerProofFor(reasons.buyerVerification, icpAttributes));
            const authoritativeFit = (unverified ? 'weak' : existing?.fitVerdict ?? null) as 'match' | 'weak' | 'mismatch' | null;

            // 第五门：这次命中且未被人工清 → sanctionsHold（queue 强制 sanctions_hold）。这次没有命中时，
            // 与 accept 同一条规则：库里的命中未被清白就 hold（storedScreeningBlocks），否则不 hold。
            const screen = screens.get(c.id);
            let sanctionsHold = storedScreeningBlocks(storedHitByCompany.get(c.id));
            let screenReviewState: ReturnType<typeof reviewStateForScreen> = 'open';
            let hadBlockingReview = false;
            if (screen?.status === 'potential_match') {
              await lockSanctionsReview(tx, args.workspaceId, c.id);
              const prior = await loadSanctionsReview(tx, args.workspaceId, c.id);
              screenReviewState = reviewStateForScreen(prior, screen);
              hadBlockingReview = storedScreeningBlocks(prior);
              sanctionsHold = screenReviewState !== 'cleared_false_positive';
            }

            const result = scoreLead(
              {
                name: c.name,
                domain: c.domain,
                country: c.country,
                industry: c.industry,
                employeeCount: c.employeeCount,
                revenueUsd: c.revenueUsd,
                attributes: c.attributes as Record<string, unknown> | null,
                status: c.status,
                contacts: mapContactsForScoring(c.contacts, excludedRoles),
                companyContactPoints: reachableCompanyContactPoints(c.companyContactPoints, suppressions, c, channelsByCompany.get(c.id)).map(
                  (p) => ({ kind: p.kind, status: p.status }),
                ),
                companyContactChannels: reachableChannelsForCompany(channelsByCompany, c, suppressions),
                publishedNumberSummary: sanctionsHold ? undefined : publishedNumberSummaries.get(c.id),
              },
              icpForScoring,
              // ICP 资格门（LLM 四门）作为权威 Fit 传入：只覆盖 Fit 维，队列归属由六维总分 +
              // Reachability 硬底决定（此前 match 直接盖整个队列 → 推荐里大半联系不上）。
              {
                discoveryRunId, authoritativeFit, fitReasons: existing?.fitReasons, sanctionsHold,
                buyerRoleStatus: scoringBuyerRoleStatus(icpAttributes, {
                  workspaceId: args.workspaceId, icpId: args.icpId, companyId: c.id, domain: c.domain,
                }, existing?.fitReasons),
              },
            );
            // ch08 §3.1.12：陈旧名单不得自动放行——熔断档全进 sanctions_hold（禁联优先级更高，保留，
            // suppressed 是更强的法律状态）；降级档不得进 recommended。
            const queue = applySanctionsFreshnessToQueue(result.queue, freshness);
            const status =
              queue === 'suppressed' ? 'SUPPRESSED' : queue === 'rejected' ? 'REJECTED' : 'REVIEW';
            // ruleVersion：这次计分用的规则版本。LeadQualified 快照读它，而不是决策时的代码常量——
            // 规则升级后没有重评的 lead 仍如实标注旧版本（W5-f）。
            const scoreDetail = {
              ...result.detail,
              fitVerdict: authoritativeFit,
              ruleVersion: QUALIFICATION_RULE_VERSION,
              ...(target?.marker ? { [target.marker]: args.discoveryRunId } : {}),
              candidateBatchRef: companyId ? leadCandidateBatchRef(existing?.scoreDetail) : batchRef,
              // ch08 §3.1.12：名单新鲜度审计痕迹（仅筛查门启用时记录）。
              ...(freshness?.active
                ? {
                    sanctionsListStale: freshness.stale,
                    sanctionsListAgeDays: freshness.ageDays,
                  }
                : {}),
            };
            // 人工已裁决（QUALIFIED/REJECTED via decision/CONTACTED+）的 Lead 不被重评覆盖状态。
            // 评分自己也写 REJECTED，所以 REJECTED 只在有 reject 裁决时才算人工终态；评分写的 REJECTED
            // 仍由重评分决定。
            const humanFinal =
              existing !== null &&
              (['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(existing.status) ||
                (existing.status === 'REJECTED' && existing.decisions.length > 0));
            // scored_at：这条 lead 的队列从此由评分决定（fit 门预置结束）。API 的 scored/queueBasis 与
            // LeadQualified 快照的 scored_at 读它。
            const scoredAt = new Date();
            // 评分只写 scores/queue/status —— **绝不覆盖 fitVerdict/fitReasons**（那是资格门① 的产物）。
            const scoreFields = {
              totalScore: result.totalScore,
              scores: result.scores as unknown as Prisma.InputJsonValue,
              scoreDetail: scoreDetail as unknown as Prisma.InputJsonValue,
              scoredAt,
            };
            const finalQueue = sanctionsHold && queue === 'sanctions_hold' && existing?.queue !== 'suppressed'
              ? { queue }
              : {};
            const scoredLead = existing
              ? await tx.lead.update({
                  where: { id: existing.id, version: existing.version },
                  data: { ...scoreFields, ...(humanFinal ? finalQueue : { status, queue }), version: { increment: 1 } },
                  select: { id: true },
                })
              : await tx.lead.create({
                  data: { workspaceId: args.workspaceId, icpId: args.icpId, canonicalCompanyId: c.id,
                    ...scoreFields, status, queue },
                  select: { id: true },
                });
            if (screen && screen.status !== 'not_screened') {
              const recorded = await recordSanctionsEvidence(tx, {
                workspaceId: args.workspaceId,
                executionKey: qualifySanctionsExecutionKey(scoredLead.id, c.version, screen),
                leadId: scoredLead.id,
                canonicalCompanyId: c.id,
                companyVersion: c.version,
              }, screen);
              if (screen.status === 'potential_match' && (recorded || !hadBlockingReview)) {
                await recordSanctionsHit(tx, args.workspaceId, c, screen, screenReviewState, freshness?.ageDays ?? null);
              }
            }
            batchQueues[queue] = (batchQueues[queue] ?? 0) + 1;
            // Streaming delivery already owns enrichment, including retries. Do not dispatch a
            // second, independently budgeted contact workflow during the later scoring pass.
            const streamingBuyer = existing?.fitReasons && typeof existing.fitReasons === 'object' &&
              !Array.isArray(existing.fitReasons) && Object.hasOwn(existing.fitReasons, 'buyerRunId');
            if (!humanFinal && !streamingBuyer && authoritativeFit === 'match' && result.needsContactLookup === true && c.domain) {
              batchNeedsContact.push(c.id);
            }
            batchCandidates.push({
              lead_id: scoredLead.id,
              canonical_company_id: c.id,
              queue,
              fit_verdict: authoritativeFit,
              total_score: result.totalScore,
            });
            batchScoredItems.push({
              companyId: c.id,
              leadId: batchCandidates[batchCandidates.length - 1]!.lead_id,
              totalScore: result.totalScore,
              scores: result.scores,
              queue,
              fitVerdict: authoritativeFit,
              ruleVersion: QUALIFICATION_RULE_VERSION,
              candidateBatchRef: batchRef,
              scoredAt: scoredAt.toISOString(),
            });
          }
          const pageResult = {
            lastId: companies[companies.length - 1].id,
            final: Boolean(companyId) || companies.length < batchSize,
            count: batchCandidates.length,
            queues: batchQueues,
            needsContactCompanyIds: batchNeedsContact,
          };
          if (companyId) return pageResult;
          // 每 run 每批一条（设计 2026-11-08 QGO §4.2）：批次产出与判定分布进 outbox，
          // 与 lead upsert 同事务（at-least-once 由事件幂等消费吸收）。载荷无个人数据。
          await tx.outboxEvent.create({
            data: {
              workspaceId: args.workspaceId,
              eventType: 'CandidateBatchCompleted',
              aggregateType: 'QualifyRun',
              aggregateId: args.icpId,
              payload: {
                run_ref: args.runRef ?? null,
                icp_id: args.icpId,
                batch_no: batchNo,
                batch_ref: batchRef,
                scored: batchCandidates.length,
                queues: batchQueues,
                candidates: batchCandidates,
              } as unknown as Prisma.InputJsonValue,
            },
          });
          // PR-06b：run 触发的评分每批写一条不可变快照（无 run / 重试重复时 no-op）。
          await recordScoredBatch(tx, {
            workspaceId: args.workspaceId,
            icpId: args.icpId,
            discoveryRunId,
            batchNo,
            batchRef,
            items: batchScoredItems,
          });
          return pageResult;
        });
        if (page === SCORE_STOPPED) return { scored, queues, needsContactCompanyIds: [] };
        if (!page) break;
        scored += page.count;
        for (const [queue, count] of Object.entries(page.queues)) queues[queue] = (queues[queue] ?? 0) + count;
        for (const id of page.needsContactCompanyIds ?? []) needsContactCompanyIds.add(id);
        if (page.final) break;
        batchNo += 1;
        cursor = page.lastId;
      }
      if (companyId) return { scored, queues, needsContactCompanyIds: [...needsContactCompanyIds] };
      const completion = await scoreOnce<{ complete: true }>(deps.prisma, args, attempt, 'complete', async (tx) => {
        await tx.outboxEvent.create({
          data: {
            workspaceId: args.workspaceId,
            eventType: 'LeadsScored',
            aggregateType: 'ICP',
            aggregateId: args.icpId,
            payload: { scored, queues } as Prisma.InputJsonValue,
          },
        });
        // ch08 §3.1.12：名单陈旧 → 每次 qualify run 一条告警事件（SaaS 侧站内通知 + 运营台
        // 由 sanctions_hold 队列计数兜底；本事件供 ops/审计看到「为什么全批被 hold」）。
        if (freshness?.stale) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: args.workspaceId,
              eventType: 'SanctionsListStale',
              aggregateType: 'ICP',
              aggregateId: args.icpId,
              payload: {
                icpId: args.icpId,
                reason: freshness.reason,
                ageDays: freshness.ageDays,
                maxAgeDays: freshness.maxAgeDays,
                blockAgeDays: freshness.blockAgeDays,
                blocked: freshness.blocked,
                sources: freshness.sources,
              } as unknown as Prisma.InputJsonValue,
            },
          });
        }
        if (needsContactCompanyIds.size > 0) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: args.workspaceId,
              eventType: CONTACT_PATH_LOOKUP_EVENT,
              schemaVersion: CUSTOMER_COMMAND_VERSION,
              aggregateType: 'ICP',
              aggregateId: args.icpId,
              payload: {
                workspaceId: args.workspaceId,
                icpId: args.icpId,
                companyIds: [...needsContactCompanyIds].slice(0, MAX_CONTACT_LOOKUP_OUTBOX_COMPANIES),
                ...(args.discoveryRunId ? { discoveryRunId: args.discoveryRunId } : {}),
                ...(args.runRef ? { runRef: args.runRef } : {}),
              } as unknown as Prisma.InputJsonValue,
            },
          });
        }
        return { complete: true };
      });
      return { scored, queues, needsContactCompanyIds: completion === SCORE_STOPPED ? [] : [...needsContactCompanyIds] };
    },
  };

  /**
   * E-135：高分无渠道公司留在 needs_review（带 NEEDS_CONTACT_LOOKUP 原因码）后，由独立后台工作流
   * `contactPathLookupWorkflow` 分批自动尝试官网公开联系路径查找；找到公司级联系路径后经既有单公司重评
   * 路径重评该线索（达标即可升入 recommended）。
   *  - 每批上限 10 家，每家前后发送 Temporal 心跳；
   *  - 使用独立预算/调用计数 runId（不与已耗尽的 discoveryRunId 冲突）；
   *  - 严格遵守禁联、制裁隔离、DSR 撤权和 7 天重试冷却（官网确认变化时按 E-98 允许立即重试一次）；
   *  - 只有真正发出了抓取才写入 7 天冷却；调用上限、预算、策略拒绝等未真正抓取的错误绝不记冷却。
   */
  async function lookupMissingContactsForQualifiedLeads(
    args: ContactPathLookupInput,
  ): Promise<ContactPathLookupBatchResult> {
    const uniqueIds = [...new Set(args.companyIds)]
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .slice(0, MAX_CONTACT_LOOKUP_BATCH_SIZE);
    if (!args.discoveryRunId || uniqueIds.length === 0) {
      return { attempted: 0, found: 0, rescored: 0, skippedControlOrPolicy: 0, stoppedByControlLimit: false };
    }

    if (!deps.websiteProfile && !(deps.broker && deps.gateway)) {
      return { attempted: 0, found: 0, rescored: 0, skippedControlOrPolicy: 0, stoppedByControlLimit: false };
    }

    const setup = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
      if (await scoringStopped(tx, args)) return { stopped: true } as const;
      const contactSource = deps.websiteProfile
        ? { status: 'ENABLED' }
        : await tx.dataProvider.findUnique({
            where: { key: COMPANY_CONTACT_PROVIDER_KEY },
            select: { status: true },
          });
      if (contactSource?.status !== 'ENABLED') return null;
      if (!args.discoveryRunId) return null;
      const icp = await loadRunIcp(tx, { workspaceId: args.workspaceId, icpId: args.icpId, runId: args.discoveryRunId });
      return {
        icpContext: icpProductContext(icp?.companyAttributes),
        icpHomeCountry: targetCountryCodes({ filters: { country: icp?.targetMarkets } })[0] ?? '',
      };
    });
    if (setup && 'stopped' in setup) {
      return { attempted: 0, found: 0, rescored: 0, skippedControlOrPolicy: 1, stoppedByControlLimit: true };
    }
    if (!setup) {
      return { attempted: 0, found: 0, rescored: 0, skippedControlOrPolicy: 0, stoppedByControlLimit: false };
    }

    const runSince = new Date();
    const lookupRunId = `qualify-contact:${args.icpId}:${args.commandId ?? args.runRef ?? 'direct'}`;
    let attempted = 0;
    let found = 0;
    let rescored = 0;
    let skippedControlOrPolicy = 0;
    let stoppedByControlLimit = false;
    const authorizeCompany = (companyId: string) => () =>
      deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        if (!args.discoveryRunId) return false;
        if (!await runAllowsExternal(tx, args.workspaceId, args.discoveryRunId)) return false;
        const source = await tx.dataProvider.findUnique({ where: { key: COMPANY_CONTACT_PROVIDER_KEY }, select: { status: true } });
        return source?.status === 'ENABLED' && companyMayUseExternalProcessing(tx, args.workspaceId, companyId);
      });

    for (let index = 0; index < uniqueIds.length; index += 1) {
      const targetCompanyId = uniqueIds[index]!;
      safeActivityHeartbeat({
        stage: 'start',
        index,
        total: uniqueIds.length,
        companyId: targetCompanyId,
      });
      const candidate = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        if (!(await companyMayUseExternalProcessing(tx, args.workspaceId, targetCompanyId))) {
          return null;
        }
        const sanctionsRow = await tx.sanctionsScreeningResult.findUnique({
          where: {
            workspaceId_canonicalCompanyId: {
              workspaceId: args.workspaceId,
              canonicalCompanyId: targetCompanyId,
            },
          },
          select: { status: true, reviewState: true },
        });
        if (storedScreeningBlocks(sanctionsRow ?? undefined)) return null;
        const company = await tx.canonicalCompany.findFirst({
          where: { id: targetCompanyId, workspaceId: args.workspaceId, status: { not: 'SUPPRESSED' } },
          select: { id: true, domain: true, country: true, attributes: true },
        });
        if (!company?.domain) return null;
        const priorAttempt = contactPathAttempt(company.attributes);
        if (contactPathAttemptCooling(priorAttempt, runSince)) return null;
        return { company, priorAttempt };
      });
      if (!candidate) continue;

      const homeCountry =
        targetCountryCodes({ filters: { country: candidate.company.country } })[0] ?? setup.icpHomeCountry;
      let actualFetchPerformed = false;
      let deniedByControlOrPolicy: unknown = null;
      const provider =
        deps.websiteProfile ??
        new WebsiteProfileProvider({
          gateway: deps.gateway!,
          broker: createFetchObservingBroker(
            deps.broker!,
            () => {
              actualFetchPerformed = true;
            },
            (err) => {
              deniedByControlOrPolicy = err;
            },
          ),
          runtimeTelemetry: deps.runtimeTelemetry,
        });

      let profile: Awaited<ReturnType<WebsiteProfileProvider['profile']>> = null;
      // Do not hold a run lock across provider I/O. The callback below rechecks
      // the original run before each external request, including model calls.
      if (await deps.prisma.withWorkspace(args.workspaceId, tx => scoringStopped(tx, args))) {
        skippedControlOrPolicy += 1;
        stoppedByControlLimit = true;
        break;
      }
      try {
        profile = await provider.profile(
          {
            domain: candidate.company.domain!,
            homeCountry,
            icpContext: setup.icpContext,
            contactPaths: true,
            webOrigins: readCompanyWebOrigins(candidate.company.attributes),
            webOriginPrisma: deps.prisma,
          },
          {
            workspaceId: args.workspaceId,
            runId: lookupRunId,
            correlationId: `qualify-needs-contact:${args.icpId}:${targetCompanyId}`,
            authorizeExternalAction: authorizeCompany(targetCompanyId),
            artifactSubject: { subjectType: 'company', subjectId: targetCompanyId },
          },
        );
        // 注入桩 provider 不经过 broker 代理：返回非空结果或无拒绝的空结果代表真实完成了抓取尝试。
        if (deps.websiteProfile) {
          actualFetchPerformed = true;
        }
      } catch (error) {
        if (isNonFetchControlOrPolicyError(error)) {
          deniedByControlOrPolicy = error;
          if (!actualFetchPerformed) {
            skippedControlOrPolicy += 1;
            if (isRunWideControlLimitError(error)) {
              stoppedByControlLimit = true;
              break;
            }
            continue;
          }
        } else if (deps.websiteProfile) {
          // 目标站点网络/抓取失败属于真实发出过抓取。
          actualFetchPerformed = true;
        }
        profile = null;
      }

      if (!actualFetchPerformed) {
        if (deniedByControlOrPolicy) {
          skippedControlOrPolicy += 1;
          if (isRunWideControlLimitError(deniedByControlOrPolicy)) {
            stoppedByControlLimit = true;
            break;
          }
        }
        continue;
      }

      attempted += 1;
      const observedAt = new Date();
      const nextAttempt = nextContactPathAttempt(candidate.priorAttempt, observedAt, runSince);
      const written = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        let count = 0;
        if (profile?.contactPaths) {
          const persisted = await persistCompanyContactPoints(tx, {
            workspaceId: args.workspaceId,
            companyId: targetCompanyId,
            observation: companyContactObservation(profile.contactPaths),
            seenAt: observedAt,
          });
          count = persisted?.written ?? 0;
        }
        await recordContactPathAttempt(tx, {
          workspaceId: args.workspaceId,
          companyId: targetCompanyId,
          attempt: nextAttempt,
        });
        return count;
      });
      if (written > 0) {
        found += 1;
        // A late response still owns its observation and cooldown. A new score
        // needs a separate admission even when the response already committed.
        const result = await scoring.scoreCandidates(
          {
            workspaceId: args.workspaceId,
            icpId: args.icpId,
            runRef: args.runRef,
            discoveryRunId: args.discoveryRunId,
          },
          { companyId: targetCompanyId },
        );
        rescored += result.scored;
      }
      safeActivityHeartbeat({
        stage: 'done',
        index: index + 1,
        total: uniqueIds.length,
        companyId: targetCompanyId,
        written,
      });
    }

    return { attempted, found, rescored, skippedControlOrPolicy, stoppedByControlLimit };
  }

  async function refreshCompanyLead(args: CompanyRefreshInput, marker: CompanyRefreshMarker) {
    const streaming = marker === 'streamingL2RunId';
    await loadDiscoveryOperationContext(deps.prisma, args, { requireSnapshotMatch: !streaming });
    const verified = streaming && args.deliveryPosition !== undefined;
    const restricted = async () => {
      const skipped = 'REFRESH_NOT_AUTHORIZED';
      await deps.prisma.withWorkspace(args.workspaceId, tx => recordStreamingL2Restriction(tx, args, skipped));
      return { skipped };
    };
    if (verified && !await currentStreamingGrant(deps.prisma, args)) return restricted();
    const lead = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
      if (await employeeRunStopped(tx, args)) return null;
      if (verified && !await streamingL2Allowed(tx, args, 'refresh')) return null;
      const job = await tx.discoveryCompanyJob.findFirst({
        where: {
          runId: args.runId, canonicalCompanyId: args.companyId,
          ...(streaming ? { streamingL2ContactsCreated: { not: null } } : { stage: 'contacts' }),
        },
        select: { id: true },
      });
      return job ? tx.lead.findFirst({
        where: { AND: representativeLeadWhere(), icpId: args.icpId, canonicalCompanyId: args.companyId }, select: { id: true },
      }) : null;
    });
    if (!lead) return verified ? restricted() : undefined;
    await scoring.scoreCandidates({ ...args, discoveryRunId: args.runId }, { companyId: args.companyId, marker });
    if (await deps.prisma.withWorkspace(args.workspaceId, tx => employeeRunStopped(tx, args))) {
      return verified ? restricted() : undefined;
    }
    if (!deps.leadService) throw new Error('L2_LEAD_SERVICE_REQUIRED');
    if (verified && !await currentStreamingGrant(deps.prisma, args)) return restricted();
    await deps.leadService.refreshAcceptedContacts(args.workspaceId, lead.id, args.runId);
  }
  return {
    scoreCandidates: (args: QualifyRunInput & { batchSize?: number }) => scoring.scoreCandidates(args),
    lookupMissingContactsForQualifiedLeads,
    refreshStreamingL2Lead: (args: CompanyRefreshInput) => refreshCompanyLead(args, 'streamingL2RunId'),
    refreshCompanyPipelineLead: (args: CompanyRefreshInput) => refreshCompanyLead(args, 'companyPipelineRunId'),
  };
}

export type QualifyActivities = ReturnType<typeof createQualifyActivities>;

function mapContactsForScoring(
  contacts: ReadonlyArray<{
    id: string;
    affiliationStatus: string | null;
    roleStatus: string;
    department: string | null;
    buyingRole: string | null;
    title: string | null;
    seniority: string | null;
    contactPoints: ReadonlyArray<{
      type: string;
      status: string;
      verificationState?: string | null;
      sourceType?: string | null;
      pageLocation?: string | null;
      verificationMethod?: string | null;
    }>;
  }>,
  excludedRoles: ReadonlySet<string>,
) {
  return contacts.map((ct) => ({
    isTargetRole: !excludedRoles.has(ct.id),
    affiliationStatus: ct.affiliationStatus,
    roleStatus: ct.roleStatus,
    department: ct.department,
    buyingRole: ct.buyingRole,
    title: ct.title,
    seniority: ct.seniority,
    contactPoints: ct.contactPoints.map((p) => ({
      type: p.type,
      status: p.status,
      verificationState: p.verificationState ?? null,
      sourceType: p.sourceType ?? null,
      pageLocation: p.pageLocation,
      verificationMethod: p.verificationMethod ?? null,
    })),
  }));
}

function applySanctionsFreshnessToQueue<Q extends string>(
  queue: Q,
  freshness?: { blocked?: boolean; stale?: boolean },
): Q | 'sanctions_hold' | 'needs_review' {
  if (freshness?.blocked && queue !== 'suppressed') return 'sanctions_hold';
  if (freshness?.stale && queue === 'recommended') return 'needs_review';
  return queue;
}
