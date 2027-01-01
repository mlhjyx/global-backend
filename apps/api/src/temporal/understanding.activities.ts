import { offeringPageBodies } from '../company/website-shared-menu';
import { documentFactKey } from '../claim/document-fact-key';
import { cachedAllowedDelay, cachedRobotsRule } from '../adapters/robots';
import { SELLER_WEBSITE_NAVIGATION_RECIPE } from '../adapters/company-navigation';
import { readSellerPublicContacts } from '../adapters/seller-public-contact-channels';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../durable-results/canonical-json';
import type { Prisma } from '@prisma/client';
import { collectAcquisitionCalls, observationDomain, recordAcquisitionDeadline } from '../runtime/acquisition-call-observation';
import { readCustomerCommand, withCustomerCommand } from './customer-command.repository';
import type { CustomerCommand } from './customer-command';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { PrismaService } from '../prisma/prisma.service';
import { ModelGateway } from '../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../model-gateway/untrusted-content';
import {
  getTask,
  legacyWebsiteUnderstandingModel,
  WEBSITE_UNDERSTANDING_DEEP_PRIMARY_TIMEOUT_MS,
  websiteUnderstandingDeepModel,
  websiteUnderstandingFastModel,
} from '../ai-tasks/task-registry';
import type { CrawlHtmlResult, CrawlResult } from '../adapters/web-crawler';
import { captureSellerWebsiteNavigation } from '../adapters/seller-website-navigation';
import { evidenceBlocksEnabled, publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { isCompanyWebsitePageUrl } from '../discovery/impressum/find-legal-pages';
import {
  persistVersionedWebsiteClaims,
  replaceFastWebsiteArtifactsWithDeep,
  type DeepReplacementOfferingPage,
  type DeepReplacementProfile,
  type WebsiteClaimPage,
} from '../company/website-claim-persistence';
import { classifySellerWebsiteChannel } from '../company/seller-source-allowlist';
import {
  belongsToSite,
  FAST_OFFERING_SOURCE,
  FAST_WEBSITE_SOURCE_PREFIX,
  isUnderstandingTwoStageEnabled,
  lockCompanyProfile,
  markUnderstandingStageCompleted,
  markUnderstandingStageFailedOrCancelled,
  matchesStageRunWebsite,
  upsertUnderstandingStageRunStarted,
  websiteAuthority,
  type DeepUnderstandingDelta,
} from '../company/understanding-state';
import {
  HOME_DRAFT_SOURCE_PREFIX,
  WEBSITE_PROGRESS_SOURCE_PREFIX,
  sellerWebsiteModelText,
  websiteDraftQuotes,
  type WebsiteProgressPage,
} from '../company/understanding-website-draft';
import { extractHttpFirstPageFromHtml, isHttpFirstFatalError } from '../adapters/http-first-fetch';
import { extractHomepageMarkdown, hasHomepageBody } from '../company/understanding-homepage';
import { describeWebsiteIndustry } from '../company/understanding-industry';
import type { Crawl4aiRenderInput, HttpGetInput, HttpGetOutput } from '../tools/source-tools';
import type { ExecutionBroker, ToolContext } from '../tools/tool-contract';
import { resolveWebOriginViaBroker, WebOriginCallerPolicyError } from '../discovery/web-origin';
import { DeferredDomainWait, HOMEPAGE_DEFER_THRESHOLD_MS, MAX_DEFERRED_HOMEPAGE_DELAY_MS } from '../execution-limits/seller-homepage-delay';
import {
  extractSameSiteLinks,
  extractSellerWebsiteLinks,
  isEligibleSellerOfferingUrl,
  isSellerProfileContextSubpage,
  hasSellerCatalogProductLinks,
  isOfferingPage,
  sellerWebsiteFollowupGroup,
  selectKeySubpages,
  selectSellerWebsiteFollowups,
  selectSellerWebsiteSubpages,
  sellerWebsiteUrlKey,
  shouldExtractOfferingsForWebsitePage,
  type SellerWebsiteLink,
} from '../adapters/site-links';
import { websiteMarketEvidenceSnippets } from '../company/understanding-markets';
import { withTaskTimeoutSignal } from '../model-gateway/task-timeout';
import { resolveCrossChannelFallbackModels } from '../model-gateway/model-fallback';
import { extractPublicContacts } from '../adapters/contact-extractor';
import { executeStructuredTaskWithRuntime, type StructuredTaskRuntimeOptions } from '../model-runtime/structured-task-runtime-bridge';
import type { AiTaskContract } from '../ai-tasks/task-contract';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  executeSkillWithRuntime,
  SkillUnavailableError,
  STATIC_SKILL_RESOLVER,
  type SkillResolver,
} from '../skills/skill-runtime';
import { isExecutionControlError } from '../execution-limits/execution-control-error';
import {
  mergeSelectionMarker,
  readSelectionMarker,
  type OfferingSelectionMarker,
} from '../company/offering-selection';
import { isUniqueOfferingStorageName, LEGACY_OFFERING_SCOPE } from '../company/offering-identity';
import {
  applySanitizedWebsiteOfferingSpan,
  hasReviewableWebsiteEvidence,
  hasReviewableWebsiteOfferingEvidence,
  resolveWebsiteClaimEvidence,
  resolveWebsiteOfferingEvidence,
  type ExtractedWebsiteClaim,
} from '../company/website-claim-evidence';
import {
  mergeWebsiteClaimsIntoOfferings,
  shouldPreferMergedWebsiteOffering,
} from '../company/website-offering-merge';
import {
  applyDomainAckConsumerTransaction,
  applyDomainAckConsumerTransactions,
} from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import { MAX_UNDERSTANDING_SUBPAGES } from '../discovery/execution-envelope';
import type { ArtifactSubjectRef } from '../tools/artifact-execution-port';
import {
  understandingFailureLabel,
  type UnderstandingFailure,
} from './understanding.run-failure';
import {
  compactWorkflowPageText,
  resolveTemporalHistoryTextMaxChars,
  scrubInlinePiiForWorkflowHistory,
} from './workflow-payload-hygiene';

/**
 * 预算操作键的运行/尝试维度。
 *
 * 模型调用的付费操作键（paidOperationKey）包含 context.correlationId；理解活动此前不传，
 * 于是同一公司的不同 workflow run、以及同一活动的不同 Temporal attempt 会生成相同的键。
 * 首次失败后预算行以 RELEASED 保留，后续尝试/重试在 reserve 时被判为「已有操作且无 durable
 * result」的 remnant（BudgetOperationReplayError），永远失败。把 run/activity/attempt 放进
 * correlationId，让每次真实尝试各用独立预算操作行；Temporal 重试仍有活动级幂等（同 attempt
 * 内不会重复执行）。
 */
export function modelOperationCorrelationId(info: {
  workflowExecution?: { runId?: string };
  activityId?: string;
  attempt?: number;
}): string | undefined {
  const runId = info.workflowExecution?.runId;
  if (typeof runId !== 'string' || runId.length === 0) return undefined;
  if (typeof info.activityId !== 'string' || info.activityId.length === 0) return undefined;
  if (typeof info.attempt !== 'number' || !Number.isInteger(info.attempt) || info.attempt < 1) return undefined;
  return `${runId}:${info.activityId}:a${info.attempt}`;
}

function attemptCorrelationId(recoveryOfActivityId?: string): string | undefined {
  try {
    const info = Context.current().info;
    return modelOperationCorrelationId(recoveryOfActivityId
      ? { workflowExecution: info.workflowExecution, activityId: recoveryOfActivityId, attempt: 1 }
      : info);
  } catch {
    return undefined;
  }
}

type UnderstandingAuthorityInput = Readonly<Partial<CustomerCommand> & {
  workspaceId: string;
  companyId: string;
  evidenceVersion?: 1;
}>;

type InteractiveExtractionTiming = { deadlineAt?: number; recoveryOfActivityId?: string };

export interface UnderstandingInput extends UnderstandingAuthorityInput {
  website: string;
}

interface WebsiteProfileExtraction {
  profile: { industry?: string; summary?: string; businessActivity?: string };
  durableReceipt?: DurableExecutionReceipt;
}

interface ExtractedOffering {
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  evidence?: string;
  confidence: number;
}

export interface DeferredHomepage {
  url: string;
  readyAt: number;
  delayMs: number;
  evidenceVersion?: 1;
}

// A recent GET may still own the shared domain slot. On repeated commands
// wait one full interval before touching that slot, even if robots is older.
function cachedHomepagePlan(website: string): DeferredHomepage | undefined {
  const url = URL.parse(website);
  if (!url || classifySellerWebsiteChannel(website) !== 'official_website') return undefined;
  const delayMs = cachedAllowedDelay(url);
  if (!delayMs || delayMs <= HOMEPAGE_DEFER_THRESHOLD_MS) return undefined;
  if (delayMs > MAX_DEFERRED_HOMEPAGE_DELAY_MS) {
    throw ApplicationFailure.nonRetryable('ROBOTS_CRAWL_DELAY_EXCEEDED', 'ROBOTS_CRAWL_DELAY_EXCEEDED');
  }
  return { url: url.origin + url.pathname + url.search, readyAt: Date.now() + delayMs, delayMs };
}

function delayedHomepage(error: unknown, website: string): DeferredHomepage | undefined {
  if (!(error instanceof WebOriginCallerPolicyError) || !error.robotsOrigin ||
      error.reason !== 'crawl_delay_budget_exceeded') return undefined;
  const rule = cachedRobotsRule(error.robotsOrigin);
  const delayMs = rule?.crawlDelayMs ?? 0;
  if (!rule || delayMs <= HOMEPAGE_DEFER_THRESHOLD_MS) return undefined;
  if (delayMs > MAX_DEFERRED_HOMEPAGE_DELAY_MS) {
    throw ApplicationFailure.nonRetryable('ROBOTS_CRAWL_DELAY_EXCEEDED', 'ROBOTS_CRAWL_DELAY_EXCEEDED');
  }
  const seed = new URL(website);
  if (rule.robotsBasis !== '200_allowed' || !belongsToSite(error.robotsOrigin, websiteAuthority(website))) {
    throw ApplicationFailure.nonRetryable('ROBOTS_DISALLOWED', 'ROBOTS_DISALLOWED');
  }
  return { url: error.robotsOrigin + seed.pathname + seed.search, readyAt: rule.fetchedAt + delayMs, delayMs };
}

export interface CrawledPage extends SellerWebsiteLink {
  deferredHomepage?: DeferredHomepage;
  text: string;
  durableReceipt?: DurableExecutionReceipt;
  modelText?: string;
  /** 抓取侧解析确认的规范站点 origin（只用于证据归属，不改 profile.website 命令校验）。 */
  verifiedOrigin?: string;
  crawlDelayMs?: number;
}

export interface DeepExtractionPageInput {
  url: string;
  text: string;
  forOfferings: boolean;
  isHomepage?: boolean;
}

export interface DeepWebsiteExtractionResult {
  claimPages: WebsiteClaimPage[];
  offeringPages: DeepReplacementOfferingPage[];
  processedClaimPageUrls: string[];
  processedOfferingPageUrls: string[];
  profile?: DeepReplacementProfile | null;
  partialPages: number;
  model: string;
}

interface CatalogRenderResult {
  page: CrawledPage | null;
  incomplete: boolean;
}

const CRAWL_PRODUCERS = {
  'crawl4ai-fetch/v1': 'crawl4ai.fetch',
  'crawl4ai-render/v1': 'crawl4ai.render',
  'http-get/v1': 'http.get',
} as const;

function crawlProducer(receipt: DurableExecutionReceipt): string {
  if (!Object.hasOwn(CRAWL_PRODUCERS, receipt.resultSchema)) {
    throw new Error('DURABLE_EXECUTION_RECEIPT_INVALID');
  }
  return CRAWL_PRODUCERS[receipt.resultSchema as keyof typeof CRAWL_PRODUCERS];
}

/** Keep Temporal payloads bounded — a page beyond this adds noise, not facts. */
const MAX_PAGE_CHARS = 40_000;
const WEBSITE_MODEL_TOTAL_MS = 32_000;
const INTERACTIVE_MODEL_TOTAL_MS = 44_000;
const INTERACTIVE_MODEL_HEARTBEAT_MS = 1_000;
// A real fallback took over 11s after the primary timed out. Reserve room
// for gateway latency and the bounded repair before choosing the primary.
const WEBSITE_MODEL_FALLBACK_RESERVE_MS = 14_000;
const LEGACY_WEBSITE_PRIMARY_ATTEMPT_MS = 18_000;
const LUNA_WEBSITE_EXTRACTION_ATTEMPT_MS = 29_000;
const LUNA_WEBSITE_PROFILE_ATTEMPT_MS = 22_000;
const FAST_PROFILE_TOTAL_MS = 35_000;
const FAST_PROFILE_PRIMARY_ATTEMPT_MS = 20_000;
const FAST_EXTRACTION_PRIMARY_ATTEMPT_MS = 22_000;
const DEEP_EXTRACTION_CONCURRENCY = 4;
// Keep non-v1 retry metadata out of the S2 preview query.
const BACKFILL_SOURCE_PREFIX = 'website-backfill/v1:';
const DEEP_EXTRACTION_HEARTBEAT_MS = 10_000;
/** 后台批处理软截止：到点后不再派发新子任务，已启动的子任务在硬返回点前收尾，返回已完成页面并把未完成页记入 partialPages。 */
const DEEP_EXTRACTION_SOFT_DEADLINE_MS = 185_000;
/** 后台批处理硬返回点（留出 15s 余量低于活动 startToClose 220s）：收尾超时慢页并返回已完成页，避免整批作废。 */
const DEEP_EXTRACTION_HARD_RETURN_MS = 205_000;
const DEEP_PAGE_MODEL_TEXT_MAX_CHARS = 12_000;
const WEBSITE_CATALOG_RENDER_MS = 8_000;
const MAX_GUIDED_SUBPAGES = MAX_UNDERSTANDING_SUBPAGES - 2;

/** A failure type is one closed token: the shared run-failure classifier reads nothing else. */
const CLOSED_FAILURE_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

/**
 * G3 5.1 (#565): crawl4ai-fetch/v1 is a subject-bound PERSONAL_DATA artifact,
 * and the broker admits a call only for the live workspace subject it names.
 * The seller company_profile being understood is the subject of every page
 * crawled for it, as its own `company_profile` kind (owner decision 2026-10-14,
 * option A): `company` names a discovered buyer (canonical_company), a
 * different table, so binding the seller under it would make one subject kind
 * point at two tables.
 */
function sellerSubject(companyId: string): ArtifactSubjectRef {
  return { subjectType: 'company_profile', subjectId: companyId };
}

