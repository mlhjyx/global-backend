import {
  STREAMING_L1_EARLY_GROUPS, STREAMING_L1_READY_GROUP_SIZE, STREAMING_L1_READY_WAIT_MS,
} from '../execution-limits/streaming-l1-limits';
import { L1_SALES_SEARCHES_PER_RUN } from '../execution-limits/rejudge-limits';
import { captureSalesEvidence, salesPageHash, validSalesEvidence } from '../shared-facts/website-sales-evidence';
import { confirmSalesPage, qualificationProductTerms, salesVocabulary, searchSalesEvidence } from '../discovery/streaming/fit-evidence';
import { registryJobTargets } from '../discovery/streaming/registry-binding';
import { freshDeliveryProfile, type DeliveryProfile, type SharedWebsiteFact } from './streaming-delivery-facts';
import { companyRegistration, companyRegistryCountry, samePurchasingCompany,
  type PurchasingGroupEvidence } from '../discovery/streaming/qualification-evidence';
import {
  preferredCompanyCountry, registryManufacturingCodes, targetsDistributors, websiteLocationEvidence, websiteProductFacts,
} from '../discovery/streaming/buyer-qualification';
import { checkBuyerSources } from '../discovery/streaming/buyer-source-check';
import { L1Stages, L1StageTimeout } from '../discovery/streaming/l1-stages';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { HttpFirstCachePort } from '../adapters/http-first-fetch';
import { SearxngLookupUnavailable } from '../adapters/searxng';
import { L1_DOMAIN_LOOKUP_UNAVAILABLE } from '../runtime/domain-lookup-timing';
import { recordL1DomainLookup } from './streaming-l1-outcome';
import { companyMayBeMaterialized, companyMayUseExternalProcessing, companyMayUseExternalProcessingMany } from '../discovery/company-suppression-gate';
import { upsertLeadFit } from '../discovery/fit-judge';
import { appendRunEvent } from '../discovery/run2/run-events';
import {
  companyWebsiteDisplayAllowed, companyWebsiteMatchAllowed, companyWebsiteSource,
  type CompanyOverviewPage,
  type CompanyWebsiteOverview,
} from '../discovery/website-profile/company-overview';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import type { CrawlSingleflight } from '../discovery/streaming/crawl-singleflight';
import {
  emitObjectiveProfileToSharedFacts,
  resolveL1ExtractionWithSharedFacts, l1UnjudgedReason,
} from '../discovery/streaming/domain-resolver';
import { extractIndustriesFromIcpAttributes } from '../discovery/pack-runtime-bridge';
import type { FitIcpCache } from '../discovery/streaming/fit-icp-cache';
import {
  runMicroBatchStreamingFit,
  type MicroBatchFitCandidate, type MicroBatchFitCandidateResult,
} from '../discovery/streaming/micro-batch-fit';
import { extractObjectiveCompanyProfile } from '../discovery/streaming/objective-company-extractor';
import type { StreamingCompanyExtraction } from '../discovery/streaming/raw-http-extractor';
import type { SharedFactsStreamingHook } from '../discovery/streaming/shared-facts-hook';
import {
  readStreamingRunProgress,
  upsertStreamingCandidate,
  type StreamingRunProgressSnapshot,
} from '../discovery/streaming/streaming-progress';
import type { StreamingL1CompanyResult } from './discovery.streaming.activities';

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

