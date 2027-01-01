import { STREAMING_L1_FIRST_RESULT_TARGET_MS } from '../execution-limits/streaming-l1-limits';
import { hasOfferContext, offerHints } from '../discovery/streaming/offer-context';
import { buyerVerificationFor, verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { loadRunIcp, runAllowsExternal } from '../discovery/run-icp-snapshot';
import { checkL1Policy } from './l1-policy-read';
import { observationDomain, observeAcquisitionCall, recordAcquisitionDeadline, withAcquisitionTarget } from '../runtime/acquisition-call-observation';
import { StreamingQuickJudgeQueue } from '../discovery/streaming/streaming-quick-judge-queue';
import { L1_SALES_SEARCHES_PER_RUN } from '../execution-limits/rejudge-limits';
import { captureSalesEvidence, salesPageHash, validSalesEvidence } from '../shared-facts/website-sales-evidence';
import { confirmSalesPage, qualificationProductTerms, salesVocabulary, searchSalesEvidence } from '../discovery/streaming/fit-evidence';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../discovery/web-origin';
import { registryJobTargets } from '../discovery/streaming/registry-binding';
import { freshDeliveryProfile, type DeliveryProfile, type SharedWebsiteFact } from './streaming-delivery-facts';
import { companyCountryEvidence, companyRegistration, companyRegistryCountry, inferredBuyerCountry, marketCountry, targetCountryCodes } from '../discovery/streaming/qualification-evidence';
import { sharedPoolEvidenceScopeForIcp, type SharedPoolEvidenceScope } from '../discovery/shared-pool-evidence';
import type { Tier2CompanyContext } from '../adapters/crawl-tier2-fallback';
import {
  preferredCompanyCountry, reconcileBuyerReview, registryManufacturingCodes, targetsDistributors, marketPageEvidence, websiteProductFacts,
} from '../discovery/streaming/buyer-qualification';
import { buyerRoleStatus, collectBuyerRoleEvidence } from '../discovery/buyer-role-scope';
import { normalizeCompanyName } from '../discovery/identity';
import { groupCheckHints } from '../discovery/streaming/buyer-group';
import { hasPeerDomainExclusion } from '../discovery/streaming/fit-v3';
import { recordBuyerBranches } from './streaming-buyer-branches';
import { checkBuyerSources } from '../discovery/streaming/buyer-source-check';
import { createBuyerSourceReview } from '../discovery/streaming/buyer-source-review';
import { buyerRegistrableDomain } from '../discovery/streaming/buyer-operator';
import { L1Stages, L1StageTimeout } from '../discovery/streaming/l1-stages';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { HttpFirstCachePort } from '../adapters/http-first-fetch';
import { SearxngLookupUnavailable } from '../adapters/searxng';
import { L1_DOMAIN_LOOKUP_UNAVAILABLE } from '../runtime/domain-lookup-timing';
import { fitForBuyerDelivery, recordL1DomainLookup } from './streaming-l1-outcome';
import { companyMayBeMaterialized, companyMayUseExternalProcessing, companyMayUseExternalProcessingMany } from '../discovery/company-suppression-gate';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { streamingWorkAllowed } from '../discovery/discovery-stop';
import { upsertLeadFit } from '../discovery/fit-judge';
import { appendRunEvent, type RunEventInput } from '../discovery/run2/run-events';
import {
  companyWebsiteDisplayAllowed, companyWebsiteMatchAllowed, companyWebsiteSource,
  type CompanyOverviewPage,
  type CompanyWebsiteOverview,
} from '../discovery/website-profile/company-overview';
import { isExecutionControlError } from '../execution-limits/execution-control-error';
import { isCrawlRateLimitDeferredError } from '../execution-limits/crawl-rate-limit-fence';
import type { CrawlSingleflight } from '../discovery/streaming/crawl-singleflight';
import {
  emitObjectiveProfileToSharedFacts,
  canShareDomainEvidence, resolveL1ExtractionWithSharedFacts, l1UnjudgedReason,
} from '../discovery/streaming/domain-resolver';
import { extractIndustriesFromIcpAttributes } from '../discovery/pack-runtime-bridge';
import type { FitIcpCache } from '../discovery/streaming/fit-icp-cache';
import {
  runMicroBatchStreamingFit,
  type MicroBatchFitCandidate, type MicroBatchFitCandidateResult,
} from '../discovery/streaming/micro-batch-fit';
import { extractObjectiveCompanyProfile, type ObjectiveExtractionOutcome } from '../discovery/streaming/objective-company-extractor';
import type { ObjectiveCompanyProfile } from '../discovery/streaming/shared-pool-recall.port';
import type { StreamingCompanyExtraction } from '../discovery/streaming/raw-http-extractor';
import type { SharedFactsStreamingHook } from '../discovery/streaming/shared-facts-hook';
import {
  readStreamingRunProgress,
  upsertStreamingCandidate,
  type StreamingRunProgressSnapshot,
} from '../discovery/streaming/streaming-progress';
import type { StreamingL1CompanyResult } from './discovery.streaming.activities';
import { readL0AdmissionSnapshot } from '../discovery/streaming/l0-source-admission';
import { withStreamingL1CompanyScope } from '../execution-limits/task-call-scope';
import { TechnicalTaskLimitExceededError } from '../execution-limits/task-limits';

export const DEFAULT_L1_EXTRACT_TIMEOUT_MS = 60_000;
export const DEFAULT_L1_FETCH_CONCURRENCY = 8;
export const MAX_L1_FETCH_CONCURRENCY = 16;
export const DEFAULT_L1_WRITEBACK_CONCURRENCY = 4;
export const DEFAULT_L1_WRITEBACK_DRAIN_TIMEOUT_MS = 5_000;

export interface ConcurrencyGate {
  acquire(): Promise<() => void>;
}

/** Race-free FIFO concurrency semaphore with idempotent per-permit release. */
export class AsyncConcurrencyGate implements ConcurrencyGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, Math.trunc(limit));
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    };
  }

  acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => resolve(this.makeRelease()));
    });
  }
}

let defaultL1FetchGate: AsyncConcurrencyGate | null = null;
const defaultL1WritebackGate = new AsyncConcurrencyGate(DEFAULT_L1_WRITEBACK_CONCURRENCY);
const BUYER_SOURCE_CHECKS_PER_RUN = 12;

export interface StreamingRateLimitDeferredCompany {
  readonly status: 'rate_limit_deferred';
  readonly companyId: string;
  readonly domain: string;
  readonly nextRetryAtMs: number;
  readonly attempt: number;
  readonly httpStatus: number;
}