/**
 * A broker policy denial as the activity's own failure. The worker's diagnostic
 * converter keeps an ApplicationFailure's type and redacts everything else, so
 * the company row can name the policy that refused the crawl
 * (GENERIC_OPERATION_ARTIFACT_SUBJECT_BINDING_INVALID, ...) instead of `Error`.
 * Only a closed token becomes the type; a reason carrying a domain or a task id
 * keeps the class name. The denial stays attached as the cause, so the control
 * classifier sees the shape it saw before, and the attempt is not retried: a
 * policy decision does not change between attempts.
 */
/**
 * 技能不可用（未登记/停用/契约漂移）是运维决策，不是瞬时故障：转 nonRetryable，
 * 避免 understanding 的 5 次模型重试把一次 kill switch 放大成重试风暴。
 */
function skillDenialFailure(error: unknown): never {
  if (error instanceof SkillUnavailableError) {
    throw ApplicationFailure.nonRetryable(error.reason, error.reason);
  }
  throw error;
}

function policyDenialFailure(error: unknown): ApplicationFailure | null {
  if (!(error instanceof Error) || error.name !== 'ToolPolicyDenied') return null;
  const reason = (error as { reason?: unknown }).reason;
  const type =
    typeof reason === 'string' && CLOSED_FAILURE_TYPE.test(reason) ? reason : 'ToolPolicyDenied';
  return ApplicationFailure.create({
    type,
    message: `understanding crawl denied: ${type}`,
    nonRetryable: true,
    cause: error,
  });
}

/**
 * Activities do the real (side-effectful) work — DB writes go through
 * withWorkspace so RLS confines them to the tenant. Crawling runs on Crawl4AI
 * (WebCrawlerProvider); extraction runs through the ModelGateway with the model
 * chosen per AI Task Contract. Document ingestion handles UPLOADED documents in a separate
 * ingestion path (KNW-001) — not here.
 */