export interface StreamingL1MicroBatchResult {
  readonly results: readonly StreamingL1CompanyResult[];
  readonly failedCount: number;
  readonly cacheHits: number;
  readonly escalatedCount: number;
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

async function lockRunRow(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  runId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "discovery_run"
    WHERE "id" = ${runId}::uuid AND "workspace_id" = ${workspaceId}::uuid
    FOR UPDATE
  `;
}

async function reserveL1Verification(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  companyId: string, domain: string, stage: 'l1_sales_search' | 'l1_buyer_source'): Promise<boolean> {
  if (!await companyMayUseExternalProcessing(tx, workspaceId, companyId)) return false;
  await lockRunRow(tx, workspaceId, runId);
  if (!(await tx.discoveryRun.count({ where: { id: runId, workspaceId, status: 'RUNNING' } }))) return false;
  const limit = stage === 'l1_sales_search' ? L1_SALES_SEARCHES_PER_RUN : BUYER_SOURCE_CHECKS_PER_RUN;
  const reservations = await tx.runEvent.findMany({
    where: { workspaceId, runId, type: 'company_entered_stage', payload: { path: ['stage'], equals: stage } },
    select: { payload: true }, take: limit,
  });
  if (reservations.length >= limit ||
    reservations.some(({ payload }) => isPlainRecord(payload) && (payload.companyId === companyId || payload.domain === domain))) return false;
  await appendRunEvent(tx as never, { workspaceId, runId, type: 'company_entered_stage',
    payload: { stage, companyId, domain } });
  return true;
}

function storedPurchasingGroup(value: unknown): PurchasingGroupEvidence | undefined {
  if (!isPlainRecord(value) || typeof value.name !== 'string' || typeof value.country !== 'string' ||
      typeof value.url !== 'string' || typeof value.quote !== 'string' || typeof value.observedAt !== 'string') return undefined;
  return { name: value.name, country: value.country, url: value.url, quote: value.quote, observedAt: value.observedAt,
    ...(typeof value.registrationNumber === 'string' ? { registrationNumber: value.registrationNumber } : {}) };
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
      await emitObjectiveProfileToSharedFacts(sharedFacts, {
        profile: task.profile,
        extraction: task.extraction,
        isImportedBuyer: task.isImportedBuyer,
        companyAttributes: task.companyAttributes,
      });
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
    delivery?: { shared?: SharedWebsiteFact; fresh?: DeliveryProfile },
  ) => Promise<void>;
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

async function extractSingleCompanyForMicroBatch(params: {
  readonly deps: MicroBatchActivityDeps;
  readonly workspaceId: string;
  readonly runId: string;
  readonly company: PreparedCompanyForFit['company'];
  readonly isImportedBuyer: boolean;
  readonly icpIndustries?: readonly string[];
  readonly timeoutMs: number;
  readonly fetchGate: ConcurrencyGate;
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
  const authorizeExternalAction = () =>
    deps.prisma.withWorkspace(workspaceId, (tx) =>
      companyMayUseExternalProcessing(tx, workspaceId, company.id),
    );

  const stages = new L1Stages(timeoutMs, deps.cancellation);
  const releaseFetch = await stages.measure('permit', () => fetchGate.acquire());
  try {
    deps.throwIfCancelled();
    await deps.prisma.withWorkspace(workspaceId, tx => tx.discoveryCompanyJob.updateMany({
      where: { runId, canonicalCompanyId: company.id, verdictDeep: null },
      data: { stage: 'profiling', startedAt: new Date() },
    }));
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
        company,
        isImportedBuyer,
        industries: params.icpIndustries,
        deferSharedFactsWriteback: true,
        ...(deps.urlContentCache ? { urlContentCache: deps.urlContentCache } : {}),
        ...(deps.singleflight ? { singleflight: deps.singleflight } : {}),
      });
    } finally {
      // Release the HTTP fetch slot as soon as website extraction completes so LLM calls
      // do not hold network concurrency slots.
      releaseFetch();
      await recordL1DomainLookup(deps.prisma, { workspaceId, runId, companyId: company.id }, stages.domainLookup);
    }

    if (resolved.duplicate) return null;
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

    const objectiveInput = {
      gateway: deps.gateway, runtimeTelemetry: deps.runtimeTelemetry, workspaceId, runId,
      companyId: company.id, domain: effectiveDomain ?? `${company.id}.unknown`,
      knownName: company.name, knownCountry: company.country, knownIndustry: company.industry,
      extraction, authorizeExternalAction, freshnessTier: 'hot' as const,
      cooldownFlagged: resolved.cooldownFlagged, retryAfterDays: resolved.cooldownRetryAfterDays,
    };
    const objectiveProfile = resolved.sharedObjectiveProfile ?? (await stages.run('extract', (signal) =>
      extractObjectiveCompanyProfile({ ...objectiveInput, signal }), false).catch((error: unknown) => {
        if (!(error instanceof L1StageTimeout)) throw error;
        // Keep the captured page. Rebuild just the objective profile from that evidence
        // without repeating a model request whose provider may already have charged it.
        stages.retries.extract++;
        return extractObjectiveCompanyProfile({ ...objectiveInput, rulesOnly: true });
      })).profile;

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
    const candidate: MicroBatchFitCandidate = {
      ...(salesPage ? { page: { url: salesPage.url, pageHash: salesPageHash(salesPage.text), observedAt: salesPage.fetchedAt } } : {}),
      currentEvidence, historicalEvidence: approvedEvidence, basis: resolved.sharedFactHit ? 'shared_profile' : 'current_page',
      hotHomepage: resolved.sharedFactHit && resolved.freshnessTier === 'hot' ? approvedEvidence : undefined,
      companyId: company.id,
      profile: objectiveProfile,
      identityConflict: resolved.domainResolutionSource === 'conflict',
      evidenceLimit: resolved.evidenceLimit,
      authorizeExternalAction,
      verifiedRegistryCountry: companyRegistryCountry(company.attributes),
      locationEvidence: salesPage ? websiteLocationEvidence(salesPage, objectiveProfile.domain, company.name) : [],
      rawEvidence: {
        id: company.id,
        name: company.name,
        domain: effectiveDomain,
        country: company.country,
        industry: company.industry,
        title: extraction?.title ?? null,
        metaDescription: extraction?.metaDescription ?? null,
        visibleText: resolved.fallbackText ?? extraction?.visibleText ?? '',
        channelsSummary: buildChannelsSummary(extraction),
        jsonLdSummary: extraction?.jsonLd.descriptions.join(' ') || null,
        registryManufacturingCodes: registryManufacturingCodes(company.attributes),
        websiteProductFacts: websiteProductFacts(objectiveProfile, salesPage, resolved.entityFact),
        overviewPage,
      },
    };
    const prepared: PreparedCompanyForFit = {
      company, isImportedBuyer, effectiveDomain, extraction, overviewPage, stages,
      sharedFactHit: resolved.sharedFactHit, sharedWebsiteFact: resolved.sharedWebsiteFact,
      cooldownFlagged: resolved.cooldownFlagged,
      cooldownRetryAfterDays: resolved.cooldownRetryAfterDays, candidate, readyAt: performance.now(), sourceCompanyId: params.company.id,
    };
    if (shouldEmitObjectiveWriteback(prepared)) {
      onWritebackReady({
        companyId: prepared.company.id,
        profile: objectiveProfile,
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

export async function processStreamingL1MicroBatchHelper(
  deps: MicroBatchActivityDeps,
  args: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly icpId: string;
    readonly companyIds: readonly string[];
  },
): Promise<StreamingL1MicroBatchResult> {
  if (args.companyIds.length === 0) {
    return { results: [], failedCount: 0, cacheHits: 0, escalatedCount: 0 };
  }
  deps.throwIfCancelled();

  const loaded = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
    const companyIds = await registryJobTargets(tx, args.runId, args.companyIds);
    const icp = await tx.icpDefinition.findUnique({ where: { id: args.icpId } });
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
      previous.set(payload.companyId, {
        companyId: payload.companyId, verdict: payload.verdict as StreamingL1CompanyResult['verdict'], score: payload.score,
        fetchMethod: payload.fetchMethod === 'raw_http' || payload.fetchMethod === 'crawl4ai' ? payload.fetchMethod : 'skipped',
        sharedFactHit: payload.sharedFactHit === true, cooldownFlagged: payload.cooldownFlagged === true,
        pdfSkipped: payload.pdfSkipped === true, usedWwwRetry: payload.usedWwwRetry === true,
        usedCrawl4aiFallback: payload.usedCrawl4aiFallback === true, channelsCount: Number(payload.channelsCount) || 0,
      });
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
      const isImportedBuyer = await deps.detectImportedBuyer(tx, companyId, company.attributes);
      allowedEntries.push({ company, isImportedBuyer });
    }
    return { icp, allowedEntries, previous: [...previous.values()] };
  });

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

  const commitCompany = async (item: MicroBatchFitCandidateResult, prep: PreparedCompanyForFit) => {
    const fit = item.result;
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
      if (extraction && extraction.pagesFetched.length > 0) {
        await deps.persistExtractionFacts(tx, args.workspaceId, prep.company.id, extraction, overview, {
          shared: prep.sharedWebsiteFact,
          fresh: !prep.sharedFactHit ? freshDeliveryProfile(prep.candidate.profile, extraction.homepageUrl, extraction.overviewPage?.fetchedAt ?? new Date().toISOString()) : undefined,
        });
      }
      const claim = await tx.discoveryCompanyJob.updateMany({
        where: { runId: args.runId, canonicalCompanyId: prep.company.id, stage: 'profiling', verdictDeep: null },
        data: { stage: 'fitting' },
      });
      if (!claim.count) return false;
      await lockRunRow(tx, args.workspaceId, args.runId);
      const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
      if (!run || run.status !== 'RUNNING') return false;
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
          where: { workspaceId: args.workspaceId, companyId: prep.company.id, matchMethod: 'deterministic', status: 'auto' },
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
      if (prep.effectiveDomain && fit.verdict === 'match') {
        // Read previous matches under the run lock. A branch can finish before the
        // company it identifies as its parent, including in a different micro-batch.
        const matched = await tx.discoveryCompanyJob.findMany({
          where: { workspaceId: args.workspaceId, runId: args.runId, verdictDeep: 'match',
            canonicalCompanyId: { not: prep.company.id } },
          select: { canonicalCompanyId: true },
        });
        const matchedIds = matched.map(job => job.canonicalCompanyId);
        const siblings = await tx.canonicalCompany.findMany({
          where: { workspaceId: args.workspaceId, id: { in: matchedIds } },
          select: { id: true, name: true, domain: true, country: true, attributes: true },
        });
        const recorded = siblings.length ? await tx.runEvent.findMany({
          where: { workspaceId: args.workspaceId, runId: args.runId, type: 'company_done',
            AND: [{ payload: { path: ['stage'], equals: 'l1_extract_fit' } }, { payload: { path: ['verdict'], equals: 'match' } }] },
          select: { payload: true },
        }) : [];
        const buyerSources = new Map(recorded.flatMap(({ payload }) =>
          isPlainRecord(payload) && typeof payload.companyId === 'string' && isPlainRecord(payload.buyerSource)
            ? [[payload.companyId, payload.buyerSource] as const] : []));
        const duplicate = siblings.find(other => {
          const previous = buyerSources.get(other.id);
          return samePurchasingCompany({
            ...prep.company, domain: prep.effectiveDomain, country: displayCountry,
            purchasingGroup: buyerSource?.purchasingGroup, independentPurchasing: buyerSource?.independentPurchasing,
          }, {
            ...other, purchasingGroup: storedPurchasingGroup(previous?.purchasingGroup),
            independentPurchasing: previous?.independentPurchasing === true,
          });
        });
        if (duplicate) {
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: prep.company.id, verdictDeep: null },
            data: { stage: 'skipped', lastErrorCode: 'L1_DUPLICATE_BUYER', finishedAt: new Date() },
          });
          await appendRunEvent(tx as never, { workspaceId: args.workspaceId, runId: args.runId, type: 'company_entered_stage',
            payload: { stage: 'l1_duplicate_buyer', companyId: prep.company.id, matchedCompanyId: duplicate.id,
              ...(buyerSource ? { buyerSource } : {}) } });
          return false;
        }
      }
      await upsertLeadFit(tx, args.workspaceId, args.icpId, prep.company.id, fit);
      await tx.discoveryCompanyJob.updateMany({
        where: { runId: args.runId, canonicalCompanyId: prep.company.id },
        data: { stage: 'done', verdictDeep: fit.verdict, lastErrorCode: null, finishedAt: new Date() },
      });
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
              fitMatch: l1.fitMatch + (fit.verdict === 'match' ? 1 : 0),
              fitWeak: l1.fitWeak + (fit.verdict === 'weak' ? 1 : 0),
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
          }),
        };
      });
      await tx.discoveryRun.update({
        where: { id: args.runId },
        data: { stats: nextStats as unknown as Prisma.InputJsonValue },
      });
      await appendRunEvent(tx as never, {
        workspaceId: args.workspaceId,
        runId: args.runId,
        type: 'company_done',
        payload: {
          companyId: prep.company.id,
          stage: 'l1_extract_fit',
          verdict: fit.verdict,
          score: fit.score,
          fetchMethod,
          channelsCount, pdfSkipped: extraction?.pdfSkipped ?? false, usedWwwRetry: extraction?.usedWwwRetry ?? false,
          usedCrawl4aiFallback: extraction?.usedCrawl4aiFallback ?? false,
          evidenceBasis: prep.candidate.evidenceLimit ?? (prep.sharedFactHit ? 'shared_facts' : 'website'),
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
          } : {}),
          escalated: item.escalated,
          l1TimingsMs: { ...prep.stages.ms, writeback: Math.round(performance.now() - writebackStarted) },
          sharedFactHit: prep.sharedFactHit,
          cooldownFlagged: prep.cooldownFlagged,
        },
      });
      return true;
    }));
    if (!committed) return;
    if (prep.effectiveDomain && (fit.verdict === 'match' || fit.verdict === 'weak')) {
      await deps.sharedFacts.recordQualifiedTouch({
        domain: prep.effectiveDomain,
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
  let writeChain = Promise.resolve();
  const writeErrors: unknown[] = [];
  const scheduleWrite = (write: () => Promise<void>) => {
    writeChain = writeChain.then(write).catch((error: unknown) => { writeErrors.push(error); });
  };
  const icp = loaded.icp;
  const distributorIcp = targetsDistributors(icp);
  const qualificationTerms = distributorIcp ? qualificationProductTerms(icp) : undefined;
  const fitGroup = async (group: PreparedCompanyForFit[]) => {
    deps.throwIfCancelled();
    const byId = new Map(group.map(prep => [prep.company.id, prep]));
    for (const prep of group) prep.stages.ms.ready += Math.round(performance.now() - prep.readyAt);
    const fitRun = await runMicroBatchStreamingFit({
      gateway: deps.gateway,
      runtimeTelemetry: deps.runtimeTelemetry,
      workspaceId: args.workspaceId,
      runId: args.runId,
      icp,
      signal: deps.cancellation,
      authorizeCompanies: (ids) => deps.prisma.withWorkspace(args.workspaceId, async (tx) =>
        (await companyMayUseExternalProcessingMany(tx, args.workspaceId, ids)).size === ids.length),
      candidates: group.map(({ candidate, company, extraction, isImportedBuyer, effectiveDomain, stages }) => {
        if (!effectiveDomain || isImportedBuyer || candidate.evidenceLimit) return candidate;
        const scope = { domain: effectiveDomain, workspaceId: args.workspaceId, companyId: candidate.companyId,
          runId: args.runId, broker: deps.broker, signal: deps.cancellation, authorizeExternalAction: candidate.authorizeExternalAction };
        const mayMatchUrl = (url: string) => deps.prisma.withWorkspace(args.workspaceId, async tx =>
          await companyWebsiteMatchAllowed(tx, url) && (Boolean(companyWebsiteSource(url, effectiveDomain)) ||
            await companyMayBeMaterialized(tx, args.workspaceId, { name: company.name, domain: new URL(url).hostname })));
        const navigation = { links: extraction?.salesLinks, buyer: { name: company.name,
          registrationNumber: companyRegistration(company.attributes) } };
        const reserve = () => deps.prisma.withWorkspace(args.workspaceId,
          tx => reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain, 'l1_sales_search'));
        const verifyGroup = /\b(?:uk|group|holding(?:s)?)\b/iu.test(candidate.profile.legalName ?? company.name) ||
          /\b(?:subsidiary|group company|group member|sales division|local division)\b|子公司|集团成员/iu.test(candidate.profile.summary ?? '');
        return { ...candidate, searchSales: (usedUrls, productGap) =>
            stages.measure('sales', () => searchSalesEvidence(scope, candidate.profile, icp, reserve, mayMatchUrl, usedUrls,
              navigation, productGap, qualificationTerms)),
          ...(distributorIcp ? { verifyBuyerSource: signal => stages.measure('buyerEvidence', async () => {
            const reserved = await deps.prisma.withWorkspace(args.workspaceId,
              tx => reserveL1Verification(tx, args.workspaceId, args.runId, candidate.companyId, effectiveDomain, 'l1_buyer_source'));
            signal.throwIfAborted();
            if (!reserved) return { status: 'limit' };
            return checkBuyerSources({ source: { ...scope, signal, homepageUrl: candidate.profile.homepageUrl ?? undefined },
              name: candidate.profile.legalName ?? company.name, country: company.country, number: companyRegistration(company.attributes),
              page: candidate.rawEvidence?.overviewPage, verifyGroup, terms: qualificationTerms ?? [], mayMatchUrl });
          }) } : {}),
          confirmSalesPage: async proof => {
            const releaseFetch = await fetchGate.acquire();
            try { return await confirmSalesPage(scope, proof, mayMatchUrl); } finally { releaseFetch(); }
          } };
      }),
      cache: deps.fitCache,
      batchSize: group.length,
      streaming: {
        sequence: group[0]!.company.id,
        onTiming: (id, stage, ms) => {
          const item = byId.get(id);
          if (item) item.stages.ms[stage] += Math.round(ms);
        },
        onCompanyResolved: result => {
          const prep = byId.get(result.companyId);
          if (!prep) return;
          scheduleWrite(() => commitCompany(result, prep));
        },
        onCompanyFailed: (id, timedOut) => {
          scheduleWrite(async () => {
            const code = timedOut ? 'L1_TIMEOUT' : 'L1_FIT_FAILED';
            await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.updateMany({
              where: { runId: args.runId, canonicalCompanyId: id, verdictDeep: null },
              data: { stage: timedOut ? 'skipped' : 'failed', lastErrorCode: code, finishedAt: new Date() },
            }));
            console.info('[streaming-l1] fit failed', { companyId: id, reason: code, ms: byId.get(id)?.stages.ms });
          });
        },
      },
      concurrency: 2,
    });
    cacheHits += fitRun.metrics.cacheHits;
    escalatedCount += fitRun.metrics.escalatedCount;
    failedCount += fitRun.failedCompanyIds.length;
  };

  // Admit at most two early groups plus the final remainder. The first ready companies
  // can be judged while their slower siblings still crawl or extract.
  const ready: PreparedCompanyForFit[] = [];
  const fitting: Promise<void>[] = [];
  const fitErrors: unknown[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (ready.length) fitting.push(fitGroup(ready.splice(0)).catch((error: unknown) => { fitErrors.push(error); }));
  };
  const preparations = await Promise.allSettled(loaded.allowedEntries.map(async ({ company, isImportedBuyer }) => {
    try {
      const prep = await extractSingleCompanyForMicroBatch({
        deps, workspaceId: args.workspaceId, runId: args.runId, company, isImportedBuyer,
        icpIndustries, timeoutMs, fetchGate,
        onWritebackReady: task => {
          pendingWritebacks.push(scheduleNonBlockingSharedFactsWriteback(deps.sharedFacts, writebackGate, task));
        },
      });
      if (!prep) return;
      prepared.push(prep);
      ready.push(prep);
      if (fitting.length < STREAMING_L1_EARLY_GROUPS) {
        if (ready.length >= STREAMING_L1_READY_GROUP_SIZE) flush();
        else flushTimer ??= setTimeout(flush, STREAMING_L1_READY_WAIT_MS);
      }
    } catch (error) {
      const timedOut = error instanceof L1StageTimeout;
      if (!timedOut && isExecutionControlError(error)) throw error;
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
    }
  }));
  if (preparations.every(entry => entry.status === 'fulfilled')) flush();
  else clearTimeout(flushTimer);
  await Promise.all(fitting);
  await writeChain;
  for (const entry of preparations) if (entry.status === 'rejected') throw entry.reason;
  if (fitErrors.length) throw fitErrors[0];
  if (writeErrors.length) throw writeErrors[0];
  deps.throwIfCancelled();

  await drainPendingSharedFactsWritebacks(pendingWritebacks, writebackDrainTimeoutMs);
  for (const prep of prepared) {
    const home = prep.extraction?.salesPage;
    if (!home || !prep.candidate.page || !prep.effectiveDomain || prep.isImportedBuyer || !deps.sharedFacts.canWrite()) continue;
    const canShare = await deps.prisma.withWorkspace(args.workspaceId, async tx => {
      if (!await companyMayUseExternalProcessing(tx, args.workspaceId, prep.company.id)) return false;
      const company = await tx.canonicalCompany.findUnique({ where: { id: prep.company.id }, select: { attributes: true, domain: true } });
      return Boolean(company && company.domain === prep.effectiveDomain && !await deps.detectImportedBuyer(tx, prep.company.id, company.attributes));
    });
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
  };
}

/** Finalizes the decoupled async L2 stage without altering the already-terminal L1 DiscoveryRun status. */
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
    await lockRunRow(tx, args.workspaceId, args.runId);
    const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
    if (!run || run.status === 'CANCELLED') return;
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
          enriched: Math.max(current.stages.l2TopKEnrich.enriched, args.enriched),
          contactsFound: Math.max(current.stages.l2TopKEnrich.contactsFound, args.contactsFound),
          watchesRegistered: Math.max(current.stages.l2TopKEnrich.watchesRegistered, args.watchesRegistered),
          failed: args.failed,
          completedAt: nowIso,
        },
      },
    }));
    const finalStats: Record<string, unknown> = {
      ...nextStats,
      contactsEnriched: Math.max(Number((nextStats as Record<string, unknown>).contactsEnriched ?? 0), args.enriched),
      contactsCreated: Math.max(Number((nextStats as Record<string, unknown>).contactsCreated ?? 0), args.contactsFound),
      watchesRegistered: Math.max(Number((nextStats as Record<string, unknown>).watchesRegistered ?? 0), args.watchesRegistered),
    };
    const phases = isPlainRecord(run.phases) ? { ...run.phases } : {};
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
        enriched: args.enriched,
        contactsFound: args.contactsFound,
        watchesRegistered: args.watchesRegistered,
        failed: args.failed,
      },
    });
  });
}