export interface StreamingL1MicroBatchResult {
  readonly results: readonly StreamingL1CompanyResult[];
  readonly failedCount: number;
  readonly cacheHits: number;
  readonly escalatedCount: number;
  readonly deferredRateLimits?: readonly StreamingRateLimitDeferredCompany[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildChannelsSummary(extraction: StreamingCompanyExtraction | null): string {
  if (!extraction) return 'no_website_extracted';
  const c = extraction.channels;
  return [
    `fetch=${extraction.fetchMethod}`,
    `roleEmails=${c.roleEmails.length}`,
    `phones=${c.phones.length}`,
    `inquiryForm=${c.hasInquiryForm}`,
    `socials=${c.socialLinks.length}`,
    `careers=${Boolean(c.careersPageUrl)}`,
  ].join(', ');
}

function mergeProgressSnapshot(
  existingStats: unknown,
  runMeta: { id: string; status: string; createdAt: Date; completedAt: Date | null },
  mutator: (current: StreamingRunProgressSnapshot, now: string) => StreamingRunProgressSnapshot,
): Record<string, unknown> {
  const now = new Date().toISOString();
  const baseStats = isPlainRecord(existingStats) ? { ...existingStats } : {};
  const current = readStreamingRunProgress({
    id: runMeta.id,
    status: runMeta.status,
    stats: baseStats,
    createdAt: runMeta.createdAt,
    completedAt: runMeta.completedAt,
  });
  return { ...baseStats, streaming: mutator(current, now) };
}

/**
 * Serialize progress and reservation writers without blocking the KEY SHARE lock
 * taken by the run_event foreign key. Event-only writers already hold the
 * sequence advisory lock that the progress writer needs before it can commit.
 */
export async function lockDiscoveryRunRow(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "discovery_run"
    WHERE "id" = ${runId}::uuid AND "workspace_id" = ${workspaceId}::uuid
    FOR NO KEY UPDATE
  `;
}

// A suppression check can repair company attributes even when no page was fetched.
// Take both locks before any such write, then claim jobs and project leads.
export async function lockStreamingL1Write(tx: Prisma.TransactionClient, workspaceId: string, runId: string) {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  await lockDiscoveryRunRow(tx, workspaceId, runId);
}

export async function reserveL1Verification(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  companyId: string, domain: string, stage: 'l1_sales_search' | 'l1_buyer_source' | 'l1_buyer_prefetch',
  priority = false, allowFinalizedRetry = false, operationOverride?: 'market'): Promise<boolean> {
  await lockStreamingL1Write(tx, workspaceId, runId);
  if (!await companyMayUseExternalProcessing(tx, workspaceId, companyId)) return false;
  const run = await tx.discoveryRun.findUnique({
    where: { id: runId, workspaceId },
    select: { status: true, phases: true, executionExpiresAt: true },
  });
  if (!run || !streamingWorkAllowed(run) || (!allowFinalizedRetry && run.status !== 'RUNNING') ||
      (run.executionExpiresAt && run.executionExpiresAt.getTime() <= Date.now())) return false;
  if (!await runAllowsExternal(tx, workspaceId, runId)) return false;
  const limit = stage === 'l1_sales_search' ? L1_SALES_SEARCHES_PER_RUN : BUYER_SOURCE_CHECKS_PER_RUN;
  const reservations = await tx.runEvent.findMany({
    where: { workspaceId, runId, type: 'company_entered_stage', payload: { path: ['stage'], equals: stage } },
    select: { payload: true }, take: limit,
  });
  const sharedProfileLimit = stage === 'l1_buyer_prefetch' && !priority && operationOverride !== 'market'
    ? reservations.filter(({ payload }) => isPlainRecord(payload) && payload.operation === 'shared_profile').length >= limit / 2
    : false;
  if (reservations.length >= limit || sharedProfileLimit ||
    reservations.some(({ payload }) => isPlainRecord(payload) && (payload.companyId === companyId || payload.domain === domain))) return false;
  await appendRunEvent(tx as never, { workspaceId, runId, type: 'company_entered_stage',
    payload: { stage, companyId, domain,
      ...(stage === 'l1_buyer_source' ? { operation: 'corporate_control' } : {}),
      ...(stage === 'l1_buyer_prefetch' ? { operation: operationOverride ?? (priority ? 'priority' : 'shared_profile') } : {}),
    } });
  return true;
}

function resolveCompanyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.STREAMING_L1_COMPANY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 5_000 ? parsed : DEFAULT_L1_EXTRACT_TIMEOUT_MS;
}

export function resolveL1FetchConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.STREAMING_L1_FETCH_CONCURRENCY ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_L1_FETCH_CONCURRENCY;
  return Math.min(MAX_L1_FETCH_CONCURRENCY, parsed);
}

function resolveWritebackDrainTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.STREAMING_L1_WRITEBACK_DRAIN_TIMEOUT_MS ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_L1_WRITEBACK_DRAIN_TIMEOUT_MS;
  return Math.min(30_000, parsed);
}

function getDefaultL1FetchGate(env: NodeJS.ProcessEnv = process.env): AsyncConcurrencyGate {
  const desired = resolveL1FetchConcurrency(env);
  if (!defaultL1FetchGate || defaultL1FetchGate.limit !== desired) {
    defaultL1FetchGate = new AsyncConcurrencyGate(desired);
  }
  return defaultL1FetchGate;
}

type ObjectiveWritebackInput = Parameters<typeof emitObjectiveProfileToSharedFacts>[1];

interface SharedFactsObjectiveWritebackTask extends ObjectiveWritebackInput {
  readonly authorize: () => Promise<boolean>;
  readonly companyId: string;
}

function shouldEmitObjectiveWriteback(prepared: PreparedCompanyForFit): boolean {
  return Boolean(
    !prepared.sharedFactHit &&
      prepared.effectiveDomain &&
      !prepared.isImportedBuyer &&
      prepared.extraction &&
      prepared.extraction.fetchMethod !== 'skipped' &&
      prepared.extraction.pagesFetched.length > 0,
  );
}

function scheduleNonBlockingSharedFactsWriteback(
  sharedFacts: SharedFactsStreamingHook,
  writebackGate: ConcurrencyGate,
  task: SharedFactsObjectiveWritebackTask,
): Promise<void> {
  return (async () => {
    const release = await writebackGate.acquire();
    try {
      if (!await task.authorize()) return;
      await emitObjectiveProfileToSharedFacts(sharedFacts, {
        profile: task.profile,
        extraction: task.extraction,
        isImportedBuyer: task.isImportedBuyer,
        companyAttributes: task.companyAttributes,
      }, task.authorize);
    } finally {
      release();
    }
  })().catch((error: unknown) => {
    console.warn('[streaming-l1] non-blocking shared-facts writeback failed', {
      companyId: task.companyId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  });
}

async function drainPendingSharedFactsWritebacks(
  pendingWritebacks: readonly Promise<void>[],
  drainTimeoutMs: number,
): Promise<void> {
  if (pendingWritebacks.length === 0) return;
  const allSettled = Promise.allSettled(pendingWritebacks);
  if (drainTimeoutMs <= 0) {
    void allSettled;
    return;
  }
  const drained = await raceWithTimeout(allSettled, drainTimeoutMs);
  if (drained.timedOut) {
    console.warn('[streaming-l1] shared-facts writeback drain cap reached; continuing in background', {
      pendingCount: pendingWritebacks.length,
      drainTimeoutMs,
    });
  }
}

async function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        handle = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        handle.unref?.();
      }),
    ]);
  } finally {
    if (handle) clearTimeout(handle);
  }
}

export interface MicroBatchActivityDeps {
  readonly prisma: PrismaService;
  readonly gateway: ModelGateway;
  readonly broker: ExecutionBroker;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly sharedFacts: SharedFactsStreamingHook;
  readonly urlContentCache?: HttpFirstCachePort;
  readonly singleflight?: CrawlSingleflight;
  readonly fitCache?: FitIcpCache;
  readonly detectImportedBuyer: (
    tx: Prisma.TransactionClient,
    companyId: string,
    attributes: unknown,
  ) => Promise<boolean>;
  readonly persistExtractionFacts: (
    tx: Prisma.TransactionClient,
    workspaceId: string,
    companyId: string,
    extraction: StreamingCompanyExtraction,
    companyOverview?: CompanyWebsiteOverview,
    delivery?: {
      shared?: SharedWebsiteFact;
      fresh?: DeliveryProfile;
      objectiveProfile?: ObjectiveCompanyProfile | null;
      ingestionBatchId?: string;
    },
  ) => Promise<unknown>;
  readonly cancellation?: AbortSignal;
  readonly throwIfCancelled: () => void;
  /** Optional bounded concurrency gate for L1 website HTTP/Crawl4AI fetches (defaults to shared worker gate of 8). */
  readonly fetchConcurrencyGate?: ConcurrencyGate;
  /** Optional bounded concurrency gate for background shared-facts writebacks (defaults to shared worker gate of 4). */
  readonly writebackConcurrencyGate?: ConcurrencyGate;
  /** Optional override for per-company L1 extraction timeout (primarily for tests). */
  readonly companyTimeoutMs?: number;
  /** Optional override for end-of-batch shared-facts writeback drain timeout (defaults to 5s). */
  readonly writebackDrainTimeoutMs?: number;
}

interface PreparedCompanyForFit {
  readonly profileForWriteback: ObjectiveCompanyProfile;
  readonly candidateDomain?: string;
  readonly objectiveModel?: ObjectiveExtractionOutcome['modelSource'];
  readonly stages: L1Stages;
  readonly readyAt: number;
  readonly sourceCompanyId: string;
  readonly company: {
    id: string;
    name: string;
    domain: string | null;
    country: string | null;
    industry: string | null;
    attributes: unknown;
  };
  readonly isImportedBuyer: boolean;
  readonly effectiveDomain: string | null;
  readonly extraction: StreamingCompanyExtraction | null;
  readonly overviewPage?: CompanyOverviewPage;
  readonly sharedFactHit: boolean;
  readonly sharedWebsiteFact?: SharedWebsiteFact;
  readonly cooldownFlagged: boolean;
  readonly cooldownRetryAfterDays: number | null;
  readonly candidate: MicroBatchFitCandidate;
}

function isDeferredRetry(nonce?: string): boolean {
  return /^async-[1-3]$/u.test(nonce ?? '');
}

async function extractSingleCompanyForMicroBatch(params: {
  readonly deps: MicroBatchActivityDeps;
  readonly workspaceId: string;
  readonly runId: string;
  readonly icpId: string;
  readonly attemptNonce?: string;
  readonly company: PreparedCompanyForFit['company'];
  readonly isImportedBuyer: boolean;
  readonly icpIndustries?: readonly string[];
  readonly icpTier2Context?: Tier2CompanyContext;
  readonly sharedPoolEvidenceScope: SharedPoolEvidenceScope;
  readonly timeoutMs: number;
  readonly fetchGate: ConcurrencyGate;
  readonly admissionSignal: AbortSignal;
  readonly onWritebackReady: (task: SharedFactsObjectiveWritebackTask) => void;
}): Promise<PreparedCompanyForFit | null> {
  const {
    deps,
    workspaceId,
    runId,

    timeoutMs,
    fetchGate,
    onWritebackReady,
  } = params;
  let { company, isImportedBuyer } = params;
  deps.throwIfCancelled();
  let candidateDomain: string | undefined;
  const authorizeExternalAction = () => checkL1Policy(
    deps.prisma, workspaceId, params.admissionSignal,
    async tx => await companyMayUseExternalProcessing(tx, workspaceId, company.id) &&
      (!candidateDomain || await companyMayBeMaterialized(tx, workspaceId, { name: company.name, domain: candidateDomain })) &&
      await runAllowsExternal(tx, workspaceId, runId),
  );

  const stages = new L1Stages(timeoutMs, deps.cancellation);
  const releaseFetch = await stages.measure('permit', () =>
    observeAcquisitionCall('queue', 'l1_fetch_slot', () => fetchGate.acquire()));
  try {
    deps.throwIfCancelled();
    const asyncRetry = isDeferredRetry(params.attemptNonce);
    const admitted = await deps.prisma.withWorkspace(workspaceId, tx => tx.discoveryCompanyJob.updateMany({
      where: { runId, canonicalCompanyId: company.id, verdictDeep: null,
        ...(asyncRetry ? { lastErrorCode: 'L1_RATE_LIMIT_DEFERRED', stage: { in: ['queued', 'skipped', 'profiling'] } } : {}) },
      data: { stage: 'profiling', startedAt: new Date(), finishedAt: null },
    }));
    if (asyncRetry && !admitted.count) return null;
    let resolved: Awaited<ReturnType<typeof resolveL1ExtractionWithSharedFacts>>;
    try {
      resolved = await resolveL1ExtractionWithSharedFacts({
        stages,
        sharedFacts: deps.sharedFacts,
        broker: deps.broker,
        prisma: deps.prisma,
        workspaceId,
        companyId: company.id,
        runId,
        icpId: params.icpId,
        ...(params.attemptNonce ? { attemptNonce: params.attemptNonce } : {}),
        company,
        isImportedBuyer,
        industries: params.icpIndustries,
        sharedPoolEvidenceScope: params.sharedPoolEvidenceScope,
        ...(params.icpTier2Context ? { tier2Context: params.icpTier2Context } : {}),
        deferSharedFactsWriteback: true,
        ...(deps.urlContentCache ? { urlContentCache: deps.urlContentCache } : {}),
        ...(deps.singleflight ? { singleflight: deps.singleflight } : {}),
      });
    } finally {
      // Release the HTTP fetch slot as soon as website extraction completes so LLM calls
      // do not hold network concurrency slots.
      releaseFetch();
      await recordL1DomainLookup(
        deps.prisma,
        { workspaceId, runId, companyId: company.id },
        stages.domainLookup,
        stages.summarySearchUnavailable,
      );
    }

    if (resolved.duplicate) return null;
    candidateDomain = resolved.candidateDomain;
    if (resolved.boundCompany) {
      company = resolved.boundCompany;
      if (company.id !== params.company.id) {
        isImportedBuyer = isImportedBuyer || await deps.prisma.withWorkspace(workspaceId, tx => deps.detectImportedBuyer(tx, company.id, company.attributes));
      }
    }
    const skipReason = l1UnjudgedReason(resolved.evidenceLimit, resolved.domainLookupTimedOut);
    if (skipReason) {
      await deps.prisma.withWorkspace(workspaceId, tx => tx.discoveryCompanyJob.updateMany({
        where: { runId, canonicalCompanyId: company.id, verdictDeep: null },
        data: { stage: 'skipped', lastErrorCode: skipReason, finishedAt: new Date() },
      }));
      console.info('[streaming-l1] company skipped', { companyId: company.id, reason: skipReason,
        registryReason: resolved.registryReason, ms: stages.ms });
      return null;
    }
    const effectiveDomain = resolved.domain;
    const extraction = resolved.extraction;
    const candidatePage = extraction?.overviewPage;
    const overviewPage =
      candidatePage &&
      (await deps.prisma.withWorkspace(workspaceId, (tx) =>
        companyWebsiteDisplayAllowed(tx, candidatePage.url),
      ))
        ? candidatePage
        : undefined;

    const possibleOffer = extraction?.salesPage;
    const admittedOfferPage = !resolved.sharedObjectiveProfile && possibleOffer && !resolved.evidenceLimit &&
      resolved.domainResolutionSource !== 'conflict' && hasOfferContext(possibleOffer) &&
      await deps.prisma.withWorkspace(workspaceId, tx => companyWebsiteMatchAllowed(tx, possibleOffer.url)) &&
      offerHints(effectiveDomain ?? null, [possibleOffer])
      ? possibleOffer : undefined;
    const objectiveInput = {
      admittedOfferPage,
      gateway: deps.gateway, runtimeTelemetry: deps.runtimeTelemetry, workspaceId, runId,
      companyId: company.id, domain: effectiveDomain ?? `${company.id}.unknown`,
      knownName: company.name, knownCountry: company.country, knownIndustry: company.industry,
      extraction, authorizeExternalAction, freshnessTier: 'hot' as const,
      cooldownFlagged: resolved.cooldownFlagged, retryAfterDays: resolved.cooldownRetryAfterDays,
    };
    let objectiveProfile = resolved.sharedObjectiveProfile;
    let usedOfferContext = false;
    let objectiveModel: ObjectiveExtractionOutcome['modelSource'];
    if (!objectiveProfile) {
      const outcome = await stages.run('extract', (signal) =>
        extractObjectiveCompanyProfile({ ...objectiveInput, signal }), false).catch((error: unknown) => {
          if (!(error instanceof L1StageTimeout)) throw error;
          // Reuse the captured page without repeating a possibly billed model call.
          stages.retries.extract++;
          return extractObjectiveCompanyProfile({ ...objectiveInput, rulesOnly: true });
        });
      usedOfferContext = !!admittedOfferPage && outcome.source === 'merged_llm';
      objectiveProfile = outcome.profile;
      objectiveModel = outcome.modelSource;
    }

    const vocabulary = salesVocabulary(objectiveProfile);
    const captured = extraction?.salesPage;
    const salesPage = captured && !resolved.evidenceLimit &&
      await deps.prisma.withWorkspace(workspaceId, tx => companyWebsiteMatchAllowed(tx, captured.url)) ? captured : undefined;
    const currentEvidence = salesPage
      ? captureSalesEvidence(salesPage, objectiveProfile.domain, vocabulary, objectiveProfile.productTags) : [];
    const provenance = resolved.entityFact?.fieldProvenance;
    const origin = provenance?.['sales.home'];
    const prior = origin?.tier === 2 && origin.sourceKind === 'public_web_streaming' ? origin.salesEvidence ?? [] : [];
    const mayUseHistory = !isImportedBuyer && !resolved.evidenceLimit && effectiveDomain &&
      prior.length > 0 && (await deps.broker.checkSourcePolicy('http.get', effectiveDomain, 'discovery')).allowed;
    const historicalEvidence = mayUseHistory ? validSalesEvidence(prior, effectiveDomain, Date.now(), vocabulary, objectiveProfile.productTags)
      .filter(e => !currentEvidence.some(current => current.url === e.url &&
        current.pageHash === e.pageHash && current.quote === e.quote)) : [];
    const approvedHistory = new Set<string>();
    for (const url of new Set(historicalEvidence.map(e => e.url))) {
      if (await deps.prisma.withWorkspace(workspaceId, tx => companyWebsiteMatchAllowed(tx, url))) approvedHistory.add(url);
    }
    const approvedEvidence = historicalEvidence.filter(e => approvedHistory.has(e.url));
    const locationEvidence = resolved.evidenceLimit ? [] : await marketPageEvidence(
      salesPage, extraction?.buyerPages, objectiveProfile.domain, company.name,
      url => deps.prisma.withWorkspace(workspaceId, tx => companyWebsiteMatchAllowed(tx, url)),
    );
    const candidate: MicroBatchFitCandidate = {
      ruleCompany: { ...company, domain: effectiveDomain ?? company.domain },
      buyerPage: salesPage,
      ...(salesPage ? { page: { url: salesPage.url, pageHash: salesPageHash(salesPage.text), observedAt: salesPage.fetchedAt } } : {}),
      currentEvidence, historicalEvidence: approvedEvidence, basis: resolved.sharedFactHit ? 'shared_profile' : 'current_page',
      hotHomepage: resolved.sharedFactHit && resolved.freshnessTier === 'hot' ? approvedEvidence : undefined,
      companyId: company.id,
      profile: objectiveProfile,
      identityConflict: resolved.domainResolutionSource === 'conflict',
      evidenceLimit: resolved.evidenceLimit,
      authorizeExternalAction,
      verifiedRegistryCountry: companyRegistryCountry(company.attributes),
      marketNeedsVerification: resolved.marketNeedsVerification,
      productSubtypeNeedsVerification: resolved.productSubtypeNeedsVerification,
      buyerCountryEvidence: companyCountryEvidence(company.attributes),
      locationEvidence,
      rawEvidence: {
        id: company.id,
        name: company.name,
        domain: effectiveDomain,
        country: company.country,
        industry: company.industry,
        title: extraction?.title ?? null,
        metaDescription: extraction?.metaDescription ?? null,
        visibleText: resolved.fallbackText ?? extraction?.visibleText ?? '',
        ...(extraction?.pageEvidence ? { pageEvidence: extraction.pageEvidence } : {}),
        channelsSummary: buildChannelsSummary(extraction),
        jsonLdSummary: extraction?.jsonLd.descriptions.join(' ') || null,
        registryManufacturingCodes: registryManufacturingCodes(company.attributes),
        websiteProductFacts: websiteProductFacts(objectiveProfile, salesPage, resolved.entityFact),
        ...(salesPage ? { salesPages: [salesPage] } : {}),
        overviewPage,
      },
    };
    // Keep offer-assisted classification for this investigation only. Do not
    // promote potentially echoed claims to tenant or shared company facts.
    const profileForWriteback = usedOfferContext
      ? (await extractObjectiveCompanyProfile({ ...objectiveInput, admittedOfferPage: undefined, rulesOnly: true })).profile
      : objectiveProfile;
    const prepared: PreparedCompanyForFit = {
      profileForWriteback,
      candidateDomain,
      company, isImportedBuyer, effectiveDomain, extraction, overviewPage, stages,
      sharedFactHit: resolved.sharedFactHit, sharedWebsiteFact: resolved.sharedWebsiteFact,
      cooldownFlagged: resolved.cooldownFlagged,
      objectiveModel, cooldownRetryAfterDays: resolved.cooldownRetryAfterDays, candidate, readyAt: performance.now(), sourceCompanyId: params.company.id,
    };
    const observedCountry = candidate.verifiedRegistryCountry ?? preferredCompanyCountry(candidate.locationEvidence ?? [])?.country;
    if (shouldEmitObjectiveWriteback(prepared) && (!candidate.marketNeedsVerification || observedCountry)) {
      onWritebackReady({
        authorize: authorizeExternalAction,
        companyId: prepared.company.id,
        profile: observedCountry ? { ...profileForWriteback, country: observedCountry } : profileForWriteback,
        extraction: prepared.extraction,
        isImportedBuyer: prepared.isImportedBuyer,
        companyAttributes: isPlainRecord(prepared.company.attributes)
          ? prepared.company.attributes
          : null,
      });
    }
    return prepared;
  } catch (error) {
    console.info('[streaming-l1] preparation failed', { companyId: company.id,
      stage: error instanceof L1StageTimeout ? error.stage : 'preparation', ms: stages.ms, retries: stages.retries });
    throw error;
  } finally {
    // Idempotent safety net when cancelled, timed out, or failed prior to inner finally.
    releaseFetch();
  }
}

// A delayed child may outlive its parent and a subsequent execution. Check before
// the lookup, then repeat under the same workspace and run locks used by delivery.
export async function supersededStreamingRetry(tx: Prisma.TransactionClient,
  scope: { workspaceId: string; runId: string; icpId: string }, companyId: string, createdAt: Date) {
  const { workspaceId, runId, icpId } = scope;
  const newer = await tx.discoveryCompanyJob.findFirst({
    where: { workspaceId, canonicalCompanyId: companyId, runId: { not: runId },
      run: { workspaceId, icpId, createdAt: { gte: createdAt }, status: { in: ['RUNNING', 'DONE', 'PARTIAL'] } } },
    select: { id: true },
  });
  if (!newer) return false;
  await tx.discoveryCompanyJob.updateMany({
    where: { workspaceId, runId, canonicalCompanyId: companyId, verdictDeep: null, lastErrorCode: 'L1_RATE_LIMIT_DEFERRED' },
    data: { stage: 'skipped', finishedAt: new Date(), lastErrorCode: 'L1_SUPERSEDED' },
  });
  return true;
}

export async function processStreamingL1MicroBatchHelper(
  deps: MicroBatchActivityDeps,
  args: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly icpId: string;
    readonly companyIds: readonly string[];
    readonly attemptNonce?: string;
  },
): Promise<StreamingL1MicroBatchResult> {
  if (args.companyIds.length === 0) {
    return { results: [], failedCount: 0, cacheHits: 0, escalatedCount: 0 };
  }
  deps.throwIfCancelled();

  const isAsyncRateLimitRetry = isDeferredRetry(args.attemptNonce);
  const allowedRunStatuses: ('RUNNING' | 'DONE' | 'PARTIAL')[] = isAsyncRateLimitRetry
    ? ['RUNNING', 'DONE', 'PARTIAL']
    : ['RUNNING'];

  const loaded = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
    const run = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { status: true, phases: true, icpId: true, stats: true, createdAt: true } });
    if (!run || !streamingWorkAllowed(run) || run.icpId !== args.icpId || !allowedRunStatuses.some(status => status === run.status)) return null;
    const stats = isPlainRecord(run.stats) ? run.stats : {};
    const inherited = new Set([
      ...Array.isArray(stats.streamingResumedCompanyIds) ? stats.streamingResumedCompanyIds : [],
      ...Array.isArray(stats.streamingUnavailableCompanyIds) ? stats.streamingUnavailableCompanyIds : [],
    ]);
    const companyIds = (await registryJobTargets(tx, args.runId, args.companyIds)).filter(id => !inherited.has(id));
    const icp = await loadRunIcp(tx, args);
    const companies = await tx.canonicalCompany.findMany({
      where: { id: { in: companyIds } },
    });
    const completed = await tx.runEvent.findMany({
      where: { runId: args.runId, type: 'company_done',
        OR: companyIds.map((id) => ({ payload: { path: ['companyId'], equals: id } })) },
      orderBy: { seq: 'asc' }, select: { payload: true },
    });
    const previous = new Map<string, StreamingL1CompanyResult>();
    for (const { payload } of completed) {
      if (!isPlainRecord(payload) || payload.stage !== 'l1_extract_fit' || typeof payload.companyId !== 'string' ||
        typeof payload.score !== 'number' || !['match', 'weak', 'mismatch'].includes(String(payload.verdict))) continue;
      // Reuse completion to avoid a second external request, but never
      // revive a sale under outdated relationship or product rules.
      const staleMatch = payload.verdict === 'match' &&
        (!icp || !verifiedBuyerProofFor(payload.buyerVerification, icp.companyAttributes));
      previous.set(payload.companyId, {
        companyId: payload.companyId, verdict: staleMatch ? 'weak' : payload.verdict as StreamingL1CompanyResult['verdict'],
        score: staleMatch ? Math.min(74, payload.score) : payload.score,
        fetchMethod: payload.fetchMethod === 'raw_http' || payload.fetchMethod === 'crawl4ai' ? payload.fetchMethod : 'skipped',
        sharedFactHit: payload.sharedFactHit === true, cooldownFlagged: payload.cooldownFlagged === true,
        pdfSkipped: payload.pdfSkipped === true, usedWwwRetry: payload.usedWwwRetry === true,
        usedCrawl4aiFallback: payload.usedCrawl4aiFallback === true, channelsCount: Number(payload.channelsCount) || 0,
      });
    }
    // A completed fit is still valid on retry. A verified registration can, however,
    // disprove the previous grouping without another website fetch or model call.
    const registered = companies.filter(c => previous.has(c.id) && companyRegistration(c.attributes));
    if (registered.length && run.status === 'RUNNING') {
      const restored = await tx.discoveryCompanyJob.findMany({
        where: { workspaceId: args.workspaceId, runId: args.runId, stage: 'profiling',
          verdictDeep: null, lastErrorCode: null, canonicalCompanyId: { in: registered.map(c => c.id) } },
        select: { canonicalCompanyId: true }, orderBy: { canonicalCompanyId: 'asc' },
      });
      if (restored.length) {
        await lockStreamingL1Write(tx, args.workspaceId, args.runId);
        const current = await tx.discoveryRun.findUnique({
          where: { id: args.runId, workspaceId: args.workspaceId }, select: { status: true, phases: true },
        });
        if (current?.status !== 'RUNNING' || !streamingWorkAllowed(current)) return null;
      }
      const changes: RunEventInput[] = [];
      for (const { canonicalCompanyId } of restored) {
        if (!await companyMayUseExternalProcessing(tx, args.workspaceId, canonicalCompanyId)) continue;
        const prior = previous.get(canonicalCompanyId)!;
        const reset = await tx.discoveryCompanyJob.updateMany({
          where: { workspaceId: args.workspaceId, runId: args.runId, canonicalCompanyId,
            run: { status: 'RUNNING', icpId: args.icpId }, stage: 'profiling', verdictDeep: null, lastErrorCode: null },
          data: { stage: 'done', verdictDeep: prior.verdict, finishedAt: new Date() },
        });
        if (!reset.count) continue;
        const selection = await recordBuyerBranches(tx, args.workspaceId, args.runId, args.icpId,
          { companyId: canonicalCompanyId, verdict: prior.verdict }, !!icp && targetsDistributors(icp), undefined, icp.companyAttributes);
        if (selection) changes.push(...selection.events);
      }
      // Keep lead locks ahead of the event sequence lock, as in normal writeback.
      for (const event of changes) await appendRunEvent(tx as never, event);
    }
    const byId = new Map(companies.map((c) => [c.id, c]));
    const allowedEntries: Array<{
      company: (typeof companies)[number];
      isImportedBuyer: boolean;
    }> = [];
    for (const companyId of companyIds) {
      const company = byId.get(companyId);
      if (!company) continue;
      const allowed = await companyMayUseExternalProcessing(tx, args.workspaceId, companyId);
      if (!allowed) {
        previous.delete(companyId);
        await tx.discoveryCompanyJob.updateMany({ where: { runId: args.runId, canonicalCompanyId: companyId, verdictDeep: null },
          data: { stage: 'skipped', lastErrorCode: 'EXTERNAL_PROCESSING_DENIED', finishedAt: new Date() } });
        continue;
      }
      if (previous.has(companyId)) continue;
      if (isAsyncRateLimitRetry) {
        const pending = await tx.discoveryCompanyJob.findFirst({
          where: { workspaceId: args.workspaceId, runId: args.runId, canonicalCompanyId: companyId },
          select: { stage: true, lastErrorCode: true, verdictDeep: true },
        });
        if (!pending || pending.verdictDeep !== null || pending.lastErrorCode !== 'L1_RATE_LIMIT_DEFERRED' ||
          !['queued', 'profiling', 'skipped'].includes(pending.stage)) continue;
        if (await supersededStreamingRetry(tx, args, companyId, run.createdAt)) continue;
      }
      const isImportedBuyer = await deps.detectImportedBuyer(tx, companyId, company.attributes);
      allowedEntries.push({ company, isImportedBuyer });
    }
    const runNames = new Set<string>();
    const runDomains = new Map<string, Set<string>>();
    if (icp && targetsDistributors(icp) && allowedEntries.length) {
      const jobs = await tx.discoveryCompanyJob.findMany({ where: { workspaceId: args.workspaceId, runId: args.runId },
        select: { canonicalCompanyId: true } });
      const names = await tx.canonicalCompany.findMany({ where: { workspaceId: args.workspaceId,
        id: { in: jobs.map(job => job.canonicalCompanyId) } }, select: { name: true, domain: true } });
      for (const c of names) {
        runNames.add(normalizeCompanyName(c.name));
        const root = buyerRegistrableDomain(c.domain);
        if (!root || !c.domain) continue;
        const hosts = runDomains.get(root) ?? new Set<string>();
        hosts.add(c.domain);
        runDomains.set(root, hosts);
      }
    }
    return {
      icp,
      allowedEntries,
      runNames,
      runDomains,
      previous: [...previous.values()],
      candidateCount: readL0AdmissionSnapshot(run.stats)?.companyIds.length ?? companyIds.length,
    };
  });

  if (!loaded) return { results: [], failedCount: 0, cacheHits: 0, escalatedCount: 0 };
  if (!loaded.icp) throw new Error('STREAMING_L1_ICP_MISSING');
  if (loaded.allowedEntries.length === 0) {
    return { results: loaded.previous, failedCount: 0, cacheHits: 0, escalatedCount: 0 };
  }

  const timeoutMs = deps.companyTimeoutMs ?? resolveCompanyTimeoutMs();
  const fetchGate = deps.fetchConcurrencyGate ?? getDefaultL1FetchGate();
  const writebackGate = deps.writebackConcurrencyGate ?? defaultL1WritebackGate;
  const writebackDrainTimeoutMs = deps.writebackDrainTimeoutMs ?? resolveWritebackDrainTimeoutMs();
  const prepared: PreparedCompanyForFit[] = [];
  const results: StreamingL1CompanyResult[] = [...loaded.previous];
  const pendingWritebacks: Promise<void>[] = [];
  let failedCount = 0;

  const icpIndustries = extractIndustriesFromIcpAttributes(loaded.icp.companyAttributes);
  const sharedPoolEvidenceScope = sharedPoolEvidenceScopeForIcp(loaded.icp);
  const icpAttrs = isPlainRecord(loaded.icp.companyAttributes) ? loaded.icp.companyAttributes : {};
  const icpPeerExclusions = isPlainRecord(icpAttrs.peer_exclusions) ? icpAttrs.peer_exclusions : {};
  const icpExcludedDomains = Array.isArray(icpPeerExclusions.excluded_domains)
    ? icpPeerExclusions.excluded_domains.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const icpTargetMarketLabels: string[] = [];
  if (Array.isArray(loaded.icp.targetMarkets)) {
    for (const entry of loaded.icp.targetMarkets) {
      if (typeof entry === 'string' && entry.trim()) {
        icpTargetMarketLabels.push(entry.trim());
      } else if (isPlainRecord(entry)) {
        for (const key of ['country', 'market', 'region', 'name', 'label']) {
          if (typeof entry[key] === 'string' && entry[key].trim()) {
            icpTargetMarketLabels.push(entry[key].trim());
          }
        }
      }
    }
  }
  const icpTier2Context: Tier2CompanyContext = {
    ...(icpExcludedDomains.length > 0 ? { excludedDomains: icpExcludedDomains } : {}),
    workspaceTargetCountries: targetCountryCodes(loaded.icp.targetMarkets),
    ...(icpTargetMarketLabels.length > 0 ? { targetMarketLabels: icpTargetMarketLabels } : {}),
  };

  const commitCompany = async (item: MicroBatchFitCandidateResult, prep: PreparedCompanyForFit) => {
    const binding = { workspaceId: args.workspaceId, icpId: args.icpId, runId: args.runId,
      companyId: prep.company.id, domain: prep.effectiveDomain ?? null };
    const buyerRoleEvidence = collectBuyerRoleEvidence(icpAttrs, binding, prep.candidate);
    const role = buyerRoleStatus(icpAttrs, binding, { buyerRunId: args.runId, buyerRoleEvidence });
    const judged = fitForBuyerDelivery(item.result, icpAttrs);
    const fit = reconcileBuyerReview(judged.verdict === 'match' && role && (role !== 'matched' || !buyerRoleEvidence ||
        buyerRoleEvidence.sourceUrl !== judged.buyerProof?.url || buyerRoleEvidence.pageHash !== judged.buyerProof?.pageHash)
      ? { ...judged, verdict: 'weak' as const, score: Math.min(74, judged.score),
          fitReasons: { ...judged.fitReasons, reasons: ['尚未在同一来源核实限定的买家角色。', ...judged.fitReasons.reasons] } }
      : judged);
    const extraction = prep.extraction;
    const overview =
      fit.companyOverview ??
      (prep.overviewPage
        ? {
            description: null,
            main_business: [],
            source_url: prep.overviewPage.url,
            fetched_at: prep.overviewPage.fetchedAt,
          }
        : undefined);

    const channelsFound = {
      emails: extraction
        ? extraction.channels.roleEmails.length + extraction.channels.otherEmails.length
        : 0,
      phones: extraction ? extraction.channels.phones.length : 0,
      forms: extraction?.channels.hasInquiryForm ? 1 : 0,
      socials: extraction ? extraction.channels.socialLinks.length : 0,
    };
    const channelsCount =
      channelsFound.emails + channelsFound.phones + channelsFound.forms + channelsFound.socials;
    const fetchMethod = extraction?.fetchMethod ?? 'skipped';

    const writebackStarted = performance.now();
    const committed = await prep.stages.measure('writeback', () => deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
      await lockStreamingL1Write(tx, args.workspaceId, args.runId);
      const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
      if (!run || run.icpId !== args.icpId) return false;
      if (isPlainRecord(run.stats) && [run.stats.streamingResumedCompanyIds, run.stats.streamingUnavailableCompanyIds]
        .some(ids => Array.isArray(ids) && ids.includes(prep.company.id))) return false;
      if (!allowedRunStatuses.some(status => status === run.status)) {
        if (isAsyncRateLimitRetry && (run.status === 'CANCELLED' || run.status === 'FAILED')) {
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: prep.company.id, stage: 'profiling',
              verdictDeep: null, lastErrorCode: 'L1_RATE_LIMIT_DEFERRED' },
            data: { stage: 'skipped', finishedAt: new Date(),
              lastErrorCode: run.status === 'CANCELLED' ? 'STREAMING_STOPPED' : 'L1_INCOMPLETE' },
          });
        }
        return false;
      }
      if (!streamingWorkAllowed(run) ||
          (isAsyncRateLimitRetry && await supersededStreamingRetry(tx, args, prep.company.id, run.createdAt))) return false;
      const claim = await tx.discoveryCompanyJob.updateMany({
        where: {
          runId: args.runId, canonicalCompanyId: prep.company.id, verdictDeep: null,
          ...(isAsyncRateLimitRetry
            ? { stage: { in: ['profiling', 'skipped'] }, lastErrorCode: 'L1_RATE_LIMIT_DEFERRED' }
            : { stage: 'profiling' }),
        },
        data: { stage: 'fitting' },
      });
      if (!claim.count) return false;
      if (extraction && extraction.pagesFetched.length > 0) {
        await deps.persistExtractionFacts(tx, args.workspaceId, prep.company.id, extraction, overview, {
          shared: prep.sharedWebsiteFact,
          fresh: !prep.sharedFactHit ? freshDeliveryProfile(prep.profileForWriteback, extraction.homepageUrl, extraction.overviewPage?.fetchedAt ?? new Date().toISOString()) : undefined,
          objectiveProfile: !prep.sharedFactHit ? prep.profileForWriteback : undefined,
        });
      }
      const buyerSource = fit.evidenceAudit?.buyerSource;
      const independentSupplyEvidence = fit.evidenceAudit?.independentSupplyEvidence;
      const country = preferredCompanyCountry([...prep.candidate.locationEvidence ?? [], ...buyerSource?.locations ?? []]);
      let displayCountry = prep.company.country;
      if (country && country.country !== displayCountry && companyWebsiteSource(country.url, prep.effectiveDomain)) {
        const lockedCompany = await tx.canonicalCompany.findUnique({
          where: { id: prep.company.id }, select: { country: true, domain: true, attributes: true, version: true },
        });
        displayCountry = lockedCompany?.country ?? displayCountry;
        const hasVerifiedLegalLink = lockedCompany && await tx.companyLegalLink.findFirst({
          where: { workspaceId: args.workspaceId, companyId: prep.company.id, matchMethod: 'deterministic', status: 'auto',
            legalEntity: { scheme: { not: 'vat' } } },
          select: { id: true },
        });
        if (lockedCompany && lockedCompany.domain === prep.effectiveDomain && lockedCompany.country !== country.country &&
            !companyRegistryCountry(lockedCompany.attributes) && !hasVerifiedLegalLink && await companyWebsiteMatchAllowed(tx, country.url)) {
          const written = await tx.canonicalCompany.updateMany({
            where: { id: prep.company.id, workspaceId: args.workspaceId, version: lockedCompany.version },
            data: { country: country.country, version: { increment: 1 } },
          });
          if (written.count) {
            displayCountry = country.country;
            await tx.fieldEvidence.create({ data: {
              workspaceId: args.workspaceId, entityType: 'company', entityId: prep.company.id,
              field: 'country', value: country.country, providerKey: 'streaming_website', sourceUrl: country.url,
              fetchedAt: new Date(country.observedAt), license: 'public', dataClass: 'green', allowedActions: ['display', 'match'],
            } });
          }
        }
      }
      await tx.discoveryCompanyJob.updateMany({
        where: { runId: args.runId, canonicalCompanyId: prep.company.id },
        data: { stage: 'done', verdictDeep: fit.verdict, lastErrorCode: null, finishedAt: new Date() },
      });
      const companyDone = {
        companyId: prep.company.id,
        stage: 'l1_extract_fit',
        verdict: fit.verdict,
        score: fit.score,
        fetchMethod,
        channelsCount, pdfSkipped: extraction?.pdfSkipped ?? false, usedWwwRetry: extraction?.usedWwwRetry ?? false,
        usedCrawl4aiFallback: extraction?.usedCrawl4aiFallback ?? false,
        evidenceBasis: prep.candidate.evidenceLimit ?? (prep.sharedFactHit ? 'shared_facts' : 'website'),
        buyerDomain: prep.effectiveDomain,
        tradeRole: prep.profileForWriteback.tradeRole,
        distributorIcp,
        fitSource: item.source,
        icpVersionHash: item.icpVersionHash, factVersionHash: item.factVersionHash,
        ...(fit.evidenceAudit ? {
          fitEvidenceBasis: fit.evidenceAudit.basis, fitPage: fit.evidenceAudit.page ?? null,
          fitEvidence: fit.evidenceAudit.citations.map(({ source, url, quote, pageHash, observedAt, catalogueCategory }) => ({
            source, url, pageHash, quoteHash: salesPageHash(quote), observedAt,
            ...(catalogueCategory ? { categoryDefinitionHash: salesPageHash(catalogueCategory.definition) } : {}),
          })),
          fitSearch: fit.evidenceAudit.search ?? null,
          ...(fit.evidenceAudit.productFacts ? { fitProductFacts: fit.evidenceAudit.productFacts } : {}),
          ...(fit.evidenceAudit.independentTargetSupply ? { independentTargetSupply: fit.evidenceAudit.independentTargetSupply } : {}),
          ...(fit.evidenceAudit.modelIndependentTargetSupply ? { modelIndependentTargetSupply: fit.evidenceAudit.modelIndependentTargetSupply } : {}),
          ...(fit.evidenceAudit.independentSupplyCheck ? { independentSupplyCheck: fit.evidenceAudit.independentSupplyCheck } : {}),
          ...(fit.evidenceAudit.independentSupplyCheckReason ? { independentSupplyCheckReason: fit.evidenceAudit.independentSupplyCheckReason } : {}),
          ...(independentSupplyEvidence ? {
            independentSupplyEvidence: { url: independentSupplyEvidence.url, quoteHash: salesPageHash(independentSupplyEvidence.quote),
              pageHash: independentSupplyEvidence.pageHash, observedAt: independentSupplyEvidence.observedAt },
          } : {}),
          ...(fit.evidenceAudit.installerBusiness ? { installerBusiness: fit.evidenceAudit.installerBusiness } : {}),
          ...(fit.evidenceAudit.installationCheck ? { installationCheck: fit.evidenceAudit.installationCheck } : {}),
          ...(fit.evidenceAudit.installationEvidence ? {
            installationEvidence: { url: fit.evidenceAudit.installationEvidence.url,
              quoteHash: salesPageHash(fit.evidenceAudit.installationEvidence.quote),
              pageHash: fit.evidenceAudit.installationEvidence.pageHash,
              observedAt: fit.evidenceAudit.installationEvidence.observedAt },
          } : {}),
          ...(buyerSource ? { buyerSource } : {}),
          ...(fit.evidenceAudit.buyerCountries?.length ? { buyerCountries: fit.evidenceAudit.buyerCountries } : {}),
        } : {}),
        ...(fit.transactionReview ? { strongTransactionReview: fit.transactionReview } : {}),
        buyerVerification: buyerVerificationFor(fit),
        escalated: item.escalated,
        ...(prep.objectiveModel ? { l1ObjectiveModel: prep.objectiveModel } : {}),
        l1TimingsMs: { ...prep.stages.ms, writeback: Math.round(performance.now() - writebackStarted) },
        sharedFactHit: prep.sharedFactHit,
        cooldownFlagged: prep.cooldownFlagged,
      };
      const fitReasons = {
        ...fit.fitReasons, buyerRunId: args.runId, buyerVerification: buyerVerificationFor(fit), ...(buyerRoleEvidence ? { buyerRoleEvidence } : {}),
      };
      const selection = await recordBuyerBranches(tx, args.workspaceId, args.runId, args.icpId,
        companyDone, distributorIcp, () => upsertLeadFit(tx, args.workspaceId, args.icpId, prep.company.id, { ...fit, fitReasons }), icpAttrs);
      // The scoring transaction locks leads before taking the event sequence lock.
      // Keep the original event order, including when a better representative arrives.
      await appendRunEvent(tx as never, {
        workspaceId: args.workspaceId, runId: args.runId, type: 'company_done', payload: companyDone,
      });
      for (const event of selection?.events ?? []) await appendRunEvent(tx as never, event);
      const nextStats = mergeProgressSnapshot(run.stats, run, (current, now) => {
        const l1 = current.stages.l1ExtractFit;
        return {
          ...current,
          updatedAt: now,
          stages: {
            ...current.stages,
            l1ExtractFit: {
              ...l1,
              processed: l1.processed + 1,
              rawHttpHits: l1.rawHttpHits + (fetchMethod === 'raw_http' ? 1 : 0),
              crawl4aiFallbacks: l1.crawl4aiFallbacks + (extraction?.usedCrawl4aiFallback ? 1 : 0),
              pdfSkipped: l1.pdfSkipped + (extraction?.pdfSkipped ? 1 : 0),
              wwwRetries: l1.wwwRetries + (extraction?.usedWwwRetry ? 1 : 0),
              sharedFactHits: (l1.sharedFactHits ?? 0) + (prep.sharedFactHit ? 1 : 0),
              cooldownFlagged: (l1.cooldownFlagged ?? 0) + (prep.cooldownFlagged ? 1 : 0),
              cacheHits: (l1.cacheHits ?? 0) + (item.source === 'cache' ? 1 : 0),
              escalatedCount: (l1.escalatedCount ?? 0) + (item.escalated ? 1 : 0),
              fitMatch: selection?.matches ?? l1.fitMatch + (fit.verdict === 'match' ? 1 : 0),
              fitWeak: selection?.weak ?? l1.fitWeak + (fit.verdict === 'weak' ? 1 : 0),
              fitMismatch: l1.fitMismatch + (fit.verdict === 'mismatch' ? 1 : 0),
            },
          },
          recentCandidates: upsertStreamingCandidate(current.recentCandidates, {
            companyId: prep.company.id,
            name: prep.company.name,
            domain: prep.effectiveDomain,
            country: displayCountry,
            stage: 'l1_scored',
            fitVerdict: fit.verdict,
            fitScore: fit.score,
            fetchMethod,
            channelsFound,
            ...(prep.sharedFactHit ? { sharedFactHit: true } : {}),
            ...(prep.cooldownFlagged
              ? { cooldownFlagged: true, cooldownRetryAfterDays: prep.cooldownRetryAfterDays }
              : {}),
            reasonSummary: fit.fitReasons.reasons[0]?.slice(0, 180) ?? null,
            updatedAt: now,
          }).filter(item => !selection?.duplicates.has(item.companyId)).map(item => {
            const notice = selection?.reviews.get(item.companyId);
            return notice ? { ...item, reasonSummary: notice } : item;
          }),
        };
      });
      // The run lock serializes first-result recording with company_done. Include recall and queue time.
      if (nextStats.firstCompanyResult === undefined) {
        const elapsedMs = Date.now() - run.createdAt.getTime();
        nextStats.firstCompanyResult = {
          elapsedMs, targetMs: STREAMING_L1_FIRST_RESULT_TARGET_MS,
          withinTarget: elapsedMs >= 0 && elapsedMs <= STREAMING_L1_FIRST_RESULT_TARGET_MS,
        };
      }
      await tx.discoveryRun.update({
        where: { id: args.runId },
        data: { stats: nextStats as unknown as Prisma.InputJsonValue },
      });
      if (isAsyncRateLimitRetry && run.status !== 'RUNNING' && !selection?.duplicates.has(prep.company.id) &&
          (fit.verdict === 'match' || fit.verdict === 'weak')) {
        await tx.outboxEvent.create({
          data: {
            workspaceId: args.workspaceId,
            eventType: 'QualifyRequested',
            aggregateType: 'ICP',
            aggregateId: args.icpId,
            payload: {
              runId: args.runId,
              source: 'discovery_streaming_rate_limit_retry',
              companyId: prep.company.id,
            },
          },
        });
      }
      return true;
    }));
    if (!committed) return;
    const touchDomain = prep.effectiveDomain;
    if (touchDomain && !prep.isImportedBuyer && (fit.verdict === 'match' || fit.verdict === 'weak') &&
      await deps.prisma.withWorkspace(args.workspaceId, tx => canShareDomainEvidence(
        tx, args.workspaceId, args.runId, prep.company.id, touchDomain, deps.detectImportedBuyer,
      )) && !deps.cancellation?.aborted) {
      await deps.sharedFacts.recordQualifiedTouch({
        domain: touchDomain,
        workspaceId: args.workspaceId,
        isImportedBuyer: prep.isImportedBuyer,
      });
    }

    console.info('[streaming-l1] company timing', { companyId: prep.company.id, ms: prep.stages.ms, retries: prep.stages.retries });

    results.push({
      companyId: prep.company.id,
      verdict: fit.verdict,
      score: fit.score,
      fetchMethod,
      usedCrawl4aiFallback: extraction?.usedCrawl4aiFallback ?? false,
      usedWwwRetry: extraction?.usedWwwRetry ?? false,
      pdfSkipped: extraction?.pdfSkipped ?? false,
      channelsCount,
      sharedFactHit: prep.sharedFactHit,
      cooldownFlagged: prep.cooldownFlagged,
    });
  };

  let cacheHits = 0;
  let escalatedCount = 0;
  const deferredRateLimits: StreamingRateLimitDeferredCompany[] = [];
  // Close admission on a sibling control error. Only the parent cancels work already on the wire.
  const stopSending = new AbortController();
  const admission = deps.cancellation ? AbortSignal.any([deps.cancellation, stopSending.signal]) : stopSending.signal;
  const stopOnControlError = (error: unknown) => {
    if (isExecutionControlError(error)) stopSending.abort(error);
  };
  const broker: ExecutionBroker = {
    checkSourcePolicy: (...args) => deps.broker.checkSourcePolicy(...args),
    invoke: (tool, input, ctx) => {
      admission.throwIfAborted();
      const authorize = ctx.authorizeExternalAction;
      return deps.broker.invoke(tool, input, { ...ctx, authorizeExternalAction: async () => {
        if (authorize && !await authorize()) return false;
        return checkL1Policy(deps.prisma, args.workspaceId, admission,
          tx => runAllowsExternal(tx, args.workspaceId, args.runId));
      } });
    },
  };
  const preparationDeps = { ...deps, broker, throwIfCancelled: () => {
    deps.throwIfCancelled();
    admission.throwIfAborted();
  } };
  let writeChain = Promise.resolve();
  const controlWriteErrors: unknown[] = [];
  const scheduleWrite = (companyId: string, write: () => Promise<void>) => {
    writeChain = writeChain.then(write).catch(async (error: unknown) => {
      if (isExecutionControlError(error)) {
        stopOnControlError(error);
        controlWriteErrors.push(error);
        return;
      }
      failedCount += 1;
      console.warn('[streaming-l1] isolated per-company writeback error', {
        companyId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.updateMany({
        where: { runId: args.runId, canonicalCompanyId: companyId, verdictDeep: null },
        data: { stage: 'failed', lastErrorCode: 'L1_WRITEBACK_FAILED', finishedAt: new Date() },
      })).catch(() => undefined);
    });
  };
  const icp = loaded.icp;
  const distributorIcp = targetsDistributors(icp);
  const qualificationTerms = distributorIcp ? qualificationProductTerms(icp) : undefined;
  const quickQueue = new StreamingQuickJudgeQueue(args.workspaceId, deps.cancellation, undefined, admission);
  // The first queued item supplies the callback for the entire model request.
  // Keep candidate domains local to this activity and check every member.
  const summaryDomains = new Map<string, { name: string; domain: string }>();
  const fitCompany = async (prep: PreparedCompanyForFit) => {
    deps.throwIfCancelled();
    admission.throwIfAborted();
    const { candidate, company, extraction, isImportedBuyer, effectiveDomain, stages } = prep;
    stages.ms.ready += Math.round(performance.now() - prep.readyAt);
    if (prep.candidateDomain) summaryDomains.set(candidate.companyId, { name: company.name, domain: prep.candidateDomain });
    let fitCandidate = candidate;
    let buyerSourceReview: ReturnType<typeof createBuyerSourceReview> | undefined;
    let prefetch: Promise<void> | undefined;
    if (effectiveDomain && !isImportedBuyer && !candidate.evidenceLimit) {
      const companyWebOrigins = extraction?.webOrigins ?? readCompanyWebOrigins(company.attributes);
      const verifiedOrigins = collectVerifiedWebOrigins(companyWebOrigins);
      const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
      const scope = { domain: effectiveDomain, workspaceId: args.workspaceId, companyId: candidate.companyId,
        runId: args.runId, broker, signal: deps.cancellation, authorizeExternalAction: candidate.authorizeExternalAction,
        ...(companyWebOrigins ? { webOrigins: companyWebOrigins } : {}) };
      const mayMatchUrl = (url: string) => deps.prisma.withWorkspace(args.workspaceId, async tx =>
        await companyWebsiteMatchAllowed(tx, url) && (Boolean(companyWebsiteSource(url, effectiveDomain, verifiedOriginsOpt)) ||
          await companyMayBeMaterialized(tx, args.workspaceId, { name: company.name, domain: new URL(url).hostname })));
      const navigation = { links: extraction?.salesLinks, buyer: { name: company.name,
        registrationNumber: companyRegistration(company.attributes) } };
      const reserve = () => deps.prisma.withWorkspace(args.workspaceId,
        tx => reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain, 'l1_sales_search', false, isAsyncRateLimitRetry));
      const buyer = { name: candidate.profile.legalName ?? company.name, displayName: company.name,
        country: company.country, domain: effectiveDomain, products: candidate.profile.productTags,
        partnerBrands: candidate.profile.partnerBrands, summary: candidate.profile.summary };
      const hints = groupCheckHints(buyer, loaded.runNames);
      const root = buyerRegistrableDomain(effectiveDomain);
      const sameDomainBranch = root !== null &&
        [...loaded.runDomains.get(root) ?? []].some(host => host !== effectiveDomain);
      const priority = hints.priority || sameDomainBranch;
      const authorizeBuyerRead = () => checkL1Policy(deps.prisma, args.workspaceId, admission, async tx =>
        Boolean(await tx.discoveryRun.count({ where: { id: args.runId, workspaceId: args.workspaceId, status: { in: allowedRunStatuses } } })) &&
        await runAllowsExternal(tx, args.workspaceId, args.runId) &&
        await companyMayUseExternalProcessing(tx, args.workspaceId, candidate.companyId));
      const targets = targetCountryCodes(icp.targetMarkets);
      const domicile = candidate.verifiedRegistryCountry ?? marketCountry(candidate.profile.country) ??
        marketCountry(company.country) ??
        inferredBuyerCountry({ domain: candidate.profile.domain, legalName: candidate.profile.legalName ?? company.name });
      const verifyMarket = Boolean(targets.length && (candidate.marketNeedsVerification ||
        !domicile || !targets.includes(domicile)) &&
        !candidate.locationEvidence?.some(f => targets.includes(f.country) && (f.kind === 'registration' || Boolean(f.basis))));
      if ((distributorIcp || verifyMarket) && !candidate.identityConflict && !hasPeerDomainExclusion(icp, candidate.profile.domain)) {
        const sharedWithoutLocalEvidence = prep.sharedFactHit && !candidate.verifiedRegistryCountry &&
          !candidate.locationEvidence?.length && ['distributor', 'wholesaler', 'retailer'].includes(candidate.profile.tradeRole);
        const verifyLegal = sameDomainBranch || sharedWithoutLocalEvidence ||
          Boolean(candidate.buyerCountryEvidence?.some(fact => fact.kind === 'tax'));
        const review = createBuyerSourceReview({
          workspaceId: args.workspaceId, signal: deps.cancellation,
          remainingCompanyBudgetMs: () => stages.remainingBudgetMs(),
          onControlError: stopOnControlError,
          read: (signal, onProgress, early) => stages.measure('buyerEvidence', () => checkBuyerSources({
            source: { ...scope, signal, authorizeExternalAction: authorizeBuyerRead,
              homepageUrl: candidate.profile.homepageUrl ?? undefined, urlContentCache: deps.urlContentCache },
            ...buyer, number: companyRegistration(company.attributes), page: candidate.buyerPage ?? candidate.rawEvidence?.overviewPage,
            verifyGroup: distributorIcp && hints.priority, fetchCompanyPages: verifyMarket || priority || !candidate.page,
            marketTargets: verifyMarket ? targets : undefined, marketOnly: !distributorIcp,
            retainedPages: extraction?.buyerPages, verifyLegal,
            reserveRegistry: () => deps.prisma.withWorkspace(args.workspaceId, tx =>
              reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain, 'l1_buyer_source', false, isAsyncRateLimitRetry)),
            ...(verifyMarket ? {
              reserveWebsiteFetch: () => deps.prisma.withWorkspace(args.workspaceId, tx =>
                reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain,
                  'l1_buyer_prefetch', false, isAsyncRateLimitRetry, 'market')),
            } : {}),
            terms: qualificationTerms ?? [], mayMatchUrl, early, onProgress,
          })),
        });
        buyerSourceReview = review;
        if (distributorIcp && (priority || verifyLegal)) {
          prefetch = deps.prisma.withWorkspace(args.workspaceId, tx =>
            reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain,
              'l1_buyer_prefetch', priority, isAsyncRateLimitRetry)).then(allowed => {
            if (allowed && !admission.aborted) review.startEarly();
          }).catch((error: unknown) => { stopOnControlError(error); });
        }
      }
      fitCandidate = {
        ...candidate,
        checkWeakBranch: distributorIcp && (hints.possibleBranch || sameDomainBranch),
        searchSales: (usedUrls, productGap) =>
          stages.measure('sales', () => searchSalesEvidence(scope, candidate.profile, icp, reserve, mayMatchUrl, usedUrls,
            navigation, productGap, qualificationTerms)),
        ...(buyerSourceReview ? { buyerSourceReview, reviewMarketAfterQuick: verifyMarket } : {}),
        confirmSalesPage: async proof => {
          const releaseFetch = await fetchGate.acquire();
          try { return await confirmSalesPage(scope, proof, mayMatchUrl); } finally { releaseFetch(); }
        },
      };
    }
    try {
      const fitRun = await runMicroBatchStreamingFit({
        gateway: deps.gateway,
        runtimeTelemetry: deps.runtimeTelemetry,
        workspaceId: args.workspaceId,
        runId: args.runId,
        icp,
        signal: deps.cancellation,
        authorizeCompanies: ids => checkL1Policy(deps.prisma, args.workspaceId, admission, async tx => {
          if ((await companyMayUseExternalProcessingMany(tx, args.workspaceId, ids)).size !== ids.length) return false;
          for (const id of ids) {
            const proposed = summaryDomains.get(id);
            if (proposed && !await companyMayBeMaterialized(tx, args.workspaceId, proposed)) return false;
          }
          return runAllowsExternal(tx, args.workspaceId, args.runId);
        }),
        candidates: [fitCandidate],
        cache: deps.fitCache,
        streaming: {
          sequence: company.id,
          quickQueue,
          onTiming: (_id, stage, ms) => { stages.ms[stage] += Math.round(ms); },
          onQuickVerdict: (companyId, verdictQuick) => deps.prisma.withWorkspace(args.workspaceId, async tx => {
            await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
            const run = await tx.discoveryRun.findUnique({ where: { id: args.runId, workspaceId: args.workspaceId },
              select: { status: true, phases: true } });
            if (!run || !allowedRunStatuses.some(status => status === run.status) || !streamingWorkAllowed(run)) return;
            await tx.discoveryCompanyJob.updateMany({
              where: { workspaceId: args.workspaceId, runId: args.runId, canonicalCompanyId: companyId,
                verdictQuick: null, verdictDeep: null }, data: { verdictQuick },
            });
          }),
          onCompanyResolved: (result, supplement) => {
            const proof = result.result.buyerProof;
            const page = proof && [supplement, prep.candidate.buyerPage, prep.candidate.rawEvidence?.overviewPage,
              ...prep.candidate.rawEvidence?.salesPages ?? []].find(item => item && item.url === proof.url &&
                item.fetchedAt === proof.observedAt && salesPageHash(item.text) === proof.pageHash);
            const writeQueuedAt = performance.now();
            scheduleWrite(prep.company.id, () => {
              stages.ms.writebackQueue += Math.round(performance.now() - writeQueuedAt);
              return commitCompany(result, page ? { ...prep, candidate: { ...prep.candidate, buyerPage: page } } : prep);
            });
          },
          onCompanyFailed: (id, timedOut) => {
            if (timedOut) recordAcquisitionDeadline('l1_fit');
            scheduleWrite(id, async () => {
              const code = timedOut ? 'L1_TIMEOUT' : 'L1_FIT_FAILED';
              await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.updateMany({
                where: { runId: args.runId, canonicalCompanyId: id, verdictDeep: null },
                data: { stage: timedOut ? 'skipped' : 'failed', lastErrorCode: code, finishedAt: new Date() },
              }));
              console.info('[streaming-l1] fit failed', { companyId: id, reason: code, ms: stages.ms });
            });
          },
        },
        concurrency: 2,
      });
      cacheHits += fitRun.metrics.cacheHits;
      escalatedCount += fitRun.metrics.escalatedCount;
      failedCount += fitRun.failedCompanyIds.length;
    } finally {
      buyerSourceReview?.cancel();
      await prefetch;
    }
  };

  const processCompany = async ({ company, isImportedBuyer }: (typeof loaded.allowedEntries)[number]) => {
    let prep: PreparedCompanyForFit | null;
    try {
      prep = await extractSingleCompanyForMicroBatch({
        deps: preparationDeps,
        admissionSignal: admission,
        workspaceId: args.workspaceId,
        runId: args.runId,
        icpId: args.icpId,
        ...(args.attemptNonce ? { attemptNonce: args.attemptNonce } : {}),
        company,
        isImportedBuyer,
        icpIndustries,
        icpTier2Context,
        sharedPoolEvidenceScope,
        timeoutMs,
        fetchGate,
        onWritebackReady: task => {
          pendingWritebacks.push(scheduleNonBlockingSharedFactsWriteback(deps.sharedFacts, writebackGate, task));
        },
      });
    } catch (error) {
      if (isCrawlRateLimitDeferredError(error)) {
        deferredRateLimits.push({
          status: 'rate_limit_deferred',
          companyId: company.id,
          domain: error.domain || company.domain || '',
          nextRetryAtMs: error.nextRetryAtMs,
          attempt: error.attempt,
          httpStatus: error.httpStatus,
        });
        await deps.prisma.withWorkspace(args.workspaceId, async tx => {
          const targets = await registryJobTargets(tx, args.runId, [company.id]);
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: { in: targets }, verdictDeep: null },
            data: { stage: 'skipped', lastErrorCode: 'L1_RATE_LIMIT_DEFERRED', finishedAt: new Date() },
          });
        }).catch(() => undefined);
        return;
      }
      const timedOut = error instanceof L1StageTimeout;
      const technicalLimit = error instanceof TechnicalTaskLimitExceededError;
      if (technicalLimit) {
        failedCount++;
        const code = error.limitName.endsWith('.l1RunGrant') ? 'L1_RUN_GRANT_EXHAUSTED' :
          error.limitName.endsWith('.global') ? 'L1_RUN_GLOBAL_LIMIT' : 'L1_TECHNICAL_LIMIT';
        await deps.prisma.withWorkspace(args.workspaceId, async tx => {
          const targets = await registryJobTargets(tx, args.runId, [company.id]);
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: { in: targets }, verdictDeep: null },
            data: { stage: 'skipped', lastErrorCode: code, finishedAt: new Date() },
          });
        });
        return;
      }
      if (!timedOut && isExecutionControlError(error)) {
        stopSending.abort(error);
        throw error;
      }
      deps.throwIfCancelled();
      if (!timedOut) failedCount++;
      const code = timedOut ? 'L1_TIMEOUT'
        : error instanceof SearxngLookupUnavailable ? L1_DOMAIN_LOOKUP_UNAVAILABLE : 'L1_EXTRACTION_FAILED';
      await deps.prisma.withWorkspace(args.workspaceId, async tx => {
        const targets = await registryJobTargets(tx, args.runId, [company.id]);
        await tx.discoveryCompanyJob.updateMany({
          where: { runId: args.runId, canonicalCompanyId: { in: targets }, verdictDeep: null },
          data: { stage: timedOut ? 'skipped' : 'failed', lastErrorCode: code, finishedAt: new Date() },
        });
      });
      return;
    }
    if (!prep) return;
    prepared.push(prep);
    try {
      await withAcquisitionTarget(
        { companyId: prep.company.id, domain: observationDomain(prep.effectiveDomain ?? undefined) },
        () => fitCompany(prep),
      );
    } catch (error) {
      if (error instanceof TechnicalTaskLimitExceededError) {
        failedCount++;
        const code = error.limitName.endsWith('.l1RunGrant') ? 'L1_RUN_GRANT_EXHAUSTED' :
          error.limitName.endsWith('.global') ? 'L1_RUN_GLOBAL_LIMIT' : 'L1_TECHNICAL_LIMIT';
        await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.updateMany({
          where: { runId: args.runId, canonicalCompanyId: prep.company.id, verdictDeep: null },
          data: { stage: 'skipped', lastErrorCode: code, finishedAt: new Date() },
        }));
        return;
      }
      stopOnControlError(error);
      throw error;
    }
  };
  const settled = await Promise.allSettled(loaded.allowedEntries.map(entry =>
    withStreamingL1CompanyScope(
      {
        workspaceId: args.workspaceId,
        runId: args.runId,
        companyId: entry.company.id,
        candidateCount: loaded.candidateCount,
      },
      () => withAcquisitionTarget(
        { companyId: entry.company.id, domain: observationDomain(entry.company.domain) },
        () => processCompany(entry),
      ),
    ),
  ));
  await writeChain;
  deps.throwIfCancelled();
  stopSending.signal.throwIfAborted();
  for (const entry of settled) if (entry.status === 'rejected') throw entry.reason;
  if (controlWriteErrors.length) throw controlWriteErrors[0];

  await drainPendingSharedFactsWritebacks(pendingWritebacks, writebackDrainTimeoutMs);
  for (const prep of prepared) {
    const home = prep.extraction?.salesPage;
    if (!home || !prep.candidate.page || !prep.effectiveDomain || prep.isImportedBuyer || !deps.sharedFacts.canWrite()) continue;
    const domain = prep.effectiveDomain;
    const canShare = await deps.prisma.withWorkspace(args.workspaceId, tx => canShareDomainEvidence(
      tx, args.workspaceId, args.runId, prep.company.id, domain, deps.detectImportedBuyer,
    )) && !deps.cancellation?.aborted;
    if (!canShare) continue;
    await deps.sharedFacts.saveHomepageSalesEvidence(prep.effectiveDomain, prep.isImportedBuyer, home);
  }

  const inputOrder = new Map(args.companyIds.map((id, index) => [id, index]));
  for (const prep of prepared) {
    const position = inputOrder.get(prep.sourceCompanyId);
    if (position !== undefined) inputOrder.set(prep.company.id, position);
  }
  results.sort((left, right) =>
    (inputOrder.get(left.companyId) ?? Infinity) - (inputOrder.get(right.companyId) ?? Infinity));
  return {
    results,
    failedCount,
    cacheHits,
    escalatedCount,
    ...(deferredRateLimits.length > 0 ? { deferredRateLimits } : {}),
  };
}

export function hasCompletedAsyncL2(
  l2: StreamingRunProgressSnapshot['stages']['l2TopKEnrich'], phases: Record<string, unknown>,
): boolean {
  return Boolean(phases.l2DoneAt) && l2.dispatchMode === 'async' &&
    (l2.status === 'done' || l2.status === 'cancelled' || l2.status === 'failed');
}

/** Finalizes the decoupled async L2 stage without altering the L1 DiscoveryRun status. */
export async function completeStreamingL2StageHelper(
  prisma: PrismaService,
  args: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly status: 'done' | 'cancelled' | 'failed';
    readonly selected: number;
    readonly enriched: number;
    readonly contactsFound: number;
    readonly watchesRegistered: number;
    readonly failed: number;
    readonly workflowId?: string | null;
  },
): Promise<void> {
  await prisma.withWorkspace(args.workspaceId, async (tx) => {
    await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
    const run = await tx.discoveryRun.findUnique({ where: { id: args.runId, workspaceId: args.workspaceId } });
    if (!run) return;
    const phases = isPlainRecord(run.phases) ? run.phases : {};
    const l2 = readStreamingRunProgress(run).stages.l2TopKEnrich;
    // Parent finalization can also set l2DoneAt. Require the persisted async closure.
    if (hasCompletedAsyncL2(l2, phases)) return;
    const stats = isPlainRecord(run.stats) ? run.stats : {};
    const confirmed = {
      enriched: Math.max(l2.enriched, args.enriched, Number(stats.contactsEnriched ?? 0)),
      contactsFound: Math.max(l2.contactsFound, args.contactsFound, Number(stats.contactsCreated ?? 0)),
      watchesRegistered: Math.max(l2.watchesRegistered, args.watchesRegistered, Number(stats.watchesRegistered ?? 0)),
      failed: args.failed,
    };
    const nowIso = new Date().toISOString();
    const nextStats = mergeProgressSnapshot(run.stats, run, (current) => ({
      ...current,
      currentStage:
        run.status !== 'RUNNING' && current.currentStage === 'l2_topk_enrich'
          ? 'done'
          : current.currentStage,
      updatedAt: nowIso,
      stages: {
        ...current.stages,
        l2TopKEnrich: {
          ...current.stages.l2TopKEnrich,
          status: args.status,
          dispatchMode: 'async',
          ...(args.workflowId !== undefined ? { workflowId: args.workflowId } : {}),
          selected: Math.max(current.stages.l2TopKEnrich.selected, args.selected),
          ...confirmed,
          completedAt: nowIso,
        },
      },
    }));
    const finalStats: Record<string, unknown> = {
      ...nextStats,
      contactsEnriched: confirmed.enriched,
      contactsCreated: confirmed.contactsFound,
      watchesRegistered: confirmed.watchesRegistered,
    };
    await tx.discoveryRun.update({
      where: { id: args.runId },
      data: {
        stats: finalStats as unknown as Prisma.InputJsonValue,
        phases: { ...phases, l2DoneAt: nowIso } as unknown as Prisma.InputJsonValue,
      },
    });
    await appendRunEvent(tx as never, {
      workspaceId: args.workspaceId,
      runId: args.runId,
      type: 'phase_completed',
      payload: {
        phase: 'l2_topk_enrich',
        dispatchMode: 'async',
        status: args.status,
        ...confirmed,
      },
    });
  });
}