export function createUnderstandingActivities(deps: {
  prisma: PrismaService;
  gateway: ModelGateway;
  /** 收口②：页面抓取经 ToolBroker（crawl4ai.fetch，白名单绑定 extract_claims 契约）。 */
  broker?: ExecutionBroker;
  runtimeTelemetry?: RuntimeTelemetry;
  /** S0 技能运行时：生产由 worker 注入 DB resolver；缺省为内置目录直通（测试/未接线）。 */
  skills?: SkillResolver;
}) {
  const requireCommand = (args: UnderstandingAuthorityInput & { website?: string }) =>
    readCustomerCommand(deps.prisma, args, 'CompanyProfileCreated');

  const requireCurrentCommand = async (
    tx: Prisma.TransactionClient,
    args: UnderstandingAuthorityInput & { website?: string },
    options: { allowActive?: boolean; allowedStatuses?: readonly ('DRAFT' | 'ENRICHING' | 'REVIEW' | 'ACTIVE')[] } = {},
  ) => {
    await lockCompanyProfile(tx, args.workspaceId, args.companyId);
    const latest = await tx.outboxEvent.findFirst({
      where: { workspaceId: args.workspaceId, aggregateId: args.companyId, eventType: 'CompanyProfileCreated' },
      orderBy: { id: 'desc' },
      select: { eventId: true },
    });
    const profile = await tx.companyProfile.findUnique({
      where: { id: args.companyId },
      select: { status: true, deletedAt: true, website: true },
    });
    const statusBlocked = options.allowedStatuses
      ? !profile || !options.allowedStatuses.includes(profile.status)
      : !options.allowActive && profile?.status === 'ACTIVE';
    if (
      latest?.eventId !== args.commandId ||
      !profile ||
      profile.deletedAt ||
      statusBlocked ||
      (args.website !== undefined && args.website !== profile.website)
    ) {
      throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
    }
    return profile;
  };

  const withUnderstandingWrite = <T>(
    args: UnderstandingAuthorityInput & { website?: string },
    write: (tx: Prisma.TransactionClient, profile: { status: 'DRAFT' | 'ENRICHING' | 'REVIEW' | 'ACTIVE'; deletedAt: Date | null; website: string | null }) => Promise<T>,
    options: { allowActive?: boolean; allowedStatuses?: readonly ('DRAFT' | 'ENRICHING' | 'REVIEW' | 'ACTIVE')[] } = {},
  ) =>
    withCustomerCommand(deps.prisma, args, 'CompanyProfileCreated', async (tx) => {
      const profile = await requireCurrentCommand(tx, args, options);
      return write(tx, profile);
    });

  // The company lock serializes concurrent attempts. Bind the receipt to
  // the current customer command *before* reading it, and commit it together
  // with every domain write (including outbox events and durable ACKs).
  const withFastWrite = <T extends number | boolean | void | { runDeepStage: boolean }>(
    operation: 'deep-contacts' | 'status-ENRICHING' | 'status-REVIEW' | 'status-ACTIVE' | 'complete' | 'failure' |
      'home-draft' | 'progress' | 'backfill' | 'claims' | 'offerings' | 'contacts' | 'profile',
    args: UnderstandingAuthorityInput & { website?: string },
    write: (tx: Prisma.TransactionClient, profile: Awaited<ReturnType<typeof requireCurrentCommand>>) => Promise<T>,
  ): Promise<T> => {
    const requestHash = createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(args)))).digest('hex');
    const execute = () => withCustomerCommand(deps.prisma, args, 'CompanyProfileCreated', async tx => {
      const profile = await requireCurrentCommand(tx, args, { allowActive: true });
      const identity = {
        workspaceId: args.workspaceId,
        endpoint: `understanding/fast/v1/${operation}`,
        key: `${args.companyId}:${args.commandId}`,
      };
      const prior = await tx.idempotencyKey.findUnique({
        where: { workspaceId_endpoint_key: identity },
        select: { requestHash: true, response: true },
      });
      if (prior) {
        if (prior.requestHash !== requestHash) {
          throw ApplicationFailure.nonRetryable('UNDERSTANDING_WRITE_CONFLICT', 'UNDERSTANDING_WRITE_CONFLICT');
        }
        const { value } = prior.response as { value: T | null };
        return (value === null ? undefined : value) as T;
      }
      const fast = await tx.understandingStageRun.findFirst({
        where: { workspaceId: args.workspaceId, companyId: args.companyId, commandId: args.commandId, stage: 'fast' },
        select: { state: true },
      });
      // A website change may pre-create a running row before setStatus.
      // Never let a late first attempt reopen a terminal stage or downgrade
      // an approved profile. Only progress from deep backfill may follow REVIEW.
      const canStart = operation === 'status-ENRICHING' || operation === 'failure';
      const allowed = operation === 'deep-contacts'
        ? (profile.status === 'REVIEW' || profile.status === 'ACTIVE') && Boolean(await tx.understandingStageRun.findFirst({
            where: { workspaceId: args.workspaceId, companyId: args.companyId, commandId: args.commandId,
              stage: 'deep', state: 'running', website: args.website },
            select: { id: true },
          }))
        : operation === 'backfill'
        ? fast?.state === 'completed' && (profile.status === 'REVIEW' || profile.status === 'ACTIVE')
        : profile.status !== 'ACTIVE' && (!fast || fast.state === 'running') &&
          (canStart || (fast && profile.status === 'ENRICHING'));
      if (!allowed) {
        throw ApplicationFailure.nonRetryable('UNDERSTANDING_STAGE_CLOSED', 'UNDERSTANDING_STAGE_CLOSED');
      }
      const result = await write(tx, profile);
      await tx.idempotencyKey.create({
        data: { ...identity, requestHash, response: { value: result ?? null } },
      });
      return result;
    });
    return operation === 'claims' || operation === 'offerings' || operation === 'contacts' || operation === 'deep-contacts'
      ? withActivityHeartbeat(INTERACTIVE_MODEL_HEARTBEAT_MS, execute)
      : execute();
  };

  const withCompanyAttempt = async <T>(
    args: UnderstandingAuthorityInput & { website?: string },
    execute: (attemptId: string) => Promise<T>,
  ): Promise<T> => {
    const event = await requireCommand(args);
    return collectAcquisitionCalls(
      { phase: 'onboarding', companyId: args.companyId, domain: observationDomain(args.website) },
      () => execute(event.eventId),
      batch => console.info('[acquisition-calls]', JSON.stringify({
        version: 1, phase: 'onboarding', runId: event.eventId, attemptId: attemptCorrelationId(), ...batch,
      })),
    );
  };

  const invokeCrawl = async <Input, Output>(
    toolId: string,
    input: Input & { url: string },
    workspaceId: string,
    companyId: string,
    accountKey: string,
    signal = activityCancellationSignal(),
    extraContext?: Pick<ToolContext, 'preResolvedRenderUrl' | 'deferredSellerHomepage' | 'onDeferredRedirect' | 'authorizeExternalAction'>,
  ) => {
    if (!deps.broker) throw new Error('understanding: broker unavailable (fail-closed, no raw egress)');
    const attemptId = attemptCorrelationId();
    return deps.broker.invoke<Input, Output>(toolId, input, {
      workspaceId,
      taskContractId: 'company_understanding.extract_claims',
      correlationId: attemptId ? `${input.url}#${attemptId}` : input.url,
      purpose: ['discovery', 'enrichment'],
      runId: accountKey,
      artifactSubject: sellerSubject(companyId),
      signal,
      ...(extraContext ?? {}),
    }).catch((error: unknown) => {
      throw policyDenialFailure(error) ?? error;
    });
  };

  const resolveSellerFetchOrigin = async (
    website: string,
    workspaceId: string,
    companyId: string,
    accountKey: string,
    signal = activityCancellationSignal(),
  ): Promise<{ targetUrl: string; verifiedOrigin?: string; crawlDelayMs?: number; preResolved?: boolean }> => {
    // M4：Alibaba/1688 等平台店铺链接不做官网入口解析，原样保留卖家店铺路径。
    if (classifySellerWebsiteChannel(website) !== 'official_website') {
      return { targetUrl: website };
    }
    const parsed = URL.parse(website);
    if (!parsed || !deps.broker) return { targetUrl: website };
    const hasNonRootPathOrQuery =
      (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '';
    const attemptId = attemptCorrelationId();
    try {
      const resolved = await resolveWebOriginViaBroker({
        broker: deps.broker,
        toolContext: {
          workspaceId,
          taskContractId: 'company_understanding.extract_claims',
          correlationId: attemptId ? `${website}#web-origin#${attemptId}` : `${website}#web-origin`,
          purpose: ['discovery', 'enrichment'],
          runId: accountKey,
          artifactSubject: sellerSubject(companyId),
          signal,
        },
        domain: parsed.hostname,
        seedUrl: website,
        prefetchHomepageHtml: false,
        skipSharedCache: true,
      });
      if (resolved.kind !== 'resolved') {
        return { targetUrl: website };
      }
      if (resolved.entry.status === 'ROBOTS_DISALLOWED') {
        throw ApplicationFailure.nonRetryable('Homepage disallowed by robots.txt', 'ROBOTS_DISALLOWED');
      }
      if (resolved.entry.status === 'LIVE' && resolved.entry.canonicalOrigin) {
        // M4：官网种子带非根路径时，解析结果只用来规范协议与主机，保留卖家原路径；根路径才使用 entryUrl。
        const targetUrl = hasNonRootPathOrQuery
          ? `${resolved.entry.canonicalOrigin}${parsed.pathname}${parsed.search}`
          : (resolved.entry.entryUrl ?? `${resolved.entry.canonicalOrigin}/`);
        return {
          targetUrl,
          verifiedOrigin: resolved.entry.canonicalOrigin,
          crawlDelayMs: resolved.entry.robotsSummary?.crawlDelayMs,
          // S2：仅在本次 live_probe 且未改回原路径时传 preResolvedRenderUrl。
          preResolved:
            !hasNonRootPathOrQuery &&
            resolved.source === 'live_probe' &&
            targetUrl === resolved.entry.entryUrl,
        };
      }
      return { targetUrl: website };
    } catch (error) {
      if (error instanceof ApplicationFailure ||
          (error instanceof WebOriginCallerPolicyError && error.robotsOrigin &&
            (cachedRobotsRule(error.robotsOrigin)?.crawlDelayMs ?? 0) > HOMEPAGE_DEFER_THRESHOLD_MS)) throw error;
      const denied = policyDenialFailure(error);
      if (denied) throw denied;
      if (isExecutionControlError(error) || isHttpFirstFatalError(error) || signal?.aborted) {
        throw error;
      }
      return { targetUrl: website };
    }
  };

  const crawlViaBroker = async (
    workspaceId: string, companyId: string, url: string, accountKey: string, captureNavigation: boolean,
    signal?: AbortSignal, evidenceVersion?: 1,
    deferred?: Pick<ToolContext, 'deferredSellerHomepage' | 'onDeferredRedirect' | 'authorizeExternalAction'>,
  ): Promise<CrawledPage> => {
    const result = await invokeCrawl<{ url: string; sellerHomepage?: true; sellerEvidence?: 1 }, CrawlResult>(
      'crawl4ai.fetch', { url, ...(captureNavigation ? { sellerHomepage: true } : {}),
        ...(evidenceVersion === 1 ? { sellerEvidence: 1 } : {}) },
      workspaceId, companyId, accountKey, signal, deferred,
    );
    if (evidenceVersion === 1) {
      // A versioned artifact can be replayed with transport provenance absent.
      const text = result.data.text;
      const modelText = sellerWebsiteModelText(text);
      return { url: result.data.url, text, modelText, durableReceipt: result.durableReceipt };
    }
    return { url, text: result.data.text, durableReceipt: result.durableReceipt };
  };

  const renderWebsiteCatalog = async (
    args: UnderstandingAuthorityInput,
    page: CrawledPage,
    accountKey: string,
    maxChars: number,
    crawlSignal = activityCancellationSignal(),
  ): Promise<CatalogRenderResult> => {
    const signal = withTaskTimeoutSignal(crawlSignal, WEBSITE_CATALOG_RENDER_MS);
    try {
      const rendered = await invokeCrawl<Crawl4aiRenderInput, CrawlHtmlResult & { robotsBlocked?: boolean }>(
        'crawl4ai.render', { url: page.url, spaMode: true, waitUntil: 'domcontentloaded', delayBeforeReturnHtmlSeconds: 1 },
        args.workspaceId, args.companyId, accountKey, signal,
      );
      if (rendered.data.robotsBlocked) return { page: null, incomplete: true };
      const evidencePage = args.evidenceVersion === 1 ? extractHttpFirstPageFromHtml(rendered.data.html, page.url, {
        captureNavigation: captureSellerWebsiteNavigation, navigationRecipe: SELLER_WEBSITE_NAVIGATION_RECIPE, evidenceBlocks: true,
      }) : undefined;
      const text = args.evidenceVersion === 1 ? evidencePage?.markdown ?? '' :
        extractHomepageMarkdown(rendered.data.html, page.url);
      if (args.evidenceVersion === 1 ? !sellerWebsiteModelText(text).trim() : !hasHomepageBody(text)) {
        return { page: null, incomplete: true };
      }
      if (!hasSellerCatalogProductLinks({ url: page.url, text })) {
        return { page: null, incomplete: false };
      }
      return {
        page: {
          url: page.url,
          productRole: page.productRole,
          text: compactWorkflowPageText(text, maxChars).text,
          ...(args.evidenceVersion === 1 ? { modelText: sellerWebsiteModelText(text) } : {}),
          ...(rendered.durableReceipt ? { durableReceipt: rendered.durableReceipt } : {}),
        },
        incomplete: false,
      };
    } catch (error) {
      if (isExecutionControlError(error) || isHttpFirstFatalError(error) || crawlSignal?.aborted) throw error;
      return { page: null, incomplete: true };
    }
  };

  const fetchHomepage = async (
    { workspaceId, companyId, website, evidenceVersion }: UnderstandingInput,
    accountKey: string,
    signal = activityCancellationSignal(),
  ): Promise<CrawledPage> => {
    const resolvedOrigin = await resolveSellerFetchOrigin(
      website,
      workspaceId,
      companyId,
      accountKey,
      signal,
    );
    const targetWebsite = resolvedOrigin.targetUrl;
    const verifiedOrigin = resolvedOrigin.verifiedOrigin;
    const originMeta = verifiedOrigin ? { verifiedOrigin, crawlDelayMs: resolvedOrigin.crawlDelayMs } : {};

    if (evidenceVersion === 1) {
      const page = await crawlViaBroker(workspaceId, companyId, targetWebsite, accountKey, true, signal, evidenceVersion);
      if (page.modelText?.trim() || page.text.includes('## Page navigation\n')) {
        return { ...page, ...originMeta };
      }
      signal?.throwIfAborted();
      throw ApplicationFailure.nonRetryable('The homepage has no admitted website content', 'EMPTY_HOMEPAGE_CONTENT');
    }
    const fetched = await invokeCrawl<{ url: string; sellerHomepage: true }, CrawlResult>(
      'crawl4ai.fetch', { url: targetWebsite, sellerHomepage: true }, workspaceId, companyId, accountKey, signal,
    );
    const primary: CrawledPage = {
      url: targetWebsite,
      text: fetched.data.text,
      durableReceipt: fetched.durableReceipt,
      ...originMeta,
    };
    if (hasHomepageBody(primary.text)) return primary;
    // A timed-out fetch degrades to empty text; do not spend another broker call.
    signal?.throwIfAborted();

    try {
      const rendered = await invokeCrawl<Crawl4aiRenderInput, CrawlHtmlResult & { robotsBlocked?: boolean }>(
        'crawl4ai.render',
        { url: targetWebsite, spaMode: true },
        workspaceId,
        companyId,
        accountKey,
        signal,
        resolvedOrigin.preResolved ? { preResolvedRenderUrl: targetWebsite } : undefined,
      );
      if (rendered.data.robotsBlocked) {
        throw ApplicationFailure.nonRetryable('Homepage disallowed by robots.txt', 'ROBOTS_DISALLOWED');
      }
      const text = extractHomepageMarkdown(rendered.data.html, targetWebsite);
      if (hasHomepageBody(text)) {
        return { url: targetWebsite, text, durableReceipt: rendered.durableReceipt, ...originMeta };
      }
    } catch (error) {
      if (error instanceof ApplicationFailure || isExecutionControlError(error) ||
          isHttpFirstFatalError(error) || signal?.aborted) throw error;
      // Renderer transport failure can still leave an ordinary HTML page available.
    }

    const raw = await invokeCrawl<HttpGetInput, HttpGetOutput>(
      'http.get', { url: targetWebsite, respectRobots: true }, workspaceId, companyId, accountKey, signal,
    );
    if (raw.data.blocked === 'robots_disallowed') {
      throw ApplicationFailure.nonRetryable('Homepage disallowed by robots.txt', 'ROBOTS_DISALLOWED');
    }
    const text = raw.data.ok ? extractHomepageMarkdown(raw.data.text, targetWebsite) : '';
    if (!hasHomepageBody(text)) {
      throw ApplicationFailure.nonRetryable(
        'The homepage has no readable content after fetching, rendering and reading raw HTML',
        'EMPTY_HOMEPAGE_CONTENT',
      );
    }
    return { url: targetWebsite, text, durableReceipt: raw.durableReceipt, ...originMeta };
  };

  const extractWebsiteProfile = async (
    args: UnderstandingInput & InteractiveExtractionTiming & { text: string; stage?: 'fast' | 'deep' },
    accountKey: string,
    bounded: boolean,
    extraSignal?: AbortSignal,
  ): Promise<WebsiteProfileExtraction & { model?: string }> => {
    const contract = getTask('company_understanding.extract_profile', args.evidenceVersion);
    const { model, signal: baseSignal, runtimeOptions } = websiteModelAttempt(
      contract,
      bounded,
      args.deadlineAt,
      args.stage,
    );
    const signal =
      extraSignal && baseSignal
        ? AbortSignal.any([baseSignal, extraSignal])
        : (extraSignal ?? baseSignal);
    const result = await executeStructuredTaskWithRuntime(
      deps.gateway,
      {
        task: contract?.id ?? 'company_understanding.extract_profile',
        prompt: buildWebsiteProfilePrompt(args.website, args.text),
        system: withUntrustedWebContentGuard(contract?.description),
        model,
        signal,
        schema: contract?.outputSchema ?? { required: ['industry', 'summary'] },
      },
      {
        workspaceId: args.workspaceId,
        runId: accountKey,
        correlationId: attemptCorrelationId(args.recoveryOfActivityId),
        durableResultSchema: 'understanding-profile/v1',
        ...(args.evidenceVersion === 1 ? { websiteEvidenceVersion: 1 as const } : {}),
      },
      { ...runtimeOptions, telemetry: deps.runtimeTelemetry },
    ).catch((error: unknown) => websiteModelFailure(error, signal, args.deadlineAt));
    return {
      profile: result.data as WebsiteProfileExtraction['profile'],
      ...(result.durableReceipt ? { durableReceipt: result.durableReceipt } : {}),
      model:
        result.model ||
        result.runtimeExecution?.gatewayResolvedModel ||
        result.runtimeExecution?.runtimeResolvedAlias,
    };
  };

  const persistWebsiteProfile = async (
    args: UnderstandingInput & WebsiteProfileExtraction,
  ): Promise<void> => {
    const { profile, durableReceipt } = args;
    await withFastWrite('profile', args, async (tx) => {
      if (!profile?.industry && !profile?.summary) {
        await applyDomainAckConsumerTransaction({
          transaction: tx,
          producerId: 'company_understanding.extract_profile',
          receipt: durableReceipt,
          domainAckKey: args.companyId,
          domainRevision: durableReceipt?.resultDigest ?? 'noop',
          apply: async () => undefined,
        });
        return;
      }
      await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId: 'company_understanding.extract_profile',
        receipt: durableReceipt,
        domainAckKey: args.companyId,
        domainRevision: durableReceipt?.resultDigest ?? '1',
        apply: async (transaction) => {
          const current = args.evidenceVersion === 1 ? await transaction.companyProfile.findUnique({
            where: { id: args.companyId }, select: { industry: true, industryCode: true, summary: true },
          }) : undefined;
          return transaction.companyProfile.update({
            where: { id: args.companyId },
            data: {
              version: { increment: 1 },
              ...(profile.industry && !current?.industry && !current?.industryCode
                ? { industry: describeWebsiteIndustry(profile.industry, profile.businessActivity) } : {}),
              ...(profile.summary && !current?.summary ? { summary: profile.summary } : {}),
            },
          });
        },
      });
    });
  };

  return {
    async setStatus(args: UnderstandingAuthorityInput & {
      status: 'ENRICHING' | 'REVIEW' | 'ACTIVE';
      partial?: boolean;
      website?: string;
    }): Promise<void | 1> {
      const evidenceVersion = args.evidenceVersion ??
        (args.status === 'ENRICHING' && evidenceBlocksEnabled() ? 1 : undefined);
      return withFastWrite(`status-${args.status}`, args, async (tx, profile) => {
        await tx.companyProfile.update({
          where: { id: args.companyId },
          data: {
            status: args.status,
            version: { increment: 1 },
            ...(args.status === 'REVIEW' && args.partial !== undefined
              ? { understandingPartial: args.partial }
              : {}),
            // A new attempt supersedes the failure recorded for the previous one.
            ...(args.status === 'ENRICHING'
              ? { understandingFailedAt: null, understandingLastError: null, understandingPartial: false }
              : {}),
          },
        });
        if (args.commandId && profile.website) {
          if (args.status === 'ENRICHING') {
            await upsertUnderstandingStageRunStarted(tx, {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              commandId: args.commandId,
              website: profile.website,
              stage: 'fast',
            });
          } else if (args.status === 'REVIEW') {
            await tx.understandingStageRun.updateMany({
              where: {
                workspaceId: args.workspaceId,
                companyId: args.companyId,
                commandId: args.commandId,
                stage: 'fast',
                state: 'running',
              },
              data: {
                state: 'completed',
                finishedAt: new Date(),
              },
            });
          }
        }
        if (args.status === 'ENRICHING' && evidenceVersion === 1) return 1 as const;
      });
    },

    /**
     * 在活动层读取 UNDERSTANDING_TWO_STAGE_ENABLED 开关并记入 Temporal 历史（默认关闭），
     * 严禁在 Workflow 沙箱直接读 process.env，确保重放确定性。
     */
    async isTwoStageUnderstandingEnabled(): Promise<boolean> {
      return isUnderstandingTwoStageEnabled();
    },

    /**
     * 两段式首屏落库出口：同一事务内完成 fast 阶段、置企业档案为 REVIEW，
     * 并按 UNDERSTANDING_TWO_STAGE_ENABLED（默认关闭）决定是否预先写入 deep=running。
     */
    async completeFastUnderstandingStage(args: UnderstandingInput & {
      partial?: boolean;
      partialPages?: number;
      hasDeepPages?: boolean;
      deferredHomepage?: true;
    }): Promise<{ runDeepStage: boolean }> {
      const runDeepStage = isUnderstandingTwoStageEnabled() && args.hasDeepPages !== false;
      return withFastWrite('complete', args, async (tx, profile) => {
        if (args.deferredHomepage && !runDeepStage) {
          throw ApplicationFailure.nonRetryable('UNDERSTANDING_DEEP_RETRY_NOT_ENABLED', 'UNDERSTANDING_DEEP_RETRY_NOT_ENABLED');
        }
        const now = new Date();
        await tx.companyProfile.update({
          where: { id: args.companyId },
          data: {
            status: 'REVIEW',
            version: { increment: 1 },
            ...(args.partial !== undefined ? { understandingPartial: args.partial } : {}),
          },
        });
        if (args.commandId && profile.website) {
          if (args.deferredHomepage) {
            // No fast material exists. Do not advertise a completed fast run to deep retries.
            await tx.understandingStageRun.updateMany({
              where: { workspaceId: args.workspaceId, companyId: args.companyId, commandId: args.commandId,
                stage: 'fast', state: 'running' },
              data: { state: 'cancelled', finishedAt: now },
            });
          } else {
            await markUnderstandingStageCompleted(tx, {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              commandId: args.commandId,
              website: profile.website,
              stage: 'fast',
              partialPages: args.partialPages ?? 0,
              finishedAt: now,
            });
          }
          if (runDeepStage) {
            await upsertUnderstandingStageRunStarted(tx, {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              commandId: args.commandId,
              website: profile.website,
              stage: 'deep',
              startedAt: now,
            });
          }
        }
        return { runDeepStage };
      });
    },

    /**
     * 仅重试后台深度分析（stage='deep'）时，复用已落库同站 URL 列表与 ToolBroker 24h 缓存，
     * 不重新探测整站导航，不改动 company_profile.status。
     */
    async loadPagesForDeepRetry(
      args: UnderstandingInput & InteractiveExtractionTiming,
    ): Promise<{
      pages: DeepExtractionPageInput[];
      needProfile: boolean;
      deferredHomepage?: DeferredHomepage;
      fastCommandId?: string;
    }> {
      return withActivityHeartbeat(DEEP_EXTRACTION_HEARTBEAT_MS, () => withCompanyAttempt(args, async (accountKey) => {
        const signal = websiteDeadlineSignal(args.deadlineAt);
        try {
          const siteAuth = websiteAuthority(args.website);
          const loadedMeta = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
            const [profile, sources, latestFast] = await Promise.all([
              tx.companyProfile.findUnique({
                where: { id: args.companyId },
                select: { industry: true, industryCode: true, summary: true, website: true },
              }),
              tx.knowledgeSource.findMany({
                where: { companyId: args.companyId, type: 'website' },
                orderBy: { createdAt: 'desc' },
                select: { uri: true },
                take: 40,
              }),
              tx.understandingStageRun.findFirst({
                where: {
                  workspaceId: args.workspaceId,
                  companyId: args.companyId,
                  stage: 'fast',
                  state: 'completed',
                },
                orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
                select: { commandId: true, website: true },
              }),
            ]);
            const progress = latestFast && siteAuth && matchesStageRunWebsite(latestFast.website, args.website)
              ? await tx.knowledgeSource.findMany({
                  where: {
                    workspaceId: args.workspaceId, companyId: args.companyId, type: 'website_progress',
                    OR: [BACKFILL_SOURCE_PREFIX, WEBSITE_PROGRESS_SOURCE_PREFIX].map(prefix => ({
                      ingestKey: { startsWith: `${prefix}${latestFast.commandId}:` },
                    })),
                  },
                  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                  select: { uri: true, status: true },
                  take: MAX_UNDERSTANDING_SUBPAGES + 1,
                })
              : [];
            // An unfinished page has no website claims yet. Reserve its place
            // before older sources can fill the six-page allowance.
            return { profile, latestFast, hasProgress: progress.length > 0, sources: [
              ...progress.filter(page => page.status === 'UNFINISHED'),
              ...progress.filter(page => page.status !== 'UNFINISHED'),
              ...sources,
            ] };
          });

          const cachedPlan = cachedHomepagePlan(args.website);
          const retryPlan = (plan: DeferredHomepage) => ({
            pages: [], needProfile: true,
            deferredHomepage: { ...plan, ...(evidenceBlocksEnabled() ? { evidenceVersion: 1 as const } : {}) },
          });
          if (cachedPlan) return retryPlan(cachedPlan);
          const homeKey = sellerWebsiteUrlKey(args.website);
          const subpageUrls: string[] = [];
          const seenKeys = new Set<string>([homeKey]);
          for (const src of loadedMeta.sources) {
            if (subpageUrls.length >= MAX_UNDERSTANDING_SUBPAGES) break;
            if (!src.uri || !belongsToSite(src.uri, siteAuth)) continue;
            let key: string;
            try {
              key = sellerWebsiteUrlKey(src.uri);
            } catch {
              continue;
            }
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            subpageUrls.push(src.uri);
          }

          const pages: DeepExtractionPageInput[] = [];
          let delayMs = 0;
          try {
            const home = await fetchHomepage(args, accountKey, signal);
            delayMs = home.crawlDelayMs ?? cachedRobotsRule(new URL(home.url).origin)?.crawlDelayMs ?? 0;
            const homeText = compactWorkflowPageText(
              home.modelText ?? home.text,
              DEEP_PAGE_MODEL_TEXT_MAX_CHARS,
            ).text;
            if (homeText.trim()) {
              pages.push({
                url: args.evidenceVersion === 1 ? home.url : args.website,
                text: homeText,
                forOfferings: true,
                isHomepage: true,
              });
            }
          } catch (error) {
            const deferredHomepage = delayedHomepage(error, args.website);
            if (deferredHomepage) return retryPlan(deferredHomepage);
            if (
              isExecutionControlError(error) ||
              isHttpFirstFatalError(error) ||
              signal?.aborted
            ) {
              throw error;
            }
            console.warn(
              `[understanding-deep] retry homepage load failed: ${scrubInlinePiiForWorkflowHistory(String(error)).slice(0, 160)}`,
            );
          }

          // Leave time to return already loaded pages before the 60s retry
          // timer. Only the local page timeout can degrade to partial success.
          const pageSignal = loadedMeta.hasProgress && args.deadlineAt !== undefined
            ? withTaskTimeoutSignal(signal, Math.max(1, args.deadlineAt - Date.now() - 1_500))
            : signal;
          await runWithConcurrencyLimit(
            subpageUrls,
            loadedMeta.hasProgress && delayMs > 0 ? 1 : DEEP_EXTRACTION_CONCURRENCY,
            async (url) => {
              if (pageSignal?.aborted) return;
              try {
                const crawled = await crawlViaBroker(
                  args.workspaceId,
                  args.companyId,
                  url,
                  accountKey,
                  true,
                  pageSignal,
                  args.evidenceVersion,
                );
                const body = compactWorkflowPageText(
                  crawled.modelText ?? crawled.text,
                  DEEP_PAGE_MODEL_TEXT_MAX_CHARS,
                ).text;
                if (!body.trim()) return;
                pages.push({
                  url: crawled.url,
                  text: body,
                  forOfferings: shouldExtractOfferingsForWebsitePage({
                    url: crawled.url,
                    homepage: args.website,
                  }),
                });
              } catch (error) {
                if (isExecutionControlError(error) || signal?.aborted) throw error;
                if (pageSignal?.aborted) return;
                console.warn(
                  `[understanding-deep] retry subpage load failed ${url}: ${scrubInlinePiiForWorkflowHistory(String(error)).slice(0, 160)}`,
                );
              }
            },
          );

          signal?.throwIfAborted();
          if (pages.length === 0) {
            throw ApplicationFailure.nonRetryable(
              'The homepage has no admitted website content for deep retry',
              'EMPTY_HOMEPAGE_CONTENT',
            );
          }

          const needProfile =
            !loadedMeta.profile?.industry?.trim() && !loadedMeta.profile?.industryCode?.trim()
              ? true
              : !loadedMeta.profile?.summary?.trim();
          const fastCommandId =
            loadedMeta.latestFast && matchesStageRunWebsite(loadedMeta.latestFast.website, args.website)
              ? loadedMeta.latestFast.commandId
              : undefined;

          return {
            pages,
            needProfile,
            ...(fastCommandId ? { fastCommandId } : {}),
          };
        } catch (error) {
          return websiteDeadlineFailure(error, signal, args.deadlineAt);
        }
      }));
    },

    /**
     * 两段式后台深度单槽批处理活动：
     * - 零网络重抓，直接消费工作流内存中的已抓页面文本；
     * - 站内并发上限 4、每 10 秒上报心跳；
     * - 单页失败仅记入 partialPages，不阻断其余页面进入终稿替换；全部失败时抛出让工作流记录 deep=failed（保留首屏）。
     */
    async runDeepWebsiteExtraction(args: UnderstandingInput & {
      pages: DeepExtractionPageInput[];
      needProfile?: boolean;
      guided?: boolean;
      /** 软截止毫秒（缺省 185s）：到点后不再派发新子任务，已完成的页面正常返回。 */
      softDeadlineMs?: number;
      /** 硬返回毫秒（缺省 205s）：对仍在跑的慢页发子任务超时信号，避免活动被 startToClose 整体杀死。 */
      hardReturnMs?: number;
    }): Promise<DeepWebsiteExtractionResult> {
      return withActivityHeartbeat(DEEP_EXTRACTION_HEARTBEAT_MS, () =>
        withCompanyAttempt(args, async (accountKey) => {
          const guided = args.guided !== false;
          const cancellation = activityCancellationSignal();
          const softBudgetMs = Math.max(
            50,
            Math.min(
              DEEP_EXTRACTION_SOFT_DEADLINE_MS,
              args.softDeadlineMs ?? DEEP_EXTRACTION_SOFT_DEADLINE_MS,
            ),
          );
          const hardBudgetMs = Math.max(
            softBudgetMs + 50,
            Math.min(
              DEEP_EXTRACTION_HARD_RETURN_MS,
              args.hardReturnMs ?? Math.max(softBudgetMs + 20_000, DEEP_EXTRACTION_HARD_RETURN_MS),
            ),
          );
          const startedAt = Date.now();
          const softCutoffAt = startedAt + softBudgetMs;
          const softAbort = new AbortController();
          const hardTimer = setTimeout(() => {
            softAbort.abort(new DOMException('DEEP_EXTRACTION_SOFT_DEADLINE', 'TimeoutError'));
          }, hardBudgetMs);

          const claimsContract = getTask('company_understanding.extract_claims', args.evidenceVersion);
          const offeringsContract = getTask('company_understanding.extract_offerings', args.evidenceVersion);

          const claimPages: WebsiteClaimPage[] = [];
          const offeringPages: DeepReplacementOfferingPage[] = [];
          const processedClaimPageUrls: string[] = [];
          const processedOfferingPageUrls: string[] = [];
          const failedPageUrls = new Set<string>();
          const modelCounts = new Map<string, number>();
          let profile: DeepReplacementProfile | null | undefined;
          let succeededTasks = 0;
          let firstTaskError: unknown;

          const recordAnsweredModel = (name: string | undefined) => {
            const trimmed = name?.trim();
            if (!trimmed) return;
            modelCounts.set(trimmed, (modelCounts.get(trimmed) ?? 0) + 1);
          };

          const subtaskSignal = (baseSignal: AbortSignal | undefined): AbortSignal => {
            const signals: AbortSignal[] = [softAbort.signal];
            if (baseSignal) signals.push(baseSignal);
            return AbortSignal.any(signals);
          };

          type BatchTask = {
            pageUrl: string;
            run: () => Promise<void>;
          };
          const tasks: BatchTask[] = [];
          const validPages = args.pages.filter((page) => page.text.trim().length > 0);
          const offeringBodies = offeringPageBodies(validPages);
          const homePage = validPages.find((page) => page.isHomepage) ?? validPages[0];

          for (const page of validPages) {
            tasks.push({
              pageUrl: page.url,
              run: async () => {
                const { model, signal, runtimeOptions } = websiteModelAttempt(
                  claimsContract,
                  true,
                  undefined,
                  'deep',
                );
                const mergedSignal = subtaskSignal(signal);
                const result = await executeSkillWithRuntime(
                  deps.skills ?? STATIC_SKILL_RESOLVER,
                  deps.gateway,
                  'company.understanding.extract',
                  {
                    task: claimsContract?.id ?? 'company_understanding.extract_claims',
                    prompt: buildWebsiteExtractionPrompt(page.text, true),
                    system: withUntrustedWebContentGuard(claimsContract?.description),
                    model,
                    signal: mergedSignal,
                    schema: claimsContract?.outputSchema ?? { required: ['claims'] },
                  },
                  {
                    workspaceId: args.workspaceId,
                    runId: accountKey,
                    correlationId: attemptCorrelationId()
                      ? `${attemptCorrelationId()}:deep-claims:${page.url}`
                      : `deep-claims:${page.url}`,
                    durableResultSchema: 'understanding-claims/v1',
                    ...(args.evidenceVersion === 1 ? { websiteEvidenceVersion: 1 as const } : {}),
                  },
                  { ...runtimeOptions, telemetry: deps.runtimeTelemetry },
                ).catch((error: unknown) => websiteModelFailure(error, mergedSignal, undefined));

                const fromModel = (result.data as { claims?: ExtractedWebsiteClaim[] })?.claims;
                if (!Array.isArray(fromModel)) throw new Error('UNDERSTANDING_CLAIMS_INVALID');
                const siteContext = { sourceUrl: page.url };
                const claims = fromModel.flatMap((claim) => {
                  const span = resolveWebsiteClaimEvidence(claim, page.text, siteContext);
                  return span ? [{ ...claim, evidence: span.rawQuote }] : [];
                });
                const marketEv = websiteMarketEvidenceSnippets(page.text, page.url);
                const seen = new Set(claims.map((claim) => claim.evidence));
                for (const [type, snippets] of [
                  ['market', marketEv.markets],
                  ['company_fact', marketEv.home],
                ] as const) {
                  for (const snippet of snippets) {
                    if (seen.has(snippet)) continue;
                    const claim = { type, statement: snippet, evidence: snippet, confidence: 1 };
                    if (hasReviewableWebsiteEvidence(claim, page.text, siteContext)) {
                      claims.push(claim);
                      seen.add(snippet);
                    }
                  }
                }
                claimPages.push({ url: page.url, claims });
                processedClaimPageUrls.push(page.url);
                recordAnsweredModel(
                  result.model ||
                    result.runtimeExecution?.gatewayResolvedModel ||
                    result.runtimeExecution?.runtimeResolvedAlias,
                );
                succeededTasks += 1;
              },
            });

            if (page.forOfferings) {
              tasks.push({
                pageUrl: page.url,
                run: async () => {
                  const { model, signal, runtimeOptions } = websiteModelAttempt(
                    offeringsContract,
                    guided,
                    undefined,
                    'deep',
                  );
                  const mergedSignal = subtaskSignal(signal);
                  const result = await executeSkillWithRuntime(
                    deps.skills ?? STATIC_SKILL_RESOLVER,
                    deps.gateway,
                    'company.understanding.extract_offerings',
                    {
                      task: offeringsContract?.id ?? 'company_understanding.extract_offerings',
                      prompt: buildWebsiteExtractionPrompt(offeringBodies.get(page.url) ?? page.text, guided),
                      system: buildWebsiteOfferingSystem(offeringsContract?.description, guided),
                      model,
                      signal: mergedSignal,
                      schema: offeringsContract?.outputSchema ?? { required: ['offerings'] },
                    },
                    {
                      workspaceId: args.workspaceId,
                      runId: accountKey,
                      correlationId: attemptCorrelationId()
                        ? `${attemptCorrelationId()}:deep-offerings:${page.url}`
                        : `deep-offerings:${page.url}`,
                      durableResultSchema: 'understanding-offerings/v1',
                      ...(args.evidenceVersion === 1 ? { websiteEvidenceVersion: 1 as const } : {}),
                    },
                    { ...runtimeOptions, telemetry: deps.runtimeTelemetry },
                  ).catch((error: unknown) => websiteModelFailure(error, mergedSignal, undefined));

                  const fromModel = (result.data as { offerings?: ExtractedOffering[] })?.offerings;
                  if (!Array.isArray(fromModel)) throw new Error('UNDERSTANDING_OFFERINGS_INVALID');
                  const siteContext = { sourceUrl: page.url };
                  const offerings = fromModel.flatMap((offering) => {
                    const span = resolveWebsiteOfferingEvidence(offering, page.text, siteContext);
                    return span ? [applySanitizedWebsiteOfferingSpan(offering, span)] : [];
                  });
                  offeringPages.push({ url: page.url, offerings });
                  processedOfferingPageUrls.push(page.url);
                  recordAnsweredModel(
                    result.model ||
                      result.runtimeExecution?.gatewayResolvedModel ||
                      result.runtimeExecution?.runtimeResolvedAlias,
                  );
                  succeededTasks += 1;
                },
              });
            }
          }

          if (args.needProfile && homePage) {
            const profileInputText = buildWebsiteProfileInputText(
              args.pages,
              args.website,
              DEEP_PAGE_MODEL_TEXT_MAX_CHARS,
            );
            tasks.push({
              pageUrl: homePage.url,
              run: async () => {
                const extracted = await extractWebsiteProfile(
                  {
                    ...args,
                    text: profileInputText,
                    stage: 'deep',
                  },
                  accountKey,
                  true,
                  softAbort.signal,
                );
                profile = extracted.profile;
                recordAnsweredModel(
                  extracted.model ?? websiteUnderstandingDeepModel('company_understanding.extract_profile'),
                );
                succeededTasks += 1;
              },
            });
          }

          try {
            await runWithConcurrencyLimit(
              tasks,
              DEEP_EXTRACTION_CONCURRENCY,
              async (task) => {
                if (cancellation?.aborted) {
                  throw cancellation.reason ?? new Error('DEEP_EXTRACTION_CANCELLED');
                }
                // 超过软截止后不再派发新子任务，未处理页面记为 partialPages 并保留其首屏结果。
                if (Date.now() >= softCutoffAt || softAbort.signal.aborted) {
                  failedPageUrls.add(task.pageUrl);
                  firstTaskError ??= ApplicationFailure.nonRetryable(
                    'DEEP_EXTRACTION_SOFT_DEADLINE',
                    'TimeoutError',
                  );
                  return;
                }
                try {
                  await task.run();
                } catch (error) {
                  if (
                    isExecutionControlError(error) ||
                    error instanceof SkillUnavailableError ||
                    (error instanceof ApplicationFailure &&
                      error.nonRetryable &&
                      error.type?.startsWith('SKILL_')) ||
                    cancellation?.aborted
                  ) {
                    throw error;
                  }
                  failedPageUrls.add(task.pageUrl);
                  firstTaskError ??= softAbort.signal.aborted
                    ? ApplicationFailure.nonRetryable('DEEP_EXTRACTION_SOFT_DEADLINE', 'TimeoutError')
                    : error;
                  console.warn(
                    `[understanding-deep] page subtask failed ${task.pageUrl}: ${scrubInlinePiiForWorkflowHistory(String(error)).slice(0, 160)}`,
                  );
                }
              },
            );
          } finally {
            clearTimeout(hardTimer);
          }

          if (succeededTasks === 0) {
            if (softAbort.signal.aborted || Date.now() >= softCutoffAt) {
              throw ApplicationFailure.nonRetryable('DEEP_EXTRACTION_SOFT_DEADLINE', 'TimeoutError');
            }
            if (firstTaskError !== undefined) {
              throw firstTaskError;
            }
          }

          const rankedModels = [...modelCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([name]) => name);
          const resolvedModel =
            rankedModels.length > 0
              ? rankedModels.join(',').slice(0, 120)
              : websiteUnderstandingDeepModel('company_understanding.extract_claims');

          return {
            claimPages,
            offeringPages,
            processedClaimPageUrls,
            processedOfferingPageUrls,
            ...(profile !== undefined ? { profile } : {}),
            partialPages: failedPageUrls.size,
            model: resolvedModel,
          };
        }),
      );
    },

    /**
     * 两段式后台深度终稿原子落库：在 lockCompanyProfile + 命令代次锁下按 §3 保护人工动作并升级首屏草稿。
     * 放行 REVIEW 与 ACTIVE 档案（不降级 ACTIVE）。
     */
    async persistDeepUnderstanding(args: UnderstandingInput & {
      claimPages: WebsiteClaimPage[];
      homepageReceipt?: { url: string; receipt: DurableExecutionReceipt };
      offeringPages: DeepReplacementOfferingPage[];
      pageTexts?: { url: string; text: string }[];
      processedClaimPageUrls?: string[];
      processedOfferingPageUrls?: string[];
      fastCommandId?: string;
      mergeClaimsIntoOfferings?: boolean;
      guided?: boolean;
      profile?: DeepReplacementProfile | null;
      fastProfileSnapshot?: DeepReplacementProfile | null;
      model?: string;
      partialPages?: number;
    }): Promise<{ delta: DeepUnderstandingDelta; profileUpdated: boolean }> {
      return withUnderstandingWrite(
        args,
        async (tx) => {
          if (!args.commandId) {
            throw ApplicationFailure.nonRetryable(
              'CUSTOMER_COMMAND_BINDING_INVALID',
              'CUSTOMER_COMMAND_BINDING_INVALID',
            );
          }
          if (args.homepageReceipt) {
            const { url, receipt } = args.homepageReceipt;
            await applyDomainAckConsumerTransaction({
              transaction: tx, producerId: crawlProducer(receipt), receipt,
              domainAckKey: `${args.companyId}:${url}:crawl`, domainRevision: receipt.resultDigest,
              apply: async () => undefined,
            });
          }
          const result = await replaceFastWebsiteArtifactsWithDeep(tx, {
            authority: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              commandId: args.commandId,
              website: args.website,
            },
            claimPages: args.claimPages,
            offeringPages: args.offeringPages,
            pageTexts: args.pageTexts,
            processedClaimPageUrls: args.processedClaimPageUrls,
            processedOfferingPageUrls: args.processedOfferingPageUrls,
            fastCommandId: args.fastCommandId,
            mergeClaimsIntoOfferings: args.mergeClaimsIntoOfferings,
            guided: args.guided,
            profile: args.profile,
            fastProfileSnapshot: args.fastProfileSnapshot,
            model: args.model,
            partialPages: args.partialPages,
            similarity: jaccard,
            onConflict: async (claimId, rivalId, claimType) => {
              await tx.knowledgeConflict.create({
                data: {
                  workspaceId: args.workspaceId,
                  companyId: args.companyId,
                  claimAId: rivalId,
                  claimBId: claimId,
                  claimType,
                },
              });
              await tx.outboxEvent.create({
                data: {
                  workspaceId: args.workspaceId,
                  eventType: 'KnowledgeConflictDetected',
                  aggregateType: 'CompanyProfile',
                  aggregateId: args.companyId,
                  payload: { claimAId: rivalId, claimBId: claimId, type: claimType },
                },
              });
            },
          });
          return { delta: result.delta, profileUpdated: result.profileUpdated };
        },
        { allowedStatuses: ['REVIEW', 'ACTIVE'] },
      );
    },

    /**
     * 两段式后台深度阶段失败/取消保底：仅更新 understanding_stage_run (stage='deep')，
     * 绝不修改 company_profile.status、understandingFailedAt 或首屏数据。
     */
    async recordDeepUnderstandingFailure(args: UnderstandingInput & {
      failure: UnderstandingFailure;
      cancelled?: boolean;
    }): Promise<void> {
      const label = understandingFailureLabel(args.failure);
      if (label === null) {
        throw ApplicationFailure.nonRetryable(
          'UNDERSTANDING_FAILURE_INVALID',
          'UNDERSTANDING_FAILURE_INVALID',
        );
      }
      await withUnderstandingWrite(
        args,
        async (tx, profile) => {
          if (!args.commandId || !profile.website) return;
          await markUnderstandingStageFailedOrCancelled(tx, {
            workspaceId: args.workspaceId,
            companyId: args.companyId,
            commandId: args.commandId,
            website: profile.website,
            stage: 'deep',
            cancelled: Boolean(args.cancelled),
            errorCode: label,
          });
        },
        { allowedStatuses: ['REVIEW', 'ACTIVE'] },
      );
    },

    async persistWebsiteHomeDraft(args: UnderstandingInput & { page: CrawledPage }): Promise<boolean> {
      if (args.evidenceVersion !== 1) return false;
      const { page } = args;
      const quotes = websiteDraftQuotes(page.modelText ?? '');
      const sourceUrl = publicEvidenceSourceUrl(page.url);
      const verifiedOrigins = page.verifiedOrigin ? [page.verifiedOrigin] : undefined;
      if (!quotes.length || !sourceUrl || !isCompanyWebsitePageUrl(sourceUrl, new URL(args.website).hostname, verifiedOrigins)) return false;
      return withFastWrite('home-draft', args, async tx => {
        const claims = quotes.map(quote => ({ type: 'company_fact', statement: quote, evidence: quote, confidence: 1 }));
        const result = await persistVersionedWebsiteClaims(tx, args, [{ url: sourceUrl, claims }], { draft: true });
        return result.citations > 0;
      });
    },

    async persistWebsiteProgress(args: UnderstandingInput & {
      pages: WebsiteProgressPage[];
      backfill?: true;
    }): Promise<void> {
      if (args.evidenceVersion !== 1 && !args.backfill) return;
      const prefix = args.evidenceVersion === 1 ? WEBSITE_PROGRESS_SOURCE_PREFIX : BACKFILL_SOURCE_PREFIX;
      // Non-v1 also checkpoints an all-UNFINISHED batch before REVIEW.
      // Parallel loaders can return the same set in a different order.
      const pending = args.backfill && args.evidenceVersion !== 1 &&
        args.pages.every(page => page.status === 'UNFINISHED');
      const operation = args.backfill && !pending ? 'backfill' : 'progress';
      const request = pending ? { ...args, pages: [...args.pages].sort((a, b) => a.url < b.url ? -1 : a.url > b.url ? 1 : 0) } : args;
      await withFastWrite(operation, request, async tx => {
        for (const page of args.pages) {
          const urlHash = createHash('sha256').update(page.url).digest('hex').slice(0, 24);
          const ingestKey = `${prefix}${args.commandId}:${urlHash}`;
          await tx.knowledgeSource.upsert({
            where: { companyId_ingestKey: { companyId: args.companyId, ingestKey } },
            update: { status: page.status },
            create: { workspaceId: args.workspaceId, companyId: args.companyId, ingestKey,
              type: 'website_progress', uri: page.url, status: page.status },
          });
        }
      });
    },

    /**
     * A stage failure the workflow could not absorb: the profile returns to
     * DRAFT (nothing was enriched for use) and keeps `stage:errorType`, one
     * closed token each, never a message. Any other shape is refused, not written.
     */
    async recordUnderstandingFailure(args: UnderstandingAuthorityInput & {
      companyId: string;
      failure: UnderstandingFailure;
      website?: string;
    }): Promise<void> {
      const label = understandingFailureLabel(args.failure);
      if (label === null) {
        throw ApplicationFailure.nonRetryable(
          'UNDERSTANDING_FAILURE_INVALID',
          'UNDERSTANDING_FAILURE_INVALID',
        );
      }
      // Reserve one connection for both authorization and the status write.
      await withFastWrite('failure', args, async (tx, profile) => {
        const cancelled = args.failure.errorType === 'CancelledFailure';
        if (args.evidenceVersion === 1) {
          const saved = await tx.knowledgeSource.findUnique({
            where: { companyId_ingestKey: { companyId: args.companyId, ingestKey: `${HOME_DRAFT_SOURCE_PREFIX}${args.commandId}` } },
            select: { id: true },
          });
          if (saved) {
            await tx.companyProfile.update({
              where: { id: args.companyId },
              data: {
                status: cancelled ? 'DRAFT' : 'REVIEW',
                understandingPartial: true, version: { increment: 1 },
                understandingFailedAt: new Date(), understandingLastError: label,
              },
            });
            if (args.commandId && profile.website) {
              await markUnderstandingStageFailedOrCancelled(tx, {
                workspaceId: args.workspaceId,
                companyId: args.companyId,
                commandId: args.commandId,
                website: profile.website,
                stage: 'fast',
                cancelled,
                errorCode: label,
              });
            }
            return;
          }
        }
        await tx.companyProfile.update({
          where: { id: args.companyId },
          data: {
            status: 'DRAFT',
            version: { increment: 1 },
            understandingFailedAt: new Date(),
            understandingLastError: label,
            understandingPartial: false,
          },
        });
        if (args.commandId && profile.website) {
          await markUnderstandingStageFailedOrCancelled(tx, {
            workspaceId: args.workspaceId,
            companyId: args.companyId,
            commandId: args.commandId,
            website: profile.website,
            stage: 'fast',
            cancelled,
            errorCode: label,
          });
        }
      });
    },

    async crawlWebsite(
      args: UnderstandingInput & InteractiveExtractionTiming & { reportDelay?: true },
    ): Promise<CrawledPage> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const signal = websiteDeadlineSignal(args.deadlineAt);
        const cachedPlan = args.reportDelay && cachedHomepagePlan(args.website);
        if (cachedPlan) return { url: args.website, text: '', deferredHomepage: cachedPlan };
        let crawled: CrawledPage;
        try {
          crawled = await fetchHomepage(args, accountKey, signal);
        } catch (error) {
          const deferredHomepage = args.reportDelay && delayedHomepage(error, args.website);
          if (deferredHomepage) return { url: args.website, text: '', deferredHomepage };
          return websiteDeadlineFailure(error, signal, args.deadlineAt);
        }
        const maxChars = Math.min(MAX_PAGE_CHARS, resolveTemporalHistoryTextMaxChars());
        // Scheduling hint only. The broker still enforces robots on every physical request.
        const delay = args.reportDelay ? Math.max(
          crawled.crawlDelayMs ?? 0,
          cachedRobotsRule(new URL(crawled.url).origin)?.crawlDelayMs ?? 0,
        ) : 0;
        return {
          ...(delay > 0 ? { crawlDelayMs: delay } : {}),
          url: args.evidenceVersion === 1 ? crawled.url : args.website,
          text: compactWorkflowPageText(crawled.text, maxChars).text,
          ...(crawled.modelText !== undefined ? { modelText: crawled.modelText } : {}),
          ...(crawled.verifiedOrigin ? { verifiedOrigin: crawled.verifiedOrigin } : {}),
          ...(crawled.durableReceipt
            ? { durableReceipt: crawled.durableReceipt }
            : {}),
        };
      }));
    },

    async crawlDeferredHomepage(
      args: UnderstandingInput & { deferred: DeferredHomepage; deadlineAt: number;
        link?: SellerWebsiteLink; render?: boolean; subpage?: true },
    ): Promise<CrawledPage & { waitMs?: number; redirect?: string; needsRender?: true }> {
      return withActivityHeartbeat(INTERACTIVE_MODEL_HEARTBEAT_MS, () => withCompanyAttempt(args, async accountKey => {
        const { readyAt, delayMs } = args.deferred;
        const url = args.link?.url ?? args.deferred.url;
        const authority = websiteAuthority(args.website);
        if (!authority || !belongsToSite(url, authority) || classifySellerWebsiteChannel(args.website) !== 'official_website' ||
            !Number.isSafeInteger(delayMs) || delayMs <= HOMEPAGE_DEFER_THRESHOLD_MS ||
            delayMs > MAX_DEFERRED_HOMEPAGE_DELAY_MS || !Number.isSafeInteger(readyAt) || Date.now() < readyAt) {
          throw ApplicationFailure.nonRetryable('ROBOTS_DISALLOWED', 'ROBOTS_DISALLOWED');
        }
        const target = new URL(url);
        const seed = new URL(args.website);
        if ((!args.link && (target.pathname !== seed.pathname || target.search !== seed.search)) ||
            !['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
            (seed.protocol === 'https:' && target.protocol !== 'https:')) {
          throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
        }
        const signal = websiteDeadlineSignal(args.deadlineAt);
        const current = () => withUnderstandingWrite(args, async tx => {
          const deep = await tx.understandingStageRun.findFirst({
            where: { workspaceId: args.workspaceId, companyId: args.companyId, commandId: args.commandId,
              website: args.website, stage: 'deep', state: 'running' },
            select: { id: true },
          });
          return Boolean(deep);
        }, { allowedStatuses: ['REVIEW', 'ACTIVE'] });
        if (!await current()) {
          throw ApplicationFailure.nonRetryable('UNDERSTANDING_STAGE_CLOSED', 'UNDERSTANDING_STAGE_CLOSED');
        }
        const rule = cachedRobotsRule(target.origin);
        if ((rule?.crawlDelayMs ?? 0) > MAX_DEFERRED_HOMEPAGE_DELAY_MS) {
          throw ApplicationFailure.nonRetryable('ROBOTS_CRAWL_DELAY_EXCEEDED', 'ROBOTS_CRAWL_DELAY_EXCEEDED');
        }
        let redirect: string | undefined;
        const context = {
          deferredSellerHomepage: delayMs,
          authorizeExternalAction: current,
          onDeferredRedirect: (next: string) => { redirect = next; },
        };
        try {
          let page: CrawledPage;
          if (args.render) {
            const rendered = await invokeCrawl<Crawl4aiRenderInput, CrawlHtmlResult & { robotsBlocked?: boolean }>(
              'crawl4ai.render', { url, spaMode: true, waitUntil: 'domcontentloaded', delayBeforeReturnHtmlSeconds: 1 },
              args.workspaceId, args.companyId, accountKey, signal, { ...context, preResolvedRenderUrl: url },
            );
            if (rendered.data.robotsBlocked || !belongsToSite(rendered.data.url, authority)) {
              throw ApplicationFailure.nonRetryable('ROBOTS_DISALLOWED', 'ROBOTS_DISALLOWED');
            }
            const text = args.evidenceVersion === 1
              ? extractHttpFirstPageFromHtml(rendered.data.html, url, {
                  captureNavigation: captureSellerWebsiteNavigation, navigationRecipe: SELLER_WEBSITE_NAVIGATION_RECIPE,
                  evidenceBlocks: true,
                })?.markdown ?? ''
              : extractHomepageMarkdown(rendered.data.html, url);
            page = { url, text, ...(args.evidenceVersion === 1 ? { modelText: sellerWebsiteModelText(text) } : {}),
              ...(rendered.durableReceipt ? { durableReceipt: rendered.durableReceipt } : {}) };
          } else {
            page = await crawlViaBroker(args.workspaceId, args.companyId, url, accountKey, true, signal,
              args.evidenceVersion, context);
          }
          if (!belongsToSite(page.url, authority)) {
            throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
          }
          // The home needs a body. Keep concise product and contact pages just
          // like the normal backfill, including their navigation for followups.
          const usable = args.subpage ? page.text.trim()
            : args.evidenceVersion === 1 ? page.modelText?.trim() : hasHomepageBody(page.text);
          if (!usable && !args.render) return { url, text: '', needsRender: true as const };
          if (!usable) throw ApplicationFailure.nonRetryable('EMPTY_HOMEPAGE_CONTENT', 'EMPTY_HOMEPAGE_CONTENT');
          return { ...page, productRole: args.link?.productRole,
            text: compactWorkflowPageText(page.text, Math.min(MAX_PAGE_CHARS, resolveTemporalHistoryTextMaxChars())).text };
        } catch (error) {
          if (error instanceof DeferredDomainWait) return { url, text: '', waitMs: error.waitMs };
          if (redirect && belongsToSite(redirect, authority) && error instanceof ApplicationFailure &&
              error.type === 'ROBOTS_DISALLOWED') return { url, text: '', redirect };
          if ((cachedRobotsRule(target.origin)?.crawlDelayMs ?? 0) > MAX_DEFERRED_HOMEPAGE_DELAY_MS) {
            throw ApplicationFailure.nonRetryable('ROBOTS_CRAWL_DELAY_EXCEEDED', 'ROBOTS_CRAWL_DELAY_EXCEEDED');
          }
          throw error;
        }
      }));
    },

    /** Deterministic: pick key subpages (products/about/certifications/cases/contact…). */
    async selectSubpages(args: UnderstandingAuthorityInput & { markdown: string; website: string }): Promise<string[]> {
      await requireCommand(args);
      return selectKeySubpages(extractSameSiteLinks(args.markdown, args.website), MAX_UNDERSTANDING_SUBPAGES);
    },

    async selectWebsiteSubpages(
      args: UnderstandingAuthorityInput & { markdown: string; website: string },
    ): Promise<SellerWebsiteLink[]> {
      await requireCommand(args);
      return selectSellerWebsiteSubpages(extractSellerWebsiteLinks(args.markdown, args.website), MAX_GUIDED_SUBPAGES);
    },

    async crawlWebsitePage(
      args: UnderstandingInput & { link: SellerWebsiteLink; deadlineAt: number },
    ): Promise<CrawledPage | null> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const signal = websiteDeadlineSignal(args.deadlineAt);
        try {
          const { url, text, durableReceipt, modelText } = await crawlViaBroker(
            args.workspaceId, args.companyId, args.link.url, accountKey, true, signal, args.evidenceVersion,
          );
          if (!text.trim()) return null;
          const maxChars = Math.min(MAX_PAGE_CHARS, resolveTemporalHistoryTextMaxChars());
          return {
            url,
            text: compactWorkflowPageText(text, maxChars).text,
            ...(args.link.productRole ? { productRole: args.link.productRole } : {}),
            ...(modelText !== undefined ? { modelText } : {}),
            ...(durableReceipt ? { durableReceipt } : {}),
          };
        } catch (error) {
          return websiteDeadlineFailure(error, signal, args.deadlineAt);
        }
      }));
    },

    async renderInteractiveWebsiteCatalog(
      args: UnderstandingInput & { page: CrawledPage; deadlineAt: number },
    ): Promise<CatalogRenderResult> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const signal = websiteDeadlineSignal(args.deadlineAt);
        const maxChars = Math.min(MAX_PAGE_CHARS, resolveTemporalHistoryTextMaxChars());
        try {
          return await renderWebsiteCatalog(args, args.page, accountKey, maxChars, signal);
        } catch (error) {
          return websiteDeadlineFailure(error, signal, args.deadlineAt);
        }
      }));
    },

    /** Crawl subpages, tolerating individual failures — a broken page must not kill the run. */
    async crawlPages(
      args: UnderstandingAuthorityInput & { companyId: string } & (
        { urls: string[]; guided?: never; deadlineAt?: never } |
        (InteractiveExtractionTiming & { website: string; subpages: SellerWebsiteLink[]; guided: true })
      ),
    ): Promise<{ pages: CrawledPage[] }> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const maxChars = Math.min(MAX_PAGE_CHARS, resolveTemporalHistoryTextMaxChars());
        const signal = websiteDeadlineSignal(args.deadlineAt);
        try {
          const crawl = async (links: SellerWebsiteLink[]): Promise<CrawledPage[]> => {
            const settled = await Promise.allSettled(links.map(({ url }) =>
              crawlViaBroker(args.workspaceId, args.companyId, url, accountKey, Boolean(args.guided), signal)));
            if (args.deadlineAt !== undefined) signal?.throwIfAborted();
            return settled.flatMap((result, index) => {
              if (result.status === 'rejected') {
                if (isExecutionControlError(result.reason)) throw result.reason;
                console.warn(`[understanding] subpage crawl failed ${links[index].url}: ${scrubInlinePiiForWorkflowHistory(String(result.reason)).slice(0, 200)}`);
                return [];
              }
              const { url, text, durableReceipt } = result.value;
              const { productRole } = links[index];
              return text.trim() ? [{
                url,
                ...(productRole ? { productRole } : {}),
                text: compactWorkflowPageText(text, maxChars).text,
                ...(durableReceipt ? { durableReceipt } : {}),
              }] : [];
            });
          };

          const subpages = args.guided ? args.subpages.slice(0, MAX_GUIDED_SUBPAGES) : args.urls.map((url) => ({ url }));
          const scheduledUrls = args.guided ? [args.website, ...subpages.map(({ url }) => url)] : [];
          let pages: CrawledPage[];
          if (args.deadlineAt === undefined) {
            pages = await crawl(subpages);
            if (args.guided) pages.push(...await crawl(selectSellerWebsiteFollowups(pages, scheduledUrls)));
          } else {
            // An overseas-office page can be fetched as soon as its parent is
            // ready, even while an unrelated product page is rendering.
            const initial = subpages.map((link) => ({ link, result: crawl([link]) }));
            const followups = new Map<string, Promise<CrawledPage[]>>();
            const follow = async (group: 'product' | 'market') => {
              const sources = await Promise.all(initial
                .filter(({ link }) => sellerWebsiteFollowupGroup(link) === group)
                .map(({ result }) => result));
              const [link] = selectSellerWebsiteFollowups(sources.flat(), scheduledUrls);
              if (!link) return [];
              const key = sellerWebsiteUrlKey(link.url);
              const pending = followups.get(key);
              if (pending) return pending;
              const result = crawl([link]);
              followups.set(key, result);
              return result;
            };
            const [first, product, market] = await Promise.all([
              Promise.all(initial.map(({ result }) => result)),
              follow('product'),
              follow('market'),
            ]);
            const followed = [...new Map([...product, ...market].map((page) => [sellerWebsiteUrlKey(page.url), page])).values()];
            pages = [...first.flat(), ...followed];
          }
          if (args.guided) {
            const hasDetailPage = pages.some((page) => page.productRole === 'detail');
            const catalog = pages.filter((page) =>
              (page.productRole === 'catalog' || (page.productRole === 'index' && !hasDetailPage)) &&
              !hasSellerCatalogProductLinks(page)).at(-1);
            if (catalog) {
              const rendered = await renderWebsiteCatalog(args, catalog, accountKey, maxChars, signal);
              pages[pages.indexOf(catalog)] = rendered.page ?? catalog;
            }
          }
          return { pages };
        } catch (error) {
          return websiteDeadlineFailure(error, signal, args.deadlineAt);
        }
      }));
    },

    async extractClaims(args: UnderstandingAuthorityInput & InteractiveExtractionTiming & {
      text: string;
      sourceUrl?: string;
      stage?: 'fast' | 'deep';
    }): Promise<{
      claims: ExtractedWebsiteClaim[];
      durableReceipt?: DurableExecutionReceipt;
    }> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const contract = getTask('company_understanding.extract_claims', args.evidenceVersion);
        const { model, signal, runtimeOptions } = websiteModelAttempt(
          contract,
          Boolean(args.sourceUrl),
          args.deadlineAt,
          args.stage,
        );
        const result = await executeSkillWithRuntime(
          deps.skills ?? STATIC_SKILL_RESOLVER,
          deps.gateway,
          'company.understanding.extract',
          {
            task: contract?.id ?? 'company_understanding.extract_claims',
            prompt: buildWebsiteExtractionPrompt(args.text, Boolean(args.sourceUrl)),
            system: withUntrustedWebContentGuard(contract?.description),
            model,
            signal,
            schema: contract?.outputSchema ?? { required: ['claims'] },
          },
          {
            workspaceId: args.workspaceId,
            runId: accountKey,
            correlationId: attemptCorrelationId(args.recoveryOfActivityId),
            durableResultSchema: 'understanding-claims/v1',
            ...(args.evidenceVersion === 1 ? { websiteEvidenceVersion: 1 as const } : {}),
          },
          { ...runtimeOptions, telemetry: deps.runtimeTelemetry },
        ).catch((error: unknown) => websiteModelFailure(error, signal, args.deadlineAt));
        const fromModel = (result.data as { claims?: ExtractedWebsiteClaim[] })?.claims;
        if (!Array.isArray(fromModel)) throw new Error('UNDERSTANDING_CLAIMS_INVALID');
        const siteContext = {
          sourceUrl: args.sourceUrl,
        };
        const claims = fromModel.flatMap(claim => {
          const span = resolveWebsiteClaimEvidence(claim, args.text, siteContext);
          return span ? [{ ...claim, evidence: span.rawQuote }] : [];
        });
        if (args.sourceUrl) {
          const evidence = websiteMarketEvidenceSnippets(args.text, args.sourceUrl);
          const seen = new Set(claims.map((claim) => claim.evidence));
          for (const [type, snippets] of [['market', evidence.markets], ['company_fact', evidence.home]] as const) {
            for (const snippet of snippets) {
              if (seen.has(snippet)) continue;
              const claim = { type, statement: snippet, evidence: snippet, confidence: 1 };
              if (hasReviewableWebsiteEvidence(claim, args.text, siteContext)) {
                claims.push(claim);
                seen.add(snippet);
              }
            }
          }
        }
        return {
          claims,
          ...(result.durableReceipt ? { durableReceipt: result.durableReceipt } : {}),
        };
      }));
    },

    /** Keep the original combined activity available to historical workflows. */
    async extractAndPersistProfile(args: UnderstandingInput & { text: string }): Promise<void> {
      return withActivityHeartbeat(30_000, () => withCompanyAttempt(args, async (accountKey) => {
        await persistWebsiteProfile({ ...args, ...await extractWebsiteProfile(args, accountKey, false) });
      }));
    },

    async extractWebsiteProfile(args: UnderstandingInput & InteractiveExtractionTiming & {
      text: string;
      stage?: 'fast' | 'deep';
    }): Promise<WebsiteProfileExtraction> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const extracted = await extractWebsiteProfile(
          { ...args, text: websiteModelText(args.text, true) },
          accountKey,
          true,
        );
        return {
          profile: extracted.profile,
          ...(extracted.durableReceipt ? { durableReceipt: extracted.durableReceipt } : {}),
        };
      }));
    },

    async persistWebsiteProfile(args: UnderstandingInput & WebsiteProfileExtraction): Promise<void> {
      await persistWebsiteProfile(args);
    },

    async extractOfferings(args: UnderstandingAuthorityInput & InteractiveExtractionTiming & {
      text: string;
      sourceUrl?: string;
      guided?: true;
      stage?: 'fast' | 'deep';
    }): Promise<{
      offerings: ExtractedOffering[];
      durableReceipt?: DurableExecutionReceipt;
    }> {
      return withActivityHeartbeat(websiteActivityHeartbeat(args), () => withCompanyAttempt(args, async (accountKey) => {
        const contract = getTask('company_understanding.extract_offerings', args.evidenceVersion);
        const { model, signal, runtimeOptions } = websiteModelAttempt(
          contract,
          Boolean(args.guided),
          args.deadlineAt,
          args.stage,
        );
        const result = await executeSkillWithRuntime(
          deps.skills ?? STATIC_SKILL_RESOLVER,
          deps.gateway,
          'company.understanding.extract_offerings',
          {
            task: contract?.id ?? 'company_understanding.extract_offerings',
            prompt: buildWebsiteExtractionPrompt(args.text, Boolean(args.guided)),
            system: buildWebsiteOfferingSystem(contract?.description, args.guided),
            model,
            signal,
            schema: contract?.outputSchema ?? { required: ['offerings'] },
          },
          {
            workspaceId: args.workspaceId,
            runId: accountKey,
            correlationId: attemptCorrelationId(args.recoveryOfActivityId),
            durableResultSchema: 'understanding-offerings/v1',
            ...(args.evidenceVersion === 1 ? { websiteEvidenceVersion: 1 as const } : {}),
          },
          { ...runtimeOptions, telemetry: deps.runtimeTelemetry },
        ).catch((error: unknown) => websiteModelFailure(error, signal, args.deadlineAt));
        const fromModel = (result.data as { offerings?: ExtractedOffering[] })?.offerings;
        if (!Array.isArray(fromModel)) throw new Error('UNDERSTANDING_OFFERINGS_INVALID');
        const siteContext = {
          sourceUrl: args.sourceUrl,
        };
        return {
          offerings: fromModel.flatMap(offering => {
            const span = resolveWebsiteOfferingEvidence(offering, args.text, siteContext);
            return span ? [applySanitizedWebsiteOfferingSpan(offering, span)] : [];
          }),
          ...(result.durableReceipt ? { durableReceipt: result.durableReceipt } : {}),
        };
      }));
    },

    /**
     * Persist per-page claims. One knowledge_source per crawled page; every claim's
     * Evidence points at the actual page it came from (P-04 真实性). Cross-page
     * duplicates collapse into one claim with evidence from each page.
     */
    async persistClaims(
      args: UnderstandingInput & {
        stage?: 'fast';
        pages: {
          url: string;
          claims: ExtractedWebsiteClaim[];
          durableReceipt?: DurableExecutionReceipt;
          crawlDurableReceipt?: DurableExecutionReceipt;
        }[];
      },
    ): Promise<{ claimCount: number }> {
      // 幂等（PRD 11.16）：at-least-once 的活动重试不得重复写入。
      // 每页的 source+claims 在同一事务里原子落库，ingestKey = runId+页URL（两段式首屏为 fast:<commandId>:<url>）；
      // 已存在则整页跳过。
      const runId = Context.current().info.workflowExecution?.runId ?? Context.current().info.activityId;
      const claimCount = await withFastWrite('claims', args, async (tx) => {
        const result = await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: args.pages.flatMap((page) => [
            ...(page.durableReceipt ? [{
              producerId: 'company_understanding.extract_claims',
              receipt: page.durableReceipt,
              domainAckKey: `${args.companyId}:${page.url}:claims`,
              domainRevision: page.durableReceipt.resultDigest,
            }] : []),
            ...(page.crawlDurableReceipt ? [{
              producerId: crawlProducer(page.crawlDurableReceipt),
              receipt: page.crawlDurableReceipt,
              domainAckKey: `${args.companyId}:${page.url}:crawl`,
              domainRevision: page.crawlDurableReceipt.resultDigest,
            }] : []),
          ]),
          apply: async (transaction) => {
        if (args.evidenceVersion === 1) {
          const pages = args.pages.flatMap(page => {
            const sourceUrl = publicEvidenceSourceUrl(page.url);
            return sourceUrl ? [{ url: sourceUrl, claims: page.claims }] : [];
          });
          const result = await persistVersionedWebsiteClaims(transaction, args, pages, {
            runId,
            ...(args.stage ? { stage: args.stage } : {}),
            similarity: jaccard,
            onConflict: async (claimId, rivalId, claimType) => {
              await transaction.knowledgeConflict.create({ data: {
                workspaceId: args.workspaceId, companyId: args.companyId, claimAId: rivalId, claimBId: claimId, claimType,
              } });
              await transaction.outboxEvent.create({ data: {
                workspaceId: args.workspaceId, eventType: 'KnowledgeConflictDetected', aggregateType: 'CompanyProfile',
                aggregateId: args.companyId, payload: { claimAId: rivalId, claimBId: claimId, type: claimType },
              } });
            },
          });
          return result.created;
        }
        let appliedClaimCount = 0;
        const isFastStage = args.stage === 'fast' && Boolean(args.commandId);
        // KNW-004 冲突检测的对照集：本公司既有（其他来源/往次运行）的有效 Claim
        const priorClaims = await transaction.claim.findMany({
          where: { companyId: args.companyId, status: { in: ['APPROVED', 'NEEDS_REVIEW'] } },
          select: { id: true, type: true, statement: true },
        });
        const revokedStmtKeys = isFastStage
          ? new Set(
              (
                await transaction.claim.findMany({
                  where: { companyId: args.companyId, status: 'REVOKED' },
                  select: { statement: true },
                })
              ).map((row) => row.statement.toLowerCase().replace(/\s+/g, ' ').trim()),
            )
          : undefined;
        let conflictBudget = 20; // 防洪：单次运行最多报 20 组冲突
        const byStatement = new Map<string, string>(); // normalized statement → claim id
        for (const page of args.pages) {
          const claims = page.claims.filter((claim) => hasReviewableWebsiteEvidence(claim, undefined, {
            sourceUrl: page.url,
            website: args.website,
          }));
          if (!claims.length) continue;
          const ingestKey = isFastStage
            ? `${FAST_WEBSITE_SOURCE_PREFIX}${args.commandId}:${page.url}`
            : `${runId}:${page.url}`;
          const sourceStatus = isFastStage ? 'PARSED_FAST' : 'PARSED';
          const existing = await transaction.knowledgeSource.findFirst({
            where: { companyId: args.companyId, ingestKey },
            select: { id: true },
          });
          if (existing) continue; // 本次运行已写过该页
          const source = await transaction.knowledgeSource.create({
            data: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              type: 'website',
              uri: page.url,
              status: sourceStatus,
              ingestKey,
            },
          });
          for (const c of claims) {
            const key = c.statement.toLowerCase().replace(/\s+/g, ' ').trim();
            if (revokedStmtKeys?.has(key)) continue;
            let claimId = byStatement.get(key);
            if (!claimId) {
              const claim = await transaction.claim.create({
                data: {
                  workspaceId: args.workspaceId,
                  companyId: args.companyId,
                  sourceId: source.id,
                  type: c.type,
                  statement: c.statement,
                  status: 'NEEDS_REVIEW', // human Gate before outbound use (KNW-003)
                  confidence: c.confidence,
                },
              });
              claimId = claim.id;
              byStatement.set(key, claimId);
              appliedClaimCount += 1;
              // KNW-004：与既有同类型 Claim 高度相似但不相同 → 冲突，供人工裁决，绝不静默覆盖
              const rival = priorClaims.find(
                (p) => p.type === c.type && p.statement !== c.statement && jaccard(p.statement, c.statement) >= 0.55,
              );
              if (rival && conflictBudget > 0) {
                conflictBudget -= 1;
                await transaction.knowledgeConflict.create({
                  data: {
                    workspaceId: args.workspaceId,
                    companyId: args.companyId,
                    claimAId: rival.id,
                    claimBId: claim.id,
                    claimType: c.type,
                  },
                });
                await transaction.outboxEvent.create({
                  data: {
                    workspaceId: args.workspaceId,
                    eventType: 'KnowledgeConflictDetected',
                    aggregateType: 'CompanyProfile',
                    aggregateId: args.companyId,
                    payload: { claimAId: rival.id, claimBId: claim.id, type: c.type },
                  },
                });
              }
            }
            await transaction.evidence.create({
              data: {
                workspaceId: args.workspaceId,
                claimId,
                sourceUrl: page.url,
                snippet: c.evidence.trim(),
                confidence: c.confidence,
                fetchedAt: new Date(),
              },
            });
          }
        }
        return appliedClaimCount;
          },
          readback: (transaction) => transaction.claim.count({
            where: { companyId: args.companyId },
          }),
        });
        return result.value;
      });
      return { claimCount };
    },

    /** Merge per-page offerings by name and upsert (idempotent on re-runs). */
    async persistOfferings(
      args: UnderstandingInput & {
        guided?: true;
        stage?: 'fast';
        pages: {
          url: string;
          offerings: ExtractedOffering[];
          durableReceipt?: DurableExecutionReceipt;
          crawlDurableReceipt?: DurableExecutionReceipt;
        }[];
        claimPages?: { url: string; claims: ExtractedWebsiteClaim[] }[];
        pageTexts?: { url: string; text: string }[];
      },
    ): Promise<{ offeringCount: number }> {
      const claimsByUrlKey = new Map<string, ExtractedWebsiteClaim[]>();
      for (const claimPage of args.claimPages ?? []) {
        try {
          claimsByUrlKey.set(sellerWebsiteUrlKey(claimPage.url), claimPage.claims);
        } catch { /* ignore invalid URL */ }
      }
      const textByUrlKey = new Map<string, string>();
      for (const pageText of args.pageTexts ?? []) {
        try {
          textByUrlKey.set(sellerWebsiteUrlKey(pageText.url), pageText.text);
        } catch { /* ignore invalid URL */ }
      }
      const merged = new Map<string, ExtractedOffering & { sourceUrl: string }>();
      const seenOfferingPageKeys = new Set<string>();
      const mergePageOfferings = (url: string, rawOfferings: readonly ExtractedOffering[]) => {
        if (!isOfferingPage(url, args.website, args.guided ? isEligibleSellerOfferingUrl : undefined)) return;
        let urlKey = url;
        try { urlKey = sellerWebsiteUrlKey(url); } catch { /* fallback to raw url */ }
        seenOfferingPageKeys.add(urlKey);
        const pageClaims = claimsByUrlKey.get(urlKey);
        const pageText = textByUrlKey.get(urlKey);
        const effectiveOfferings =
          pageClaims?.length && pageText
            ? mergeWebsiteClaimsIntoOfferings({
                offerings: rawOfferings,
                claims: pageClaims,
                pageText,
                context: { sourceUrl: url, website: args.website },
              }).offerings
            : rawOfferings;
        for (const o of effectiveOfferings) {
          if (isUniqueOfferingStorageName(o.name)) continue;
          if (!hasReviewableWebsiteOfferingEvidence(o, { sourceUrl: url, website: args.website })) continue;
          const key = o.name.toLowerCase().replace(/\s+/g, ' ').trim();
          const existing = merged.get(key);
          const candidate = { ...o, sourceUrl: url };
          if (shouldPreferMergedWebsiteOffering(candidate, existing, args.website)) {
            merged.set(key, candidate);
          }
        }
      };
      for (const page of args.pages) {
        mergePageOfferings(page.url, page.offerings);
      }
      for (const claimPage of args.claimPages ?? []) {
        let urlKey = claimPage.url;
        try { urlKey = sellerWebsiteUrlKey(claimPage.url); } catch { /* fallback to raw url */ }
        if (seenOfferingPageKeys.has(urlKey)) continue;
        mergePageOfferings(claimPage.url, []);
      }
      const offeringCount = await withFastWrite('offerings', args, async (tx) => {
        const result = await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: args.pages.flatMap((page) => [
            ...(page.durableReceipt ? [{
              producerId: 'company_understanding.extract_offerings',
              receipt: page.durableReceipt,
              domainAckKey: `${args.companyId}:${page.url}:offerings`,
              domainRevision: page.durableReceipt.resultDigest,
            }] : []),
            // 爬取回执已在 persistClaims 以同一 domainAckKey(:crawl)确认过;
            // 这里再确认会得到 REPLAYED,与 offering 的 APPLIED 混批,
            // applyDomainAckConsumerTransactions 会抛 DOMAIN_ACK_MIXED_REPLAY_STATE。
          ]),
          apply: async (transaction) => {
          // 重抽取会整体替换 attributes：先读出用户选择标记，合并回去再写。
          const isFastStage = args.stage === 'fast';
          const names = [...merged.values()].map((o) => o.name);
          const existing = await transaction.offering.findMany({
            where: { companyId: args.companyId, name: { in: names }, ...LEGACY_OFFERING_SCOPE },
            select: {
              name: true,
              attributes: true,
              ...(args.evidenceVersion === 1 || isFastStage ? { source: true } : {}),
            },
          });
          const markers = new Map<string, OfferingSelectionMarker>();
          const protectedNames = new Set<string>();
          for (const row of existing) {
            const marker = readSelectionMarker(row.attributes);
            if (marker) markers.set(row.name, marker);
            if (isFastStage) {
              // 两段式首屏绝不覆盖画册、人工、引导、既有终稿或已勾选产品
              if (marker?.selectedByUser || row.source !== FAST_OFFERING_SOURCE) {
                protectedNames.add(row.name);
              }
            } else if (marker?.selectedByUser || row.source === 'manual' || row.source === 'onboarding') {
              protectedNames.add(row.name);
            }
          }
          for (const o of merged.values()) {
          if ((args.evidenceVersion === 1 || isFastStage) && protectedNames.has(o.name)) continue;
          const attributes = mergeSelectionMarker(o.attributes, markers.get(o.name));
          await transaction.offering.upsert({
            where: { companyId_name: { companyId: args.companyId, name: o.name }, ...LEGACY_OFFERING_SCOPE },
            update: {
              description: o.description ?? null,
              attributes: attributes as never,
              sourceUrl: o.sourceUrl,
              evidence: o.evidence ?? null,
              confidence: o.confidence,
              ...(isFastStage ? { source: FAST_OFFERING_SOURCE } : {}),
            },
            create: {
              workspaceId: args.workspaceId,
              companyId: args.companyId,
              name: o.name,
              description: o.description ?? null,
              attributes: attributes as never,
              sourceUrl: o.sourceUrl,
              evidence: o.evidence ?? null,
              confidence: o.confidence,
              ...(isFastStage ? { source: FAST_OFFERING_SOURCE } : {}),
            },
          });
        }
          return merged.size;
          },
          readback: (transaction) => transaction.offering.count({
            where: { companyId: args.companyId, ...LEGACY_OFFERING_SCOPE },
          }),
        });
        return result.value;
      });
      return { offeringCount };
    },

    /**
     * Deterministic regex extraction of the company's own public contacts
     * (emails/phones/social) — no LLM, so every value verifiably exists on the
     * source page. Buyer Trust 原料 (PRD 7.15).
     */
    async persistPublicContacts(
      args: UnderstandingInput & { pages: CrawledPage[]; deferred?: true },
    ): Promise<{ contactCount: number }> {
      const verifiedOrigins = [
        ...new Set(
          args.pages
            .map((page) => page.verifiedOrigin)
            .filter((origin): origin is string => Boolean(origin)),
        ),
      ];
      const contacts = args.evidenceVersion === 1
        ? [...new Map(args.pages.flatMap(page => {
          const sourceUrl = publicEvidenceSourceUrl(page.url);
          return sourceUrl && isCompanyWebsitePageUrl(
            sourceUrl,
            new URL(args.website).hostname,
            verifiedOrigins.length ? verifiedOrigins : undefined,
          )
            ? readSellerPublicContacts(page.text, sourceUrl) : [];
        }).map(contact => [`${contact.type}:${contact.value.toLowerCase()}`, contact])).values()].slice(0, 30)
        : extractPublicContacts(args.pages);
      const contactCount = await withFastWrite(args.deferred ? 'deep-contacts' : 'contacts', args, async (tx) => {
        const result = await applyDomainAckConsumerTransactions({
          transaction: tx,
          acknowledgements: args.pages.flatMap((page) =>
            page.durableReceipt ? [{
              producerId: crawlProducer(page.durableReceipt),
              receipt: page.durableReceipt,
              domainAckKey: `${args.companyId}:${page.url}:public-contacts`,
              domainRevision: page.durableReceipt.resultDigest,
            }] : []),
          apply: async (transaction) => {
            if ((args.deferred || args.evidenceVersion === 1) && !contacts.length) return 0;
            await transaction.companyProfile.update({
              where: { id: args.companyId },
              data: { publicContacts: contacts as never, version: { increment: 1 } },
            });
            return contacts.length;
          },
          readback: async (transaction) => {
            const profile = await transaction.companyProfile.findUniqueOrThrow({
              where: { id: args.companyId },
              select: { publicContacts: true },
            });
            return Array.isArray(profile.publicContacts)
              ? profile.publicContacts.length
              : 0;
          },
        });
        return result.value;
      });
      return { contactCount };
    },
  };
}

