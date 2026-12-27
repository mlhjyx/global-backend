import { hasOfferContext } from '../discovery/streaming/offer-context';
import { loadRunIcp, runAllowsExternal } from '../discovery/run-icp-snapshot';
import { hasDeliveryCheckpoint } from '../discovery/delivery-binding';
import { employeeRunStopped } from '../discovery/employee-run-protection';
import { summarizeDiscoveryQueryReceipts } from '../discovery/discovery-query-receipt';
import { discoveryStopRequested, mergeDiscoveryPhases, streamingWorkAllowed } from '../discovery/discovery-stop';
import { streamingCallPorts } from './discovery-streaming-authorization';
import { currentStreamingGrant, reuseStreamingCandidates, lockStreamingDelivery, readStreamingDeliveryPage, recordLateStreamingMatches, recordStreamingL2Restriction,
  carriedCandidateIds, excludedDeliveryIds, streamingL2Allowed } from './streaming-delivery';
import type { DiscoveryExecutionContext } from '../execution-limits/discovery-execution-context';
import { observeDiscoveryActivity } from './discovery-call-observations';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { hasOnlyLowYieldSources, readL0AdmissionSnapshot, type L0AdmissionSnapshot } from '../discovery/streaming/l0-source-admission';
import { industrialRetailFilter, consumerRetailReason } from '../discovery/streaming/retail-prefilter';
import { registryJobTargets } from '../discovery/streaming/registry-binding';
import { limitWebsiteFit, verifySingleCompanyMarketFit } from '../discovery/streaming/micro-batch-fit';
import { enforceFitProductSubtype } from '../discovery/streaming/fit-evidence';
import { sharedPoolEvidenceScopeForIcp } from '../discovery/shared-pool-evidence';
import { writeSourceYieldLedger } from '../evaluation/source-yield-ledger';
import { fitForBuyerDelivery, reconcileStreamingL1Jobs, recordL1DomainLookup } from './streaming-l1-outcome';
import { L1Stages, L1StageTimeout } from '../discovery/streaming/l1-stages';
import {
  companyCountryEvidence,
  companyRegistration,
  companyRegistryCountry,
  inactiveRegisteredCompany,
  samePurchasingCompany,
  targetCountryCodes,
  type CompanyLocationEvidence,
} from '../discovery/streaming/qualification-evidence';
import { marketPageEvidence, preferredCompanyCountry } from '../discovery/streaming/buyer-qualification';
import { buyerVerificationFor } from '../discovery/buyer-verification';
import { checkBuyerSources } from '../discovery/streaming/buyer-source-check';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from '../discovery/web-origin';
import { recordBuyerBranches } from './streaming-buyer-branches';
import { assertActiveDiscoveryContext, loadDiscoveryOperationContext } from './customer-command.repository';
import type { CustomerCommand } from './customer-command';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import type { SafetyResultsPort } from '../enrichment/safety/contact-enrichment-safety.composition';
import { companyMayBeMaterialized, companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import { storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { discoverRunContactsCore, readL2ContactDelta } from '../discovery/contact-discovery-core';
import { resolveRunPersonContactModelBudget } from '../discovery/page-person-contact-model-extractor';
import { stampLawfulBasis } from '../discovery/compliance/email-verification-gate';
import { upsertLeadFit } from '../discovery/fit-judge';
import { collectBuyerRoleEvidence } from '../discovery/buyer-role-scope';
import { companyWebsiteDisplayAllowed, companyWebsiteMatchAllowed, companyWebsiteSource } from '../discovery/website-profile/company-overview';
import { appendRunEvent } from '../discovery/run2/run-events';
import type { HttpFirstCachePort } from '../adapters/http-first-fetch';
import { SearxngLookupUnavailable } from '../adapters/searxng';
import { L1_DOMAIN_LOOKUP_UNAVAILABLE } from '../runtime/domain-lookup-timing';
import type { StreamingCompanyExtraction } from '../discovery/streaming/raw-http-extractor';
import { createCrawlSingleflightFromEnv, type CrawlSingleflight } from '../discovery/streaming/crawl-singleflight';
import { createFitIcpCacheFromEnv, type FitIcpCache } from '../discovery/streaming/fit-icp-cache';
import { canShareDomainEvidence, resolveL1ExtractionWithSharedFacts, l1UnjudgedReason } from '../discovery/streaming/domain-resolver';
import {
  materializeSharedPoolCandidatesInTx,
  recallSharedPoolCandidatesForL0,
} from '../discovery/streaming/streaming-l0-shared-recall';
import {
  createSharedFactsHookFromEnv,
  normalizeCompanyDomain,
  type L0DomainAdvisory,
  type SharedFactsStreamingHook,
} from '../discovery/streaming/shared-facts-hook';
import { judgeCompanyFitV3 } from '../discovery/streaming/fit-v3';
import {
  createInitialStreamingProgress,
  readStreamingRunProgress,
  streamingL0QueryCounts,
  upsertStreamingCandidate,
  type StreamingCandidateSnapshot,
  type StreamingRunProgressSnapshot,
} from '../discovery/streaming/streaming-progress';
import type { DiscoveryRunFailure } from './discovery.run-failure';
import { projectDiscoveryCompletedStats } from './discovery-run-final-stats';
import { currentActivityContext, startActivityHeartbeat } from './activity-heartbeat';
import { protectedQueryPending, protectedQueryPendingFailure } from './discovery.activities';
import {
  enrichMatchedStreamingCompany,
  resolveStreamingContactDiscoveryLawfulBasis,
  withStreamingL2CompanyScope,
} from './streaming-contact-enrichment';
import { verifyDirectlyScrapedCompanyEmails } from './streaming-scraped-email-verification';
import { MAX_STREAMING_L1_COMPANIES } from '../discovery/execution-envelope';
import { withStreamingL1CompanyScope } from '../execution-limits/task-call-scope';
import { TechnicalTaskLimitExceededError } from '../execution-limits/task-limits';
import {
  detectImportedBuyerInTx,
  persistStreamingExtractionFacts,
} from './streaming-extraction-persist';
import {
  completeStreamingL2StageHelper,
  hasCompletedAsyncL2,
  lockDiscoveryRunRow,
  lockStreamingL1Write,
  processStreamingL1MicroBatchHelper,
  reserveL1Verification,
  type StreamingL1MicroBatchResult,
} from './streaming-l1-micro-batch.activity';

export interface StreamingAuthorityInput extends Partial<CustomerCommand> {
  readonly workspaceId: string;
}

export interface StreamingL1CompanyResult {
  readonly companyId: string;
  readonly verdict: 'match' | 'weak' | 'mismatch';
  readonly score: number;
  readonly fetchMethod: 'raw_http' | 'crawl4ai' | 'skipped';
  readonly usedCrawl4aiFallback: boolean;
  readonly usedWwwRetry: boolean;
  readonly pdfSkipped: boolean;
  readonly channelsCount: number;
  readonly sharedFactHit?: boolean;
  readonly cooldownFlagged?: boolean;
}

export interface StreamingFinalizeSummary {
  readonly queriesTotal: number;
  readonly queriesCompleted: number;
  readonly queriesFailed: number;
  readonly queriesSkippedForLease?: number;
  readonly queriesUnreplayable?: number;
  readonly queriesUpstreamUnavailable?: number;
  readonly rawCount: number;
  /** Canonical company creations and updates during materialization. */
  readonly canonicalCount: number;
  readonly l1Processed: number;
  readonly l1Failed: number;
  readonly l2Selected: number;
  readonly l2Enriched: number;
  readonly l2ContactsFound: number;
  readonly l2Failed: number;
  readonly watchesRegistered: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCurrentActivityCancelled(): boolean {
  try {
    return Boolean(Context.current().cancellationSignal?.aborted);
  } catch {
    return false;
  }
}

function throwIfActivityCancelled(): void {
  if (isCurrentActivityCancelled()) {
    throw ApplicationFailure.nonRetryable('ACTIVITY_CANCELLED', 'CancelledFailure');
  }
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

function mergeStreamingProgress(
  existingStats: unknown,
  runMeta: { id: string; status: string; createdAt: Date; completedAt: Date | null },
  mutator: (current: StreamingRunProgressSnapshot, now: string) => StreamingRunProgressSnapshot,
): { nextStats: Record<string, unknown>; nextProgress: StreamingRunProgressSnapshot } {
  const now = new Date().toISOString();
  const baseStats = isPlainRecord(existingStats) ? { ...existingStats } : {};
  const current = readStreamingRunProgress({
    id: runMeta.id,
    status: runMeta.status,
    stats: baseStats,
    createdAt: runMeta.createdAt,
    completedAt: runMeta.completedAt,
  });
  const nextProgress = mutator(current, now);
  return {
    nextStats: { ...baseStats, streaming: nextProgress },
    nextProgress,
  };
}

function buildL0CandidateSnapshot(
  company: { id: string; name: string; domain: string | null; country: string | null },
  advisory: L0DomainAdvisory | undefined,
  now: string,
): StreamingCandidateSnapshot {
  const cooledDown = Boolean(advisory?.cooldown.cooledDown);
  return {
    companyId: company.id,
    name: company.name,
    domain: company.domain,
    country: company.country,
    stage: 'l0_recalled',
    fitVerdict: null,
    fitScore: null,
    fetchMethod: null,
    channelsFound: { emails: 0, phones: 0, forms: 0, socials: 0 },
    ...(cooledDown
      ? { cooldownFlagged: true, cooldownRetryAfterDays: advisory!.cooldown.retryAfterDays }
      : {}),
    reasonSummary: null,
    updatedAt: now,
  };
}

export function createStreamingDiscoveryActivities(deps: {
  prisma: PrismaService;
  providers: DiscoveryProviderRegistry;
  gateway: ModelGateway;
  broker: ExecutionBroker;
  runtimeTelemetry?: RuntimeTelemetry;
  sharedFactsHook?: SharedFactsStreamingHook;
  contactEnrichmentSafety?: Pick<SafetyResultsPort, 'executeRun'>;
  urlContentCache?: HttpFirstCachePort;
  singleflight?: CrawlSingleflight;
  fitCache?: FitIcpCache;
}) {
  const sharedFacts = deps.sharedFactsHook ?? createSharedFactsHookFromEnv(process.env);
  const singleflight = deps.singleflight ?? createCrawlSingleflightFromEnv(process.env);
  const fitCache = deps.fitCache ?? createFitIcpCacheFromEnv(process.env);

  const requireRun = async (args: StreamingAuthorityInput) =>
    (await loadDiscoveryOperationContext(deps.prisma, args)).context;

  const mayContinue = async (context: DiscoveryExecutionContext, companyId?: string) => {
    const { workspaceId, runId } = context;
    if (isCurrentActivityCancelled() || context.expiresAtMs <= Date.now()) return false;
    const allowed = await deps.prisma.withWorkspace(workspaceId, async tx => {
      if (!await runAllowsExternal(tx, workspaceId, runId)) return false;
      if (companyId && !await companyMayUseExternalProcessing(tx, workspaceId, companyId)) return false;
      return streamingWorkAllowed(await tx.discoveryRun.findUnique({
        where: { id: runId, workspaceId }, select: { status: true, phases: true },
      }));
    });
    return allowed && !isCurrentActivityCancelled() && context.expiresAtMs > Date.now();
  };
  const requireActive = async (context: DiscoveryExecutionContext) => {
    if (!await mayContinue(context)) {
      throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
    }
  };

  const activities = {
    async initStreamingRun(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        queriesTotal: number;
        topKCap: number;
      },
    ): Promise<void> {
      await requireRun(args);
      const now = new Date().toISOString();
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
        const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
        if (discoveryStopRequested(run?.phases)) {
          throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        }
        if (!run || run.status !== 'RUNNING' || readStreamingRunProgress(run).pipelineMode === 'streaming') return;
        const baseStats = isPlainRecord(run.stats) ? { ...run.stats } : {};
        const initial = createInitialStreamingProgress(args.runId, {
          queriesTotal: args.queriesTotal,
          topKCap: args.topKCap,
          now,
        });
        await tx.discoveryRun.update({
          where: { id: args.runId },
          data: {
            status: 'RUNNING',
            stats: { ...baseStats, streaming: initial } as unknown as Prisma.InputJsonValue,
            phases: mergeDiscoveryPhases(run.phases, { l0StartedAt: now }) as unknown as Prisma.InputJsonValue,
          },
        });
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          type: 'phase_started',
          payload: { phase: 'l0_recall', queriesTotal: args.queriesTotal },
        });
      });
    },

    async recordStreamingL0Complete(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        queriesTotal: number;
        queriesCompleted: number;
        candidatesRecalled: number;
        canonicalUpserted: number;
      },
    ): Promise<{ companyIds: string[] }> {
      const context = await requireRun(args);
      await requireActive(context);
      const companySelect = { id: true, name: true, domain: true, country: true } as const;
      const loadQueued = async (tx: Prisma.TransactionClient, snapshot: L0AdmissionSnapshot, stats: unknown) => {
        const resumed = new Set(excludedDeliveryIds(stats));
        const companyIds = snapshot.companyIds.filter(id => !resumed.has(id));
        const companies = await tx.canonicalCompany.findMany({
          where: { id: { in: companyIds } }, select: companySelect,
        });
        const byId = new Map(companies.map(company => [company.id, company]));
        return { ...snapshot, companyIds, companies: companyIds.flatMap(id => byId.get(id) ?? []) };
      };

      // Keep source identity across merges, so a company also found by another source keeps normal admission.
      const setup = await deps.prisma.withWorkspace(args.workspaceId, async tx => {
        const run = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { stats: true } });
        const snapshot = readL0AdmissionSnapshot(run?.stats);
        if (snapshot) return { completed: await loadQueued(tx, snapshot, run?.stats) } as const;
        const resumed = new Set(excludedDeliveryIds(run?.stats));

        const rawRecords = await tx.rawSourceRecord.findMany({
          where: { runId: args.runId, ingestStatus: 'ACCEPTED', ingestVersion: 'raw-source/v2' },
          select: { id: true, providerKey: true },
        });
        const links = rawRecords.length
          ? await tx.identityLink.findMany({
              where: { rawRecordId: { in: rawRecords.map(record => record.id) }, canonicalType: 'company' },
              select: { rawRecordId: true, canonicalId: true },
            })
          : [];
        const providerByRecord = new Map(rawRecords.map(record => [record.id, record.providerKey]));
        const sources = new Map<string, Set<string>>();
        // Retain unfinished jobs alongside verified surplus even when there are no new records.
        // Only the latter have company_done events that let the L1 activity skip investigation.
        for (const id of carriedCandidateIds(run?.stats)) {
          if (!resumed.has(id)) sources.set(id, new Set());
        }
        for (const link of links) {
          if (resumed.has(link.canonicalId)) continue;
          const companySources = sources.get(link.canonicalId) ?? new Set<string>();
          const source = providerByRecord.get(link.rawRecordId);
          if (source) companySources.add(source);
          sources.set(link.canonicalId, companySources);
        }
        const lowerPriority = (id: string) => Number(hasOnlyLowYieldSources(sources.get(id)));
        // Bound each read, not the set of buyers already paid for and admitted by the source.
        // Provider budgets, run leases, and shared-pool recall limits remain independent.
        const uniqueIds = [...sources.keys()].sort((a, b) => lowerPriority(a) - lowerPriority(b) || (a < b ? -1 : a > b ? 1 : 0));
        const foundCompanies = [];
        for (let start = 0; start < uniqueIds.length; start += 500) {
          foundCompanies.push(...await tx.canonicalCompany.findMany({
            where: { workspaceId: args.workspaceId, id: { in: uniqueIds.slice(start, start + 500) }, status: { not: 'SUPPRESSED' } },
            select: { ...companySelect, attributes: true }, orderBy: { id: 'asc' },
          }));
        }
        const icp = await loadRunIcp(tx, args);
        const screenRetail = industrialRetailFilter(icp?.companyAttributes);
        let retailNamesExcluded = 0;
        const searchCompanies: typeof foundCompanies = [];
        foundCompanies.sort((a, b) => lowerPriority(a.id) - lowerPriority(b.id));
        for (const company of foundCompanies) {
          if (screenRetail && consumerRetailReason(company.name)) { retailNamesExcluded++; continue; }
          if (inactiveRegisteredCompany(company.attributes) || searchCompanies.some(prior => samePurchasingCompany(company, prior))) continue;
          searchCompanies.push(company);
        }
        return { searchCompanies, lowerPriority, icp, retailNamesExcluded, screenRetail } as const;
      }, { timeout: 30_000 });

      let queue: Awaited<ReturnType<typeof loadQueued>>;
      if (setup.completed) {
        queue = setup.completed;
      } else {
        const recalled = await recallSharedPoolCandidatesForL0({
          icp: setup.icp,
          existingCompanies: setup.searchCompanies,
          maxTotalCompanies: MAX_STREAMING_L1_COMPANIES,
          sharedFacts,
          authorizeExternalAction: () => mayContinue(context),
        });
        const eligibleRecall = setup.screenRetail
          ? recalled.filter(candidate => !consumerRetailReason(candidate.profile.legalName ?? ''))
          : recalled;

        queue = await deps.prisma.withWorkspace(args.workspaceId, async tx => {
          if (eligibleRecall.length) await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
          await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
          const run = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { stats: true, status: true, phases: true } });
          if (!run || run.status !== 'RUNNING' || !streamingWorkAllowed(run)) {
            throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
          }
          const cached = readL0AdmissionSnapshot(run?.stats);
          if (cached) return loadQueued(tx, cached, run?.stats);
          const resumed = new Set(excludedDeliveryIds(run?.stats));
          const materialized = await materializeSharedPoolCandidatesInTx({
            tx,
            workspaceId: args.workspaceId,
            existingCompanies: setup.searchCompanies,
            recalledCandidates: eligibleRecall,
            maxTotalCompanies: MAX_STREAMING_L1_COMPANIES,
          });
          const companies = materialized.companies.filter(company => !resumed.has(company.id)).sort((a, b) =>
            setup.lowerPriority(a.id) - setup.lowerPriority(b.id));
          const snapshot: L0AdmissionSnapshot = {
            companyIds: companies.map(company => company.id),
            sharedPoolRecalledCount: Math.max(0, companies.length - setup.searchCompanies.length),
            retailNamesExcluded: setup.retailNamesExcluded + recalled.length - eligibleRecall.length,
          };
          if (snapshot.companyIds.length) {
            await tx.discoveryCompanyJob.createMany({
              data: snapshot.companyIds.map(companyId => ({
                workspaceId: args.workspaceId, runId: args.runId, canonicalCompanyId: companyId, stage: 'queued',
              })),
              skipDuplicates: true,
            });
          }
          const stats = isPlainRecord(run?.stats) ? run.stats : {};
          await tx.discoveryRun.update({
            where: { id: args.runId },
            data: { stats: {
              ...stats,
              l0_admission_snapshot: snapshot,
            } as unknown as Prisma.InputJsonValue },
          });
          return { ...snapshot, companies };
        }, { timeout: 30_000 });
      }
      const { companies, companyIds, sharedPoolRecalledCount, retailNamesExcluded } = queue;

      // Step 4 (OUTSIDE tx): inspect L0 cooldown/shared-fact advisories via pgReader/Redis without holding a tx.
      const l0Advisories =
        companies.length > 0
          ? await sharedFacts.inspectL0Domains(companies.slice(0, 20).map((c) => c.domain))
          : new Map<string, L0DomainAdvisory>();

      // Step 5 (short stats tx): update DiscoveryRun progress & emit L0/L1 phase events.
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
        const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
        if (!run || run.status !== 'RUNNING' || !streamingWorkAllowed(run)) {
          throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        }
        if (!(isPlainRecord(run.phases) && run.phases.l0DoneAt)) {
          const now = new Date().toISOString();
          const { nextStats } = mergeStreamingProgress(run.stats, run, (current) => ({
            ...current,
            currentStage: companyIds.length > 0 ? 'l1_extract_fit' : 'l2_topk_enrich',
            updatedAt: now,
            stages: {
              ...current.stages,
              l0Recall: {
                ...current.stages.l0Recall,
                status: 'done',
                ...streamingL0QueryCounts(current.stages.l0Recall, args.queriesCompleted, args.queriesTotal),
                candidatesRecalled: args.candidatesRecalled + sharedPoolRecalledCount,
                ...(sharedPoolRecalledCount > 0 ? { sharedPoolRecalledCount } : {}),
                canonicalUpserted: companyIds.length,
                completedAt: now,
              },
              l1ExtractFit: {
                ...current.stages.l1ExtractFit,
                status: companyIds.length > 0 ? 'running' : 'done',
                total: companyIds.length,
                startedAt: now,
                completedAt: companyIds.length > 0 ? null : now,
              },
            },
            recentCandidates: companies.slice(0, 20).map((company) => {
              const key = normalizeCompanyDomain(company.domain);
              return buildL0CandidateSnapshot(company, key ? l0Advisories.get(key) : undefined, now);
            }),
          }));
          await tx.discoveryRun.update({
            where: { id: args.runId },
            data: {
              stats: { ...nextStats, l0_consumer_retail_filtered: retailNamesExcluded } as Prisma.InputJsonValue,
              phases: mergeDiscoveryPhases(run.phases, { l0DoneAt: now, l1StartedAt: now }) as unknown as Prisma.InputJsonValue,
            },
          });
          await appendRunEvent(tx as never, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            type: 'phase_completed',
            payload: { phase: 'l0_recall', canonicalUpserted: companyIds.length },
          });
          await appendRunEvent(tx as never, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            type: 'phase_started',
            payload: { phase: 'l1_extract_fit', total: companyIds.length },
          });
        }
      });

      return { companyIds };
    },

    async processStreamingL1Company(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        companyId: string;
      },
    ): Promise<StreamingL1CompanyResult> {
      const heartbeat = startActivityHeartbeat({ stage: 'l1', companyId: args.companyId }, 15_000);
      try {
        throwIfActivityCancelled();
        const context = await requireRun(args);
        await requireActive(context);
        const { gateway, broker } = streamingCallPorts(deps.gateway, deps.broker, () => mayContinue(context));
        let companyId = args.companyId;
        const skipped = (): StreamingL1CompanyResult => ({ companyId, verdict: 'mismatch', score: 0, fetchMethod: 'skipped',
          usedCrawl4aiFallback: false, usedWwwRetry: false, pdfSkipped: false, channelsCount: 0, sharedFactHit: false, cooldownFlagged: false });
        const loaded = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          const [target] = await registryJobTargets(tx, args.runId, [companyId]);
          if (!target) return null;
          const runMeta = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { stats: true } });
          if (excludedDeliveryIds(runMeta?.stats).includes(target)) return null;
          companyId = target;
          const allowed = await companyMayUseExternalProcessing(tx, args.workspaceId, companyId);
          const company = await tx.canonicalCompany.findUnique({ where: { id: companyId } });
          const icp = await loadRunIcp(tx, args);
          const isImportedBuyer = company
            ? await detectImportedBuyerInTx(tx, companyId, company.attributes)
            : false;
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: companyId },
            data: { stage: 'profiling', startedAt: new Date() },
          });
          return {
            allowed,
            company,
            icp,
            isImportedBuyer,
            candidateCount: readL0AdmissionSnapshot(runMeta?.stats)?.companyIds.length ?? 1,
          };
        });

        if (!loaded) return skipped();
        if (!loaded.company || !loaded.icp || !loaded.allowed) {
          return {
            companyId,
            verdict: 'mismatch',
            score: 0,
            fetchMethod: 'skipped',
            usedCrawl4aiFallback: false,
            usedWwwRetry: false,
            pdfSkipped: false,
            channelsCount: 0,
            sharedFactHit: false,
            cooldownFlagged: false,
          };
        }

        throwIfActivityCancelled();
        const rawTimeoutMs = Number.parseInt(process.env.STREAMING_L1_COMPANY_TIMEOUT_MS ?? '', 10);
        const l1CompanyTimeoutMs =
          Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 5_000 ? rawTimeoutMs : 90_000;
        const cancellation = Context.current().cancellationSignal;
        const stages = new L1Stages(l1CompanyTimeoutMs, cancellation);
        const evaluate = () => withStreamingL1CompanyScope(
          {
            workspaceId: args.workspaceId,
            runId: args.runId,
            companyId,
            candidateCount: loaded.candidateCount,
          },
          async () => {
          const { name, targetMarkets, exclusions, companyAttributes } = loaded.icp!;
          const icp = { name, targetMarkets, exclusions, companyAttributes };
          const resolvedExtraction = await resolveL1ExtractionWithSharedFacts({
            stages,
            sharedFacts,
            broker,
            prisma: deps.prisma,
            workspaceId: args.workspaceId,
            companyId,
            runId: context.runId,
            company: loaded.company!,
            isImportedBuyer: loaded.isImportedBuyer,
            sharedPoolEvidenceScope: sharedPoolEvidenceScopeForIcp(icp),
            ...(deps.urlContentCache ? { urlContentCache: deps.urlContentCache } : {}),
            singleflight,
          }).finally(() => recordL1DomainLookup(
            deps.prisma,
            { workspaceId: args.workspaceId, runId: args.runId, companyId },
            stages.domainLookup,
            stages.summarySearchUnavailable,
          ));
          if (resolvedExtraction.duplicate) return null;
          const buyer = resolvedExtraction.boundCompany ?? loaded.company!;
          companyId = buyer.id;
          const skipReason = l1UnjudgedReason(resolvedExtraction.evidenceLimit, resolvedExtraction.domainLookupTimedOut);
          if (skipReason) {
            await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.updateMany({
              where: { runId: args.runId, canonicalCompanyId: companyId, verdictDeep: null },
              data: { stage: 'skipped', lastErrorCode: skipReason, finishedAt: new Date() },
            }));
            return null;
          }
          const effectiveDomain = resolvedExtraction.domain;
          const extraction = resolvedExtraction.extraction;
          const { sharedFactHit, cooldownFlagged, cooldownRetryAfterDays } = resolvedExtraction;

          const candidatePage = extraction?.overviewPage;
          const overviewPage = candidatePage && await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            companyWebsiteDisplayAllowed(tx, candidatePage.url),
          ) ? candidatePage : undefined;

          throwIfActivityCancelled();
          const possibleOffer = extraction?.salesPage;
          const admittedOfferPage = possibleOffer && !resolvedExtraction.evidenceLimit && resolvedExtraction.domainResolutionSource !== 'conflict' &&
            hasOfferContext(possibleOffer) && await deps.prisma.withWorkspace(args.workspaceId, tx =>
              companyWebsiteMatchAllowed(tx, possibleOffer.url)) ? possibleOffer : undefined;
          let fit = await stages.run('extract', (signal) => judgeCompanyFitV3({
            signal,
            gateway,
            runtimeTelemetry: deps.runtimeTelemetry,
            workspaceId: args.workspaceId,
            runId: context.runId,
            authorizeExternalAction: () =>
              deps.prisma.withWorkspace(args.workspaceId, async tx =>
                await companyMayUseExternalProcessing(tx, args.workspaceId, companyId) &&
                (!resolvedExtraction.candidateDomain || await companyMayBeMaterialized(tx, args.workspaceId,
                  { name: buyer.name, domain: resolvedExtraction.candidateDomain })) &&
                await runAllowsExternal(tx, args.workspaceId, context.runId),
              ),
            icp,
            company: {
              id: buyer.id,
              name: buyer.name,
              domain: effectiveDomain,
              country: buyer.country,
              industry: buyer.industry,
              title: extraction?.title ?? null,
              metaDescription: extraction?.metaDescription ?? null,
              visibleText: resolvedExtraction.fallbackText ?? extraction?.visibleText ?? '',
              ...(extraction?.pageEvidence ? { pageEvidence: extraction.pageEvidence } : {}),
              channelsSummary: buildChannelsSummary(extraction),
              jsonLdSummary: extraction?.jsonLd.descriptions.join(' ') || null,
              ...(admittedOfferPage ? { admittedOfferPages: [admittedOfferPage] } : {}),
              overviewPage,
            },
          }), false);
          let locationEvidence: readonly CompanyLocationEvidence[] = [];
          if (fit.verdict === 'match' || resolvedExtraction.productSubtypeNeedsVerification) {
            const captured = extraction?.salesPage;
            const page = captured && await deps.prisma.withWorkspace(args.workspaceId, tx =>
              companyWebsiteMatchAllowed(tx, captured.url)) ? captured : undefined;
            if (resolvedExtraction.productSubtypeNeedsVerification) {
              fit = enforceFitProductSubtype(fit, icp, effectiveDomain, [page]);
            }
            if (fit.verdict === 'match' && !resolvedExtraction.evidenceLimit) {
              const companyWebOrigins = extraction?.webOrigins ?? readCompanyWebOrigins(buyer.attributes);
              const verifiedOrigins = collectVerifiedWebOrigins(companyWebOrigins);
              const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
              const mayMatchUrl = (url: string) => deps.prisma.withWorkspace(args.workspaceId, async tx =>
                await companyWebsiteMatchAllowed(tx, url) && (Boolean(companyWebsiteSource(url, effectiveDomain, verifiedOriginsOpt)) ||
                  await companyMayBeMaterialized(tx, args.workspaceId, { name: buyer.name, domain: new URL(url).hostname })));
              const initialLocations = effectiveDomain ? await marketPageEvidence(
                page, extraction?.buyerPages, effectiveDomain, buyer.name,
                url => deps.prisma.withWorkspace(args.workspaceId, tx => companyWebsiteMatchAllowed(tx, url)),
              ) : [];
              const targets = targetCountryCodes(icp.targetMarkets);
              const authorizeBuyerRead = async () => {
                if (isCurrentActivityCancelled() || context.expiresAtMs <= Date.now()) return false;
                return deps.prisma.withWorkspace(args.workspaceId, async tx => {
                  const currentRun = await tx.discoveryRun.findUnique({
                    where: { id: args.runId, workspaceId: args.workspaceId },
                    select: { status: true, phases: true },
                  });
                  return Boolean(currentRun && currentRun.status === 'RUNNING' && !discoveryStopRequested(currentRun.phases)) &&
                    await companyMayUseExternalProcessing(tx, args.workspaceId, companyId);
                });
              };
              const verified = await verifySingleCompanyMarketFit({
                fit,
                icp,
                workspaceId: args.workspaceId,
                signal: cancellation,
                remainingBudgetMs: () => stages.remainingBudgetMs(),
                remainingStageMs: stages.remainingBudgetMs(),
                domain: effectiveDomain,
                legalName: buyer.name,
                country: buyer.country,
                marketNeedsVerification: resolvedExtraction.marketNeedsVerification,
                verifiedRegistryCountry: companyRegistryCountry(buyer.attributes),
                buyerCountryEvidence: companyCountryEvidence(buyer.attributes),
                locationEvidence: initialLocations,
                isImportedBuyer: loaded.isImportedBuyer,
                verifyBuyerSource: effectiveDomain ? (signal, onProgress, early) => checkBuyerSources({
                  source: {
                    domain: effectiveDomain,
                    workspaceId: args.workspaceId,
                    companyId,
                    runId: context.runId,
                    broker,
                    signal,
                    authorizeExternalAction: authorizeBuyerRead,
                    ...(companyWebOrigins ? { webOrigins: companyWebOrigins } : {}),
                    homepageUrl: extraction?.homepageUrl ?? undefined,
                    urlContentCache: deps.urlContentCache,
                  },
                  name: buyer.name,
                  displayName: buyer.name,
                  country: buyer.country,
                  number: companyRegistration(buyer.attributes),
                  page: page ?? overviewPage,
                  retainedPages: extraction?.buyerPages,
                  verifyGroup: false,
                  fetchCompanyPages: true,
                  marketTargets: targets,
                  marketOnly: true,
                  reserveWebsiteFetch: () => deps.prisma.withWorkspace(args.workspaceId, tx =>
                    reserveL1Verification(tx, args.workspaceId, args.runId, companyId, effectiveDomain, 'l1_buyer_prefetch', false, false, 'market')),
                  terms: [],
                  mayMatchUrl,
                  early,
                  onProgress,
                }) : undefined,
              });
              fit = verified.fit;
              locationEvidence = verified.locationEvidence;
            }
          }
          return {
            sharedWebsiteFact: resolvedExtraction.sharedWebsiteFact,
            effectiveDomain,
            extraction,
            sharedFactHit,
            cooldownFlagged,
            cooldownRetryAfterDays,
            overviewPage,
            buyer, evidenceBasis: resolvedExtraction.evidenceLimit,
            identityConflict: resolvedExtraction.domainResolutionSource === 'conflict',
            locationEvidence,
            fit: resolvedExtraction.evidenceLimit ? limitWebsiteFit(fit, resolvedExtraction.evidenceLimit) : fit,
          };
          },
        );
        const raced = await evaluate().catch(async (error: unknown) => {
          const unavailable = error instanceof SearxngLookupUnavailable;
          const technicalLimit = error instanceof TechnicalTaskLimitExceededError;
          if (!(error instanceof L1StageTimeout) && !unavailable && !technicalLimit) throw error;
          throwIfActivityCancelled();
          await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
            await tx.discoveryCompanyJob.updateMany({
              where: { runId: args.runId, canonicalCompanyId: companyId, verdictDeep: null },
              data: {
                stage: unavailable ? 'failed' : 'skipped',
                lastErrorCode: unavailable ? L1_DOMAIN_LOOKUP_UNAVAILABLE
                  : technicalLimit
                    ? error.limitName.endsWith('.l1RunGrant') ? 'L1_RUN_GRANT_EXHAUSTED'
                      : error.limitName.endsWith('.global') ? 'L1_RUN_GLOBAL_LIMIT' : 'L1_TECHNICAL_LIMIT'
                    : 'L1_TIMEOUT',
                finishedAt: new Date(),
              },
            });
          });
          return null;
        });
        if (!raced) return skipped();
        const {
          effectiveDomain,
          extraction,
          sharedFactHit,
          cooldownFlagged,
          cooldownRetryAfterDays,
          overviewPage,
          fit: verdict,
        } = raced;
        const fit = fitForBuyerDelivery(verdict, loaded.icp.companyAttributes);

        const overview = fit.companyOverview ?? (overviewPage ? {
          description: null, main_business: [],
          source_url: overviewPage.url, fetched_at: overviewPage.fetchedAt,
        } : undefined);

        throwIfActivityCancelled();
        const channelsFound = {
          emails: extraction ? extraction.channels.roleEmails.length + extraction.channels.otherEmails.length : 0,
          phones: extraction ? extraction.channels.phones.length : 0,
          forms: extraction?.channels.hasInquiryForm ? 1 : 0,
          socials: extraction ? extraction.channels.socialLinks.length : 0,
        };
        const channelsCount =
          channelsFound.emails + channelsFound.phones + channelsFound.forms + channelsFound.socials;
        const fetchMethod = extraction?.fetchMethod ?? 'skipped';

        const committed = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          await lockStreamingL1Write(tx, args.workspaceId, args.runId);
          const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
          if (!run || run.icpId !== args.icpId || run.status !== 'RUNNING' || !streamingWorkAllowed(run) ||
              excludedDeliveryIds(run.stats).includes(companyId)) return false;
          const buyerSource = fit.evidenceAudit?.buyerSource;
          const country = preferredCompanyCountry(raced.locationEvidence);
          let displayCountry = raced.buyer.country;
          if (country && country.country !== displayCountry && companyWebsiteSource(country.url, effectiveDomain)) {
            const lockedCompany = await tx.canonicalCompany.findUnique({
              where: { id: companyId }, select: { country: true, domain: true, attributes: true, version: true },
            });
            displayCountry = lockedCompany?.country ?? displayCountry;
            const hasVerifiedLegalLink = lockedCompany && await tx.companyLegalLink.findFirst({
              where: { workspaceId: args.workspaceId, companyId, matchMethod: 'deterministic', status: 'auto',
                legalEntity: { scheme: { not: 'vat' } } },
              select: { id: true },
            });
            if (lockedCompany && lockedCompany.domain === effectiveDomain && lockedCompany.country !== country.country &&
                !companyRegistryCountry(lockedCompany.attributes) && !hasVerifiedLegalLink && await companyWebsiteMatchAllowed(tx, country.url)) {
              const written = await tx.canonicalCompany.updateMany({
                where: { id: companyId, workspaceId: args.workspaceId, version: lockedCompany.version },
                data: { country: country.country, version: { increment: 1 } },
              });
              if (written.count) {
                displayCountry = country.country;
                await tx.fieldEvidence.create({ data: {
                  workspaceId: args.workspaceId, entityType: 'company', entityId: companyId,
                  field: 'country', value: country.country, providerKey: 'streaming_website', sourceUrl: country.url,
                  fetchedAt: new Date(country.observedAt), license: 'public', dataClass: 'green', allowedActions: ['display', 'match'],
                } });
              }
            }
          }
          await tx.discoveryCompanyJob.updateMany({
            where: { runId: args.runId, canonicalCompanyId: companyId },
            data: { stage: 'done', verdictDeep: fit.verdict, lastErrorCode: null, finishedAt: new Date() },
          });
          if (extraction && extraction.pagesFetched.length > 0) {
            await persistStreamingExtractionFacts(tx, args.workspaceId, companyId, extraction, overview, { shared: raced.sharedWebsiteFact });
          }
          const companyDone = {
            companyId,
            stage: 'l1_extract_fit', evidenceBasis: raced.evidenceBasis ?? (sharedFactHit ? 'shared_facts' : 'website'),
            buyerVerification: buyerVerificationFor(fit),
            buyerDomain: effectiveDomain,
            verdict: fit.verdict,
            score: fit.score,
            fetchMethod,
            sharedFactHit,
            cooldownFlagged,
            ...(buyerSource ? { buyerSource } : {}),
            ...(fit.evidenceAudit?.buyerCountries?.length ? { buyerCountries: fit.evidenceAudit.buyerCountries } : {}),
          };
          const captured = extraction?.salesPage;
          const buyerPage = captured && !raced.identityConflict && !raced.evidenceBasis &&
            await companyWebsiteMatchAllowed(tx, captured.url) ? captured : undefined;
          const buyerRoleEvidence = collectBuyerRoleEvidence(loaded.icp!.companyAttributes, {
            workspaceId: args.workspaceId, icpId: args.icpId, runId: args.runId,
            companyId, domain: effectiveDomain ?? null,
          }, { buyerPage });
          const fitReasons = {
            ...fit.fitReasons, buyerRunId: args.runId, buyerVerification: buyerVerificationFor(fit),
            ...(buyerRoleEvidence ? { buyerRoleEvidence } : {}),
          };
          const selection = await recordBuyerBranches(tx, args.workspaceId, args.runId, args.icpId,
            companyDone, false, () => upsertLeadFit(tx, args.workspaceId, args.icpId, companyId, { ...fit, fitReasons }), loaded.icp.companyAttributes);
          await appendRunEvent(tx as never, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            type: 'company_done',
            payload: companyDone,
          });
          for (const event of selection?.events ?? []) await appendRunEvent(tx as never, event);
          const { nextStats } = mergeStreamingProgress(run.stats, run, (current, now) => {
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
                  sharedFactHits: (l1.sharedFactHits ?? 0) + (sharedFactHit ? 1 : 0),
                  cooldownFlagged: (l1.cooldownFlagged ?? 0) + (cooldownFlagged ? 1 : 0),
                  fitMatch: selection?.matches ?? l1.fitMatch + (fit.verdict === 'match' ? 1 : 0),
                  fitWeak: l1.fitWeak + (fit.verdict === 'weak' ? 1 : 0),
                  fitMismatch: l1.fitMismatch + (fit.verdict === 'mismatch' ? 1 : 0),
                },
              },
              recentCandidates: upsertStreamingCandidate(current.recentCandidates, {
                companyId,
                name: raced.buyer.name,
                domain: effectiveDomain,
                country: displayCountry,
                stage: 'l1_scored',
                fitVerdict: fit.verdict,
                fitScore: fit.score,
                fetchMethod,
                channelsFound,
                ...(sharedFactHit ? { sharedFactHit: true } : {}),
                ...(cooldownFlagged
                  ? { cooldownFlagged: true, cooldownRetryAfterDays }
                  : {}),
                reasonSummary: fit.fitReasons.reasons[0]?.slice(0, 180) ?? null,
                updatedAt: now,
              }).filter(item => !selection?.duplicates.has(item.companyId)).map(item => {
                const notice = selection?.reviews.get(item.companyId);
                return notice ? { ...item, reasonSummary: notice } : item;
              }),
            };
          });
          await tx.discoveryRun.update({
            where: { id: args.runId },
            data: { stats: nextStats as unknown as Prisma.InputJsonValue },
          });
          return true;
        });
        if (!committed) return skipped();

        if (effectiveDomain && !loaded.isImportedBuyer && (fit.verdict === 'match' || fit.verdict === 'weak') &&
          await deps.prisma.withWorkspace(args.workspaceId, tx => canShareDomainEvidence(
            tx, args.workspaceId, context.runId, companyId, effectiveDomain, detectImportedBuyerInTx,
          )) && !isCurrentActivityCancelled()) {
          await sharedFacts.recordQualifiedTouch({
            domain: effectiveDomain,
            workspaceId: args.workspaceId,
            isImportedBuyer: loaded.isImportedBuyer,
          });
        }

        return {
          companyId,
          verdict: fit.verdict,
          score: fit.score,
          fetchMethod,
          usedCrawl4aiFallback: extraction?.usedCrawl4aiFallback ?? false,
          usedWwwRetry: extraction?.usedWwwRetry ?? false,
          pdfSkipped: extraction?.pdfSkipped ?? false,
          channelsCount,
          sharedFactHit,
          cooldownFlagged,
        };
      } finally {
        heartbeat.stop();
      }
    },

    async processStreamingL1MicroBatch(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        companyIds: readonly string[];
        attemptNonce?: string;
      },
    ): Promise<StreamingL1MicroBatchResult> {
      const heartbeat = startActivityHeartbeat({ stage: 'l1_micro_batch', count: args.companyIds.length }, 15_000);
      try {
        throwIfActivityCancelled();
        const context = await requireRun(args);
        await requireActive(context);
        const { gateway, broker } = streamingCallPorts(deps.gateway, deps.broker, () => mayContinue(context));
        const result = await processStreamingL1MicroBatchHelper(
          {
            prisma: deps.prisma,
            gateway,
            broker,
            runtimeTelemetry: deps.runtimeTelemetry,
            sharedFacts,
            urlContentCache: deps.urlContentCache,
            singleflight,
            fitCache,
            detectImportedBuyer: detectImportedBuyerInTx,
            persistExtractionFacts: persistStreamingExtractionFacts,
            throwIfCancelled: throwIfActivityCancelled,
            cancellation: Context.current().cancellationSignal,
          },
          {
            workspaceId: args.workspaceId,
            runId: context.runId,
            icpId: args.icpId,
            companyIds: args.companyIds,
            ...(args.attemptNonce ? { attemptNonce: args.attemptNonce } : {}),
          },
        );
        if (args.attemptNonce?.startsWith('async-')) {
          const matches = result.results.filter(item => item.verdict === 'match').map(item => item.companyId);
          if (matches.length) await deps.prisma.withWorkspace(args.workspaceId,
            tx => recordLateStreamingMatches(tx, args, matches), { timeout: 30_000 });
        }
        return result;
      } finally {
        heartbeat.stop();
      }
    },

    async reuseStreamingCandidates(args: StreamingAuthorityInput & { runId: string; icpId: string; resumeRunId: string; resumeQueries?: true }) {
      throwIfActivityCancelled();
      return reuseStreamingCandidates(deps.prisma, args);
    },

    async lockStreamingDelivery(args: StreamingAuthorityInput & { runId: string; icpId: string }) {
      throwIfActivityCancelled();
      return lockStreamingDelivery(deps.prisma, args);
    },

    async readStreamingDeliveryPage(args: StreamingAuthorityInput & {
      runId: string; icpId: string; offset: number; selectedCount: number;
    }) {
      throwIfActivityCancelled();
      await requireRun(args);
      if (!await currentStreamingGrant(deps.prisma, args)) {
        throw ApplicationFailure.nonRetryable('DELIVERY_NOT_AUTHORIZED', 'DiscoveryStreamingStopped');
      }
      return deps.prisma.withWorkspace(args.workspaceId, tx => readStreamingDeliveryPage(tx, args));
    },

    async completeStreamingL2Stage(
      args: StreamingAuthorityInput & {
        runId: string;
        status: 'done' | 'cancelled' | 'failed';
        selected: number;
        enriched: number;
        contactsFound: number;
        watchesRegistered: number;
        failed: number;
        workflowId?: string | null;
      },
    ): Promise<void> {
      await loadDiscoveryOperationContext(deps.prisma, args, { allowExpired: true });
      await completeStreamingL2StageHelper(deps.prisma, {
        workspaceId: args.workspaceId,
        runId: args.runId,
        status: args.status,
        selected: args.selected,
        enriched: args.enriched,
        contactsFound: args.contactsFound,
        watchesRegistered: args.watchesRegistered,
        failed: args.failed,
        workflowId: args.workflowId,
      });
    },

    async readDuplicateBuyerIds(args: StreamingAuthorityInput & { runId: string; icpId: string }): Promise<string[]> {
      await requireRun(args);
      const rows = await deps.prisma.withWorkspace(args.workspaceId, tx => tx.discoveryCompanyJob.findMany({
        where: { workspaceId: args.workspaceId, runId: args.runId, run: { icpId: args.icpId },
          lastErrorCode: 'L1_DUPLICATE_BUYER' },
        select: { canonicalCompanyId: true },
      }));
      return rows.map(row => row.canonicalCompanyId);
    },

    async readAcceptedL2Companies(args: StreamingAuthorityInput & {
      runId: string; icpId: string; companyIds: string[];
    }): Promise<string[]> {
      await requireActive(await requireRun(args));
      const uniqueIds = [...new Set(args.companyIds)];
      if (uniqueIds.length === 0) return [];
      if (uniqueIds.length > MAX_STREAMING_L1_COMPANIES) throw new Error('L2_CANDIDATE_LIMIT');
      return deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const [leads, suppressions, sanctionsHits] = await Promise.all([
          tx.lead.findMany({
            where: {
              workspaceId: args.workspaceId,
              icpId: args.icpId,
              canonicalCompanyId: { in: uniqueIds },
              status: { in: ['QUALIFIED', 'CONTACTED', 'CONVERTED'] },
              queue: { notIn: ['suppressed', 'sanctions_hold'] },
              decisions: { some: { action: 'accept', workspaceId: args.workspaceId } },
            },
            select: {
              canonicalCompanyId: true,
              canonicalCompany: { select: { id: true, name: true, domain: true, status: true } },
              decisions: {
                where: { workspaceId: args.workspaceId },
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { action: true },
              },
            },
          }),
          tx.suppressionRecord.findMany({
            where: {
              workspaceId: args.workspaceId,
              type: { in: ['domain', 'company_name'] },
              revokedAt: null,
            },
            select: { type: true, value: true },
          }),
          tx.sanctionsScreeningResult.findMany({
            where: {
              workspaceId: args.workspaceId,
              canonicalCompanyId: { in: uniqueIds },
              status: 'potential_match',
            },
            select: { canonicalCompanyId: true, status: true, reviewState: true },
          }),
        ]);
        const blockedBySanctions = new Set(
          sanctionsHits.filter(storedScreeningBlocks).map((row) => row.canonicalCompanyId),
        );
        const allowed: string[] = [];
        for (const lead of leads) {
          if (blockedBySanctions.has(lead.canonicalCompanyId)) continue;
          const company = lead.canonicalCompany;
          if (!company || company.status === 'SUPPRESSED') continue;
          if (companyMatchesSuppression(suppressions, company)) continue;
          const latestDecision = lead.decisions[0];
          if (latestDecision && latestDecision.action !== 'accept') continue;
          allowed.push(lead.canonicalCompanyId);
        }
        return allowed;
      });
    },

    async startStreamingL2Stage(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        topKCap: number;
        selectedCount: number;
      },
    ): Promise<void> {
      await requireRun(args);
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
        const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
        if (!run || !streamingWorkAllowed(run)) {
          throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        }
        const phases = isPlainRecord(run.phases) ? run.phases : {};
        if (hasCompletedAsyncL2(readStreamingRunProgress(run).stages.l2TopKEnrich, phases)) return;
        const now = new Date().toISOString();
        const isAsyncPostFinalize = run.status !== 'RUNNING';
        const { nextStats } = mergeStreamingProgress(run.stats, run, (current) => ({
          ...current,
          currentStage: isAsyncPostFinalize
            ? current.currentStage
            : args.selectedCount > 0
              ? 'l2_topk_enrich'
              : 'finalizing',
          updatedAt: now,
          stages: {
            ...current.stages,
            l1ExtractFit: {
              ...current.stages.l1ExtractFit,
              status: 'done',
              completedAt: current.stages.l1ExtractFit.completedAt ?? now,
            },
            l2TopKEnrich: {
              ...current.stages.l2TopKEnrich,
              ...(isAsyncPostFinalize ? { dispatchMode: 'async' as const } : {}),
              status: args.selectedCount > 0 ? 'running' : 'skipped',
              topKCap: args.topKCap,
              selected: args.selectedCount,
              startedAt: now,
              completedAt: args.selectedCount > 0 ? null : now,
            },
          },
        }));
        await tx.discoveryRun.update({
          where: { id: args.runId },
          data: {
            stats: nextStats as unknown as Prisma.InputJsonValue,
            phases: mergeDiscoveryPhases(run.phases, {
              l1DoneAt: phases.l1DoneAt ?? now,
              l2StartedAt: now,
            }) as unknown as Prisma.InputJsonValue,
          },
        });
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          type: 'phase_completed',
          payload: { phase: 'l1_extract_fit' },
        });
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          type: 'phase_started',
          payload: { phase: 'l2_topk_enrich', selected: args.selectedCount, topKCap: args.topKCap },
        });
      });
    },

    async enrichStreamingTopKCompany(
      args: StreamingAuthorityInput & {
        runId: string;
        icpId: string;
        companyId: string;
        enrichmentSlot?: number;
        deliveryPosition?: number;
      },
    ): Promise<{ companyId: string; contactsCreated: number; skipped?: string; recovered?: boolean }> {
      const heartbeat = startActivityHeartbeat({ stage: 'l2', companyId: args.companyId }, 15_000);
      try {
        const { context } = await loadDiscoveryOperationContext(deps.prisma, args, { allowExpired: true });
        const jobScope = { workspaceId: args.workspaceId, runId: args.runId, canonicalCompanyId: args.companyId };
        const skipped = async (reason: string) => {
          if (args.deliveryPosition !== undefined) await deps.prisma.withWorkspace(args.workspaceId,
            tx => recordStreamingL2Restriction(tx, args, reason));
          return { companyId: args.companyId, contactsCreated: 0, skipped: reason };
        };
        const allowed = async (purpose: 'dispatch' | 'refresh' = 'dispatch') => {
          if (isCurrentActivityCancelled() || context.expiresAtMs <= Date.now()) return false;
          if (!await currentStreamingGrant(deps.prisma, args)) return false;
          const ok = await deps.prisma.withWorkspace(args.workspaceId, tx => streamingL2Allowed(tx, args, purpose));
          return ok && !isCurrentActivityCancelled() && context.expiresAtMs > Date.now();
        };
        const completedContacts = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          const job = await tx.discoveryCompanyJob.findUnique({
            where: { workspaceId_runId_canonicalCompanyId: jobScope },
            select: { streamingL2ContactsCreated: true, run: { select: { status: true, phases: true } } },
          });
          if (job?.streamingL2ContactsCreated != null) return job.streamingL2ContactsCreated;
          if (!job) return 'missing' as const;
          // Settle a committed delta even after a stop, evidence change, or loss of permission.
          const delta = await readL2ContactDelta(tx, args.workspaceId, args.runId, args.companyId);
          if (delta) return { recovered: delta.created };
          throwIfActivityCancelled();
          if (!streamingWorkAllowed(job.run) || context.expiresAtMs <= Date.now()) {
            assertActiveDiscoveryContext(context, args.workspaceId);
            throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
          }
          return null;
        });
        if (completedContacts === 'missing') return skipped('MISSING_JOB');
        if (typeof completedContacts === 'number') {
          return { companyId: args.companyId, contactsCreated: completedContacts, recovered: true };
        }
        if (!completedContacts && !await allowed()) return skipped('DELIVERY_NOT_AUTHORIZED');

        let contactsCreated = completedContacts?.recovered ?? 0;
        const policy = completedContacts ? null : await deps.prisma.dataProvider.findUnique({
          where: { key: 'decision_maker' }, select: { config: true },
        });
        const lawfulBasis = resolveStreamingContactDiscoveryLawfulBasis(
          process.env.CONTACT_DISCOVERY_RUN_LAWFUL_BASIS, policy?.config,
        );
        if (!completedContacts && !lawfulBasis) return skipped('MISSING_LAWFUL_BASIS');
        if (!completedContacts && lawfulBasis) {
          const result = await withStreamingL2CompanyScope(
            { workspaceId: args.workspaceId, runId: args.runId, companyId: args.companyId },
            async () => {
              const stamped = stampLawfulBasis(lawfulBasis, 'streaming-worker', new Date().toISOString());
              const runPersonModelBudget = await resolveRunPersonContactModelBudget({
                prisma: deps.prisma,
                workspaceId: args.workspaceId,
                runId: args.runId,
              });
              // Serialize the claim with the delivery lock, never across provider I/O. An
              // interrupted attempt with unknown cost must not buy another investigation.
              const claim = await deps.prisma.withWorkspace(args.workspaceId, async tx => {
                if (!await streamingL2Allowed(tx, args)) return 'DELIVERY_NOT_AUTHORIZED' as const;
                const claimed = await tx.runEvent.findFirst({
                  where: { workspaceId: args.workspaceId, runId: args.runId, type: 'company_entered_stage', AND: [
                    { payload: { path: ['stage'], equals: 'streaming_l2_claimed' } },
                    { payload: { path: ['companyId'], equals: args.companyId } },
                  ] }, select: { id: true },
                });
                if (claimed) return 'CONTACT_RECEIPT_PENDING' as const;
                throwIfActivityCancelled();
                assertActiveDiscoveryContext(context, args.workspaceId);
                await appendRunEvent(tx as never, { workspaceId: args.workspaceId, runId: args.runId,
                  type: 'company_entered_stage', payload: { stage: 'streaming_l2_claimed', companyId: args.companyId } });
                return null;
              });
              if (claim) return claim;
              const discovered = await discoverRunContactsCore(
                { prisma: deps.prisma, providers: deps.providers },
                {
                  workspaceId: args.workspaceId,
                  companyId: args.companyId,
                  lawfulBasis: stamped,
                  context,
                  runPersonModelBudget,
                  l2: {
                    attempt: heartbeat.context?.info.attempt ?? 1,
                    cancellation: heartbeat.context?.cancellationSignal,
                    runWorkAllowed: allowed,
                  },
                  audit: {
                    actorId: 'streaming-worker',
                    actorKind: 'system',
                    purpose: 'contact_discovery',
                    correlationId: args.runId,
                  },
                },
              ).catch(async (error: unknown) => {
                // The core also reports a stopped attempt if only this buyer lost permission.
                if (!(error instanceof ApplicationFailure) || error.type !== 'DiscoveryStreamingStopped') throw error;
                await requireActive(context);
                return null;
              });
              if (!discovered) return 'DELIVERY_NOT_AUTHORIZED' as const;
              // Keep a late receipt. Only gate the next external action, never its writeback.
              contactsCreated = discovered.writeDelta.created;
              const { broker } = streamingCallPorts(deps.gateway, deps.broker, allowed);
              try {
                if (!await allowed()) return;
                await verifyDirectlyScrapedCompanyEmails(
                  { prisma: deps.prisma, broker },
                  { workspaceId: args.workspaceId, runId: args.runId, companyId: args.companyId, lawfulBasis: stamped,
                    authorizeExternalAction: allowed },
                );
              } catch (error) {
                if (isCurrentActivityCancelled()) return;
                console.warn('[streaming-l2] scraped-email verify skipped', error instanceof Error ? error.name : 'unknown');
              }
              try {
                if (!deps.contactEnrichmentSafety || args.enrichmentSlot === undefined ||
                    args.enrichmentSlot !== args.deliveryPosition || !await allowed()) return;
                const safety = deps.contactEnrichmentSafety;
                await enrichMatchedStreamingCompany(
                  { prisma: deps.prisma, safety: { executeRun: async input => {
                    if (!await allowed()) throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
                    const result = await safety.executeRun({ ...input, authorizeExternalAction: () => allowed() });
                    if (result.reasonCode === 'AUTHORIZATION_DENIED') {
                      throw ApplicationFailure.nonRetryable('DELIVERY_NOT_AUTHORIZED', 'DiscoveryStreamingStopped');
                    }
                    return result;
                  } } },
                  { ...args, providerConfig: policy?.config },
                );
              } catch (error) {
                if (isCurrentActivityCancelled()) return;
                console.warn('[streaming-f7] optional company enrichment pending', error instanceof Error ? error.name : 'unknown');
              }
            },
          );
          if (result) return skipped(result);
        }

        const committedContacts = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          // A late L1 result can change a sibling job while selecting a representative.
          await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
          const [job] = await tx.$queryRaw<Array<{ id: string; contactsCreated: number | null }>>`
            SELECT id, streaming_l2_contacts_created AS "contactsCreated"
            FROM public.discovery_company_job
            WHERE workspace_id = ${jobScope.workspaceId}::uuid AND run_id = ${jobScope.runId}::uuid
              AND canonical_company_id = ${jobScope.canonicalCompanyId}::uuid
            FOR UPDATE
          `;
          if (!job) return contactsCreated;
          if (job.contactsCreated !== null) return job.contactsCreated;
          const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
          if (!run) return contactsCreated;
          if (!streamingWorkAllowed(run) || context.expiresAtMs <= Date.now()) {
            // A stop can win the run lock after the contact transaction commits.
            const delta = await readL2ContactDelta(tx, args.workspaceId, args.runId, args.companyId);
            if (!delta) {
              assertActiveDiscoveryContext(context, args.workspaceId);
              throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
            }
            contactsCreated = delta.created;
          }
          const { nextStats, nextProgress } = mergeStreamingProgress(run.stats, run, (current, now) => ({
            ...current,
            updatedAt: now,
            stages: {
              ...current.stages,
              l2TopKEnrich: {
                ...current.stages.l2TopKEnrich,
                enriched: current.stages.l2TopKEnrich.enriched + 1,
                contactsFound: current.stages.l2TopKEnrich.contactsFound + contactsCreated,
              },
            },
            recentCandidates: current.recentCandidates.map((item) =>
              item.companyId === args.companyId ? { ...item, stage: 'done' as const, updatedAt: now } : item,
            ),
          }));
          await tx.discoveryCompanyJob.update({
            where: { id: job.id, workspaceId: args.workspaceId },
            data: { streamingL2ContactsCreated: contactsCreated },
          });
          if (run.status !== 'RUNNING' || (isPlainRecord(run.phases) && run.phases.l2DoneAt)) {
            const l2 = nextProgress.stages.l2TopKEnrich;
            nextStats.contactsEnriched = Math.max(l2.enriched, Number(nextStats.contactsEnriched ?? 0));
            nextStats.contactsCreated = Math.max(l2.contactsFound, Number(nextStats.contactsCreated ?? 0));
          }
          await tx.discoveryRun.update({
            where: { id: args.runId },
            data: { stats: nextStats as unknown as Prisma.InputJsonValue },
          });
          return contactsCreated;
        });

        return { companyId: args.companyId, contactsCreated: committedContacts,
          ...(completedContacts ? { recovered: true } : {}) };
      } finally {
        heartbeat.stop();
      }
    },

    async finalizeStreamingRun(
      args: StreamingAuthorityInput & {
        runId: string;
        planId: string;
        icpId: string;
        status: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
        failure?: DiscoveryRunFailure;
        l2AsyncDispatched?: boolean;
        l2WorkflowId?: string | null;
        summary: StreamingFinalizeSummary;
      },
    ): Promise<void> {
      await loadDiscoveryOperationContext(deps.prisma, args, { allowExpired: true });
      const finish = () => deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const nowDate = new Date();
        const nowIso = nowDate.toISOString();
        await lockDiscoveryRunRow(tx, args.workspaceId, args.runId);
        const run = await tx.discoveryRun.findUnique({ where: { id: args.runId } });
        // A completed write and its outbox event commit together. A retry keeps that event's ID.
        if (!run || run.status !== 'RUNNING') return;
        const protectedRun = discoveryStopRequested(run.phases) && await employeeRunStopped(tx, args);
        if (protectedRun && await protectedQueryPending(tx, args)) return 'pending' as const;
        // A sibling query can commit while another raises the stop. Workflow
        // summaries depend on completion order. Recover only confirmed results
        // from the run locked here, without settling any outstanding claims.
        const receipts = protectedRun ? summarizeDiscoveryQueryReceipts(run.stats) : undefined;
        const summary = receipts ? { ...args.summary, queriesCompleted: Object.keys(receipts.perQuery).length,
          rawCount: receipts.rawGovernance.accepted } : args.summary;
        const snapshot = run.icpSnapshot;
        const frozenAttributes = run.icpSnapshotVersion === 1 && isPlainRecord(snapshot) &&
          snapshot.workspaceId === args.workspaceId && snapshot.runId === args.runId &&
          snapshot.icpId === run.icpId && run.icpId === args.icpId && isPlainRecord(snapshot.companyAttributes)
          ? snapshot.companyAttributes : undefined;
        const { match, weak, mismatch, evaluated, timedOut, otherUnjudged, excluded, evidenceInsufficient, unjudged, failed, status: reconciledStatus,
          domainLookup, domainLookupDegraded } =
          await reconcileStreamingL1Jobs(tx, { workspaceId: args.workspaceId, runId: args.runId },
            protectedRun ? 'CANCELLED' : args.status, summary.l1Failed, nowDate, frozenAttributes);
        // 'all' can never mean that an undisclosed technical cut was a complete search.
        const stoppedWithWork = discoveryStopRequested(run.phases) &&
          (hasDeliveryCheckpoint(run.stats) || (protectedRun && evaluated > 0)) &&
          (reconciledStatus === 'CANCELLED' || reconciledStatus === 'PARTIAL');
        const status = stoppedWithWork || (reconciledStatus === 'DONE' && isPlainRecord(run.stats) &&
          Number(run.stats.streamingL1OverTechnicalLimit) > 0) ? 'PARTIAL' : reconciledStatus;
        const stageOutcome =
          status === 'CANCELLED' || stoppedWithWork ? 'cancelled' : status === 'FAILED' ? 'failed' : 'done';
        // When every activity finished, the workflow summary also corrects overcounts from workers
        // without per-company results. Interrupted runs can have committed work without an acknowledgement.
        const completed = status === 'DONE';
        // The admission snapshot commits with the L1 jobs, before the L0 progress write.
        const queuedCompanyCount = readL0AdmissionSnapshot(run.stats)?.companyIds.length;
        const phases = isPlainRecord(run.phases) ? { ...run.phases } : {};
        const previousL2 = readStreamingRunProgress(run).stages.l2TopKEnrich;
        const childCompleted = hasCompletedAsyncL2(previousL2, phases);
        const asyncL2 = args.l2AsyncDispatched || previousL2.dispatchMode === 'async';
        const childPending = asyncL2 && args.summary.l2Selected > 0 && !childCompleted;
        const lockedDelivery = isPlainRecord(run.stats) && isPlainRecord(run.stats.streamingDelivery);
        const useInlineTotals = completed && !asyncL2 && !lockedDelivery;
        const { nextStats, nextProgress } = mergeStreamingProgress(run.stats, run, (current) => ({
          ...current,
          runStatus: status,
          currentStage: stageOutcome,
          updatedAt: nowIso,
          stages: {
            l0Recall: {
              ...current.stages.l0Recall,
              status: current.stages.l0Recall.status === 'running' ? stageOutcome : current.stages.l0Recall.status,
              ...streamingL0QueryCounts(current.stages.l0Recall, summary.queriesCompleted, summary.queriesTotal),
              candidatesRecalled: summary.rawCount,
              canonicalUpserted: queuedCompanyCount ?? current.stages.l0Recall.canonicalUpserted,
              completedAt: current.stages.l0Recall.completedAt ?? nowIso,
            },
            l1ExtractFit: {
              ...current.stages.l1ExtractFit,
              total: queuedCompanyCount ?? current.stages.l1ExtractFit.total,
              status:
                current.stages.l1ExtractFit.status === 'running' ? stageOutcome : current.stages.l1ExtractFit.status,
              processed: evaluated, fitMatch: match, fitWeak: weak, fitMismatch: mismatch, timedOut, otherUnjudged, evidenceInsufficient,
              failed,
              completedAt: current.stages.l1ExtractFit.completedAt ?? nowIso,
            },
            l2TopKEnrich: {
              ...current.stages.l2TopKEnrich,
              status: childCompleted
                ? current.stages.l2TopKEnrich.status
                : lockedDelivery && args.summary.l2Selected === 0
                ? 'skipped'
                : asyncL2
                ? args.summary.l2Selected > 0
                  ? 'running'
                  : 'skipped'
                : current.stages.l2TopKEnrich.status === 'running'
                  ? stageOutcome
                  : current.stages.l2TopKEnrich.status,
              dispatchMode: asyncL2 ? 'async' : 'inline',
              ...(args.l2WorkflowId !== undefined && (!childCompleted || !current.stages.l2TopKEnrich.workflowId)
                ? { workflowId: args.l2WorkflowId }
                : {}),
              selected: Math.max(current.stages.l2TopKEnrich.selected, args.summary.l2Selected),
              enriched: useInlineTotals ? args.summary.l2Enriched : Math.max(current.stages.l2TopKEnrich.enriched, args.summary.l2Enriched),
              contactsFound: useInlineTotals ? args.summary.l2ContactsFound : Math.max(current.stages.l2TopKEnrich.contactsFound, args.summary.l2ContactsFound),
              watchesRegistered: useInlineTotals
                ? args.summary.watchesRegistered
                : Math.max(current.stages.l2TopKEnrich.watchesRegistered, args.summary.watchesRegistered),
              failed: childCompleted ? current.stages.l2TopKEnrich.failed : args.summary.l2Failed,
              completedAt: childPending ? null : current.stages.l2TopKEnrich.completedAt ?? nowIso,
            },
          },
        }));
        const l2 = nextProgress.stages.l2TopKEnrich;
        const finalStats: Record<string, unknown> = {
          ...nextStats,
          pipelineMode: 'streaming',
          queriesTotal: args.summary.queriesTotal,
          queriesSucceeded: summary.queriesCompleted,
          ...(args.summary.queriesSkippedForLease ? { skippedForLease: { queries: args.summary.queriesSkippedForLease } } : {}),
          ...(args.summary.queriesUpstreamUnavailable ? { upstreamUnavailable: { queries: args.summary.queriesUpstreamUnavailable } } : {}),
          ...(args.summary.queriesUnreplayable ? { unreplayableSkips: { queries: args.summary.queriesUnreplayable } } : {}),
          queriesFailed: args.summary.queriesFailed,
          rawCount: summary.rawCount,
          companies: nextProgress.stages.l0Recall.canonicalUpserted,
          canonicalCount: args.summary.canonicalCount,
          fitEvaluated: evaluated,
          fitFailed: failed,
          fitUnjudged: unjudged,
          fitEvidenceInsufficient: evidenceInsufficient,
          fitTimedOut: timedOut, fitOtherUnjudged: otherUnjudged, fitExcluded: excluded,
          domainLookup, domainLookupDegraded,
          fit: { evaluated, match, weak, mismatch },
          contactsEnriched: l2.enriched,
          contactsCreated: l2.contactsFound,
          watchesRegistered: l2.watchesRegistered,
          ...(args.failure ? { failure: args.failure } : {}),
        };
        await tx.discoveryRun.update({
          where: { id: args.runId },
          data: {
            status,
            completedAt: nowDate,
            stats: finalStats as unknown as Prisma.InputJsonValue,
            phases: mergeDiscoveryPhases(
              run.phases,
              childPending ? {} : { l2DoneAt: phases.l2DoneAt ?? nowIso },
            ) as Prisma.InputJsonValue,
          },
        });
        if (status === 'DONE' || status === 'PARTIAL') {
          await tx.discoveryQueryPlan.updateMany({
            where: { id: args.planId, status: 'READY' },
            data: { status: 'EXECUTED', version: { increment: 1 } },
          });
        }
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          type: 'run_finished',
          payload: {
            status, pipelineMode: 'streaming', ...summary,
            l1Processed: evaluated, l1Failed: failed, l1TimedOut: timedOut,
            l2Enriched: l2.enriched, l2ContactsFound: l2.contactsFound, l2Failed: l2.failed,
            watchesRegistered: l2.watchesRegistered,
          },
        });
        await writeSourceYieldLedger(tx, { workspaceId: args.workspaceId, runId: args.runId, streaming: true });
        await tx.outboxEvent.create({
          data: {
            workspaceId: args.workspaceId,
            eventType: 'DiscoveryRunCompleted',
            aggregateType: 'DiscoveryRun',
            aggregateId: args.runId,
            payload: {
              planId: args.planId,
              status,
              stats: projectDiscoveryCompletedStats(finalStats),
              ...(run.taskRef ? { taskRef: run.taskRef } : {}),
            } as Prisma.InputJsonValue,
          },
        });
        if (!protectedRun && evaluated > 0) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: args.workspaceId,
              eventType: 'QualifyRequested',
              aggregateType: 'ICP',
              aggregateId: args.icpId,
              payload: { runId: args.runId, source: 'discovery_streaming' },
            },
          });
        }
      });
      // Keep the existing activity contract and history. Release the run lock
      // and the connection before waiting so the original response can commit.
      // A timeout can retry this activity but cannot renew the claim's window.
      while (await finish() === 'pending') {
        const activity = currentActivityContext();
        if (!activity) throw protectedQueryPendingFailure();
        activity.heartbeat({ stage: 'await_query_receipt' });
        await activity.sleep(5_000);
      }
    },
  };

  return {
    ...activities,
    processStreamingL1Company: (args: Parameters<typeof activities.processStreamingL1Company>[0]) =>
      observeDiscoveryActivity(deps.prisma, {
        workspaceId: args.workspaceId, runId: args.runId, phase: 'l1', companyId: args.companyId,
        attempt: Context.current().info.attempt, activityId: Context.current().info.activityId,
      }, () => activities.processStreamingL1Company(args)),
    processStreamingL1MicroBatch: (args: Parameters<typeof activities.processStreamingL1MicroBatch>[0]) =>
      observeDiscoveryActivity(deps.prisma, {
        workspaceId: args.workspaceId, runId: args.runId, phase: 'l1',
        attempt: Context.current().info.attempt, activityId: Context.current().info.activityId,
      }, () => activities.processStreamingL1MicroBatch(args)),
    enrichStreamingTopKCompany: (args: Parameters<typeof activities.enrichStreamingTopKCompany>[0]) =>
      observeDiscoveryActivity(deps.prisma, {
        workspaceId: args.workspaceId, runId: args.runId, phase: 'contacts', companyId: args.companyId,
        attempt: Context.current().info.attempt, activityId: Context.current().info.activityId,
      }, () => activities.enrichStreamingTopKCompany(args)),
  };
}

export type StreamingDiscoveryActivities = ReturnType<typeof createStreamingDiscoveryActivities>;
