import { freshDeliveryProfile, type DeliveryProfile, type SharedWebsiteFact } from './streaming-delivery-facts';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { HttpFirstCachePort } from '../adapters/http-first-fetch';
import { companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import { upsertLeadFit } from '../discovery/fit-judge';
import { appendRunEvent } from '../discovery/run2/run-events';
import {
  companyWebsiteDisplayAllowed,
  type CompanyOverviewPage,
  type CompanyWebsiteOverview,
} from '../discovery/website-profile/company-overview';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import type { CrawlSingleflight } from '../discovery/streaming/crawl-singleflight';
import {
  emitObjectiveProfileToSharedFacts,
  resolveL1ExtractionWithSharedFacts,
} from '../discovery/streaming/domain-resolver';
import { extractIndustriesFromIcpAttributes } from '../discovery/pack-runtime-bridge';
import type { FitIcpCache } from '../discovery/streaming/fit-icp-cache';
import {
  runMicroBatchStreamingFit,
  type MicroBatchFitCandidate,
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
}): Promise<
  | { readonly timedOut: true; readonly companyId: string }
  | { readonly timedOut: false; readonly value: PreparedCompanyForFit }
> {
  const {
    deps,
    workspaceId,
    runId,
    company,
    isImportedBuyer,
    timeoutMs,
    fetchGate,
    onWritebackReady,
  } = params;
  deps.throwIfCancelled();
  const authorizeExternalAction = () =>
    deps.prisma.withWorkspace(workspaceId, (tx) =>
      companyMayUseExternalProcessing(tx, workspaceId, company.id),
    );

  // Acquire the bounded L1 HTTP/Crawl4AI fetch permit BEFORE starting per-company timeout so
  // queue wait time never consumes a company's extraction timeout budget.
  const releaseFetch = await fetchGate.acquire();
  try {
    deps.throwIfCancelled();
    const work = (async () => {
      let resolved: Awaited<ReturnType<typeof resolveL1ExtractionWithSharedFacts>>;
      try {
        resolved = await resolveL1ExtractionWithSharedFacts({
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
      }

      const effectiveDomain = resolved.domain ?? company.domain;
      const extraction = resolved.extraction;
      const candidatePage = extraction?.overviewPage;
      const overviewPage =
        candidatePage &&
        (await deps.prisma.withWorkspace(workspaceId, (tx) =>
          companyWebsiteDisplayAllowed(tx, candidatePage.url),
        ))
          ? candidatePage
          : undefined;

      const objectiveProfile =
        resolved.sharedFactHit && resolved.sharedObjectiveProfile
          ? resolved.sharedObjectiveProfile
          : (
              await extractObjectiveCompanyProfile({
                gateway: deps.gateway,
                runtimeTelemetry: deps.runtimeTelemetry,
                workspaceId,
                runId,
                companyId: company.id,
                domain: effectiveDomain ?? `${company.id}.unknown`,
                knownName: company.name,
                knownCountry: company.country,
                knownIndustry: company.industry,
                extraction,
                authorizeExternalAction,
                freshnessTier: 'hot',
                cooldownFlagged: resolved.cooldownFlagged,
                retryAfterDays: resolved.cooldownRetryAfterDays,
              })
            ).profile;

      const candidate: MicroBatchFitCandidate = {
        companyId: company.id,
        profile: objectiveProfile,
        authorizeExternalAction,
        rawEvidence: {
          id: company.id,
          name: company.name,
          domain: effectiveDomain,
          country: company.country,
          industry: company.industry,
          title: extraction?.title ?? null,
          metaDescription: extraction?.metaDescription ?? null,
          visibleText: extraction?.visibleText ?? '',
          channelsSummary: buildChannelsSummary(extraction),
          jsonLdSummary: extraction?.jsonLd.descriptions.join(' ') || null,
          overviewPage,
        },
      };
      return {
        prepared: {
          company,
          isImportedBuyer,
          effectiveDomain,
          extraction,
          overviewPage,
          sharedFactHit: resolved.sharedFactHit,
          sharedWebsiteFact: resolved.sharedWebsiteFact,
          cooldownFlagged: resolved.cooldownFlagged,
          cooldownRetryAfterDays: resolved.cooldownRetryAfterDays,
          candidate,
        },
        objectiveProfile,
      };
    })();

    const raced = await raceWithTimeout(work, timeoutMs);
    if (raced.timedOut) {
      void work.catch(() => undefined);
      await deps.prisma.withWorkspace(workspaceId, async (tx) => {
        await tx.discoveryCompanyJob.updateMany({
          where: { runId, canonicalCompanyId: company.id },
          data: { stage: 'skipped', lastErrorCode: 'L1_TIMEOUT', finishedAt: new Date() },
        });
      });
      return { timedOut: true, companyId: company.id };
    }

    const { prepared, objectiveProfile } = raced.value;
    // Unconditional live objective writeback runs OUTSIDE the per-company timeout so slow
    // shared-fact DB writes or cloud embeddings never discard a valid extracted buyer as L1_TIMEOUT.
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
    return { timedOut: false, value: prepared };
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
    const icp = await tx.icpDefinition.findUnique({ where: { id: args.icpId } });
    const companies = await tx.canonicalCompany.findMany({
      where: { id: { in: [...args.companyIds] } },
    });
    const byId = new Map(companies.map((c) => [c.id, c]));
    const allowedEntries: Array<{
      company: (typeof companies)[number];
      isImportedBuyer: boolean;
    }> = [];
    for (const companyId of args.companyIds) {
      const company = byId.get(companyId);
      if (!company) continue;
      const allowed = await companyMayUseExternalProcessing(tx, args.workspaceId, companyId);
      if (!allowed) continue;
      const isImportedBuyer = await deps.detectImportedBuyer(tx, companyId, company.attributes);
      allowedEntries.push({ company, isImportedBuyer });
    }
    await tx.discoveryCompanyJob.updateMany({
      where: { runId: args.runId, canonicalCompanyId: { in: [...args.companyIds] } },
      data: { stage: 'profiling', startedAt: new Date() },
    });
    return { icp, allowedEntries };
  });

  if (!loaded.icp || loaded.allowedEntries.length === 0) {
    return { results: [], failedCount: 0, cacheHits: 0, escalatedCount: 0 };
  }

  const timeoutMs = deps.companyTimeoutMs ?? resolveCompanyTimeoutMs();
  const fetchGate = deps.fetchConcurrencyGate ?? getDefaultL1FetchGate();
  const writebackGate = deps.writebackConcurrencyGate ?? defaultL1WritebackGate;
  const writebackDrainTimeoutMs = deps.writebackDrainTimeoutMs ?? resolveWritebackDrainTimeoutMs();
  const prepared: PreparedCompanyForFit[] = [];
  const results: StreamingL1CompanyResult[] = [];
  const pendingWritebacks: Promise<void>[] = [];
  let failedCount = 0;

  const icpIndustries = extractIndustriesFromIcpAttributes(loaded.icp.companyAttributes);

  // Phase 1: Bounded-concurrency website extraction (with Redis Singleflight dedup) + merged 1-call objective extraction.
  const settledExtract = await Promise.allSettled(
    loaded.allowedEntries.map(({ company, isImportedBuyer }) =>
      extractSingleCompanyForMicroBatch({
        deps,
        workspaceId: args.workspaceId,
        runId: args.runId,
        company,
        isImportedBuyer,
        icpIndustries,
        timeoutMs,
        fetchGate,
        onWritebackReady: (task) => {
          pendingWritebacks.push(
            scheduleNonBlockingSharedFactsWriteback(deps.sharedFacts, writebackGate, task),
          );
        },
      }),
    ),
  );

  for (const entry of settledExtract) {
    if (entry.status === 'rejected') {
      if (isExecutionControlError(entry.reason)) {
        throw entry.reason;
      }
      failedCount += 1;
      continue;
    }
    if (entry.value.timedOut) {
      results.push({
        companyId: entry.value.companyId,
        verdict: 'mismatch',
        score: 0,
        fetchMethod: 'skipped',
        usedCrawl4aiFallback: false,
        usedWwwRetry: false,
        pdfSkipped: false,
        channelsCount: 0,
        sharedFactHit: false,
        cooldownFlagged: false,
      });
      continue;
    }
    prepared.push(entry.value.value);
  }

  if (prepared.length === 0) {
    return { results, failedCount, cacheHits: 0, escalatedCount: 0 };
  }

  deps.throwIfCancelled();
  // Phase 2: Micro-batched fast-tier subjective ICP fit + ICP-version cache + borderline strong escalation.
  const fitRun = await runMicroBatchStreamingFit({
    gateway: deps.gateway,
    runtimeTelemetry: deps.runtimeTelemetry,
    workspaceId: args.workspaceId,
    runId: args.runId,
    icp: {
      name: loaded.icp.name,
      targetMarkets: loaded.icp.targetMarkets,
      exclusions: loaded.icp.exclusions,
      companyAttributes: loaded.icp.companyAttributes,
    },
    candidates: prepared.map((p) => p.candidate),
    cache: deps.fitCache,
    batchSize: prepared.length,
    concurrency: 2,
  });

  const preparedById = new Map(prepared.map((p) => [p.company.id, p]));
  for (const item of fitRun.results) {
    const prep = preparedById.get(item.companyId);
    if (!prep) continue;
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

    if (prep.effectiveDomain && (fit.verdict === 'match' || fit.verdict === 'weak')) {
      await deps.sharedFacts.recordQualifiedTouch({
        domain: prep.effectiveDomain,
        workspaceId: args.workspaceId,
        isImportedBuyer: prep.isImportedBuyer,
      });
    }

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

    await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
      if (extraction && extraction.pagesFetched.length > 0) {
        await deps.persistExtractionFacts(tx, args.workspaceId, prep.company.id, extraction, overview, {
          shared: prep.sharedWebsiteFact,
          fresh: !prep.sharedFactHit ? freshDeliveryProfile(prep.candidate.profile, extraction.homepageUrl, extraction.overviewPage?.fetchedAt ?? new Date().toISOString()) : undefined,
        });
      }
      await upsertLeadFit(tx, args.workspaceId, args.icpId, prep.company.id, fit);
      await tx.discoveryCompanyJob.updateMany({
        where: { runId: args.runId, canonicalCompanyId: prep.company.id },
        data: { stage: 'done', verdictDeep: fit.verdict, finishedAt: new Date() },
      });
      await lockRunRow(tx, args.workspaceId, args.runId);
      const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
      if (run) {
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
              country: prep.company.country,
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
      }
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
          fitSource: item.source,
          escalated: item.escalated,
          sharedFactHit: prep.sharedFactHit,
          cooldownFlagged: prep.cooldownFlagged,
        },
      });
    });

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
  }

  await drainPendingSharedFactsWritebacks(pendingWritebacks, writebackDrainTimeoutMs);

  return {
    results,
    failedCount,
    cacheHits: fitRun.metrics.cacheHits,
    escalatedCount: fitRun.metrics.escalatedCount,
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