export type UnderstandingActivities = ReturnType<typeof createUnderstandingActivities>;

/** 词集 Jaccard 相似度（确定性冲突启发式，KNW-004）。 */
function jaccard(a: string, b: string): number {
  if (/\p{Script=Han}/u.test(a) !== /\p{Script=Han}/u.test(b) && documentFactKey(a) === documentFactKey(b)) return 0;
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 1),
    );
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter += 1;
  return inter / (wa.size + wb.size - inter);
}

const PROFILE_HQ_PARAGRAPH_RE =
  /\b(?:headquarter(?:s|ed)?|head\s+office|registered\s+office|based\s+in|located\s+in|founded\s+in|sede\s+(?:central|legale|sociale)|oficinas?\s+centrales?|si[èe]ge\s+social|hauptsitz|zentrale|stammhaus|stammsitz|sitz\s+in|made\s+in|manufacturing\s+plant|factory|f[áa]brica|stabilimento|werk|spain|españa|germany|deutschland|italy|italia|france|sweden|sverige|united\s+kingdom|england|japan|china|united\s+states|usa|switzerland|austria|netherlands|belgium|poland|portugal)\b|总部|总公司|位于|创立于|成立于|本社|所在地/iu;

function extractPriorityProfileExcerpt(text: string, budget: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= budget) return trimmed;
  const paragraphs = trimmed.split(/\n{2,}/u).map((p) => p.trim()).filter(Boolean);
  const hqParas = paragraphs.filter((p) => PROFILE_HQ_PARAGRAPH_RE.test(p));
  if (hqParas.length > 0) {
    const hqSection = hqParas.join('\n\n').slice(0, Math.floor(budget * 0.55));
    const remBudget = Math.max(400, budget - hqSection.length - 16);
    const headTail = compactWorkflowPageText(trimmed, remBudget).text;
    if (!headTail.includes(hqParas[0]!.slice(0, 60))) {
      return `${headTail}\n\n${hqSection}`.slice(0, budget);
    }
  }
  return compactWorkflowPageText(trimmed, budget).text;
}

/**
 * Assemble a bounded multi-page context for deep-stage `extract_profile`:
 * preserves homepage head + footer address signals, prioritizes about/company/contact/legal
 * subpages (where HQ country is frequently stated), and includes concise product context.
 */
export function buildWebsiteProfileInputText(
  pages: readonly Pick<DeepExtractionPageInput, 'url' | 'text' | 'isHomepage'>[],
  website: string,
  maxChars = DEEP_PAGE_MODEL_TEXT_MAX_CHARS,
): string {
  const valid = pages.filter((p) => p.text?.trim());
  if (valid.length === 0) return '';
  if (valid.length === 1) {
    return compactWorkflowPageText(valid[0]!.text, maxChars).text;
  }
  const home = valid.find((p) => p.isHomepage) ?? valid[0]!;
  const others = valid.filter((p) => p !== home);
  const profileSubpages = others.filter((p) => isSellerProfileContextSubpage(p.url));
  const productSubpages = others.filter((p) => !profileSubpages.includes(p));

  const sections: string[] = [];
  const homeBudget = profileSubpages.length > 0 ? Math.floor(maxChars * 0.45) : Math.floor(maxChars * 0.65);
  sections.push(`[Page: ${home.url}]\n${extractPriorityProfileExcerpt(home.text, homeBudget)}`);

  let used = sections[0]!.length;
  if (profileSubpages.length > 0) {
    const subTotal = Math.min(maxChars - used - 200, Math.floor(maxChars * 0.42));
    const perSub = Math.max(800, Math.floor(subTotal / profileSubpages.length));
    for (const sub of profileSubpages) {
      const rem = maxChars - used - 32;
      if (rem < 400) break;
      const chunk = `[Page: ${sub.url}]\n${extractPriorityProfileExcerpt(sub.text, Math.min(perSub, rem))}`;
      sections.push(chunk);
      used += chunk.length + 2;
    }
  }
  if (productSubpages.length > 0 && maxChars - used > 500) {
    const prodBudget = maxChars - used - 32;
    const perProd = Math.max(400, Math.floor(prodBudget / Math.min(productSubpages.length, 3)));
    for (const prod of productSubpages.slice(0, 3)) {
      const rem = maxChars - used - 32;
      if (rem < 350) break;
      const chunk = `[Page: ${prod.url}]\n${extractPriorityProfileExcerpt(prod.text, Math.min(perProd, rem))}`;
      sections.push(chunk);
      used += chunk.length + 2;
    }
  }
  return sections.join('\n\n').slice(0, maxChars);
}

function buildWebsiteProfilePrompt(website: string | undefined, text: string): string {
  return wrapUntrustedWebContent(website || 'company-homepage', text);
}

function buildWebsiteExtractionPrompt(text: string, bounded: boolean): string {
  return wrapUntrustedWebContent('company-website', websiteModelText(text, bounded));
}

function buildWebsiteOfferingSystem(description: string | undefined, guided: boolean | undefined): string {
  return withUntrustedWebContentGuard(guided
    ? `${description ?? ''} 真实的产品类别和型号系列均应收录。目录页逐条保留有原文支持的系列名称，如实引用包含名称或系列型号的产品文字，优先产品标题，忽略宣传标题和选择框中的推荐搜索词。`
    : description);
}

function websiteModelText(text: string, bounded: boolean): string {
  return bounded ? compactWorkflowPageText(text, 12_000).text : text;
}

function websiteActivityHeartbeat({ deadlineAt }: InteractiveExtractionTiming): number {
  return deadlineAt === undefined ? 30_000 : INTERACTIVE_MODEL_HEARTBEAT_MS;
}

function websiteModelFailure(error: unknown, signal: AbortSignal | undefined, deadlineAt: number | undefined): never {
  // The outer attempt's own timeout can arrive as a DOMException. The
  // earlier primary-attempt timeout still belongs to cross-channel fallback.
  if (deadlineAt !== undefined && signal?.aborted && signal.reason === error &&
      error instanceof Error && error.name === 'TimeoutError') {
    recordAcquisitionDeadline('onboarding');
    throw ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
  }
  return skillDenialFailure(error);
}

/**
 * A crawl stopped by the interactive deadline reports the user-facing timeout.
 * The worker's failure converter would otherwise rename the DOMException to a
 * bare `Error`. Already classified failures (robots, control) keep their type.
 */
function websiteDeadlineFailure(error: unknown, signal: AbortSignal | undefined, deadlineAt: number | undefined): never {
  if (deadlineAt !== undefined && !(error instanceof ApplicationFailure) && !isExecutionControlError(error) &&
      signal?.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError') {
    recordAcquisitionDeadline('onboarding');
    throw ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
  }
  throw error;
}

function websiteRemainingMs(deadlineAt: number): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    recordAcquisitionDeadline('onboarding');
    throw ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
  }
  return remaining;
}

function websiteDeadlineSignal(deadlineAt: number | undefined): AbortSignal | undefined {
  const signal = activityCancellationSignal();
  return deadlineAt === undefined ? signal : withTaskTimeoutSignal(signal, websiteRemainingMs(deadlineAt));
}

function resolveLegacyWebsiteModel(contract: AiTaskContract | undefined): string | undefined {
  if (!contract) return undefined;
  if (
    contract.id === 'company_understanding.extract_claims' ||
    contract.id === 'company_understanding.extract_profile' ||
    contract.id === 'company_understanding.extract_offerings'
  ) {
    return legacyWebsiteUnderstandingModel(contract.id);
  }
  return contract.model;
}

function websiteModelAttempt(
  contract: AiTaskContract | undefined,
  bounded: boolean,
  deadlineAt: number | undefined,
  stage?: 'fast' | 'deep',
): { model: string | undefined; signal: AbortSignal | undefined; runtimeOptions?: StructuredTaskRuntimeOptions } {
  const cancellation = activityCancellationSignal();

  // 两段式新补丁分支（stage === 'fast' | 'deep'）：
  // 使用独立官网模型常量，不受 MODEL_ACQUISITION_MODEL 影响，且不走 gpt-6-luna 预判跳过逻辑。
  if (stage === 'fast') {
    const model =
      contract &&
      (contract.id === 'company_understanding.extract_claims' ||
        contract.id === 'company_understanding.extract_offerings')
        ? websiteUnderstandingFastModel(contract.id)
        : contract?.model;
    const remaining =
      deadlineAt !== undefined
        ? Math.min(INTERACTIVE_MODEL_TOTAL_MS, websiteRemainingMs(deadlineAt))
        : INTERACTIVE_MODEL_TOTAL_MS;
    const signal = withTaskTimeoutSignal(cancellation, remaining);
    return {
      model,
      signal,
      runtimeOptions: { primaryAttemptTimeoutMs: FAST_EXTRACTION_PRIMARY_ATTEMPT_MS },
    };
  }

  if (stage === 'deep') {
    const model =
      contract &&
      (contract.id === 'company_understanding.extract_claims' ||
        contract.id === 'company_understanding.extract_profile' ||
        contract.id === 'company_understanding.extract_offerings')
        ? websiteUnderstandingDeepModel(contract.id)
        : contract?.model;
    if (deadlineAt !== undefined) {
      // 首屏阶段并发执行的 extract_profile（gpt-6.2-sol）：受首屏 48s 总截止时间约束，单次上限 35s，首尝试 20s。
      const remaining = Math.min(FAST_PROFILE_TOTAL_MS, websiteRemainingMs(deadlineAt));
      const signal = withTaskTimeoutSignal(cancellation, remaining);
      return {
        model,
        signal,
        runtimeOptions: { primaryAttemptTimeoutMs: FAST_PROFILE_PRIMARY_ATTEMPT_MS },
      };
    }
    // 后台深度批处理阶段：独立官网深度时限 180s/125s（claims/offerings）或 120s/30s（profile）。
    const deepPrimaryMs =
      contract && contract.id in WEBSITE_UNDERSTANDING_DEEP_PRIMARY_TIMEOUT_MS
        ? WEBSITE_UNDERSTANDING_DEEP_PRIMARY_TIMEOUT_MS[
            contract.id as keyof typeof WEBSITE_UNDERSTANDING_DEEP_PRIMARY_TIMEOUT_MS
          ]
        : contract?.primaryAttemptTimeoutMs;
    const signal = withTaskTimeoutSignal(cancellation, contract?.timeoutMs ?? 180_000);
    return {
      model,
      signal,
      ...(deepPrimaryMs !== undefined
        ? { runtimeOptions: { primaryAttemptTimeoutMs: deepPrimaryMs } }
        : {}),
    };
  }

  // 旧补丁分支与开关关闭态（stage === undefined）：与合入前完全一致（含 MODEL_ACQUISITION_MODEL 与 luna 预判跳过）。
  const model = resolveLegacyWebsiteModel(contract);
  if (deadlineAt === undefined) {
    return {
      model,
      signal: bounded ? withTaskTimeoutSignal(cancellation, WEBSITE_MODEL_TOTAL_MS) : cancellation,
      runtimeOptions: { primaryAttemptTimeoutMs: LEGACY_WEBSITE_PRIMARY_ATTEMPT_MS },
    };
  }
  const remaining = Math.min(INTERACTIVE_MODEL_TOTAL_MS, websiteRemainingMs(deadlineAt));
  const signal = withTaskTimeoutSignal(cancellation, remaining);
  if (model !== 'gpt-6-luna' || !contract) {
    return {
      model,
      signal,
      runtimeOptions: { primaryAttemptTimeoutMs: LEGACY_WEBSITE_PRIMARY_ATTEMPT_MS },
    };
  }

  // Only skip to the known fast model when the operator already admitted it
  // as this task's first fallback. Other deployments keep their chosen route.
  const [fallback] = resolveCrossChannelFallbackModels(model, contract.id);
  if (fallback !== 'deepseek-flash') {
    return {
      model,
      signal,
      runtimeOptions: { primaryAttemptTimeoutMs: LEGACY_WEBSITE_PRIMARY_ATTEMPT_MS },
    };
  }
  const primaryAttemptTimeoutMs = contract.id === 'company_understanding.extract_profile'
    ? LUNA_WEBSITE_PROFILE_ATTEMPT_MS
    : LUNA_WEBSITE_EXTRACTION_ATTEMPT_MS;
  return remaining < primaryAttemptTimeoutMs + WEBSITE_MODEL_FALLBACK_RESERVE_MS
    ? {
        model: fallback,
        signal,
        runtimeOptions: {
          initialFallbackIndex: 1,
          primaryAttemptTimeoutMs: LEGACY_WEBSITE_PRIMARY_ATTEMPT_MS,
        },
      }
    : { model, signal, runtimeOptions: { primaryAttemptTimeoutMs } };
}

async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  let fatalError: unknown;
  const runners = Array.from({ length: concurrency }, async () => {
    while (fatalError === undefined) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) break;
      try {
        await worker(items[index]);
      } catch (error) {
        fatalError ??= error;
        break;
      }
    }
  });
  await Promise.all(runners);
  if (fatalError !== undefined) throw fatalError;
}

/** B5：活动取消信号（单元测试/非活动环境下返回 undefined）。 */
function activityCancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

/**
 * B5：长活动期间按 `intervalMs` 上报心跳（worker 死后 2 分钟心跳超时即可被发现，
 * 而不是等 startToCloseTimeout 整段超时）。定时器只存在于活动进程内。
 */
async function withActivityHeartbeat<T>(intervalMs: number, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const context = Context.current();
    context.heartbeat('started');
    timer = setInterval(() => {
      try {
        context.heartbeat('started');
      } catch {
        /* 活动上下文已结束 */
      }
    }, intervalMs);
    timer.unref?.();
  } catch {
    /* 非活动环境（单元测试）：不上报 */
  }
  try {
    return await run();
  } finally {
    if (timer) clearInterval(timer);
  }
}
