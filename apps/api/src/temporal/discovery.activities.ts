import { loadRunIcp, runAllowsExternal } from '../discovery/run-icp-snapshot';
import { confirmedEmployeeStop, employeeStopProjection } from '../discovery/employee-run-protection';
import { enforceSourceSuspensions } from '../discovery/public-source-policy';
import { representativeLeadWhere, REPRESENTATIVE_LEAD_SQL } from '../lead/lead-query-hygiene';
import type { DiscoveryDeliveryTarget } from '../discovery/delivery-target';
import { recordAcquisitionDeadline, withAcquisitionTarget } from '../runtime/acquisition-call-observation';
import { observeDiscoveryActivity } from './discovery-call-observations';
import { buyerSegment } from '../discovery/buyer-segments';
import { directProductTerms, productTopics, readProductIntent, withProductIntent } from '../discovery/product-intent';
import { canonicalDigest } from '../model-runtime/context-engine';
import { isDeepStrictEqual } from 'node:util';
import { discoveryControlFailure } from './discovery-control-failure';
import { encodeDiscoveryStageStop, encodeDiscoveryFitLimit, type DiscoveryStageStop } from './discovery-result-history';
import { TechnicalTaskLimitExceededError } from '../execution-limits/task-limits';
import { loadDiscoveryOperationContext } from './customer-command.repository';
import {
  currentActivityContext,
  throwIfActivityCancelled,
  withActivityHeartbeat,
} from './activity-heartbeat';
import { requireRunSeller } from '../discovery/discovery-crawl-subject';
import { ToolPolicyDenied } from '../tools/tool-policy-denied';
import { CUSTOMER_COMMAND_VERSION, type CustomerCommand } from './customer-command';
import type { ManufacturerNetworkExecutionSnapshot } from '../discovery/manufacturer-network-execution';
import { createHash, randomUUID } from 'node:crypto';
import { scopeRunProjectEvidence } from '../discovery/website-profile/run-project-page';
import { mergeRun2JudgedCompanyIds } from './discovery-run2-helpers';
import { persistEnrichmentCompanySignals } from '../signals/enrichment-signal-projection';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { PrismaService } from '../prisma/prisma.service';
import { ModelGateway } from '../model-gateway/model-gateway';
import { ExternalActionDeniedError, ProviderHttpError } from '../model-gateway/providers/provider-output-error';
import { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import {
  MAX_COMPANY_DISCOVERY_ADAPTERS,
  MAX_COMPANIES_HOUSE_REGISTRY_PROFILES_PER_RUN,
  CONTACT_DISCOVERY_COMPANY_CONCURRENCY,
  CONTACT_DISCOVERY_SOFT_DEADLINE_MS,
  MAX_CONTACT_DISCOVERY_COMPANIES,
  MAX_DISCOVERY_ENRICH_COMPANIES,
  MAX_DISCOVERY_FIT_COMPANIES,
  MAX_DISCOVERY_PLAN_QUERIES,
  MAX_DISCOVERY_PROFILE_COMPANIES,
  MAX_DISCOVERY_PROVIDER_RECORDS,
  MAX_DISCOVERY_SIGNAL_COMPANIES,
  MAX_DISCOVERY_WATCH_COMPANIES,
  MAX_RUN_EMAIL_PROBES_PER_COMPANY,
} from '../discovery/execution-envelope';
import { queryTaxonomyTerms, queryableIndustryNodes } from '../discovery/query-taxonomy-terms';
import { discoverRunContactsCore } from '../discovery/contact-discovery-core';
import { resolveRunPersonContactModelBudget } from '../discovery/page-person-contact-model-extractor';
import { guessEmailsForRunCompany } from '../discovery/contact-stage-email-guess';
import { parseConfiguredLawfulBasis, stampLawfulBasis } from '../discovery/compliance/email-verification-gate';
import { artifactSubjectSkipReason } from '../tools/artifact-subject-denial';
import {
  judgeFitCompany,
  loadIcpBrief,
  persistJudgmentRecordInTransaction,
  upsertLeadFit,
} from '../discovery/fit-judge';
import type { SkillResolver } from '../skills/skill-runtime';
import { AGENT_KEYS } from '../agents/agent-catalog';
import { AGENT_DECISION_TYPES } from '../agents/agent-runtime';
import { resolveAgentRound, type AgentRoundRuntime } from '../agents/agent-round';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  CompanyDiscoveryQuery,
  DiscoveryResult,
  EmailVerificationAdapter,
  EnrichmentResult,
  ExecutionContext,
  SourceClass,
} from '../discovery/provider-contract';
import { resumeQueryCoverage, resumeRawCompanies, type PendingRawSource } from './streaming-resume';
import { materializeRawCompanies } from '../discovery/materialize-raw-companies';
import { materializeRunDirectoryCardDetails } from '../discovery/directory-card-detail-materialize';
import {
  platformContactProjectionEnabled,
  projectRunPlatformContacts,
} from '../discovery/platform-contact-projection';
import {
  assertProductDiscoveryProvenance,
  isProductDiscoveryRawRecord,
} from '../discovery/evidence-license';
import { TaxonomyResolver, type TaxonomyResolveOptions } from '../discovery/taxonomy-resolver';
import { IntentProjectionService } from '../intent/intent-projection.service';
import { WEBSITE_WATCH_REGISTRATION_ENABLED } from '../intent/website-watch.service';
import {
  enqueueWebsiteWatchesViaOutbox,
  type WatchCompanyRow,
} from './website-watch-enqueue';
import { isPublicHttpTransportFailure } from '../adapters/guarded-http';
import {
  BudgetOperationReplayError,
} from '../tools/budget-store';
import { ExternalToolActionDeniedError, type ExecutionBroker } from '../tools/tool-contract';
import { ToolDurableResultProjectionError } from '../tools/tool-broker';
import { ModelDurableResultProjectionError } from '../model-gateway/router-model-gateway';
import {
  companyMayUseExternalProcessing,
} from '../discovery/company-suppression-gate';
import {
  commitCompanyEnrichmentResults,
  enrichmentHitSurvivesGovernance,
} from '../discovery/company-enrichment-commit';
import type { DiscoveryExecutionContext } from '../execution-limits/discovery-execution-context';
import {
  ExecutionControlError,
  isExecutionControlError,
} from '../execution-limits/execution-control-error';
import {
  applyDomainAckConsumerTransaction,
  applyDomainAckConsumerTransactions,
} from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import {
  governingPolicy,
  prepareRawSourceBatch,
  directoryRejectionClauses,
  rawSourceIngestLimits,
  reconcileRawSourceBatch,
  type RawSourceIngestLimits,
} from '../discovery/raw-source-ingestion';
import { directorySourcePolicyCheck } from '../discovery/directory-source-policy';
import { createDirectoryScanActivity } from '../discovery/directory-scan-activity';
import { persistPreparedRawSourceRecord } from '../discovery/raw-source-writer';
import { channelCatalogV4Proof } from '../discovery/channel-catalog-v4-proof';
import {
  buildDiscoveryCompanyResultLineage,
  declaresDiscoveryCompanyLineage,
  isDiscoveryCompanyLineageProviderKey,
} from '../discovery/company-discovery-lineage';
import { writeSourceYieldLedger } from '../evaluation/source-yield-ledger';
import {
  discoveryQueryKey,
  mergeDiscoveryQueryReceipt,
  parseDiscoveryQueryReceipt,
  readDiscoveryQueryReceipt,
  type DiscoveryQueryReceipt,
} from '../discovery/discovery-query-receipt';
import {
  countLoss, EXHAUSTION_REASONS, queryLossFromStats, recordProviderLoss,
  recordQuerySegment, recordSkippedQuery, sourceLoss, type ExhaustedQuery,
} from '../discovery/discovery-query-loss';
import { mergeDiscoveryQueryDiagnostics } from '../discovery/discovery-query-diagnostics';
import { recordStreamingL0QuerySettlement } from '../discovery/streaming/streaming-progress';
import {
  persistDirectoryPageAttempts, persistDiscoveryProviderResults, writeDirectoryPageAttempts, writeDiscoveryProviderResults,
  type RawResultDisposition,
} from '../discovery/discovery-provider-result-diagnostics';
import { directoryPageReceiptsEnabled, type DirectoryPageReceipt } from '../discovery/directory-page-receipts';
import { directoryCardEvidenceEnabled, directoryMemberContactAddressEnabled } from '../discovery/directory-card-evidence';
import { prepareDirectoryCardDetailBatch } from '../discovery/directory-card-contacts';
import { discoveryV3WatchdogReason, finalizeDiscoveryV3 } from '../discovery/discovery-v3-terminal';
import {
  finalizeDiscoveryRunStats,
  projectDiscoveryCompletedStats,
} from './discovery-run-final-stats';
import {
  DISCOVERY_QUERY_RECEIPT_MAX_ORDINAL,
  DISCOVERY_QUERY_RECEIPT_MODE,
} from '../discovery/discovery-query-receipt-contract';
import {
  sanitizeCanonicalCompanyAttributes,
} from '../discovery/canonical-company-attributes';
import {
  WEBSITE_PROFILE_PARSER_MARKER, WEBSITE_PROFILE_PARSER_VERSION, WEBSITE_PROFILE_PROVIDER_KEY,
  WebsiteProfileProvider,
  type WebsiteProfile,
} from '../discovery/providers/website-profile.provider';
import { readCompanyWebOrigins } from '../discovery/web-origin';
import {
  COMPANY_CONTACT_PARSER_MARKER,
  COMPANY_CONTACT_PARSER_VERSION,
  COMPANY_CONTACT_PROVIDER_KEY,
  CONTACT_PATH_ATTEMPT_MARKER,
  companyContactObservation,
  contactPathAttempt,
  contactPathAttemptCooling,
  contactPathBackfillCandidates,
  nextContactPathAttempt,
  persistCompanyContactPoints,
  recordContactPathAttempt,
  type ContactPathAttempt,
} from '../discovery/company-contact-points';
import {
  WEBSITE_PROFILE_CHANGE_REFRESH_MARKER,
  latestWebsiteChangeEvidenceAt,
} from '../discovery/website-change-evidence';
import { persistWebsiteProfileMarkerInTransaction } from '../discovery/run2/corroboration-enrichment';
import { targetCountryCodes } from '../discovery/search-localization';
import { normalizeDomain } from '../discovery/identity';
import { resolveGooglePlacesPlanBudget } from '../discovery/providers/google-places-grid';
import { resolveMaxGooglePlacesDiscoverQueries } from '../discovery/providers/google-places.provider';
import {
  buildGooglePlacesGridQueries,
  buildSearchQueries,
  resolveTargetCountryIso,
} from '../discovery/providers/public-web.provider';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import { isDiscoveryQuerySkipReason, type DiscoveryQuerySkipReason } from '../discovery/discovery-query-skip';
import { executionSources } from '../discovery/plan-source-coverage';
import { routeExecutionMarkets, type MarketRejection } from '../discovery/source-market-coverage';
import {
  sumModelExtractions,
  parseModelExtractions,
  type DiscoveryModelExtractions,
} from '../discovery/discovery-model-extractions';
import { settledModelFailureReason } from '../discovery/settled-model-failure';
import {
  planQuerySkipReason,
  planQuerySourceHints,
  type CompanyDiscoverySource,
} from '../discovery/plan-query-sources';
import type { DiscoveryRunStage } from './discovery.run-failure';
import { appendRunEvent, REGISTRY_PROFILE_RESERVED_EVENT } from '../discovery/run2/run-events';
import { withUpstreamUnavailableRetryDelay } from './upstream-unavailable-retry';
import {
  DISCOVERY_LEASE_UNIT_MS,
  startDiscoveryRunLease,
  UNBOUNDED_DISCOVERY_RUN_LEASE,
  upstreamWaitFitsLease,
  withLeaseAwareQueryRetryDelay,
  type DiscoveryRunLease,
  type DiscoveryRunLeaseReader,
} from './discovery-run-lease';

/** B3：stale-run 看门狗的行（list_stale_discovery_runs_v1 的映射结果）。 */
export interface StaleDiscoveryRunRow {
  workspaceId: string;
  runId: string;
  planId: string;
  icpId: string;
  createdAt: string;
}

export interface DiscoveryRunInput extends CustomerCommand {
  deliveryTarget?: DiscoveryDeliveryTarget;
  resumeRunId?: string;
  manufacturerNetworkExecution?: ManufacturerNetworkExecutionSnapshot;
  workspaceId: string;
  runId: string;
  planId: string;
  icpId: string;
  /**
   * M0③（Run 2.0）：快扫编排开关，由 relay 在启动时读部署开关写入。
   * 旧历史没有该字段（undefined）→ 走原编排；patch 守卫见 discovery.workflow.ts。
   */
  run2QuickScan?: boolean;
  /** M0⑥：影子对比（老路径主产出 + 新快扫判定对比，不物化名单）。 */
  run2Shadow?: boolean;
  /**
   * B1（L01，2026-11-08）：参与控制流的可调常量随启动输入记录，重放不受代码常量变更影响。
   * 新 run 由 relay 注入显式值；旧历史没有这些字段 → 工作流按冻结默认重放
   * （见 discovery.workflow-knobs.ts）。缺省值 20（设计 R3）。
   */
  run2PoolSearchFallbackThreshold?: number;
  /** 深挖父工作流同时推进的公司数（设计 R2/Q8），缺省 16。 */
  deepCompanyConcurrency?: number;
  /** 每批并发执行的计划查询数，缺省 2。 */
  discoveryQueryBatchSize?: number;
}

type DiscoveryActivityInput = Readonly<Partial<CustomerCommand> & {
  workspaceId: string;
  runId?: string;
  planId?: string;
  icpId?: string;
}>;

export interface PlanQuery {
  source_class: string;
  filters: Record<string, unknown>;
  keywords: string[];
  priority: number;
}

interface DiscoveryQueryExecutionResult {
  rawCount: number;
  quarantinedCount: number;
  rejectedCount: number;
  duplicateCount: number;
  costCents: number;
  provider: string | null;
  budgetTruncated: boolean;
  stopReason?: DiscoveryStageStop;
  queryReceipt?: DiscoveryQueryReceipt;
  /** BI-30: the query ran on no provider; the workflow counts the reason in the run's stats. */
  skipReason?: DiscoveryQuerySkipReason;
  /**
   * The query ran on no provider because the run's admission lease had no room left for it: it
   * ended with a zero receipt, and the workflow counts it in stats.skippedForLease. Never set
   * together with `skipReason`.
   */
  skippedForLease?: true;
  /**
   * Model extractions the providers made for this query and the ones they skipped after a
   * failed call. Absent when no provider called a model, and on a replay that ran no provider.
   */
  modelExtractions?: DiscoveryModelExtractions;
  /**
   * A provider of this query lost its operation to a replay the gateway refuses (settled or in
   * flight without a durable result): the query ended with a zero receipt for that provider,
   * and the workflow counts it. Absent when every provider answered.
   */
  unreplayable?: boolean;
  /**
   * Term normalization lost its model call (an operation that cannot be replayed, or an upstream
   * 5xx the gateway settled without a result): the providers ran this query on their built-in
   * vocabularies. The workflow counts it; the run's status is unchanged.
   */
  taxonomyFallback?: boolean;
  /**
   * No routed provider reads the resolved taxonomy, so normalization kept to the deterministic
   * alias lookup and called no model. The workflow counts it.
   */
  taxonomyModelSkipped?: boolean;
}

type TaxonomyOutcome = Readonly<{ fallback: boolean; modelSkipped: boolean }>;

interface QueryCompletion {
  skippedForLease?: true;
  skipReason?: DiscoveryQuerySkipReason;
  unreplayable?: true;
  taxonomyFallback?: true;
  taxonomyModelSkipped?: true;
  modelExtractions?: DiscoveryModelExtractions;
}

/** Pre-step-2 operations only recorded the receipt. New retries also recover the observed outcome. */
function readQueryCompletion(resultJson: Prisma.JsonValue): QueryCompletion | undefined {
  if (!resultJson || typeof resultJson !== 'object' || Array.isArray(resultJson) ||
      !Object.hasOwn(resultJson, 'completion')) return undefined;
  const value = resultJson.completion;
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidDiscoveryQueryReceiptIdentity();
  const flags = ['skippedForLease', 'unreplayable', 'taxonomyFallback', 'taxonomyModelSkipped'] as const;
  const completion: QueryCompletion = {};
  for (const flag of flags) {
    if (!Object.hasOwn(value, flag)) continue;
    if (value[flag] !== true) invalidDiscoveryQueryReceiptIdentity();
    completion[flag] = true;
  }
  if (value.skipReason !== undefined) {
    if (!isDiscoveryQuerySkipReason(value.skipReason) || completion.skippedForLease) invalidDiscoveryQueryReceiptIdentity();
    completion.skipReason = value.skipReason;
  }
  if (value.modelExtractions !== undefined) {
    const counts = parseModelExtractions(value.modelExtractions);
    if (!counts) invalidDiscoveryQueryReceiptIdentity();
    completion.modelExtractions = counts;
  }
  return completion;
}

class SourceDisabledBeforeDispatch extends Error {}

export async function assertProviderDispatch(
  tx: Prisma.TransactionClient, workspaceId: string, runId: string, key: string,
): Promise<void> {
  if (!await runAllowsExternal(tx, workspaceId, runId))
    throw discoveryControlFailure('DISCOVERY_EXECUTION_CONTEXT_INVALID');
  const provider = await tx.dataProvider.findUnique({ where: { key }, select: { status: true } });
  if (provider?.status !== 'ENABLED') throw new SourceDisabledBeforeDispatch('SOURCE_DISABLED');
}

type ProviderExecution = {
  key: string;
  r: DiscoveryResult;
  durableReceipts: Array<{ producerId: string; receipt: DurableExecutionReceipt }>;
};

// Some adapters turn a denied call into an empty result, or return records
// from an earlier page. A confirmed stop always leaves the query open. Keep
// real earlier records and charges, but never bill the empty fallback.
export function protectedProviderSettlement(
  dispatched: readonly PromiseSettledResult<ProviderExecution>[],
  stoppedInAdapter: ReadonlySet<number>,
) {
  const confirmed = dispatched.map((item, index) => item.status === 'fulfilled' &&
    (!stoppedInAdapter.has(index) || item.value.r.records.length > 0 || item.value.r.costCents > 0));
  return { pending: stoppedInAdapter.size > 0, confirmed };
}

/**
 * What a provider whose operation cannot be replayed contributes to a query: no records, no
 * cost and, for a provider with governed lineage, an empty lineage, so the query's receipt
 * lists the provider as routed with nothing to show. The calls the provider made before are on
 * the budget ledger; the run's stats count the query.
 */
function unreplayableProviderExecution(
  adapter: Readonly<{ key: string; companyResultLineage?: unknown }>,
): PromiseFulfilledResult<ProviderExecution> {
  const lineage =
    declaresDiscoveryCompanyLineage(adapter) && isDiscoveryCompanyLineageProviderKey(adapter.key)
      ? buildDiscoveryCompanyResultLineage({ providerKey: adapter.key, recordCount: 0, observations: [] })
      : undefined;
  return {
    status: 'fulfilled',
    value: {
      key: adapter.key,
      r: { records: [], costCents: 0, ...(lineage ? { lineage } : {}) },
      durableReceipts: [],
    },
  };
}

/**
 * BI-30: a governed query receipt lists every provider the query was routed
 * to, so an empty list on it means the query was skipped.
 */
function withReceiptSkip(
  result: DiscoveryQueryExecutionResult,
  reason: () => DiscoveryQuerySkipReason,
): DiscoveryQueryExecutionResult {
  return result.queryReceipt?.providers.length === 0
    ? { ...result, skipReason: reason() }
    : result;
}

/**
 * A replayed query result. A zero receipt replayed once the query deadline has passed is counted
 * as a lease stop: the deadline never comes back, so a receipt written then was one. The rare
 * exception is a source switched off whose zero receipt is replayed past the deadline (within one
 * attempt's start-to-close): it then counts as a lease stop, which can turn a run whose every
 * query was skipped from PARTIAL into FAILED.
 */
async function replayedQueryResult(
  result: DiscoveryQueryExecutionResult,
  reason: () => DiscoveryQuerySkipReason,
  lease: () => Promise<DiscoveryRunLease>,
): Promise<DiscoveryQueryExecutionResult> {
  if (result.queryReceipt?.providers.length !== 0) return result;
  // A failed lease read fails the attempt as it would on a fresh query, and the activity retries:
  // the replay answers from durable facts, so a later attempt returns the same receipt. Guessing the
  // label instead would misreport it (the BI-30 reason of a source that is on reads SOURCE_DISABLED).
  const pastQueryDeadline = !(await lease()).allows(DISCOVERY_LEASE_UNIT_MS.query);
  return pastQueryDeadline ? { ...result, skippedForLease: true } : withReceiptSkip(result, reason);
}

function invalidDiscoveryQueryReceiptIdentity(): never {
  throw ApplicationFailure.nonRetryable(
    'DISCOVERY_QUERY_RECEIPT_IDENTITY_INVALID',
    'DISCOVERY_QUERY_RECEIPT_IDENTITY_INVALID',
  );
}

function parseDiscoveryQueryReceiptIdentity(args: {
  queryReceiptMode?: unknown;
  planId?: unknown;
  queryOrdinal?: unknown;
}): Readonly<{ planId: string; queryOrdinal: number }> | null {
  const hasMode = args.queryReceiptMode !== undefined;
  const hasPlanId = args.planId !== undefined;
  const hasOrdinal = args.queryOrdinal !== undefined;
  if (!hasMode && !hasPlanId && !hasOrdinal) return null;
  if (
    args.queryReceiptMode !== DISCOVERY_QUERY_RECEIPT_MODE ||
    typeof args.planId !== 'string' ||
    !Number.isSafeInteger(args.queryOrdinal) ||
    Number(args.queryOrdinal) < 0 ||
    Number(args.queryOrdinal) > DISCOVERY_QUERY_RECEIPT_MAX_ORDINAL
  ) invalidDiscoveryQueryReceiptIdentity();
  return { planId: args.planId, queryOrdinal: Number(args.queryOrdinal) };
}

function discoveryQueryOperation(workspaceId: string, runId: string, operationKey: string) {
  return { workspaceId, producer: 'discovery.execute_query', subjectId: runId, attemptId: runId, operationKey };
}

interface LockedDiscoveryRunReceiptState {
  id: string;
  protected: boolean;
  plan_id: string;
  stats: unknown;
  status: string;
  task_ref: unknown;
  execution_contract_version?: number;
}

async function lockDiscoveryRunReceiptState(
  transaction: Prisma.TransactionClient,
  args: { runId: string; planId: string },
): Promise<LockedDiscoveryRunReceiptState> {
  // Registry reservations and the stale-run finalizer append events while
  // holding this lock. Event-only inserts need KEY SHARE on their parent run.
  const rows = await transaction.$queryRaw<LockedDiscoveryRunReceiptState[]>(
    Prisma.sql`SELECT id::text, plan_id::text, stats, status, task_ref, execution_contract_version,
        ${employeeStopProjection} AS protected
      FROM public.discovery_run r
      WHERE id = ${args.runId}::uuid AND workspace_id = public.current_workspace_id()
      FOR NO KEY UPDATE`,
  );
  const row = rows[0];
  if (!row || row.id !== args.runId || row.plan_id !== args.planId) {
    throw new Error('DISCOVERY_QUERY_RECEIPT_RUN_BINDING_INVALID');
  }
  return row;
}

/** The run lock serializes claims across queries, workers and activity retries. */
export async function reserveCompaniesHouseRegistryProfile(
  tx: Prisma.TransactionClient, scope: { workspaceId: string; runId: string; planId: string }, companyNumber: string,
): Promise<'reserved' | 'duplicate' | 'limit' | 'closed'> {
  const run = await lockDiscoveryRunReceiptState(tx, scope);
  if (run.protected || run.status !== 'RUNNING') return 'closed';
  const { workspaceId, runId } = scope;
  const claims = await tx.runEvent.findMany({
    where: { workspaceId, runId, type: REGISTRY_PROFILE_RESERVED_EVENT },
    select: { payload: true }, take: MAX_COMPANIES_HOUSE_REGISTRY_PROFILES_PER_RUN,
  });
  if (claims.some(({ payload }) => isPlainRecord(payload) && payload.companyNumber === companyNumber)) return 'duplicate';
  if (claims.length >= MAX_COMPANIES_HOUSE_REGISTRY_PROFILES_PER_RUN) return 'limit';
  await appendRunEvent(tx as never, { workspaceId, runId, type: REGISTRY_PROFILE_RESERVED_EVENT, payload: { companyNumber } });
  return 'reserved';
}

function executionResult(receipt: DiscoveryQueryReceipt): DiscoveryQueryExecutionResult {
  return {
    rawCount: receipt.accepted,
    quarantinedCount: receipt.quarantined,
    rejectedCount: receipt.rejected,
    duplicateCount: receipt.duplicate,
    costCents: receipt.costCents,
    provider: receipt.providers.join('+') || null,
    ...encodeDiscoveryStageStop(),
    queryReceipt: receipt,
  };
}

const DISCOVERY_RAW_INGEST_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

// The v2 ACK requires RUNNING, including when a cancellation or a heartbeat
// timeout has already released Temporal's activity slot. Check under the same
// run lock as claim/commit. A claim is not proof of a send. Its original DB
// timestamp bounds the wait even after a crash, retry or worker replacement.
export async function protectedQueryPending(
  tx: Prisma.TransactionClient, { workspaceId, runId }: { workspaceId: string; runId: string },
): Promise<boolean> {
  const windowMs = DISCOVERY_LEASE_UNIT_MS.query +
    DISCOVERY_RAW_INGEST_TX_OPTIONS.maxWait + DISCOVERY_RAW_INGEST_TX_OPTIONS.timeout;
  const [row] = await tx.$queryRaw<{ pending: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM public.execution_operation op
      WHERE op.workspace_id = ${workspaceId}::uuid AND op.workspace_id = public.current_workspace_id()
        AND op.producer = 'discovery.execute_query' AND op.subject_id = ${runId}::uuid
        AND op.attempt_id = ${runId}::uuid AND op.state = 'IN_FLIGHT'
        AND op.request_sha256 = op.operation_key
        AND op.created_at > statement_timestamp() - ${windowMs}::integer * interval '1 millisecond'
    ) AS pending`;
  return row?.pending !== false;
}

export function protectedQueryPendingFailure() {
  return ApplicationFailure.nonRetryable('DISCOVERY_PROTECTED_QUERY_PENDING', 'DISCOVERY_PROTECTED_QUERY_PENDING');
}

const DISCOVERY_CANONICALIZE_TRANSACTION_OPTIONS = Object.freeze({
  maxWait: 10_000,
  timeout: 90_000,
});

const PER_SOURCE_LIMIT = MAX_DISCOVERY_PROVIDER_RECORDS;
export const MAX_DISCOVERY_PROVIDER_ADAPTERS =
  MAX_COMPANY_DISCOVERY_ADAPTERS;
const ENRICH_LIMIT = MAX_DISCOVERY_ENRICH_COMPANIES; // 单 run 富集上限（护栏；GLEIF 限流）
export {
  MAX_DISCOVERY_FIT_COMPANIES,
  MAX_DISCOVERY_PLAN_QUERIES,
  MAX_DISCOVERY_PROVIDER_RECORDS,
};
const SIGNAL_ENRICH_LIMIT = MAX_DISCOVERY_SIGNAL_COMPANIES; // 信号富集慢（抓官网/sitemap），单 run 上限更小；配 30 分钟长活动
export const SIGNAL_TTL_MS = 7 * 24 * 3600 * 1000; // 信号时变 → 7 天 TTL 刷新（非 GLEIF/Wikidata 那种一次写死）

/** One company's signal receipts, by the enricher that read them, one per operation. */
export type SignalEnrichmentReceipts = ReadonlyMap<
  string,
  ReadonlyMap<string, { producerId: string; receipt: DurableExecutionReceipt }>
>;

/**
 * Writes one company's signal hits and acknowledges its receipts, in the caller's transaction.
 * Each hit commits in one batch with exactly the receipts its enricher read, under a key that
 * names the namespace it writes; every other receipt is acknowledged on its own with nothing to
 * apply. So a retried activity never batches a receipt it already acknowledged with a new one: a
 * miss may read one page more on its second attempt (a robots check that now passes), and a
 * committed hit carries `_ts`, so its enricher does not run again. A hit that governance would
 * empty writes no `_ts` and so would run again; it is handled as a miss. Returns the enricher
 * keys whose hit is in the database.
 */
export async function commitCompanySignals(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    companyId: string;
    hits: readonly { key: string; result: EnrichmentResult }[];
    receipts: SignalEnrichmentReceipts;
    signalTimestamp: Date;
  },
): Promise<string[]> {
  const committed: string[] = [];
  const writable = args.hits.filter((hit) => enrichmentHitSurvivesGovernance(hit, args.signalTimestamp));
  for (const hit of writable) {
    const result = await applyDomainAckConsumerTransactions({
      transaction: tx,
      acknowledgements: [...(args.receipts.get(hit.key)?.values() ?? [])].map(({ producerId, receipt }) => ({
        producerId,
        receipt,
        domainAckKey: `${args.companyId}:${receipt.operationId}:signal-enrichment:${hit.key}`,
        domainRevision: receipt.resultDigest,
      })),
      apply: (transaction) => commitCompanyEnrichmentResults(transaction, {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        hits: [hit],
        signalTimestamp: args.signalTimestamp,
      }),
      readback: async (transaction) => {
        const current = await transaction.canonicalCompany.findUnique({
          where: { id: args.companyId },
          select: { attributes: true },
        });
        return Object.hasOwn((current?.attributes ?? {}) as Record<string, unknown>, hit.key);
      },
    });
    if (result.value) committed.push(hit.key);
  }
  if (committed.length > 0) await persistEnrichmentCompanySignals(tx, { workspaceId: args.workspaceId, companyId: args.companyId, hits: writable, signalTimestamp: args.signalTimestamp });
  const hitKeys = new Set(writable.map((hit) => hit.key));
  const consumed = new Set<string>();
  for (const [enricherKey, receipts] of args.receipts) {
    if (hitKeys.has(enricherKey)) continue;
    for (const { producerId, receipt } of receipts.values()) {
      if (consumed.has(receipt.operationId)) continue;
      consumed.add(receipt.operationId);
      await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId,
        receipt,
        domainAckKey: `${args.companyId}:${receipt.operationId}:signal-enrichment`,
        domainRevision: receipt.resultDigest,
        apply: async () => undefined,
      });
    }
  }
  return committed;
}
const WATCH_REGISTER_LIMIT = MAX_DISCOVERY_WATCH_COMPANIES; // 单 run 自动注册网站监控上限（每家一次 sitemap 探测，慢）
const WEBSITE_PROFILE_TTL_MS = 30 * 24 * 3600 * 1000; // 官网画像较稳定：30 天内画像过的公司不重抓

/**
 * A per-company pass stops starting companies once this much wall-clock time has gone by and
 * hands the rest to the next activity, so a run's company count never decides whether the pass
 * fits its start-to-close timeout. The companies in progress still finish: for fit up to
 * FIT_CONCURRENCY judgments, each a structured answer of at most two gateway requests at the
 * 300-second ceiling (10 minutes), so 4 + 10 minutes stay inside modelActs' 15; for a website
 * profile two page fetches, a render and one model call (signalActs: 30 minutes).
 */
export const FIT_PASS_TIME_BOX_MS = 4 * 60_000;
/**
 * Fit judgments in flight at once. Fit was about half of a run's time when it judged one company
 * after another; company extraction already calls the same model five at a time.
 */
export const FIT_CONCURRENCY = 3;
export const PROFILE_PASS_TIME_BOX_MS = 15 * 60_000;
/** Enrichment runs on the 2-minute proxy; one company is at most four GLEIF reads of about a second. */
export const ENRICH_PASS_TIME_BOX_MS = 60_000;
const CONTINUATION_COMPANY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function invalidContinuation(): never {
  throw ApplicationFailure.nonRetryable(
    'DISCOVERY_STAGE_CONTINUATION_INVALID',
    'DISCOVERY_STAGE_CONTINUATION_INVALID',
  );
}

function isContinuationIndex(value: unknown, limit: number): boolean {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= limit;
}

/**
 * The best-effort per-company passes (website profile, signals, watches) and the query stage skip
 * an operation that cannot be replayed and count it instead of failing the run. Such an operation's
 * wire already ran and left no durable result (an artifact that could not be stored, a call settled
 * without a result), so it is never retried: retrying could pay twice.
 *
 * Two kinds share the error, told apart by `origin`:
 * - a remnant ('remnant') is found at reservation: an earlier attempt left the operation without a
 *   durable result. It says nothing about the upstream right now, so two in a row are just two
 *   such attempts, not an outage, and every one is counted like any other skip (the fit pass has
 *   always read them this way);
 * - a live fault ('live') is this attempt's own wire that ran and whose result could not be stored,
 *   projected or settled. That is a storage or ledger outage now, so the stage keeps its old
 *   two-in-a-row stop for it.
 * Whether the model upstream is healthy is judged by the control errors of the current attempt,
 * which wait and stop for the lease instead of failing the run.
 */
function isUnreplayableOperation(error: unknown): error is BudgetOperationReplayError {
  return error instanceof BudgetOperationReplayError;
}

/** A replay error found at reservation: a leftover of an earlier attempt, never evidence about now. */
function isReplayRemnant(error: unknown): boolean {
  return error instanceof BudgetOperationReplayError && error.origin === 'remnant';
}

/**
 * Term normalization refines a query; it is not the query's work. A provider without resolved
 * codes falls back to its built-in vocabulary (wikidata, openstreetmap) or never read them
 * (public_web, the registries). So a query whose normalization call is lost goes on without it
 * instead of ending with nothing (#643) or failing: the operation cannot be replayed (the call
 * ran and left no result; a retry finds it this way), or the upstream answered 5xx and the
 * gateway settled the operation without a result (seller #26, run 3e78eb4e: one 503 on the
 * first query, and every later query met the dead operation because the key was per run).
 * This is the one place a ProviderHttpError is absorbed; elsewhere it stays a control error,
 * since an outage usually hits every call of a run. A 4xx (credentials, quota, request) still
 * fails closed here too, as does every other control error.
 */
function isLostTaxonomyNormalization(error: unknown): boolean {
  return (
    isUnreplayableOperation(error) ||
    error instanceof ModelDurableResultProjectionError ||
    (error instanceof ProviderHttpError && error.status >= 500)
  );
}

/** ICP 品类上下文（只供模型判断相关品类，不进输出）。 */
export function icpProductContext(companyAttributes: unknown): string {
  const intent = readProductIntent(companyAttributes);
  if (intent.confirmed_products.length) return directProductTerms(intent).join(', ').slice(0, 600);
  const attributes = (companyAttributes ?? {}) as Record<string, unknown>;
  return [attributes.industry, attributes.sub_industry, attributes.product]
    .flat()
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(', ')
    .slice(0, 600);
}

/**
 * 画像在 30 天内、且（开关打开时）联系路径已按当前规则读过 → 这家不用再画像。
 * BI-14：开关打开时，30 天内的画像在联系路径按当前规则读过之前仍算过期（每家每个规则版本一次）。
 * E-68：收到晚于上次画像/上次变更重抓时间的官网变更证据时，立即打破 30 天新鲜期重抓一次。
 * E-98：确认官网变化晚于上次联系路径尝试时间时，联系路径同样允许立即重试一次。
 */
export function websiteProfileFreshAndCurrent(
  attributes: unknown, contactPaths: boolean, nowMs: number, opts?: { forceRefreshIfMissingVat?: boolean },
): boolean {
  const existing = ((attributes as Record<string, unknown> | null) ?? {})[WEBSITE_PROFILE_PROVIDER_KEY] as
    | {
        _ts?: string;
        vat_id?: string;
        [COMPANY_CONTACT_PARSER_MARKER]?: string;
        [WEBSITE_PROFILE_PARSER_MARKER]?: string;
        [WEBSITE_PROFILE_CHANGE_REFRESH_MARKER]?: string;
        [CONTACT_PATH_ATTEMPT_MARKER]?: string;
      }
    | undefined;
  const tsMs = existing?._ts ? Date.parse(existing._ts) : NaN;
  const changeRefreshMs = existing?.[WEBSITE_PROFILE_CHANGE_REFRESH_MARKER]
    ? Date.parse(existing[WEBSITE_PROFILE_CHANGE_REFRESH_MARKER]!)
    : NaN;
  const changedMs = latestWebsiteChangeEvidenceAt(attributes);
  const latestProfileObservedMs = Math.max(
    Number.isFinite(tsMs) ? tsMs : -Infinity,
    Number.isFinite(changeRefreshMs) ? changeRefreshMs : -Infinity,
  );
  const staleByWebsiteChange =
    changedMs !== null && (!Number.isFinite(latestProfileObservedMs) || changedMs > latestProfileObservedMs);
  const fresh = Number.isFinite(tsMs) && nowMs - tsMs < WEBSITE_PROFILE_TTL_MS && !staleByWebsiteChange;

  const parserMatches = existing?.[COMPANY_CONTACT_PARSER_MARKER] === COMPANY_CONTACT_PARSER_VERSION;
  const attemptMs = existing?.[CONTACT_PATH_ATTEMPT_MARKER]
    ? Date.parse(existing[CONTACT_PATH_ATTEMPT_MARKER]!)
    : NaN;
  const latestContactObservedMs = Math.max(
    Number.isFinite(attemptMs) ? attemptMs : -Infinity,
    parserMatches && Number.isFinite(tsMs) ? tsMs : -Infinity,
  );
  const contactStaleByWebsiteChange =
    contactPaths &&
    changedMs !== null &&
    (!Number.isFinite(latestContactObservedMs) || changedMs > latestContactObservedMs);
  const contactPathsCurrent = !contactPaths || (parserMatches && !contactStaleByWebsiteChange);
  const vatCurrent = !opts?.forceRefreshIfMissingVat || existing?.[WEBSITE_PROFILE_PARSER_MARKER] === WEBSITE_PROFILE_PARSER_VERSION || existing?.vat_id != null;
  return fresh && contactPathsCurrent && vatCurrent;
}

/** 官网画像 → 只含公司级事实的富集结果（命名空间 `website_profile`）。 */
export function websiteProfileEnrichment(profile: WebsiteProfile, fetchedAt: Date): EnrichmentResult {
  // 画像事实所在的页（有 Impressum 用 Impressum，否则首页）；A4：贸易角色、登记号、税号据此有来源 URL。
  const sourceUrl = profile.impressumUrl ?? profile.homepageUrl;
  const attributes = Object.fromEntries(
    Object.entries({
      trade_role: profile.tradeRole,
      trade_role_source: profile.tradeRoleSource,
      trade_role_confidence: profile.tradeRoleConfidence,
      own_manufacturing: profile.ownManufacturing,
      carried_brands: profile.carriedBrands.length
        ? profile.carriedBrands.map((brand) =>
            brand.country ? { name: brand.name, country: brand.country } : { name: brand.name })
        : null,
      carries_chinese_brand: profile.carriesChineseBrand,
      carries_foreign_brand: profile.carriesForeignBrand,
      legal_name: profile.legalName,
      register_key: profile.register?.key ?? null,
      vat_id: profile.vatId,
      registered_address: profile.registeredAddress,
      evidence: profile.evidence.length ? profile.evidence : null,
      project_evidence: profile.projectEvidence,
      source_url: sourceUrl,
    }).filter(([, value]) => value !== null && value !== undefined),
  );
  return {
    matched: true,
    confidence: profile.tradeRoleConfidence ?? 0.5,
    attributes,
    provenance: {
      sourceUrl,
      fetchedAt: fetchedAt.toISOString(),
      contentHash: createHash('sha256').update(JSON.stringify(attributes)).digest('hex'),
      parserVersion: 'website_profile/v1',
    },
    costCents: 0,
  };
}
/**
 * Attestation outcomes that only say the run's authority has ended. The
 * database raises them after its scope check and authority lookup, so the
 * authority belongs to this workspace. For a revoked or expired authority the
 * run's budget account is not checked; the write is still bound to the run and
 * plan ids under the workspace's row-level security.
 */


const DISCOVERY_DOMAIN_ACK_PRODUCERS = new Set([
  'companies_house.search', 'crawl4ai.fetch', 'crawl4ai.render', 'gleif.fetch',
  'http.get', 'inpi_rne.search', 'mapyourshow.fetch', 'openfda.search',
  'opencorporates.search',
  'osm.overpass', 'searxng.search', 'smtp.rcpt_probe', 'ted.search',
  'tradefair.algolia',
  'wikidata.entity', 'wikidata.sparql', 'discovery.extract_company',
  'discovery.extract_list', 'discovery.extract_directory_members', 'contact.find_decision_makers',
  'contact.read_image', 'registry.query',
  'deepseek.search', 'serper.search', 'brave.search', 'exa.search', 'google_places.search', 'google_places.discover',
  'channel_catalog.query', 'discovery.web_search_candidates', 'vies.check',
]);

/** Failure stages a run reaches only after canonicalization, with the fit stage started. */
const FIT_REACHED_FAILURE_STAGES: ReadonlySet<string> = new Set<DiscoveryRunStage>([
  // 看门狗收尾时无法知道 run 走到哪：交给 leads 的 fit 判定查询决定（有判定就请求评分）。
  'watchdog',
  'fit',
  'deep',
  'enrich',
  'signals',
  'contacts',
  'watches',
  'patentEnqueue',
  'finalize',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * This run's fit stage judged at least one company. finalizeRun uses it to request scoring
 * for a FAILED run.
 *
 * - Stats with `fit` (the normal end of a run, and a run recorded FAILED at finalize, which keeps
 *   the run's stats) answer alone: some verdict count is above zero.
 * - Stats without `fit` (the failure path) need a failure stage at or after fit, and then a fit
 *   verdict on a lead of this ICP for a company this run resolved: its accepted raw records →
 *   their company identity links → the leads. A fit pass that failed may have stored verdicts
 *   before it threw, so the lead rows are the record. Verdicts on companies this run never
 *   touched do not count.
 */
async function fitStageJudged(
  tx: Prisma.TransactionClient,
  run: { runId: string; icpId: string },
  stats: Record<string, unknown>,
): Promise<boolean> {
  if (Object.prototype.hasOwnProperty.call(stats, 'fit')) {
    const fit = stats.fit;
    return (
      isPlainRecord(fit) && Object.values(fit).some((count) => typeof count === 'number' && count > 0)
    );
  }
  const failure = stats.failure;
  if (
    !isPlainRecord(failure) ||
    typeof failure.stage !== 'string' ||
    !FIT_REACHED_FAILURE_STAGES.has(failure.stage)
  ) {
    return false;
  }
  const rawRecords = await tx.rawSourceRecord.findMany({
    where: { runId: run.runId, ingestStatus: 'ACCEPTED' },
    select: { id: true },
  });
  const links = rawRecords.length
    ? await tx.identityLink.findMany({
        where: { canonicalType: 'company', rawRecordId: { in: rawRecords.map((record) => record.id) } },
        select: { canonicalId: true },
      })
    : [];
  const companyIds = await mergeRun2JudgedCompanyIds(tx, run.runId, links.map((link) => link.canonicalId));
  if (!companyIds.length) return false;
  const judged = await tx.lead.findFirst({
    where: { AND: representativeLeadWhere(), icpId: run.icpId, canonicalCompanyId: { in: companyIds }, fitVerdict: { not: null } },
    select: { id: true },
  });
  return judged !== null;
}

/**
 * Discover 阶段活动（PRD 5.5 / 8.7 流水线）：
 * 计划 → Provider 调用 → Raw Zone 原样落地 → 归一 + 身份解析 → Canonical +
 * FieldEvidence + IdentityLink → Suppression 标记 → 成本入账。
 */
/**
 * 源侦察员回合的「未路由源及原因」：已注册（同 source_class）但本次查询没有路由到的源。
 * 优先级：租约停止 → 无受治理血缘 → 被停用 → hint 不可用 → hint 排除。
 */
export function sourceRouteRejections(input: {
  readonly registered: readonly CompanyDiscoverySource[];
  readonly sourceClass: SourceClass;
  readonly routedKeys: ReadonlySet<string>;
  readonly enabledKeys: ReadonlySet<string>;
  readonly hintsInvalid: boolean;
  readonly leaseStop: boolean;
}): Array<{ candidateRef: string; rejectReason: string; revivable: boolean }> {
  return input.registered
    .filter((source) => source.sourceClass === input.sourceClass)
    .filter((source) => !input.routedKeys.has(source.providerKey))
    .map((source) => ({
      candidateRef: source.providerKey,
      rejectReason: input.leaseStop
        ? 'LEASE_STOP'
        : !source.hasCompanyLineage
          ? 'SOURCE_LINEAGE_UNAVAILABLE'
          : !input.enabledKeys.has(source.providerKey)
            ? 'SOURCE_DISABLED'
            : input.hintsInvalid
              ? 'SOURCE_HINT_INVALID'
              : 'SOURCE_HINT_EXCLUDED',
      revivable: true,
    }));
}

function logRejectedDiscoveryProvider(reason: unknown): void {
  const detail = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  console.warn(`[discovery] executeQuery provider rejected (non-control): ${detail.slice(0, 240)}`);
}

export function createDiscoveryActivities(deps: {
  prisma: PrismaService;
  providers: DiscoveryProviderRegistry;
  gateway: ModelGateway;
  taxonomy?: TaxonomyResolver;
  /** S0 技能运行时：生产由 worker 注入 DB resolver；缺省为内置目录直通。 */
  skills?: SkillResolver;
  /** M2 步 9b：源侦察员角色（注册表 + 轨迹）。缺省不启用角色门与轨迹（测试/未接线保持旧行为）。 */
  agentRuntime?: AgentRoundRuntime;
  /** IntentProjectionService 的 sitemap 探测出网经此闸门（收口②）。 */
  broker?: ExecutionBroker;
  runtimeTelemetry?: RuntimeTelemetry;
  platformWriter?: PrismaClient;
  rawIngestLimits?: RawSourceIngestLimits;
  /** G3 5.4b website profile; defaults to the provider over `gateway` + `broker`. */
  websiteProfile?: Pick<WebsiteProfileProvider, 'profile'>;
  /** Wall clock for the per-company pass time boxes. */
  now?: () => number;
  /**
   * Reads the time left on the run's admission lease, so a stage stops while the run can still
   * finish PARTIAL (discovery-run-lease.ts). Without it nothing stops early.
   */
  runLease?: DiscoveryRunLeaseReader;
  sweepDiscoveryV3Gateway?: (signal: AbortSignal) => Promise<void>;
}) {
  const clock = deps.now ?? Date.now;
  /** Read once per activity, after its attest: the lease never changes once admitted. */
  const readRunLease = async (context: DiscoveryExecutionContext): Promise<DiscoveryRunLease> =>
    deps.runLease ? startDiscoveryRunLease(await deps.runLease(context), clock) : UNBOUNDED_DISCOVERY_RUN_LEASE;
  const requireRun = async (input: DiscoveryActivityInput) =>
    (await loadDiscoveryOperationContext(deps.prisma, input)).context;
  const authorizeCompanyExternalAction =
    (workspaceId: string, companyId: string, runId: string): (() => Promise<boolean>) =>
    () => deps.prisma.withWorkspace(workspaceId, async tx =>
      await runAllowsExternal(tx, workspaceId, runId) && companyMayUseExternalProcessing(tx, workspaceId, companyId));

  const activities = {
    async loadPlanQueries(args: DiscoveryActivityInput & { planId: string }): Promise<{ queries: PlanQuery[] }> {
      const { queries } = await loadDiscoveryOperationContext(deps.prisma, args);
      if (queries.length > MAX_DISCOVERY_PLAN_QUERIES) {
        throw ApplicationFailure.nonRetryable('DISCOVERY_PLAN_QUERY_LIMIT', 'DISCOVERY_PLAN_QUERY_LIMIT');
      }
      return { queries: (queries as unknown as PlanQuery[]).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)) };
    },

    /**
     * Waterfall 步骤 3：fan-out 调用该 source_class 下全部 ENABLED 且有受治理公司血缘的发现源（source_hint 可收窄），
     * raw 原样落地（幂等 by externalId）。
     * 网络调用（搜索/爬取/LLM）在事务外完成，结果才进事务持久化——避免长事务。
     */
    async executeQuery(args: DiscoveryActivityInput & {
      runId: string;
      queryReceiptMode?: string;
      planId?: string;
      queryOrdinal?: number;
      query: PlanQuery;
      /** The query before this one lost a provider to an unreplayable operation (workflow hand-off). */
      previousQueryUnreplayable?: boolean;
    }, activity: Context | null): Promise<DiscoveryQueryExecutionResult> {
      const queryDeadlineMs = clock() + (activity?.info.startToCloseTimeoutMs ?? DISCOVERY_LEASE_UNIT_MS.query);
      if (
        args.previousQueryUnreplayable !== undefined &&
        typeof args.previousQueryUnreplayable !== 'boolean'
      ) {
        invalidContinuation();
      }
      // M2 步 9b：源侦察员回合门——注册表缺失/平台停用即 fail-closed，未接线时保持旧行为。
      if (deps.agentRuntime) {
        await resolveAgentRound(deps.agentRuntime.agents, AGENT_KEYS.sourceScout, args.workspaceId);
      }
      const { context, queries, icpId, crawlCompanyProfileId } = await loadDiscoveryOperationContext(deps.prisma, args);
      const { subjectId, sourceVersion } = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const frozen = await loadRunIcp(tx, { workspaceId: args.workspaceId, icpId, runId: args.runId });
        return { subjectId: await requireRunSeller(tx, args.workspaceId, frozen.companyId, crawlCompanyProfileId),
          sourceVersion: frozen.sourceBindingVersion ?? 0 };
      });
      const receiptIdentity = parseDiscoveryQueryReceiptIdentity(args);
      if (!receiptIdentity) invalidDiscoveryQueryReceiptIdentity();
      const frozen = (queries as unknown as PlanQuery[]).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
      if (!isDeepStrictEqual(frozen[receiptIdentity.queryOrdinal], args.query)) {
        throw ApplicationFailure.nonRetryable('DISCOVERY_QUERY_COMMAND_MISMATCH', 'DISCOVERY_QUERY_COMMAND_MISMATCH');
      }
      const normalizedLineageQuery: PlanQuery = {
        source_class: args.query.source_class,
        filters: args.query.filters ?? {},
        keywords: args.query.keywords ?? [],
        priority: args.query.priority ?? 99,
      };
      // BI-30: why a query routed to no provider, judged against every registered source.
      let marketSkip: MarketRejection | undefined;
      const skipReason = (): DiscoveryQuerySkipReason =>
        marketSkip ?? planQuerySkipReason(args.query, deps.providers.companyDiscoverySources());
      const queryKey = discoveryQueryKey({
        runId: args.runId,
        planId: receiptIdentity.planId,
        queryOrdinal: receiptIdentity.queryOrdinal,
        query: normalizedLineageQuery,
      });
      const operation = discoveryQueryOperation(args.workspaceId, args.runId, queryKey);
      const admission = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const run = await lockDiscoveryRunReceiptState(tx, { runId: args.runId, planId: receiptIdentity.planId });
        const existing = await tx.executionOperation.findFirst({ where: operation });
        if (existing?.state === 'SUCCEEDED') {
          const receipt = readDiscoveryQueryReceipt(run.stats, queryKey);
          if (!receipt || existing.requestSha256 !== queryKey || existing.resultDigest !== canonicalDigest(receipt)) {
            throw new ExecutionControlError('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD');
          }
          return { receipt, completion: readQueryCompletion(existing.resultJson) };
        }
        // A committed result can be replayed. Neither an in-flight claim nor
        // an unstarted query can become a new attempt or an abandonment.
        if (run.protected) throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        if (existing) {
          throw ApplicationFailure.nonRetryable('DISCOVERY_QUERY_OPERATION_UNRESOLVED', 'DISCOVERY_QUERY_OPERATION_UNRESOLVED');
        }
        if (run.status !== 'RUNNING') {
          throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_NOT_ACTIVE', 'DISCOVERY_RUN_NOT_ACTIVE');
        }
        const claim = await tx.executionOperation.create({ data: { ...operation, requestSha256: queryKey } });
        return { claimId: claim.id };
      });
      if (admission.receipt) {
        const result = executionResult(admission.receipt);
        if (admission.completion) return { ...result, ...admission.completion };
        return replayedQueryResult(result, skipReason, () => readRunLease(context));
      }
      // 多源 fan-out：该 source_class 下**全部 ENABLED 且声明了受治理公司血缘的适配器**并行召回（蓝图集成点 1；
      // 血缘闸门：没有血缘的源即使 ENABLED 也不路由，否则 run 会卡在物化）。
      // 可选 source_hint 收窄到具体子源；否则全跑，统一进 raw → canonicalize 去重归并。
      // BI-30：先路由、再做词表归一。路由不到适配器的查询（数据源在规划后被停用、源没有受治理血缘，或旧计划
      // 里没有 provider 的 source_class）就此跳过：不调词表归一模型、不调 provider，照常落一条零回执
      // （物化准入要求每条计划查询都有回执），并把跳过原因交给工作流按原因计数，run 不因此失败。
      // A query the run's admission lease has no room for ends the same way, counted as a lease stop.
      const lease = await readRunLease(context);
      const leaseStop = !lease.allows(DISCOVERY_LEASE_UNIT_MS.query);
      if (leaseStop) recordAcquisitionDeadline('l0_lease');
      const sourceClass = args.query.source_class as SourceClass;
      const classAdapters = leaseStop
        ? []
        : await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            deps.providers.routeCompanyDiscovery(tx as never, sourceClass),
          );
      const segment = buyerSegment(args.query.filters?.buyer_segment);
      const marketRouting = await routeExecutionMarkets(
        deps.prisma, args.query.filters ?? {},
        executionSources(sourceVersion, args.query.filters, classAdapters),
      );
      const { adapters, rejected } = marketRouting;
      if (!adapters.length && rejected.size) {
        marketSkip = [...rejected.values()].includes('SOURCE_INVENTORY_UNKNOWN')
          ? 'SOURCE_INVENTORY_UNKNOWN' : 'SOURCE_MARKET_UNSUPPORTED';
      }
      if (adapters.length > MAX_DISCOVERY_PROVIDER_ADAPTERS) {
        throw discoveryControlFailure('DISCOVERY_PROVIDER_COUNT_LIMIT');
      }
      for (const adapter of adapters) {
        assertProductDiscoveryProvenance({ providerKey: adapter.key });
      }
      // M2 步 9b：源侦察员回合的选源决策（chosen=路由到的源；rejected=未路由源及原因）。
      // 与既有回执同源 at-least-once：同一 discriminator 重放不翻行（store 侧 ON CONFLICT）。
      const routeRejections = sourceRouteRejections({
        registered: deps.providers.companyDiscoverySources(), sourceClass,
        routedKeys: new Set(adapters.map(adapter => adapter.key)),
        enabledKeys: new Set(classAdapters.map(adapter => adapter.key)),
        hintsInvalid: planQuerySourceHints(args.query.filters) === null, leaseStop,
      }).map(row => ({ ...row, rejectReason: rejected.get(row.candidateRef) ?? row.rejectReason }));
      if (deps.agentRuntime) {
        const traceDiscriminator =
          queryKey ??
          `legacy:${createHash('sha256')
            .update(
              JSON.stringify({
                sourceClass,
                filters: args.query.filters ?? {},
                keywords: args.query.keywords ?? [],
                queryOrdinal: args.queryOrdinal ?? -1,
              }),
            )
            .digest('hex')
            .slice(0, 40)}`;
        await deps.agentRuntime.traces.record({
          workspaceId: args.workspaceId,
          runId: args.runId,
          stepType: 'discovery.query',
          agentKey: AGENT_KEYS.sourceScout,
          decisionType: AGENT_DECISION_TYPES.sourceRoute,
          discriminator: traceDiscriminator,
          chosenOption: {
            ...(segment ? { buyerSegment: segment } : {}),
            sourceClass,
            sources: adapters.map((adapter) => adapter.key),
          },
          reasonCode: leaseStop ? 'LEASE_STOP' : adapters.length === 0 ? skipReason() : null,
          rejectedCandidates: routeRejections,
        });
      }
      // 词表归一（docs/backend/vocab-taxonomy.md）：把 filters 里的行业/国家自由词（中/英/德）
      // 归一到规范节点，注入 resolved 码供会读它们的源精确路由。未接 resolver 或未命中时，
      // provider 回退到内置 vocab.ts。
      const productIntent = readProductIntent(args.query.filters);
      const providerQuery = withProductIntent(args.query, productIntent);
      const enriched: Record<string, unknown> = { ...providerQuery.filters };
      // A provider whose operation cannot be replayed (settled or in flight without a durable
      // result, the way a retry finds the call a broken attempt left behind) answers this query
      // with nothing instead of failing it: the query still ends with its receipt, which the
      // materialization admission requires for every plan query, and the workflow counts it.
      // A remnant (an earlier attempt's leftover) is absorbed exactly like any other skip. A live
      // fault is this attempt's own wire failing to store its result: the old two-in-a-row stop
      // stays for it, with the hand-off flag on the wire for older workflow histories. The flag
      // cannot tell the two kinds apart, so a live fault next to any flagged loss still stops.
      const lostOnReplay = (error: unknown): boolean => {
        // A tool whose result left its durable projection contract is settled without
        // a result and can never be replayed: the provider can only answer nothing.
        // It is a definite per-source skip (an upstream-answer event, not a ledger
        // fault), so it neither starts nor continues the two-in-a-row live rule —
        // without this branch a governed query would fail with a lineage-receipt
        // mismatch control error instead of ending this provider with a zero receipt.
        if (error instanceof ToolDurableResultProjectionError) return true;
        if (!isUnreplayableOperation(error)) return false;
        if (isReplayRemnant(error)) return true;
        if (args.previousQueryUnreplayable) throw error;
        return true;
      };
      // The model is worth calling only for a source that reads the resolved codes (wikidata,
      // openstreetmap); a query routed to public_web or the registries alone keeps the
      // deterministic alias lookup. The model operation is keyed per query, not per run, and a
      // lost call falls back to the providers' vocabularies (isLostTaxonomyNormalization).
      const taxonomyConsumed = adapters.some((adapter) => adapter.consumesResolvedTaxonomy === true);
      // Bounded per query: each unresolved term costs one taxonomy.normalize call.
      const { industryTerms, countryTerms } = queryTaxonomyTerms(productIntent.confirmed_products.length
        ? { ...enriched, industry: productTopics(productIntent), sub_industry: undefined }
        : enriched);
      const taxonomy = adapters.length > 0 ? deps.taxonomy?.forDiscovery(() =>
        deps.prisma.withWorkspace(context.workspaceId, tx =>
          runAllowsExternal(tx, context.workspaceId, context.runId))) : undefined;
      let taxonomyFallback = false;
      if (taxonomy) {
        const resolveOptions: TaxonomyResolveOptions = {
          workspaceId: args.workspaceId,
          runId: context.runId,
          ...(receiptIdentity && queryKey
            ? { correlationId: `${queryKey}:${receiptIdentity.queryOrdinal}` }
            : {}),
          ...(taxonomyConsumed ? {} : { allowLlm: false }),
        };
        try {
          const inds = await taxonomy.resolveMany('industry', industryTerms, resolveOptions);
          if (inds.length) {
            enriched._industryQids = queryableIndustryNodes(inds, undefined, industryTerms).map((n) => n.wikidataQid).filter(Boolean);
            enriched._osmTags = inds.flatMap((n) => n.osmTags ?? []);
            enriched._industryCodes = inds.map((n) => n.code);
          }
          for (const ct of countryTerms) {
            const c = await taxonomy.resolve('country', ct, resolveOptions);
            if (c?.wikidataQid) {
              enriched._countryQid = c.wikidataQid;
              enriched._countryCode = c.code;
              break;
            }
          }
        } catch (error) {
          // The terms resolved before the loss stay; the rest use the providers' vocabularies.
          // A 429 or a refused gateway connection is not absorbed: the next attempt waits for it,
          // or starts past the query deadline when the lease cannot hold the wait.
          if (!isLostTaxonomyNormalization(error)) throw withLeaseAwareQueryRetryDelay(error, lease);
          taxonomyFallback = true;
        }
      }
      // Counted only when there was a term the model could have been asked about.
      const taxonomyOutcome: TaxonomyOutcome = {
        fallback: taxonomyFallback,
        modelSkipped:
          taxonomy !== undefined && !taxonomyConsumed && industryTerms.length + countryTerms.length > 0,
      };
      const q: CompanyDiscoveryQuery = {
        sourceClass,
        filters: enriched,
        keywords: providerQuery.keywords ?? [],
        limit: PER_SOURCE_LIMIT,
      };
      // Source Registry（DAT-011）：SUSPENDED 的域名列入黑名单，适配器抓取前跳过。
      // source_policy 是无 RLS 的平台治理表（app_user 有 SELECT）→ 直接读。
      const routesDirectory = adapters.some(adapter => adapter.key === 'directory');
      const captureDirectoryCards = routesDirectory && directoryCardEvidenceEnabled();
      const captureDirectoryPages = routesDirectory && (captureDirectoryCards || directoryPageReceiptsEnabled());
      const directoryPages: DirectoryPageReceipt[] = [];
      const sourcePolicies = await deps.prisma.sourcePolicy.findMany({
        select: {
          id: true,
          domain: true,
          sourceType: true,
          retentionDays: true,
          accessMode: true,
          ...(captureDirectoryPages ? { crawlDelayMs: true } : {}),
          reviewStatus: true,
          allowedPurpose: true,
          updatedAt: true,
        },
      });
      // ── 事务外：各源真实发现（可能耗时数十秒），单源失败不影响其余 ──
      // 收口②：ExecutionContext 贯穿到 provider——LLM/工具出网按真租户/run 归属（灭伪 workspace）。
      const ctx: ExecutionContext = {
        workspaceId: args.workspaceId,
        runId: context.runId,
        correlationId: context.runId,
        discoveryExecutionVersion: CUSTOMER_COMMAND_VERSION,
        ...(subjectId
          ? {
              artifactSubject: {
                subjectType: 'company_profile' as const,
                subjectId,
              },
            }
          : {}),
      };
      const blockedDomains = !enforceSourceSuspensions() ? [] : sourcePolicies
        .filter((policy) => policy.reviewStatus === 'SUSPENDED')
        .map((policy) => policy.domain);
      // Search overlap between a plan's queries is heavy: a site found by an earlier source
      // (e.g. google_places) often shows up again in public_web or model_web_search, wasting
      // extraction/output slots on duplicates. Hand the adapters both same-provider externalIds
      // and cross-provider normalized domains already ACCEPTED in this run.
      const acceptedRecords = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        tx.rawSourceRecord.findMany({
          where: {
            runId: args.runId,
            ingestStatus: 'ACCEPTED',
          },
          select: { providerKey: true, externalId: true, payload: true },
        }),
      );
      const adapterKeys = new Set(adapters.map((a) => a.key));
      const knownExternalIds = [
        ...new Set(
          acceptedRecords
            .filter(
              (row) =>
                adapterKeys.has(row.providerKey) &&
                typeof row.externalId === 'string' &&
                row.externalId.length > 0,
            )
            .map((row) => row.externalId as string),
        ),
      ];
      const knownDomains = [
        ...new Set(
          acceptedRecords
            .map((row) => {
              const payload = row.payload;
              if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
              const rawDomain = (payload as Record<string, unknown>).domain;
              return typeof rawDomain === 'string' ? normalizeDomain(rawDomain) : null;
            })
            .filter((domain): domain is string => Boolean(domain)),
        ),
      ].sort();
      const needsPlacesBudget =
        !leaseStop && (adapterKeys.has('public_web') || adapterKeys.has('google_places'));
      const placesBudget = needsPlacesBudget
        ? await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
            const byClass = new Map<SourceClass, readonly { key: string }[]>();
            byClass.set(sourceClass, classAdapters);
            for (const sc of ['industry_data', 'public_intelligence'] as const) {
              if (!byClass.has(sc)) {
                byClass.set(sc, await deps.providers.routeCompanyDiscovery(tx as never, sc));
              }
            }
            return resolveGooglePlacesPlanBudget({
              frozenQueries: frozen,
              queryOrdinal: receiptIdentity.queryOrdinal,
              routedProvidersFor: (sc, filters) =>
                executionSources(sourceVersion, filters, byClass.get(sc as SourceClass) ?? []).map((adapter) => adapter.key),
              supplementaryPlacesCount: (ordinal) => {
                const planned = frozen[ordinal]!;
                const webQuery = withProductIntent({
                  sourceClass: planned.source_class as SourceClass,
                  filters: planned.filters ?? {},
                  keywords: planned.keywords ?? [],
                  limit: PER_SOURCE_LIMIT,
                }, readProductIntent(planned.filters));
                return buildGooglePlacesGridQueries(
                  buildSearchQueries(webQuery)[0] ?? '',
                  webQuery.filters.cities,
                  resolveTargetCountryIso(webQuery),
                ).length;
              },
              baseDiscoverCap: resolveMaxGooglePlacesDiscoverQueries(),
            });
          })
        : undefined;
      const directoryPolicyFor = (url: string) => {
        const hostname = URL.parse(url)?.hostname.replace(/^www\./u, '') ?? null;
        return governingPolicy({ host: hostname, hostname }, 'directory', undefined, sourcePolicies) as
          (typeof sourcePolicies)[number] | undefined;
      };
      const directoryAttempt = captureDirectoryPages ? {
        workspaceId: args.workspaceId, runId: args.runId, queryOrdinal: receiptIdentity.queryOrdinal,
        attemptId: randomUUID(),
      } : undefined;
      const retentionDaysForDirectory = (url: string) => directoryPolicyFor(url)?.retentionDays;
      const sourcePolicyCheck = directorySourcePolicyCheck(sourcePolicies);
      const remainingQueryMs = () => activity?.cancellationSignal.aborted
        ? 0 : Math.min(queryDeadlineMs - clock(), lease.slackMs());
      const scan = captureDirectoryCards && subjectId ? createDirectoryScanActivity({
        prisma: deps.prisma, workspaceId: args.workspaceId, runId: args.runId, operationId: admission.claimId,
        icpId, sellerProfileId: subjectId, query: q, policyFor: directoryPolicyFor,
        isApproved: url => sourcePolicyCheck(url).allowed, remainingMs: remainingQueryMs,
      }) : undefined;
      const persistPages = (dispositions?: readonly RawResultDisposition[]) => directoryAttempt
        ? persistDirectoryPageAttempts(deps.prisma, directoryAttempt, directoryPages, dispositions, retentionDaysForDirectory)
        : undefined;
      const stoppedBeforeSend = new Set<number>();
      const stoppedInAdapter = new Set<number>();
      const isEmployeeProtectionDenial = (index: number, error: unknown) => stoppedInAdapter.has(index) && (
        (error instanceof ToolPolicyDenied && error.reason === 'suppression_action_gate') ||
        error instanceof ExternalToolActionDeniedError || error instanceof ExternalActionDeniedError
      );
      const dispatched: PromiseSettledResult<ProviderExecution>[] = await Promise.allSettled(
        adapters.map((a, index) => withAcquisitionTarget({ source: a.key }, async () => {
          const companiesHouse = a.key === 'companies_house_registry';
          const seller = companiesHouse && subjectId ? await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            tx.companyProfile.findFirst({
              where: { id: subjectId, workspaceId: args.workspaceId, deletedAt: null },
              select: { industryCode: true },
            })) : null;
          const durableReceipts: Array<{
            producerId: string;
            receipt: DurableExecutionReceipt;
          }> = [];
          const authorizeExternalAction = () => deps.prisma.withWorkspace(args.workspaceId, async tx => {
            const allowed = await runAllowsExternal(tx, args.workspaceId, args.runId, a.key);
            if (!allowed && await confirmedEmployeeStop(tx, args.workspaceId, args.runId)) stoppedInAdapter.add(index);
            return allowed;
          });
          await deps.prisma.withWorkspace(args.workspaceId, async tx => {
            try {
              await assertProviderDispatch(tx, args.workspaceId, args.runId, a.key);
            } catch (error) {
              // At this point the adapter has definitely not been invoked.
              // Never apply this exception to an in-flight or unknown wire.
              if (error instanceof ApplicationFailure && error.type === 'DISCOVERY_EXECUTION_CONTEXT_INVALID' &&
                  await confirmedEmployeeStop(tx, args.workspaceId, args.runId)) stoppedBeforeSend.add(index);
              throw error;
            }
          });
          const r = await a.discoverCompanies(marketRouting.queryFor(a.key, q), {
            ...ctx, authorizeExternalAction,
            ...((a.key === 'directory' || a.key === 'model_web_search' || companiesHouse) && activity
              ? { signal: activity.cancellationSignal } : {}),
            onDurableReceipt: (producerId, receipt) => {
              if (!DISCOVERY_DOMAIN_ACK_PRODUCERS.has(producerId)) {
                throw new ExecutionControlError('DOMAIN_ACK_CONSUMER_BINDING_MISSING');
              }
              durableReceipts.push({ producerId, receipt });
            },
          }, {
            captureProviderResults: true,
            isEmployeeProtectionDenial: error => isEmployeeProtectionDenial(index, error),
            blockedDomains,
            knownExternalIds,
            knownDomains,
            ...(placesBudget && a.key === 'public_web'
              ? { skipSupplementaryGooglePlaces: placesBudget.skipSupplementaryGooglePlaces || (sourceVersion !== 1 && !planQuerySourceHints(args.query.filters)?.includes('google_places')) }
              : {}),
            ...(placesBudget && a.key === 'google_places'
              ? { maxGooglePlacesDiscoverQueries: placesBudget.maxDiscoverQueries }
              : {}),
            sourcePolicyCheck,
            ...(captureDirectoryPages && a.key === 'directory' ? {
              onDirectoryPageReceipt: (page: DirectoryPageReceipt) => directoryPages.push(page),
              directoryCrawlDelayMs: (url: string) => directoryPolicyFor(url)?.crawlDelayMs ?? 0,
              ...(scan ? { prepareAssociationDirectoryScan: scan.prepare } : {}),
            } : {}),
            remainingQueryMs,
            ...(companiesHouse ? {
              sellerIndustryCode: seller?.industryCode,
              reserveRegistryProfile: (companyNumber: string) =>
                deps.prisma.withWorkspace(args.workspaceId, (tx) => reserveCompaniesHouseRegistryProfile(tx,
                  { workspaceId: args.workspaceId, runId: args.runId, planId: receiptIdentity.planId }, companyNumber)),
            } : {}),
          });
          return { key: a.key, r, durableReceipts };
        })),
      );
      // Every provider has finished by now, so nothing is sent after a lost operation is seen.
      const lostProviders = dispatched.flatMap((result, index) =>
        result.status === 'rejected' && lostOnReplay(result.reason) ? [index] : [],
      );
      const unreplayable = lostProviders.length > 0;
      const settled: PromiseSettledResult<ProviderExecution>[] = dispatched.map((result, index) =>
        lostProviders.includes(index) ? unreplayableProviderExecution(adapters[index]!) : result,
      );
      const { pending, confirmed: confirmedProviders } = protectedProviderSettlement(dispatched, stoppedInAdapter);
      let stopped = pending;
      try {
        for (const [index, result] of settled.entries()) {
          if (result.status === 'rejected' && isExecutionControlError(result.reason)) {
            const error = result.reason;
            if (stoppedBeforeSend.has(index) && error instanceof ApplicationFailure &&
                error.type === 'DISCOVERY_EXECUTION_CONTEXT_INVALID') {
              stopped = true;
              continue;
            }
            // A later page can be denied with exactly the same error as the
            // first send. Keep the query unresolved in both cases. Only an
            // observed denial on this source may take this branch.
            if (isEmployeeProtectionDenial(index, error)) continue;
            // UNKNOWN physical-call/ACK state is a control failure: throw it and
            // never issue another provider wire from this Activity. An unavailable model
            // upstream makes the next attempt wait instead of retrying within seconds, or start
            // past the query deadline when the lease cannot hold the wait.
            throw withLeaseAwareQueryRetryDelay(result.reason, lease);
          }
          if (result.status !== 'fulfilled') {
            logRejectedDiscoveryProvider(result.reason);
            continue;
          }
          assertProductDiscoveryProvenance({ providerKey: result.value.key });
          for (const record of result.value.r.records) {
            assertProductDiscoveryProvenance({
              providerKey: result.value.key,
              license: record.license,
            });
          }
        }
        if (stopped && !confirmedProviders.some(Boolean)) {
          throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        }
      } catch (error) {
        await persistPages();
        throw error;
      }
      // Flag on, but the directory provider ran this whole query on the flag-off path
      // (some page fell short of card coverage): record it exactly like a flag-off query.
      const legacyDirectoryQuery = settled.some(item => item.status === 'fulfilled' && item.value.key === 'directory' &&
        item.value.r.directoryCardTraces === undefined);
      const directoryCards = captureDirectoryCards && !legacyDirectoryQuery;
      const captureDirectoryCardDetails = directoryCards && directoryMemberContactAddressEnabled();
      if (directoryCards && !pending) await scan?.stage();
      const modelExtractions = sumModelExtractions(
        settled.map((item) =>
          item.status === 'fulfilled' ? item.value.r.modelExtractions : undefined,
        ),
      );
      const captures: Parameters<typeof persistDiscoveryProviderResults>[2][number][] = [];
      const executionResultWithReceipt = await deps.prisma.withWorkspace(args.workspaceId, async (transaction) => {
        const lockedRun = await lockDiscoveryRunReceiptState(transaction, {
          runId: args.runId,
          planId: receiptIdentity.planId,
        });
        if (lockedRun.status !== 'RUNNING') {
          throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_NOT_ACTIVE', 'DISCOVERY_RUN_NOT_ACTIVE');
        }
        if (stopped && !lockedRun.protected) throw discoveryControlFailure('DISCOVERY_EXECUTION_CONTEXT_INVALID');
        // All query writers and abandonment take the run lock first.
        const liveClaim = await transaction.executionOperation.findFirst({
          where: { ...operation, id: admission.claimId, state: 'IN_FLIGHT', requestSha256: queryKey },
          select: { id: true },
        });
        if (!liveClaim) throw ApplicationFailure.nonRetryable('DISCOVERY_QUERY_CLAIM_CLOSED', 'DISCOVERY_QUERY_CLAIM_CLOSED');
        if (captureDirectoryCards) {
          await transaction.$executeRaw`SELECT set_config('app.directory_query_operation_id', ${admission.claimId}, true)`;
        }
        const loss = queryLossFromStats(isPlainRecord(lockedRun.stats) ? lockedRun.stats : {});
        recordQuerySegment(loss, receiptIdentity.queryOrdinal, args.query.filters);
        for (const rejection of routeRejections) {
          countLoss(sourceLoss(loss, sourceClass, rejection.candidateRef), 'skipped', rejection.rejectReason);
        }
        if (adapters.length === 0) recordSkippedQuery(loss, sourceClass, leaseStop ? 'LEASE_STOP' : skipReason());
        let directoryRecordCount = 0;
        let directoryDispositions: readonly RawResultDisposition[] | undefined;
        let totalCost = 0;
        let duplicateCount = 0;
        let acceptedCount = 0;
        let quarantinedCount = 0;
        let rejectedCount = 0;
        const providersObserved: string[] = [];
        const providersHit: string[] = [];
        const providerYields: Array<{
          providerKey: string; recordCount: number; costCents: number;
          acceptedRawRecordIds?: Array<string | null>;
        }> = [];
        for (const [index, item] of settled.entries()) {
          const row = sourceLoss(loss, sourceClass, adapters[index]!.key);
          // For an unresolved query only the original fulfilled responses
          // supply facts. No synthetic zero for a skipped or unknown source.
          if (pending && !confirmedProviders[index]) continue;
          if (item.status === 'rejected') {
            if (stoppedBeforeSend.has(index)) {
              countLoss(row, 'skipped', 'STREAMING_STOPPED');
              continue;
            }
            if (item.reason instanceof SourceDisabledBeforeDispatch) {
              countLoss(row, 'skipped', 'SOURCE_DISABLED');
              continue;
            }
            countLoss(row, 'skipped', item.reason instanceof ToolPolicyDenied ? 'TOOL_POLICY_DENIED' : 'PROVIDER_FAILED');
            // Control failures have already been rethrown. This source was routed but denied before dispatch.
            if (item.reason instanceof ToolPolicyDenied) {
              const providerKey = adapters[index]!.key;
              providersObserved.push(providerKey);
              providerYields.push({ providerKey, recordCount: 0, costCents: 0 });
            }
            continue;
          }
          const { key, r } = item.value;
          if (lostProviders.includes(index)) countLoss(row, 'skipped', 'PROVIDER_UNREPLAYABLE');
          else recordProviderLoss(row, r);
          providersObserved.push(key);
          if (r.records.length > 0) providersHit.push(key);
          const directoryDiagnostics = directoryCards && key === 'directory';
          const prepared = prepareRawSourceBatch({
            providerKey: key,
            records: r.records,
            policies: sourcePolicies,
            directoryDiagnostics,
            limits: deps.rawIngestLimits ?? rawSourceIngestLimits(),
          });
          await transaction.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`raw-source:${args.workspaceId}:${args.runId}:${key}`}, 0))`,
          );
          const existing = await transaction.rawSourceRecord.findMany({
            where: {
              runId: args.runId,
              providerKey: key,
              ingestVersion: 'raw-source/v2',
            },
            select: { id: true, externalId: true, ingestKey: true, payloadHash: true, payload: true, ingestStatus: true },
          });
          const reconciled = reconcileRawSourceBatch(prepared.rows, existing);
          const rawIdsByIngestKey = new Map<string, string>();
          const rawStatusByIngestKey = new Map<string, string>();
          const dispositions: RawResultDisposition[] = [];
          const acceptedRawRecordIds: Array<string | null> = [];
          const acceptedDispositionIndexes = new Set<number>();
          for (const [rowIndex, decision] of reconciled.decisions.entries()) {
            if ('duplicate' in decision) {
              duplicateCount += 1;
              const prior = decision.duplicate;
              const id = prior.id === 'pending' ? rawIdsByIngestKey.get(prior.ingestKey ?? '') : prior.id;
              const priorStatus = prior.id === 'pending'
                ? rawStatusByIngestKey.get(prior.ingestKey ?? '')
                : (prior as { ingestStatus?: string }).ingestStatus;
              if (directoryDiagnostics && !id) throw new ExecutionControlError('DIRECTORY_DUPLICATE_RAW_ID_REQUIRED');
              const drift = directoryDiagnostics && isPlainRecord(prior.payload) && prior.payload.reason === 'PROCESSING_KEY_DRIFT';
              const failedClauses = directoryDiagnostics
                ? drift ? directoryRejectionClauses('PROCESSING_KEY_DRIFT') : prepared.rows[rowIndex]?.failedClauses
                : undefined;
              dispositions.push({ rawRecordId: id ?? null, rawInserted: false, ruleCode: 'RAW_DUPLICATE', failedClauses });
              if (priorStatus === 'ACCEPTED' && !failedClauses?.length) {
                acceptedDispositionIndexes.add(rowIndex);
              }
              acceptedRawRecordIds.push(null);
              continue;
            }
            const { row } = decision;
            const receipt = await persistPreparedRawSourceRecord(
              transaction,
              {
                workspaceId: args.workspaceId,
                runId: args.runId,
                sourceEntityId: null,
                providerKey: key,
                sourceClass: q.sourceClass,
                row,
                ...(key === 'channel_catalog' ? {
                  channelCatalogProof: channelCatalogV4Proof(
                    admission.claimId, queryKey, receiptIdentity.queryOrdinal, r.records[rowIndex],
                  ),
                } : {}),
                costCents: 0,
              },
            );
            const effectiveStatus = receipt.ingestStatus;
            const effectiveDisposition = receipt.dispositionCode ?? row.dispositionCode;
            rawIdsByIngestKey.set(row.ingestKey, receipt.id);
            rawStatusByIngestKey.set(row.ingestKey, effectiveStatus);
            if (effectiveStatus === 'ACCEPTED') {
              acceptedDispositionIndexes.add(rowIndex);
            }
            dispositions.push({
              rawRecordId: receipt.id,
              rawInserted: receipt.inserted,
              ...(captureDirectoryPages && key === 'directory' ? { ingestStatus: effectiveStatus } : {}),
              ...(directoryDiagnostics && effectiveDisposition ? {
                failedClauses: effectiveDisposition === 'PROCESSING_KEY_DRIFT' || effectiveDisposition === 'RAW_SQL_VALIDATION_REJECTED'
                  ? directoryRejectionClauses(effectiveDisposition)
                  : row.failedClauses ?? directoryRejectionClauses(effectiveDisposition),
              } : {}),
              ruleCode: effectiveDisposition ?? (receipt.inserted ? null : 'RAW_DUPLICATE'),
              expiresAt: row.expiresAt,
            });
            acceptedRawRecordIds.push(receipt.inserted && effectiveStatus === 'ACCEPTED' ? receipt.id : null);
            if (!receipt.inserted) {
              duplicateCount += 1;
              continue;
            }
            if (effectiveStatus === 'ACCEPTED') {
              acceptedCount += 1;
            } else if (effectiveStatus === 'QUARANTINED') {
              quarantinedCount += 1;
            } else if (effectiveStatus === 'REJECTED') {
              rejectedCount += 1;
            }
          }
          totalCost += r.costCents;
          providerYields.push({ providerKey: key, recordCount: r.records.length, costCents: r.costCents, acceptedRawRecordIds });
          if (!lostProviders.includes(index)) {
            if (directoryDiagnostics && directoryAttempt) {
              directoryRecordCount = r.records.length;
              directoryDispositions = dispositions;
              const stagedCardDetails = captureDirectoryCardDetails
                ? await prepareDirectoryCardDetailBatch(transaction, {
                    workspaceId: args.workspaceId,
                    runId: args.runId,
                    operationId: admission.claimId,
                    records: r.records,
                    observations: r.resultCapture?.items,
                    traces: r.directoryCardTraces,
                    dispositions,
                    acceptedIndexes: acceptedDispositionIndexes,
                    pages: directoryPages,
                    sourceAllowed: url => Boolean(sourcePolicyCheck(url).allowed && directoryPolicyFor(url)),
                    retentionDaysFor: retentionDaysForDirectory,
                  })
                : [];
              await writeDiscoveryProviderResults(transaction, { ...directoryAttempt, sourceClass }, [{
                providerKey: key, result: r, dispositions,
                directoryEvidence: {
                  attemptId: directoryAttempt.attemptId,
                  pages: directoryPages,
                  sourcePolicyFor: url => sourcePolicyCheck(url).allowed ? directoryPolicyFor(url) : undefined,
                },
              }]);
              if (stagedCardDetails.length > 0) {
                await transaction.directoryCardDetail.createMany({ data: stagedCardDetails });
              }
            } else {
              captures.push({ providerKey: key, result: r, dispositions });
            }
          }
        }
        if (directoryCards && directoryAttempt) {
          await writeDirectoryPageAttempts(transaction, directoryAttempt, directoryPages,
            directoryDispositions, retentionDaysForDirectory);
        }
        const receipt = parseDiscoveryQueryReceipt({
          schemaVersion: 'discovery-query-receipt/v1',
          queryKey,
          queryOrdinal: receiptIdentity.queryOrdinal,
          sourceClass: q.sourceClass,
          providers: [...new Set(providersObserved)].sort(),
          accepted: acceptedCount,
          quarantined: quarantinedCount,
          rejected: rejectedCount,
          governanceDenied: quarantinedCount + rejectedCount,
          duplicate: duplicateCount,
          usageQuantity: acceptedCount,
          costCents: totalCost,
        });
        if (providerYields.length > 0) {
          await transaction.usageLedger.create({
            data: {
              workspaceId: args.workspaceId,
              resourceType: 'provider_call',
              quantity: receipt.usageQuantity,
              costUsd: totalCost / 100,
              refType: 'discovery_run',
              refId: args.runId,
              meta: {
                ...(pending ? { settlement: 'confirmed_providers_only' } : {}),
                queryKey: receipt.queryKey,
                queryOrdinal: receipt.queryOrdinal,
                sourceClass: receipt.sourceClass,
                providers: receipt.providers,
                providerYields,
                accepted: receipt.accepted,
                quarantined: receipt.quarantined,
                rejected: receipt.rejected,
                governanceDenied: receipt.governanceDenied,
                duplicate: receipt.duplicate,
                usageQuantity: receipt.usageQuantity,
              },
            },
          });
        }
        // Only this claim's original writer can enter this transaction.
        // Partial evidence and usage commit together. Leave IN_FLIGHT, the
        // per-query receipt, scan cursor and domain ACK untouched for review.
        if (pending) return null;
        const stats = mergeDiscoveryQueryDiagnostics(
          mergeDiscoveryQueryReceipt(lockedRun.stats, receipt),
          receipt,
          settled,
        );
        // mergeDiscoveryQueryReceipt enforces exactly one entry per frozen ordinal.
        const progressStats = recordStreamingL0QuerySettlement(
          stats, Object.keys(stats.perQuery as Record<string, unknown>).length, new Date().toISOString(),
        );
        await transaction.discoveryRun.update({
          where: { id: args.runId },
          data: { stats: { ...progressStats, queryLoss: loss } as unknown as Prisma.InputJsonValue },
        });
        const completion: QueryCompletion = {
          ...(leaseStop ? { skippedForLease: true } : receipt.providers.length === 0 ? { skipReason: skipReason() } : {}),
          ...(unreplayable ? { unreplayable: true } : {}),
          ...(taxonomyOutcome.fallback ? { taxonomyFallback: true } : {}),
          ...(taxonomyOutcome.modelSkipped ? { taxonomyModelSkipped: true } : {}),
          ...(modelExtractions ? { modelExtractions } : {}),
        };
        const detailCount = captureDirectoryCardDetails && directoryAttempt
          ? await transaction.directoryCardDetail.count({
              where: {
                workspaceId: args.workspaceId,
                runId: args.runId,
                directoryQueryOperationId: admission.claimId,
              },
            })
          : undefined;
        const digest = canonicalDigest(receipt);
        const confirmed = await transaction.executionOperation.updateMany({
          where: { ...operation, id: admission.claimId, state: 'IN_FLIGHT' },
          data: {
            state: 'SUCCEEDED',
            resultSchema: receipt.schemaVersion,
            resultDigest: digest,
            resultJson: {
              schema: receipt.schemaVersion, digest, completion: { ...completion }, receipt: { ...receipt, providers: [...receipt.providers] },
              ...(directoryCards && directoryAttempt ? {
                directoryEvidence: {
                  version: 1, attemptId: directoryAttempt.attemptId, recordCount: directoryRecordCount,
                  projectionCount: directoryPages.filter(page => page.listingProjection).length,
                  ...(detailCount !== undefined ? { detailVersion: '1', detailCount } : {}),
                },
              } : {}),
            },
          },
        });
        if (confirmed.count !== 1) throw new ExecutionControlError('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD');
        await transaction.$queryRaw`
          SELECT public.record_discovery_query_operation_ack_v2(${admission.claimId}::uuid)
        `;
        await scan?.confirm(transaction, directoryCards);
        return { ...executionResult(receipt), ...completion };
      }, DISCOVERY_RAW_INGEST_TX_OPTIONS).catch(async error => {
        if (captureDirectoryCards) {
          for (const page of directoryPages) {
            if (page.extractionMethod) page.batchFailure = 'before_raw_commit';
            if (captureDirectoryCardDetails && page.listingProjection) {
              for (const card of page.listingProjection.cards) delete card.detailDigest;
            }
          }
        }
        await persistPages();
        throw error;
      });
      if (!directoryCards) {
        await persistPages(captures.find(capture => capture.providerKey === 'directory')?.dispositions);
      }
      await persistDiscoveryProviderResults(deps.prisma, {
        workspaceId: args.workspaceId, runId: args.runId, queryOrdinal: receiptIdentity.queryOrdinal, sourceClass,
      }, captures);
      if (!executionResultWithReceipt) throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
      return executionResultWithReceipt;
    },

    /**
     * 归一 + 身份解析（PRD 8.8）+ 字段级 Evidence（8.10）+ Suppression 标记。
     * 幂等：canonical 按 dedupeKey upsert；identity_link 按 (canonical,raw) 去重。
     */
    async canonicalizeLegacyDiscoveryRun(args: DiscoveryActivityInput & {
      workspaceId: string;
      runId: string;
    }): Promise<{ companies: number; suppressed: number }> {
      await requireRun(args);
      const result = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        return materializeRawCompanies(tx, args);
      }, DISCOVERY_CANONICALIZE_TRANSACTION_OPTIONS);
      if (directoryMemberContactAddressEnabled()) {
        const activity = currentActivityContext();
        await materializeRunDirectoryCardDetails(deps.prisma, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          onCompanySettled: (done, total) => {
            throwIfActivityCancelled(activity, 'CANONICALIZE_DIRECTORY_DETAIL_CANCELLED');
            activity?.heartbeat({ stage: 'discovery.canonicalize.directory_card_details', done, total });
          },
        });
      }
      if (platformContactProjectionEnabled()) {
        const activity = currentActivityContext();
        await projectRunPlatformContacts(deps.prisma, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          onCompanySettled: (done, total) => {
            throwIfActivityCancelled(activity, 'CANONICALIZE_PLATFORM_CONTACTS_CANCELLED');
            activity?.heartbeat({ stage: 'discovery.canonicalize.platform_contacts', done, total });
          },
        });
      }
      return result;
    },

    /**
     * ICP 资格门（发现评测驱动，PRD 5.6 前置）：对本次 run 归一出的、尚未判定的
     * canonical 公司逐家跑四门判别（材质/角色/工艺/商业模式），写 **Lead(本 run ICP × 公司)** 的 fit_verdict。
     * 召回与资格分离——挖掘负责"是不是真公司"，这里负责"是不是该 ICP 的客户"。
     * 判定即 CandidateAssessment：发现候选就建 Lead 行（status=DISCOVERED、无 scores），评分阶段再填 scores。
     * fit 挂 Lead 而非 canonical —— 同 workspace 多 ICP 各自独立判，互不覆盖。网络调用在事务外，落库在事务内。
     */
    async qualifyFitForRun(
      args: DiscoveryActivityInput & {
        runId: string;
        icpId: string;
        /** Continue after this company in id order; absent on a run's first fit activity. */
        afterCompanyId?: string;
        /** The previous fit activity ended on a cut stream. */
        previousCallCut?: boolean;
      },
    ): Promise<{
      judged: number;
      verdicts: Record<string, number>;
      skippedForBudget: number;
      skippedForCountLimit: number;
      /** Companies whose judgment failed (an absorbed model failure); they lower the run status. */
      unjudged: number;
      /** The last company this activity reached once its time box ran out; null when none is left. */
      nextCompanyId: string | null;
      /** Carries the two-in-a-row rule for lost calls over to the next fit activity. */
      previousCallCut: boolean;
      /** Companies left unjudged because their operation could not be replayed (part of `unjudged`). */
      unreplayable: number;
      /** Companies left unjudged because the run's admission lease had no room for them; present only then. */
      skippedForLease?: number;
    }> {
      if (
        (args.afterCompanyId !== undefined &&
          (typeof args.afterCompanyId !== 'string' || !CONTINUATION_COMPANY_ID.test(args.afterCompanyId))) ||
        (args.previousCallCut !== undefined && typeof args.previousCallCut !== 'boolean')
      ) {
        invalidContinuation();
      }
      const context = await requireRun(args);
      // ICP 摘要 + 本 run 待判公司（事务内只读，快）
      const { icpBrief, companies } = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const icpBrief = await loadIcpBrief(tx, args.icpId, args.runId);
        const rawIds = (
          await tx.rawSourceRecord.findMany({
            where: {
              runId: args.runId,
              ingestStatus: 'ACCEPTED',
              ingestVersion: 'raw-source/v2',
            },
            select: { id: true, providerKey: true, payload: true },
          })
        ).filter(isProductDiscoveryRawRecord);
        const links = await tx.identityLink.findMany({
          where: {
            canonicalType: 'company',
            rawRecordId: { in: rawIds.map((r) => r.id) },
          },
          select: { canonicalId: true },
        });
        const ids = [...new Set(links.map((l) => l.canonicalId))];
        const companies = (
          await tx.canonicalCompany.findMany({
            // 尚无「本 run ICP」的已判 Lead（无 Lead 或该 Lead.fitVerdict 为 null）才判定——防重复判、
            // 且以 icpId 限定 → 别的 ICP 判过的公司在本 ICP 仍会被判（修「后判 ICP 判不了」的漏斗断流）。
            where: {
              id: { in: ids, ...(args.afterCompanyId === undefined ? {} : { gt: args.afterCompanyId }) },
              status: { not: 'SUPPRESSED' },
              NOT: {
                leads: {
                  some: { icpId: args.icpId, fitVerdict: { not: null } },
                },
              },
            },
            select: {
              id: true,
              name: true,
              domain: true,
              country: true,
              industry: true,
              attributes: true,
            },
            // The hand-off cursor walks companies in id order.
            orderBy: { id: 'asc' },
          })
        ).map((company) => ({
          ...company,
          // This path has no current-run project-page admission or fetch slot.
          attributes: scopeRunProjectEvidence(sanitizeCanonicalCompanyAttributes(company.attributes), undefined),
        }));
        return { icpBrief, companies };
      });
      if (companies.length > MAX_DISCOVERY_FIT_COMPANIES) {
        throw discoveryControlFailure('DISCOVERY_FIT_COMPANY_LIMIT');
      }

      const verdicts: Record<string, number> = {
        match: 0,
        weak: 0,
        mismatch: 0,
      };
      let judged = 0;
      let unjudged = 0;

      let skippedForCountLimit = 0;
      let unreplayable = 0;
      // The company before lost its fit call to a stream the gateway settled as cut short. A second
      // such company in a row (in id order) looks like an outage and stops the activity.
      let previousCallCut = args.previousCallCut ?? false;
      let nextCompanyId: string | null = null;
      let skippedForLease = 0;
      const lease = await readRunLease(context);

      // Up to FIT_CONCURRENCY judgments run at once. Each company's verdict is stored as soon as it
      // arrives, so a sibling's failure cannot lose it, and a retry, which lists only unjudged
      // companies, never judges it again. A judgment never rejects: its outcome is folded below.
      type FitOutcome =
        | { kind: 'not-allowed' }
        | { kind: 'judged'; verdict: string }
        | { kind: 'unusable' }
        | { kind: 'failed'; error: unknown };
      const judgeCompany = async (c: (typeof companies)[number]): Promise<FitOutcome> => {
        try {
          if (
            !(await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
              companyMayUseExternalProcessing(tx, args.workspaceId, c.id),
            ))
          ) {
            return { kind: 'not-allowed' };
          }
          const authorizeExternalAction = authorizeCompanyExternalAction(args.workspaceId, c.id, args.runId);
          const judgment = await judgeFitCompany(deps.gateway, args.workspaceId, icpBrief, c, {
            runId: context.runId,
            runtimeTelemetry: deps.runtimeTelemetry,
            authorizeExternalAction,
            skills: deps.skills,
          });
          if (!judgment) return { kind: 'unusable' };
          // P3 J03b：judgment_record（v2, shadow/enforce）与 Lead 投影同一事务；透传真实 discovery_run.id 供账本/precision@k 关联。
          await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
            await persistJudgmentRecordInTransaction(tx, args.icpId, judgment, args.runId);
            await upsertLeadFit(tx, args.workspaceId, args.icpId, c.id, judgment);
          });
          return { kind: 'judged', verdict: judgment.verdict };
        } catch (error) {
          return { kind: 'failed', error };
        }
      };

      // Outcomes are folded in id order once every company before them has settled, so the counts,
      // the two-in-a-row rule and the hand-off cursor read as if the companies ran one by one. The
      // first failure that stops the activity is kept, and the companies in flight finish before the
      // activity returns or fails, so a retry never meets a call that is still running. A failure
      // that settled behind a company still in flight may turn out to be that stop, so nothing new
      // starts while one waits to be folded: a fast-failing upstream cannot fill the pool again and
      // again while a slow judgment runs.
      let stop: { reason: 'failure'; error: unknown } | { reason: 'count_limit' | 'lease' } | undefined;
      let accounted = 0;
      // Failures folded after the stop: one company after another would never have called them.
      const leftOut: string[] = [];
      const fold = (outcome: FitOutcome): void => {
        if (outcome.kind === 'not-allowed') {
          accounted += 1;
          return;
        }
        if (outcome.kind === 'judged') {
          accounted += 1;
          previousCallCut = false;
          verdicts[outcome.verdict] += 1;
          judged += 1;
          return;
        }
        if (outcome.kind === 'unusable') {
          // 单家判别失败不影响其余，但要计数：编排层据此判 PARTIAL / FAILED，绝不静默漏判假 DONE。
          // An unusable answer is no sign the upstream recovered: a cut after it is still in a row.
          accounted += 1;
          unjudged += 1;
          return;
        }
        const err = outcome.error;
        // A retry finds the call an earlier attempt left without a durable result: it is never sent
        // again (D13), so that company stays unjudged, before a stop or after one. It says nothing
        // about the upstream (the companies an attempt had in flight when it failed or its worker
        // was lost come together), so it neither starts nor continues the two-in-a-row rule. The
        // price: a lasting outage fails fit only while companies are left that no attempt called;
        // on a short list every company ends up lost to replay and the run finishes PARTIAL.
        if (isUnreplayableOperation(err)) {
          accounted += 1;
          unjudged += 1;
          unreplayable += 1;
          return;
        }
        // After a stop, a failed company is left for whatever the stop means (a retry, or a count).
        if (stop !== undefined) {
          leftOut.push(err instanceof Error ? err.name : typeof err);
          return;
        }
        if (err instanceof TechnicalTaskLimitExceededError) {
          // Stop scheduling companies when the task's technical limit is reached.
          stop = { reason: 'count_limit' };
          return;
        }
        // A transport failure usually hits every company, so it stops the activity. A single cut
        // stream that the gateway settled without a result is the exception: retrying could only
        // replay it into BUDGET_OPERATION_REPLAY_UNAVAILABLE, so that company counts as unjudged.
        if (!previousCallCut && settledModelFailureReason(err) !== undefined) {
          accounted += 1;
          previousCallCut = true;
          unjudged += 1;
          return;
        }
        // An unavailable upstream makes the next attempt wait; when the lease cannot hold the wait
        // and one more judgment, the stage stops for the lease instead of failing.
        stop = upstreamWaitFitsLease(err, lease, DISCOVERY_LEASE_UNIT_MS.fit)
          ? { reason: 'failure', error: err }
          : { reason: 'lease' };
      };

      const inFlight = new Map<number, Promise<readonly [number, FitOutcome]>>();
      const settled = new Map<number, FitOutcome>();
      // Settled, not yet folded failures that may stop the activity (a lost replay never does).
      let pendingFailures = 0;
      const mayStop = (outcome: FitOutcome): boolean =>
        outcome.kind === 'failed' && !isUnreplayableOperation(outcome.error);
      let started = 0;
      let folded = 0;
      let handOff = false;
      // The first company the lease had no room for. The stop for the lease comes after the
      // companies before it are folded, so a stop one of them makes comes first, in id order.
      let leaseStopAt: number | undefined;
      const startedAt = clock();
      for (;;) {
        while (
          stop === undefined &&
          leaseStopAt === undefined &&
          pendingFailures === 0 &&
          !handOff &&
          inFlight.size < FIT_CONCURRENCY &&
          started < companies.length
        ) {
          // A company the lease has no room for ends the stage: the rest count as skipped for the
          // lease, nothing is handed on, and the run finishes PARTIAL.
          if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.fit)) {
            leaseStopAt = started;
            break;
          }
          // Hand the rest to the next activity rather than outrun this one's timeout; every
          // activity starts at least one company, so the run always moves forward.
          if (started > 0 && clock() - startedAt >= FIT_PASS_TIME_BOX_MS) {
            handOff = true;
            break;
          }
          const index = started;
          started += 1;
          inFlight.set(index, judgeCompany(companies[index]!).then((outcome) => [index, outcome] as const));
        }
        if (inFlight.size === 0) break;
        const [index, outcome] = await Promise.race(inFlight.values());
        inFlight.delete(index);
        settled.set(index, outcome);
        if (mayStop(outcome)) pendingFailures += 1;
        for (let ready = settled.get(folded); ready !== undefined; ready = settled.get(folded)) {
          settled.delete(folded);
          folded += 1;
          if (mayStop(ready)) pendingFailures -= 1;
          fold(ready);
        }
      }

      // Every company started has settled and been folded; the ones left are the companies never
      // started, and after a stop the ones whose failure the stop covers.
      if (stop === undefined && leaseStopAt !== undefined) stop = { reason: 'lease' };
      if (leftOut.length > 0) {
        console.warn(
          `[discovery] run ${args.runId} fit 已停下，之后落定的 ${leftOut.length} 家失败按停下处理：${leftOut.join(', ')}`,
        );
      }
      const left = companies.length - accounted;
      const stopped = stop as typeof stop;
      if (stopped?.reason === 'failure') throw withUpstreamUnavailableRetryDelay(stopped.error);
      if (stopped?.reason === 'count_limit') {
        skippedForCountLimit = left;
        console.warn(
          `[discovery] run ${args.runId} fit 达到技术上限，跳过余下 ${skippedForCountLimit} 家（进 stats，不会自动补判）`,
        );
      } else if (stopped?.reason === 'lease') {
        skippedForLease = left;
      } else if (handOff) {
        nextCompanyId = companies[started - 1]!.id;
      }
      return {
        judged,
        verdicts,
        ...encodeDiscoveryFitLimit(skippedForCountLimit),
        unjudged,
        nextCompanyId,
        previousCallCut,
        unreplayable,
        ...(skippedForLease > 0 ? { skippedForLease } : {}),
      };
    },

    /**
     * 富集（Waterfall 富化段，PRD 7.4.7/7.4.8）：只对通过 ICP 资格门的高价值公司
     * （fitVerdict=match）补结构化事实 —— 多个富集源**互补并跑**：
     *   GLEIF = 法律身份（LEI/法人形式/母子关系）；Wikidata = 商业事实（行业/产品/财务/官网）。
     * 「贵操作只给会跟进的线索」；各源零成本但受限流，故限量。
     * 幂等：按 enricher key 命名空间存 attributes，已有该源命名空间则跳过（重跑不重复写证据）。
     * 网络调用在事务外，每家命中后单独落库（attributes 命名空间合并 + 逐字段 field_evidence）。
     */
    async enrichRun(
      args: DiscoveryActivityInput & {
        runId: string;
        icpId: string;
        /** Continue at this position of the run's enrichment list; absent on the first enrich activity. */
        startIndex?: number;
      },
    ): Promise<{
      enriched: number;
      matched: number;
      provider: string | null;
      budgetTruncated: boolean;
      stopReason?: DiscoveryStageStop;
      /** Where the next enrich activity continues once this one's time box ran out; null when none is left. */
      nextIndex: number | null;
      /** Companies left unenriched because the run's admission lease had no room for them; present only then. */
      skippedForLease?: number;
    }> {
      if (args.startIndex !== undefined && !isContinuationIndex(args.startIndex, ENRICH_LIMIT)) {
        invalidContinuation();
      }
      const context = await requireRun(args);
      const enrichers = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        deps.providers.routeEnrichment(tx as never),
      );
      if (!enrichers.length)
        return {
          enriched: 0,
          matched: 0,
          provider: null,
          ...encodeDiscoveryStageStop(),
          nextIndex: null,
        };

      // 本 run 归一出、且过了本 run ICP 资格门（Lead.fitVerdict='match'）的公司
      const companies = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const rawIds = (
          await tx.rawSourceRecord.findMany({
            where: {
              runId: args.runId,
              ingestStatus: 'ACCEPTED',
              ingestVersion: 'raw-source/v2',
            },
            select: { id: true, providerKey: true, payload: true },
          })
        ).filter(isProductDiscoveryRawRecord);
        const links = await tx.identityLink.findMany({
          where: {
            canonicalType: 'company',
            rawRecordId: { in: rawIds.map((r) => r.id) },
          },
          select: { canonicalId: true },
        });
        const ids = [...new Set(links.map((l) => l.canonicalId))];
        return tx.canonicalCompany.findMany({
          where: {
            id: { in: ids },
            status: { not: 'SUPPRESSED' },
            leads: { some: { icpId: args.icpId, fitVerdict: 'match', AND: representativeLeadWhere() } },
          },
          select: {
            id: true,
            name: true,
            domain: true,
            country: true,
            region: true,
            attributes: true,
          },
          // A total order, so every enrich activity of the run sees the same list behind its index.
          orderBy: { id: 'asc' },
          take: ENRICH_LIMIT,
        });
      });

      const providersHit = new Set<string>();
      let enriched = 0;
      let matched = 0;
      const startIndex = args.startIndex ?? 0;
      let nextIndex: number | null = null;
      let skippedForLease = 0;
      // The companies from `from` on that an enricher still has to read (each skips the ones it did).
      const unenrichedCompanies = (from: number): number =>
        companies.slice(from).filter((company) => {
          const existing = ((company.attributes as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
          return enrichers.some((enricher) => !existing[enricher.key]);
        }).length;
      const lease = await readRunLease(context);
      const startedAt = clock();
      for (let i = startIndex; i < companies.length; i++) {
        // A company the lease has no room for ends the stage (see qualifyFitForRun).
        if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.enrich)) {
          skippedForLease = unenrichedCompanies(i);
          break;
        }
        // Hand the rest to the next activity rather than outrun this one's timeout.
        if (i > startIndex && clock() - startedAt >= ENRICH_PASS_TIME_BOX_MS) {
          nextIndex = i;
          break;
        }
        const c = companies[i];
        const durableReceipts: Array<{
          producerId: string;
          receipt: DurableExecutionReceipt;
        }> = [];
        const captureEnrichmentReceipt = (
          producerId: string,
          receipt: DurableExecutionReceipt,
        ): void => {
          durableReceipts.push({ producerId, receipt });
        };
        const ctx: ExecutionContext = {
          workspaceId: args.workspaceId,
          runId: context.runId,
          correlationId: context.runId,
          authorizeExternalAction: authorizeCompanyExternalAction(args.workspaceId, c.id, args.runId),
          onDurableReceipt: captureEnrichmentReceipt,
        };
        const existing = ((c.attributes as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
        // 所有 enricher 互补并跑；已有该源命名空间的跳过（幂等）
        const hits: { key: string; result: EnrichmentResult }[] = [];
        for (const e of enrichers) {
          if (existing[e.key]) continue; // 该源已富集过 → 跳过（重跑不重复写）
          if (
            !(await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
              companyMayUseExternalProcessing(tx, args.workspaceId, c.id),
            ))
          )
            break;
          try {
            const r = await e.enrichCompany(
              {
                name: c.name,
                domain: c.domain ?? undefined,
                country: c.country ?? undefined,
                region: c.region ?? undefined,
                webOrigins: readCompanyWebOrigins(c.attributes),
              },
              ctx,
            );
            if (r.matched) hits.push({ key: e.key, result: r });
          } catch (error) {
            if (isExecutionControlError(error)) throw error;
            // 单富集源失败不影响其余
          }
        }
        enriched += 1;
        if (!hits.length && !durableReceipts.length) continue;
        const committed = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
          const result = await applyDomainAckConsumerTransactions({
            transaction: tx,
            acknowledgements: durableReceipts.map(({ producerId, receipt }) => ({
              producerId,
              receipt,
              domainAckKey: `${c.id}:${receipt.operationId}:enrichment`,
              domainRevision: receipt.resultDigest,
            })),
            apply: (transaction) => hits.length
              ? commitCompanyEnrichmentResults(transaction, {
                  workspaceId: args.workspaceId,
                  companyId: c.id,
                  hits,
                  status: 'ENRICHED',
                })
              : Promise.resolve(false),
            readback: async (transaction) => {
              const current = await transaction.canonicalCompany.findUnique({
                where: { id: c.id },
                select: { attributes: true },
              });
              const attributes = (current?.attributes ?? {}) as Record<string, unknown>;
              return hits.some((hit) => Object.hasOwn(attributes, hit.key));
            },
          });
          return result.value;
        });
        if (!committed) continue;
        matched += 1;
        hits.forEach((h) => providersHit.add(h.key));
      }
      return {
        enriched,
        matched,
        provider: providersHit.size ? [...providersHit].join('+') : null,
        ...encodeDiscoveryStageStop(),
        nextIndex,
        ...(skippedForLease > 0 ? { skippedForLease } : {}),
      };
    },

    /**
     * 官网画像（G3 5.4b，归一之后、Fit 之前）：以已建档公司为主体抓首页与 Impressum，
     * 得出贸易角色、在售品牌、登记号/税号等公司级事实，写入 `website_profile` 命名空间供 Fit 使用。
     *  - kill-switch：data_provider `website_profile` 非 ENABLED → 整段不出网。
     *  - 上限 MAX_DISCOVERY_PROFILE_COMPANIES；30 天内画像过的公司不重抓。
     *  - 主体被拒（tombstone/SUPPRESSED/失效）→ 只跳过这家，计入 skippedSubjects；控制错误让 run 失败。
     *  - BI-14 联系路径：开关 `company_contact`（种子 DISABLED）为 ENABLED 时，画像顺带从首页链接里找联系页、
     *    Impressum、供应商页、公司 LinkedIn 与 X，并渲染联系页（每家至多 1 页）看有没有联系表单；在同一事务里
     *    经禁联闸门写 company_contact_point。开关关闭时不渲染、不写点。画像在 30 天内、但还没用当前规则读过
     *    联系路径的公司，开关打开后会重画像一次。
     *  - 补联系路径（评分规则 v3）：开关打开、且本 run 的公司没用完画像配额时，用余量读工作区里还没按当前规则
     *    读过联系路径的公司（contactPathBackfillCandidates），不必等新 run 再找到它们；计入 `backfilled`
     *   （profiled / matched / unclassified 只计本 run 的公司）。配额、时间盒与续接下标对本 run 公司 + 补读公司的
     *    合并列表一体生效。
     *  - 尝试水位（W5-f）：开关打开时每次尝试都在 website_profile 记 `_contact_attempt_at`（无论结果）；补读候选
     *    从未尝试的优先、再按上次尝试时间升序，run 创建前 7 天内尝试过的不入选；补读每家前重读一次，别的 run
     *    刚尝试过的跳过。
     */
    async profileWebsitesForRun(
      args: DiscoveryActivityInput & {
        runId: string;
        icpId: string;
        /** Continue at this position of the run's profile list; absent on the first profile activity. */
        startIndex?: number;
        /** The previous profile activity ended on a company it skipped as unreplayable. */
        previousUnreplayable?: boolean;
      },
    ): Promise<{
      profiled: number;
      matched: number;
      skippedSubjects: number;
      budgetTruncated: boolean;
      stopReason?: DiscoveryStageStop;
      /** Profiles without a trade role: rules were not decisive and the model gave no verdict. */
      unclassified: number;
      /** Where the next profile activity continues once this one's time box ran out; null when none is left. */
      nextIndex: number | null;
      /** Companies skipped because an operation could not be replayed. */
      unreplayable: number;
      /**
       * Whether this pass ended on a company it skipped as unreplayable. Kept on the wire for older
       * workflow histories; it no longer decides anything (a remnant is absorbed like any skip).
       */
      previousUnreplayable: boolean;
      /** Workspace companies outside the run profiled with the quota the run's own companies left (contact-path backfill). */
      backfilled: number;
      /**
       * The run's own companies left unprofiled because the admission lease had no room for them
       * (backfill companies are not counted); present only then.
       */
      skippedForLease?: number;
    }> {
      if (
        (args.startIndex !== undefined && !isContinuationIndex(args.startIndex, MAX_DISCOVERY_PROFILE_COMPANIES)) ||
        (args.previousUnreplayable !== undefined && typeof args.previousUnreplayable !== 'boolean')
      ) {
        invalidContinuation();
      }
      const context = await requireRun(args);
      const idle = {
        profiled: 0,
        matched: 0,
        skippedSubjects: 0,
        ...encodeDiscoveryStageStop(),
        unclassified: 0,
        nextIndex: null,
        unreplayable: 0,
        previousUnreplayable: args.previousUnreplayable ?? false,
        backfilled: 0,
      };
      const setup = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const source = await tx.dataProvider.findUnique({
          where: { key: WEBSITE_PROFILE_PROVIDER_KEY },
          select: { status: true },
        });
        if (source?.status !== 'ENABLED') return null;
        // BI-14: the contact paths ride on the same profile behind their own switch (seeded DISABLED).
        const contactSource = await tx.dataProvider.findUnique({
          where: { key: COMPANY_CONTACT_PROVIDER_KEY },
          select: { status: true },
        });
        const icp = await loadRunIcp(tx, args);
        const rawIds = (
          await tx.rawSourceRecord.findMany({
            where: { runId: args.runId, ingestStatus: 'ACCEPTED', ingestVersion: 'raw-source/v2' },
            select: { id: true, providerKey: true, payload: true },
          })
        ).filter(isProductDiscoveryRawRecord);
        const links = await tx.identityLink.findMany({
          where: { canonicalType: 'company', rawRecordId: { in: rawIds.map((r) => r.id) } },
          select: { canonicalId: true },
        });
        const runCompanies = await tx.canonicalCompany.findMany({
          where: {
            id: { in: [...new Set(links.map((l) => l.canonicalId))] },
            status: { not: 'SUPPRESSED' },
            domain: { not: null },
          },
          select: { id: true, name: true, domain: true, country: true, attributes: true },
          // A total order, so every profile activity of the run sees the same list behind its index.
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: MAX_DISCOVERY_PROFILE_COMPANIES,
        });
        const contactPaths = contactSource?.status === 'ENABLED';
        // W5-f: the attempt watermark and its cooldown count from the run's creation, the same instant
        // for every profile activity of the run.
        const runSince = contactPaths
          ? (await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { createdAt: true } }))
              ?.createdAt ?? new Date()
          : null;
        // Scoring rules v3: the quota the run's own companies leave goes to the workspace companies
        // whose contact paths were never read (same total order, appended, so indexes still hold).
        const backfill = runSince
          ? await contactPathBackfillCandidates(tx, {
              workspaceId: args.workspaceId,
              runSince,
              excludeCompanyIds: runCompanies.map((company) => company.id),
              limit: MAX_DISCOVERY_PROFILE_COMPANIES - runCompanies.length,
            })
          : [];
        return {
          icp,
          companies: [...runCompanies, ...backfill],
          runCount: runCompanies.length,
          contactPaths,
          runSince,
        };
      });
      if (!setup) return idle;
      const provider =
        deps.websiteProfile ??
        (deps.broker
          ? new WebsiteProfileProvider({
              gateway: deps.gateway,
              broker: deps.broker,
              runtimeTelemetry: deps.runtimeTelemetry,
            })
          : null);
      if (!provider) return idle;

      // 「外国品牌」相对这家公司自己的国家判断（德国经销商卖 Grundfos 才是外国品牌）；认不出时退回 ICP 目标市场。
      const icpHomeCountry = targetCountryCodes({ filters: { country: setup.icp?.targetMarkets } })[0] ?? '';
      const icpContext = icpProductContext(setup.icp?.companyAttributes);
      const nowMs = Date.now();
      let profiled = 0;
      let matched = 0;
      let skippedSubjects = 0;
      let unclassified = 0;
      let unreplayable = 0;
      let backfilled = 0;
      let previousUnreplayable = args.previousUnreplayable ?? false;
      const startIndex = args.startIndex ?? 0;
      let nextIndex: number | null = null;
      let skippedForLease = 0;
      // The run's own companies from `from` on that still wanted a profile.
      const unprofiledRunCompanies = (from: number): number =>
        setup.companies
          .slice(from, setup.runCount)
          .filter((company) => company.domain && !websiteProfileFreshAndCurrent(company.attributes, setup.contactPaths, nowMs))
          .length;
      const lease = await readRunLease(context);
      const startedAt = clock();
      // Two profiles at once: each is two page fetches, a render and one model call, so a batch
      // halves the stage's wall clock. Everything before the fetch (lease, time box, freshness,
      // stored-attempt checks) and everything after it (counters, ACKs, commits) stays sequential
      // and in company order; only the network work overlaps.
      const PROFILE_CONCURRENCY = 2;
      interface ProfileBatchEntry {
        index: number;
        company: (typeof setup.companies)[number];
        backfill: boolean;
        priorAttempt: ContactPathAttempt | null;
        durableReceipts: Array<{ producerId: string; receipt: DurableExecutionReceipt }>;
      }
      for (let i = startIndex; i < setup.companies.length; ) {
        const batch: ProfileBatchEntry[] = [];
        let j = i;
        let stopAfterBatch = false;
        while (j < setup.companies.length && batch.length < PROFILE_CONCURRENCY) {
          // A company the lease has no room for ends the stage (see qualifyFitForRun). Reserve one
          // unit per company already admitted to this batch: profiles only start after the scan,
          // so the lease clock has not moved yet for them.
          if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.websiteProfile * (batch.length + 1))) {
            skippedForLease = unprofiledRunCompanies(j);
            stopAfterBatch = true;
            break;
          }
          // Hand the rest to the next activity rather than outrun this one's timeout.
          if (j > startIndex && clock() - startedAt >= PROFILE_PASS_TIME_BOX_MS) {
            nextIndex = j;
            stopAfterBatch = true;
            break;
          }
          const index = j;
          const c = setup.companies[j]!;
          j += 1;
          // A workspace company outside the run, profiled with the quota the run's own companies left.
          const backfill = index >= setup.runCount;
          if (websiteProfileFreshAndCurrent(c.attributes, setup.contactPaths, nowMs) || !c.domain) continue;
          // W5-f: with the switch on, read the stored company again right before the fetch. A company
          // another run (or an earlier attempt of this activity) read since the list was taken is skipped,
          // a backfill company tried within the cooldown too, and the attempt stamp starts from what is
          // stored now.
          const stored = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
            if (!(await companyMayUseExternalProcessing(tx, args.workspaceId, c.id))) return null;
            if (!setup.runSince) return { attempt: null };
            const row = await tx.canonicalCompany.findUnique({ where: { id: c.id }, select: { attributes: true } });
            if (websiteProfileFreshAndCurrent(row?.attributes, true, nowMs)) return null;
            return { attempt: contactPathAttempt(row?.attributes) };
          });
          if (!stored) continue;
          const priorAttempt: ContactPathAttempt | null = stored.attempt;
          if (backfill && priorAttempt && setup.runSince && contactPathAttemptCooling(priorAttempt, setup.runSince)) {
            continue;
          }
          batch.push({ index, company: c, backfill, priorAttempt, durableReceipts: [] });
        }
        i = j;
        if (batch.length > 0) {
          const launched = await Promise.allSettled(
            batch.map((entry) => {
              const homeCountry = targetCountryCodes({ filters: { country: entry.company.country } })[0] ?? icpHomeCountry;
              return provider.profile(
                {
                  domain: entry.company.domain!,
                  homeCountry,
                  icpContext,
                  contactPaths: setup.contactPaths,
                  webOrigins: readCompanyWebOrigins(entry.company.attributes),
                  webOriginPrisma: deps.prisma,
                },
                {
                  workspaceId: args.workspaceId,
                  runId: context.runId,
                  correlationId: context.runId,
                  authorizeExternalAction: authorizeCompanyExternalAction(args.workspaceId, entry.company.id, args.runId),
                  onDurableReceipt: (producerId, receipt) => {
                    entry.durableReceipts.push({ producerId, receipt });
                  },
                  artifactSubject: { subjectType: 'company', subjectId: entry.company.id },
                },
              );
            }),
          );
          let leaseStopIndex: number | undefined;
          for (const [k, entry] of batch.entries()) {
            const { index, company: c, backfill, priorAttempt, durableReceipts } = entry;
            let profile: WebsiteProfile | null = null;
            let subjectDenied = false;
            let unreplayableSkip = false;
            let skipWasRemnant = false;
            const outcome = launched[k]!;
            if (outcome.status === 'fulfilled') {
              profile = outcome.value;
            } else {
              const error = outcome.reason;
              if (artifactSubjectSkipReason(error)) {
                subjectDenied = true;
              } else if (isUnreplayableOperation(error) && (isReplayRemnant(error) || !previousUnreplayable)) {
                unreplayableSkip = true;
                skipWasRemnant = isReplayRemnant(error);
              } else if (isExecutionControlError(error)) {
                // An unavailable model upstream makes the next attempt wait instead of retrying within
                // seconds; when the lease cannot hold the wait and one more profile, the stage stops
                // for the lease here instead. This company stays uncounted and resumes next pass; the
                // rest of the batch already ran and is still committed below.
                if (!upstreamWaitFitsLease(error, lease, DISCOVERY_LEASE_UNIT_MS.websiteProfile)) {
                  leaseStopIndex = index;
                  continue;
                }
                throw withUpstreamUnavailableRetryDelay(error);
              }
              /* 单家画像失败不影响其余 */
            }
            // Only a live fault carries the two-in-a-row rule on to the next company and the next pass.
            previousUnreplayable = unreplayableSkip && !skipWasRemnant;
            // BI-14：联系路径的观测时间取这家页面读完的时刻（不是活动开始时刻），供 last_seen_at 单调比较。
            const observedAt = new Date();
            // W5-f：profiled / matched / unclassified 只计本 run 的公司；补读的公司计入 backfilled。
            if (unreplayableSkip) unreplayable += 1;
            else if (subjectDenied) skippedSubjects += 1;
            else if (backfill) backfilled += 1;
            else profiled += 1;
            if (!backfill && profile && profile.tradeRoleSource === null) unclassified += 1;
            // W5-f：开关打开时每次尝试都记尝试时间（读到、空页、robots 拒绝、死站、超时、无法重放、主体被拒），
            // 一直失败的公司歇满冷却期再排到从未尝试的公司之后，不再永远占着补读候选的最前面。
            const attempt =
              priorAttempt && setup.runSince ? nextContactPathAttempt(priorAttempt, observedAt, setup.runSince) : null;
            const websiteChangeMs = latestWebsiteChangeEvidenceAt(c.attributes);
            const refreshStampAt = new Date(Math.max(nowMs, observedAt.getTime()));
            // 不给被拒主体写任何事实（只记尝试时间）；已产生的回执照常 ACK（apply 为空操作）。
            const hits = profile && !subjectDenied
              ? [{ key: WEBSITE_PROFILE_PROVIDER_KEY, result: websiteProfileEnrichment(profile, refreshStampAt) }]
              : [];
            // BI-14: only while the switch is on; a provider answer for a switched-off run is ignored.
            const contactPaths = profile && !subjectDenied && setup.contactPaths ? profile.contactPaths : undefined;
            // The contact-page render is acknowledged as its own batch in the same transaction, so a
            // profile replayed from an earlier attempt cannot mix replayed and new receipts.
            const profileReceipts = durableReceipts.filter(({ producerId }) => producerId !== 'crawl4ai.render');
            const contactReceipts = durableReceipts.filter(({ producerId }) => producerId === 'crawl4ai.render');
            const stampAttempt = (tx: Prisma.TransactionClient) =>
              attempt
                ? recordContactPathAttempt(tx, { workspaceId: args.workspaceId, companyId: c.id, attempt })
                : Promise.resolve(false);
            if (!hits.length && !durableReceipts.length) {
              if (attempt || (websiteChangeMs !== null && !subjectDenied)) {
                await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
                  await stampAttempt(tx);
                  if (websiteChangeMs !== null && !subjectDenied) {
                    await persistWebsiteProfileMarkerInTransaction(
                      tx,
                      args.workspaceId,
                      c.id,
                      WEBSITE_PROFILE_CHANGE_REFRESH_MARKER,
                      refreshStampAt.toISOString(),
                    );
                  }
                });
              }
              continue;
            }
            const committed = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
              const result = await applyDomainAckConsumerTransactions({
                transaction: tx,
                acknowledgements: profileReceipts.map(({ producerId, receipt }) => ({
                  producerId,
                  receipt,
                  domainAckKey: `${c.id}:${receipt.operationId}:website-profile`,
                  domainRevision: receipt.resultDigest,
                })),
                apply: (transaction) => hits.length
                  ? commitCompanyEnrichmentResults(transaction, {
                      workspaceId: args.workspaceId,
                      companyId: c.id,
                      hits,
                      signalTimestamp: refreshStampAt,
                      namespaceMarkers: {
                        [WEBSITE_PROFILE_PARSER_MARKER]: WEBSITE_PROFILE_PARSER_VERSION,
                        ...(contactPaths ? { [COMPANY_CONTACT_PARSER_MARKER]: COMPANY_CONTACT_PARSER_VERSION } : {}),
                        ...(websiteChangeMs !== null ? { [WEBSITE_PROFILE_CHANGE_REFRESH_MARKER]: refreshStampAt.toISOString() } : {}),
                      },
                    })
                  : Promise.resolve(false),
                readback: async (transaction) => {
                  const current = await transaction.canonicalCompany.findUnique({
                    where: { id: c.id },
                    select: { attributes: true },
                  });
                  const attributes = (current?.attributes ?? {}) as Record<string, unknown>;
                  // Profile facts carry `_ts`; a namespace holding only a contact-path attempt stamp (W5-f) is not a commit.
                  const namespace = attributes[WEBSITE_PROFILE_PROVIDER_KEY] as { _ts?: unknown } | undefined;
                  return hits.length > 0 && typeof namespace?._ts === 'string';
                },
              });
              if (contactPaths || contactReceipts.length > 0) {
                // persistCompanyContactPoints takes the policy lock, re-reads the company FOR SHARE and
                // the suppression facts itself; a suppressed company gets no point.
                await applyDomainAckConsumerTransactions({
                  transaction: tx,
                  acknowledgements: contactReceipts.map(({ producerId, receipt }) => ({
                    producerId,
                    receipt,
                    domainAckKey: `${c.id}:${receipt.operationId}:company-contact`,
                    domainRevision: receipt.resultDigest,
                  })),
                  apply: (transaction) => contactPaths
                    ? persistCompanyContactPoints(transaction, {
                        workspaceId: args.workspaceId,
                        companyId: c.id,
                        observation: companyContactObservation(contactPaths),
                        seenAt: observedAt,
                      })
                    : Promise.resolve(null),
                  readback: async () => null,
                });
              }
              // After the profile commit, which rewrites the namespace: the stamp lands next to its facts.
              await stampAttempt(tx);
              return result.value;
            });
            if (committed && !backfill) matched += 1;
          }
          if (leaseStopIndex !== undefined) {
            // The company whose wait did not fit resumes in the next pass, as does everything after
            // the batch; the other companies of the batch were committed above.
            skippedForLease =
              unprofiledRunCompanies(batch[batch.length - 1]!.index + 1) +
              (leaseStopIndex < setup.runCount ? 1 : 0);
            break;
          }
        }
        if (stopAfterBatch) break;
      }
      return {
        profiled,
        matched,
        skippedSubjects,
        ...encodeDiscoveryStageStop(),
        unclassified,
        nextIndex,
        unreplayable,
        previousUnreplayable,
        backfilled,
        ...(skippedForLease > 0 ? { skippedForLease } : {}),
      };
    },

    /**
     * 信号富集（v3.0）——与 enrichRun **分开的独立活动**（抓官网/sitemap 慢且时变，绝不塞进
     * enrichRun 的 2 分钟活动）。由 discoveryWorkflow 用**长 startToCloseTimeout**（30 分钟、2 次尝试）代理，不发 heartbeat。
     *  - DAT-011：SUSPENDED 域名跳过（富集侧同样遵守 source_policy）。
     *  - TTL 刷新：命名空间 `_ts` 在 SIGNAL_TTL_MS 内则跳过（信号时变，不能像 GLEIF 静态事实那样一次写死）。
     *  - 上限 SIGNAL_ENRICH_LIMIT 家，让一次尝试落在 startToCloseTimeout 之内。
     *  - 站点自己断开连接只跳过这家公司的那一个源（计 transportFailed）。那次读取留在 RESERVED：
     *    同一 run 的第 2 次尝试会把这家记为不可重放（残留，`origin=remnant`）并照常计数；
     *    「连续两次」只对本次尝试自己的落库/结算失败（`origin=live`）保留。只有第 1 次尝试
     *    另因别的原因失败时才会走到这里。
     */
    async enrichSignalsRun(args: DiscoveryActivityInput & { runId: string; icpId: string }): Promise<{
      enriched: number;
      matched: number;
      provider: string | null;
      budgetTruncated: boolean;
      stopReason?: DiscoveryStageStop;
      skippedSubjects: number;
      /** Companies skipped because an operation could not be replayed. */
      unreplayable: number;
      /** Companies that lost an enricher because their site dropped the connection; only when > 0. */
      transportFailed?: number;
      /** Companies left unenriched because the run's admission lease had no room for them; present only then. */
      skippedForLease?: number;
    }> {
      const context = await requireRun(args);
      const enrichers = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
        deps.providers.routeSignalEnrichment(tx as never),
      );
      if (!enrichers.length)
        return {
          enriched: 0,
          matched: 0,
          provider: null,
          ...encodeDiscoveryStageStop(),
          skippedSubjects: 0,
          unreplayable: 0,
        };

      // DAT-011：SUSPENDED 域名黑名单（平台级 source_policy，富集侧同样遵守 —— 富集也会抓这些域名）
      const suspended = new Set(!enforceSourceSuspensions() ? [] :
        (
          await deps.prisma.sourcePolicy.findMany({
            where: { reviewStatus: 'SUSPENDED' },
            select: { domain: true },
          })
        ).map((s) => s.domain.toLowerCase()),
      );

      const companies = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const rawIds = (
          await tx.rawSourceRecord.findMany({
            where: {
              runId: args.runId,
              ingestStatus: 'ACCEPTED',
              ingestVersion: 'raw-source/v2',
            },
            select: { id: true, providerKey: true, payload: true },
          })
        ).filter(isProductDiscoveryRawRecord);
        const links = await tx.identityLink.findMany({
          where: {
            canonicalType: 'company',
            rawRecordId: { in: rawIds.map((r) => r.id) },
          },
          select: { canonicalId: true },
        });
        const ids = [...new Set(links.map((l) => l.canonicalId))];
        return tx.canonicalCompany.findMany({
          where: {
            id: { in: ids },
            status: { not: 'SUPPRESSED' },
            domain: { not: null },
            leads: { some: { icpId: args.icpId, fitVerdict: 'match', AND: representativeLeadWhere() } },
          },
          // 固定顺序：重试的活动按同样的顺序、同样的上限截断遇到同一批公司。
          orderBy: { id: 'asc' },
          select: {
            id: true,
            name: true,
            domain: true,
            country: true,
            region: true,
            attributes: true,
          },
        });
      });

      const providersHit = new Set<string>();
      let enriched = 0;
      let matched = 0;
      let skippedSubjects = 0;
      let unreplayable = 0;
      let transportFailed = 0;
      let skippedForLease = 0;
      // Only a live fault (this attempt's own wire failing to store its result) carries the
      // two-in-a-row stop; a remnant is counted like any other skip.
      let previousUnreplayable = false;
      const nowMs = Date.now();
      const lease = await readRunLease(context);
      const signalCompanies = companies.slice(0, SIGNAL_ENRICH_LIMIT);
      // The companies from `from` on that still have a signal source to read (the loop's own TTL
      // and SUSPENDED checks decide each company the same way).
      const signalsUnread = (from: number): number =>
        signalCompanies
          .slice(from)
          .filter((company) => {
            if (company.domain && suspended.has(company.domain.toLowerCase())) return false;
            const existing = ((company.attributes as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
            return enrichers.some((enricher) => {
              const prev = existing[enricher.key] as { _ts?: string } | undefined;
              return !(prev?._ts && nowMs - Date.parse(prev._ts) < SIGNAL_TTL_MS);
            });
          }).length;
      for (let i = 0; i < signalCompanies.length; i++) {
        const c = signalCompanies[i]!;
        // 同一操作只记一次：careers 页就是首页、两个 sitemap 列出同一子图时，同一回执会到两次。
        const durableReceipts = new Map<
          string,
          Map<string, { producerId: string; receipt: DurableExecutionReceipt }>
        >();
        const captureEnrichmentReceipt = (
          enricherKey: string,
          producerId: string,
          receipt: DurableExecutionReceipt,
        ): void => {
          const owned = durableReceipts.get(enricherKey) ?? new Map();
          if (!owned.has(receipt.operationId)) owned.set(receipt.operationId, { producerId, receipt });
          durableReceipts.set(enricherKey, owned);
        };
        const ctx: ExecutionContext = {
          workspaceId: args.workspaceId,
          runId: context.runId,
          correlationId: context.runId,
          authorizeExternalAction: authorizeCompanyExternalAction(args.workspaceId, c.id, args.runId),
          // G3 5.5：官网抓取（crawl4ai.render / http.get）的产物挂在这家已建档公司名下。
          artifactSubject: { subjectType: 'company', subjectId: c.id },
        };
        if (c.domain && suspended.has(c.domain.toLowerCase())) continue; // DAT-011：富集侧跳过 SUSPENDED
        // A company the lease has no room for ends the stage (see qualifyFitForRun).
        if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.enrich)) {
          skippedForLease = signalsUnread(i);
          break;
        }

        const existing = ((c.attributes as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
        const hits: { key: string; result: EnrichmentResult }[] = [];
        let subjectDenied = false;
        let unreplayableSkip = false;
        let skipWasRemnant = false;
        let transportLost = false;
        let attempted = false;
        for (const e of enrichers) {
          const prev = existing[e.key] as { _ts?: string } | undefined;
          if (prev?._ts && nowMs - Date.parse(prev._ts) < SIGNAL_TTL_MS) continue; // TTL 新鲜 → 跳过（不刷）
          if (
            !(await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
              companyMayUseExternalProcessing(tx, args.workspaceId, c.id),
            ))
          )
            break;
          attempted = true;
          try {
            const r = await e.enrichCompany(
              {
                name: c.name,
                domain: c.domain ?? undefined,
                country: c.country ?? undefined,
                region: c.region ?? undefined,
                webOrigins: readCompanyWebOrigins(c.attributes),
              },
              {
                ...ctx,
                onDurableReceipt: (producerId, receipt) =>
                  captureEnrichmentReceipt(e.key, producerId, receipt),
              },
            );
            if (r.matched) hits.push({ key: e.key, result: r });
          } catch (error) {
            // G3 5.2/5.5：主体被 tombstone/SUPPRESSED/失效 → 跳过这家公司（计入 PARTIAL），不拖垮整个 run。
            if (artifactSubjectSkipReason(error)) {
              subjectDenied = true;
              break;
            }
            if (isUnreplayableOperation(error) && (isReplayRemnant(error) || !previousUnreplayable)) {
              unreplayableSkip = true;
              skipWasRemnant = isReplayRemnant(error);
              break;
            }
            // 站点自己断开连接（TLS 重置、socket hang up）只是这家公司这一个信号源的损失，不是控制决定；
            // 那次读取留在 RESERVED，下一个 run 换了操作键会重试。
            if (isPublicHttpTransportFailure(error)) {
              transportLost = true;
              console.warn(
                `[discovery] run ${args.runId} 信号源 ${e.key} 读公司 ${c.id} 时对方断开连接（${String((error as { code?: unknown }).code ?? 'UNKNOWN')}），只跳过这一源`,
              );
              continue;
            }
            if (isExecutionControlError(error)) throw error;
            /* 单信号源失败不影响其余 */
          }
        }
        if (attempted) previousUnreplayable = unreplayableSkip && !skipWasRemnant;
        if (unreplayableSkip) unreplayable += 1;
        else if (subjectDenied) skippedSubjects += 1;
        else {
          enriched += 1;
          if (transportLost) transportFailed += 1;
        }
        // 不给被拒主体或跳过的公司写任何属性；已产生的回执照常 ACK（apply 为空操作）。
        const committedHits = subjectDenied || unreplayableSkip ? [] : hits;
        if (!committedHits.length && !durableReceipts.size) continue;
        const committed = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
          commitCompanySignals(tx, {
            workspaceId: args.workspaceId,
            companyId: c.id,
            hits: committedHits,
            receipts: durableReceipts,
            signalTimestamp: new Date(nowMs),
          }),
        );
        if (!committed.length) continue;
        matched += 1;
        committed.forEach((key) => providersHit.add(key));
      }
      return {
        enriched,
        matched,
        provider: providersHit.size ? [...providersHit].join('+') : null,
        ...encodeDiscoveryStageStop(),
        skippedSubjects,
        unreplayable,
        ...(transportFailed ? { transportFailed } : {}),
        ...(skippedForLease > 0 ? { skippedForLease } : {}),
      };
    },

    /**
     * 从 ICP 短名单自动注册网站变更监控（#4 loop 收口）：对本 run 归一出的 **fit=match + 有域名**公司
     * （与 enrichSignalsRun 同口径）建平台级 web_watch monitored_source（dedup by 域名，sitemap 推监控页），
     * 交给独立 intentSweep 持续盯产品/招聘/供应商招募/新闻页变更 → intent 事件 → 投影进 attributes.intent.*。
     * 慢（每家一次 sitemap 探测）→ 走长活动；best-effort，单家失败不影响其余与 run 状态。
     * 只在持有平台写入者的进程里注册；客户 worker 没有平台写入者，只数候选、不出网（见函数内注释）。
     */
    /**
     * Named-contact discovery inside a discovery run: after the signals stage, take the run's
     * fit=match companies (highest score first, bounded) and run every enabled contact adapter.
     * Fail-closed without a deployment-level lawful basis: the `decision_maker` provider config
     * must carry one, exactly like the parked email-guess path. Best-effort per company.
     */
    async discoverRunContacts(
      args: DiscoveryActivityInput & {
        runId: string;
        icpId: string;
        limit?: number;
        /** Lead.id cursor for a subsequent bounded contact activity. */
        cursor?: string;
        /** Frozen result-set timestamp shared by all contact pages. */
        snapshotAt?: string;
        /** Explicit cross-run continuation source. */
        resumeRunId?: string;
        /** Hash of the admitted canonical company set from the source run. */
        expectedCandidateHash?: string;
      },
    ): Promise<{
      companies: number;
      people: number;
      emails: number;
      phones: number;
      skipped: boolean;
      reason?: string;
      failed?: number;
      budgetTruncated: boolean;
      stopReason?: DiscoveryStageStop;
      /** Companies left because the activity soft deadline stopped new work. */
      skippedForDeadline?: number;
      /** Cursor for the next bounded activity page, when more fit companies remain. */
      nextCursor?: string;
      /** Stable hash of the run's canonical company result set. */
      candidateHash?: string;
      /** Companies left because the run's admission lease had no room for them (PARTIAL, not FAILED). */
      skippedForLease?: number;
      /** Adapter diagnostics summed over companies (e.g. social fetch/blocked counters). */
      diagnostics?: Record<string, number>;
      /** M3: automated email completion (kill switch on and the smtp_self verifier routed). */
      emailGuess?: {
        enabled: true;
        emaillessContacts: number;
        attempted: number;
        probes: number;
        persisted: number;
        verified: number;
        risky: number;
        blocked: number;
        failed: number;
      };
    }> {
      const context = await requireRun(args);
      // D5（2026-11-02 重校）：默认覆盖全部 fit=match 公司；25 家只是安全上限，
      // 30 分钟活动窗口由下面的软时限保护。
      const limit = Math.min(
        Math.max(args.limit ?? MAX_CONTACT_DISCOVERY_COMPANIES, 1),
        MAX_CONTACT_DISCOVERY_COMPANIES,
      );
      const providerRow = await deps.prisma.dataProvider.findUnique({
        where: { key: 'decision_maker' },
        select: { config: true },
      });
      const configured = parseConfiguredLawfulBasis(providerRow?.config);
      if (!configured) {
        return {
          companies: 0,
          people: 0,
          emails: 0,
          phones: 0,
          skipped: true,
          reason: 'no_lawful_basis_configured',
          ...encodeDiscoveryStageStop(),
        };
      }
      const lawfulBasis = stampLawfulBasis(
        configured,
        `discovery-run:${args.runId}`,
        new Date().toISOString(),
      );
      const targetLoad = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const candidateRunId = args.resumeRunId ?? args.runId;
        const outcomes = await tx.discoveryCompanyMaterializationOutcome.findMany({
          where: { runId: candidateRunId, outcome: 'CANONICALIZED' },
          select: { canonicalCompanyId: true },
        });
        const ids = [
          ...new Set(
            outcomes
              .map((outcome) => outcome.canonicalCompanyId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        const candidateHash = createHash('sha256').update([...ids].sort().join('\n')).digest('hex');
        if (args.expectedCandidateHash && args.expectedCandidateHash !== candidateHash) {
          throw new Error('CONTACT_RESUME_CANDIDATE_SET_MISMATCH');
        }
        if (!ids.length) return { targets: [], candidateHash };
        const snapshotAt = args.snapshotAt ? new Date(args.snapshotAt) : undefined;
        if (snapshotAt && !Number.isFinite(snapshotAt.getTime())) throw new Error('CONTACT_RESULT_SET_SNAPSHOT_INVALID');
        const pageOffset = args.cursor ? Number.parseInt(args.cursor, 10) : 0;
        const snapshotPredicate = snapshotAt ? Prisma.sql`AND l.updated_at <= ${snapshotAt}` : Prisma.empty;
        // Use DISTINCT ON in the database, before OFFSET/LIMIT. Prisma's
        // findMany(distinct) can post-process after pagination, which would let
        // interleaved Leads for one company reappear on the next page.
        const leads = await tx.$queryRaw<Array<{ id: string; canonicalCompanyId: string }>>`
          SELECT representatives.id, representatives.canonical_company_id AS "canonicalCompanyId"
          FROM (
            SELECT DISTINCT ON (l.canonical_company_id)
              l.id, l.canonical_company_id, l.total_score
            FROM public.lead AS l
            WHERE l.workspace_id = ${args.workspaceId}::uuid
              AND l.icp_id = ${args.icpId}::uuid
              AND l.canonical_company_id IN (${Prisma.join(ids)})
              AND l.fit_verdict = 'match'
              AND ${REPRESENTATIVE_LEAD_SQL}
              ${snapshotPredicate}
            ORDER BY l.canonical_company_id, l.total_score DESC NULLS LAST, l.id ASC
          ) AS representatives
          ORDER BY representatives.total_score DESC NULLS LAST, representatives.id ASC
          OFFSET ${pageOffset}
          LIMIT ${limit}
        `;
        const leadIds = [...new Set(leads.map((lead) => lead.canonicalCompanyId))];
        if (!leadIds.length) return { targets: [], candidateHash };
        const rows = await tx.canonicalCompany.findMany({
          where: { id: { in: leadIds } },
          select: { id: true, domain: true },
        });
        const domainById = new Map(rows.map((row) => [row.id, row.domain]));
        return { candidateHash, targets: leads.map((lead) => ({
          leadId: lead.id,
          canonicalCompanyId: lead.canonicalCompanyId,
          domain: domainById.get(lead.canonicalCompanyId) ?? null,
        })) };
      });
      const targets = targetLoad.targets;
      const candidateHash = targetLoad.candidateHash;
      // M3 email_guess dual gate: the `email_guess` kill switch AND the deployment-level lawful
      // basis read above. No routed verifier means no probe (never a raw SMTP fallback).
      let emailVerifier: EmailVerificationAdapter | undefined;
      if (targets.length) {
        const emailGuessRow = await deps.prisma.dataProvider.findUnique({
          where: { key: 'email_guess' },
          select: { status: true },
        });
        if (emailGuessRow?.status === 'ENABLED') {
          const verifiers = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
            deps.providers.routeEmailVerification(tx as never),
          );
          // Only the SMTP RCPT verifier may serve the automated path: routing e.g. `public_web`
          // would degrade to MX-only guesses and quietly bypass the smtp_self kill switch.
          emailVerifier = verifiers.find((verifier) => verifier.key === 'smtp_self');
        }
      }
      let companies = 0;
      let people = 0;
      let emails = 0;
      let phones = 0;
      let failed = 0;
      let skippedForDeadline = 0;
      const diagnostics: Record<string, number> = {};
      const emailGuess = {
        emaillessContacts: 0,
        attempted: 0,
        probes: 0,
        persisted: 0,
        verified: 0,
        risky: 0,
        blocked: 0,
        failed: 0,
      };
      // 覆盖全部匹配公司：并发 2 的工位池（逐家串行会让十几家×2.5 分钟越过 30 分钟活动窗口）。
      // 窗口保护有两层：18 分钟软时限先停「新公司开工」，在飞的两家仍能收尾；家数上限作为兜底。
      // 30 分钟 startToClose 超时会被判为 control stop
      // 并让整个 run FAILED（fail-closed，discovery.run-failure.ts），所以宁可提前截断（PARTIAL）。
      // 截断语义不变：只停新公司，在飞公司完成收尾，绝不半途丢结果。
      const stageStartedAt = clock();
      const runPersonModelBudget = await resolveRunPersonContactModelBudget({
        prisma: deps.prisma,
        workspaceId: args.workspaceId,
        runId: args.runId,
      });
      const lease = await readRunLease(context);
      let skippedForLease = 0;
      let stop = false;
      let nextIndex = 0;
      let resumeIndex = Number.POSITIVE_INFINITY;
      const pageOffset = args.cursor ? Number.parseInt(args.cursor, 10) : 0;
      const processCompany = async (index: number, target: (typeof targets)[number]): Promise<void> => {
        if (clock() - stageStartedAt >= CONTACT_DISCOVERY_SOFT_DEADLINE_MS) {
          skippedForDeadline = targets.length - index;
          resumeIndex = Math.min(resumeIndex, index);
          stop = true;
          return;
        }
        if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.contact)) {
          // 准入租约（3 小时）没有余量了：预算 attest 会在租约后一律被拒，而那是 control error，
          // 会把整个 run 打成 FAILED（丢失 fit/signals 结果）。此处按其它阶段的同一口径停手。
          skippedForLease = Math.max(skippedForLease, targets.length - index);
          resumeIndex = Math.min(resumeIndex, index);
          stop = true;
          return;
        }
        let result: Awaited<ReturnType<typeof discoverRunContactsCore>> | undefined;
        try {
          result = await discoverRunContactsCore(
            { prisma: deps.prisma, providers: deps.providers },
            {
              workspaceId: args.workspaceId,
              companyId: target.canonicalCompanyId,
              lawfulBasis,
              context,
              runPersonModelBudget,
              // Q25：run 内物化个人数据的审计归因（系统主体 + runId）。
              audit: {
                actorId: `discovery-run:${args.runId}`,
                actorKind: 'system',
                purpose: 'run_contact_materialization',
                correlationId: args.runId,
              },
            },
          );
          companies += 1;
          people += result.contacts.length;
          for (const contact of result.contacts) {
            for (const point of contact.contactPoints) {
              if (point.type === 'email') emails += 1;
              if (point.type === 'phone') phones += 1;
            }
          }
          for (const [name, count] of Object.entries(result.diagnostics ?? {})) {
            diagnostics[name] = (diagnostics[name] ?? 0) + count;
          }
        } catch (error) {
          if (isExecutionControlError(error)) throw error;
          failed += 1;
          const message = error instanceof Error ? error.message : String(error);
          console.warn(
            `[discoverRunContacts] company ${target.canonicalCompanyId} failed: ${message.slice(0, 150)}`,
          );
        }
        // Email completion retains its own per-company probe allowance.
        if (!result || !emailVerifier || !target.domain) return;
        try {
          const guess = await guessEmailsForRunCompany(
            { prisma: deps.prisma },
            {
              workspaceId: args.workspaceId,
              runId: args.runId,
              companyId: target.canonicalCompanyId,
              domain: target.domain,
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
              verifier: emailVerifier,
            },
          );
          emailGuess.emaillessContacts += guess.emaillessContacts;
          emailGuess.attempted += guess.attempted;
          emailGuess.probes += guess.probes;
          emailGuess.persisted += guess.persisted;
          emailGuess.verified += guess.verified;
          emailGuess.risky += guess.risky;
          emailGuess.blocked += guess.blocked;
          emailGuess.failed += guess.failed;
          emails += guess.persisted;
        } catch (error) {
          emailGuess.failed += 1;
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof BudgetOperationReplayError && error.origin === 'remnant') {
            // 残留吸收（#684 纪律）：先前的尝试留下的未结算 SMTP 探测行不该拖垮活动。
            console.warn(
              `[discoverRunContacts] email guess for ${target.canonicalCompanyId} absorbed a remnant replay row: ${message.slice(0, 150)}`,
            );
          } else if (isExecutionControlError(error)) throw error;
          else
            console.warn(
              `[discoverRunContacts] email guess for ${target.canonicalCompanyId} failed: ${message.slice(0, 150)}`,
            );
        }
      };
      const companyWorker = async (): Promise<void> => {
        while (!stop) {
          const index = nextIndex;
          nextIndex += 1;
          if (index >= targets.length) return;
          try {
            await processCompany(index, targets[index]!);
          } catch (error) {
            // 一个工位抛出执行控制错误时，另一工位不再认领新公司（在飞的那家收尾后退出），
            // 而不是把剩下的公司全部跑完再把活动报失败。
            stop = true;
            throw error;
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(CONTACT_DISCOVERY_COMPANY_CONCURRENCY, targets.length) },
          () => companyWorker(),
        ),
      );
      const continuationIndex = Math.min(resumeIndex, nextIndex);
      const nextTarget = targets[continuationIndex];
      // A full page may have another row even when no soft-stop occurred. The
      // next activity reuses the same deterministic lead ordering and cursor.
      const nextCursor = nextTarget
        ? String(pageOffset + continuationIndex)
        : (!stop && targets.length === limit ? String(pageOffset + targets.length) : undefined);
      return {
        companies,
        people,
        emails,
        phones,
        skipped: false,
        failed: failed || undefined,
        ...encodeDiscoveryStageStop(skippedForDeadline ? 'deadline' : undefined),
        ...(skippedForDeadline ? { skippedForDeadline } : {}),
        skippedForLease: skippedForLease || undefined,
        ...(nextCursor ? { nextCursor } : {}),
        candidateHash,
        ...(Object.keys(diagnostics).length ? { diagnostics } : {}),
        ...(emailVerifier ? { emailGuess: { enabled: true as const, ...emailGuess } } : {}),
      };
    },

    /** Durable Wave2 contact continuation. Kept in run.stats to avoid a schema migration. */
    async readContactContinuation(args: { workspaceId: string; runId: string; resumeRunId?: string }): Promise<{ cursor?: string; snapshotAt: string; candidateHash?: string; sourceRunId?: string }> {
      const row = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const current = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { planId: true, icpId: true } });
        const sourceId = args.resumeRunId ?? args.runId;
        const source = await tx.discoveryRun.findUnique({ where: { id: sourceId }, select: { stats: true, status: true, planId: true, icpId: true } });
        if (!current || !source) throw new Error('CONTACT_RESUME_RUN_NOT_FOUND');
        if (args.resumeRunId && (source.status !== 'PARTIAL' || source.planId !== current.planId || source.icpId !== current.icpId)) {
          throw new Error('CONTACT_RESUME_RUN_SCOPE_MISMATCH');
        }
        return { sourceId, source };
      });
      const stats = row.source.stats;
      if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
        if (args.resumeRunId) throw new Error('CONTACT_RESUME_STATE_MISSING');
        return { snapshotAt: new Date().toISOString() };
      }
      const continuation = (stats as Record<string, unknown>).wave2ContactContinuation;
      if (!continuation || typeof continuation !== 'object' || Array.isArray(continuation)) {
        if (args.resumeRunId) throw new Error('CONTACT_RESUME_STATE_MISSING');
        return { snapshotAt: new Date().toISOString() };
      }
      const cursor = (continuation as Record<string, unknown>).cursor;
      const snapshotAt = (continuation as Record<string, unknown>).snapshotAt;
      const candidateHash = (continuation as Record<string, unknown>).candidateHash;
      if (typeof cursor !== 'string' || !/^\d+$/u.test(cursor) || typeof snapshotAt !== 'string' || typeof candidateHash !== 'string') {
        if (args.resumeRunId) throw new Error('CONTACT_RESUME_STATE_INVALID');
        return { snapshotAt: new Date().toISOString() };
      }
      return { cursor, snapshotAt, candidateHash, sourceRunId: row.sourceId };
    },

    async persistContactContinuation(args: {
      workspaceId: string;
      runId: string;
      cursor: string | null;
      snapshotAt: string;
      candidateHash: string;
    }): Promise<void> {
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const row = await tx.discoveryRun.findUnique({ where: { id: args.runId }, select: { stats: true } });
        const stats = row?.stats && typeof row.stats === 'object' && !Array.isArray(row.stats)
          ? { ...(row.stats as Record<string, unknown>) }
          : {};
        if (args.cursor === null) delete stats.wave2ContactContinuation;
        else stats.wave2ContactContinuation = {
          cursor: args.cursor,
          snapshotAt: args.snapshotAt,
          candidateHash: args.candidateHash,
          updatedAt: new Date().toISOString(),
        };
        await tx.discoveryRun.update({
          where: { id: args.runId },
          data: { stats: stats as Prisma.InputJsonValue },
        });
      });
    },

    async registerWatchesForRun(args: DiscoveryActivityInput & {
      workspaceId: string;
      runId: string;
      icpId: string;
    }): Promise<{
      candidates: number;
      registered: number;
      skippedSubjects: number;
      /** Companies skipped because an operation could not be replayed. */
      unreplayable: number;
      /** Companies left unwatched because the run's admission lease had no room for them; present only then. */
      skippedForLease?: number;
    }> {
      const context = await requireRun(args);
      if (!WEBSITE_WATCH_REGISTRATION_ENABLED) {
        console.log(`[discovery] run ${args.runId} 官网监测已停运，未登记`);
        return { candidates: 0, registered: 0, skippedSubjects: 0, unreplayable: 0 };
      }
      const companies = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const rawIds = (
          await tx.rawSourceRecord.findMany({
            where: {
              runId: args.runId,
              ingestStatus: 'ACCEPTED',
              ingestVersion: 'raw-source/v2',
            },
            select: { id: true, providerKey: true, payload: true },
          })
        ).filter(isProductDiscoveryRawRecord);
        const links = await tx.identityLink.findMany({
          where: {
            canonicalType: 'company',
            rawRecordId: { in: rawIds.map((r) => r.id) },
          },
          select: { canonicalId: true },
        });
        const ids = await mergeRun2JudgedCompanyIds(tx, args.runId, [...new Set(links.map((l) => l.canonicalId))], { deepMatchOnly: true });
        if (!ids.length) return [];
        return tx.canonicalCompany.findMany({
          where: {
            id: { in: ids },
            status: { not: 'SUPPRESSED' },
            domain: { not: null },
            leads: { some: { icpId: args.icpId, fitVerdict: 'match', AND: representativeLeadWhere() } },
          },
          select: { id: true, name: true, domain: true, region: true },
        });
      });
      // 监控是平台行：注册前的 sitemap 读取会带回持久回执，回执只能在平台写入者的事务里确认
      // （DomainAck）。客户 worker 不持有平台写入者，硬注册必报 DOMAIN_ACK_PLATFORM_TRANSACTION_UNAVAILABLE，
      // 这是控制错误，会在线索已经写入之后打挂整个 run。因此在无 platformWriter 的进程里零出网、
      // 通过零 PII 内部 outbox 命令交由持有 platformWriter 的 API OutboxRelayService 自动建监控并回写计数。
      if (!deps.platformWriter) {
        const queued = companies.length
          ? await enqueueWebsiteWatchesViaOutbox(deps.prisma, {
              workspaceId: args.workspaceId,
              runId: args.runId,
              icpId: args.icpId,
              companies: (companies as WatchCompanyRow[]).slice(0, WATCH_REGISTER_LIMIT),
            })
          : { alreadyRegistered: 0, enqueued: 0 };
        if (companies.length) {
          console.log(
            `[discovery] run ${args.runId} 已产出 ${companies.length} 家匹配企业，网站监控已存=${queued.alreadyRegistered}，已通过 outbox 派发自动纳管=${queued.enqueued}`,
          );
        }
        return {
          candidates: companies.length,
          registered: queued.alreadyRegistered,
          skippedSubjects: 0,
          unreplayable: 0,
        };
      }
      const intentSvc = new IntentProjectionService({
        prisma: deps.prisma,
        broker: deps.broker,
        platformWriter: deps.platformWriter,
      });
      let registered = 0;
      let skippedSubjects = 0;
      let unreplayable = 0;
      // Only a live fault carries the two-in-a-row stop; a remnant is counted like any other skip.
      let previousUnreplayable = false;
      let skippedForLease = 0;
      const lease = await readRunLease(context);
      const watchCompanies = companies.slice(0, WATCH_REGISTER_LIMIT);
      for (const [index, c] of watchCompanies.entries()) {
        // A company the lease has no room for ends the stage (see qualifyFitForRun).
        if (!lease.allows(DISCOVERY_LEASE_UNIT_MS.watches)) {
          skippedForLease = watchCompanies.length - index;
          break;
        }
        try {
          if (
            !(await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
              companyMayUseExternalProcessing(tx, args.workspaceId, c.id),
            ))
          )
            continue;
          await intentSvc.registerWatch(args.workspaceId, c.id, {
            authorizeExternalAction: authorizeCompanyExternalAction(args.workspaceId, c.id, args.runId),
            context,
          });
          registered += 1;
          previousUnreplayable = false;
        } catch (error) {
          // G3 5.5：sitemap 抓取挂在这家公司名下；主体被拒 → 跳过这家（计入 PARTIAL）。
          if (artifactSubjectSkipReason(error)) {
            skippedSubjects += 1;
            previousUnreplayable = false;
            continue;
          }
          if (isUnreplayableOperation(error) && (isReplayRemnant(error) || !previousUnreplayable)) {
            unreplayable += 1;
            previousUnreplayable = !isReplayRemnant(error);
            continue;
          }
          if (isExecutionControlError(error)) throw error;
          previousUnreplayable = false;
          /* 单家注册失败（无域名/sitemap 不可达/DAT-011）不影响其余 */
        }
      }
      return {
        candidates: companies.length,
        registered,
        skippedSubjects,
        unreplayable,
        ...(skippedForLease > 0 ? { skippedForLease } : {}),
      };
    },

    /**
     * 遗留非流式工作流 `enqueuePatentLookupsForRun` 重放兼容空壳（P0 PR-1）：
     * 保留活动名、入参校验与 `{ candidates: 0, enqueued: 0 }` 返回形状，不查库、不写排队、不出网，
     * 待波次 6 Z1 退役非流式寻源工作流时一并移除。
     */
    async enqueuePatentLookupsForRun(args: DiscoveryActivityInput & {
      workspaceId: string;
      runId: string;
      icpId: string;
    }): Promise<{ candidates: number; enqueued: number }> {
      await requireRun(args);
      console.log(`[patent-enqueue] run ${args.runId} 专利查询队列已退役，跳过登记`);
      return { candidates: 0, enqueued: 0 };
    },

    async finalizeRun(input: DiscoveryActivityInput & {
      workspaceId: string;
      runId: string;
      planId: string;
      icpId?: string;
      status: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
      stats: Record<string, unknown>;
      contactRefreshFailures?: number;
    }): Promise<void> {
      await loadDiscoveryOperationContext(deps.prisma, input, { allowExpired: true });
      const args = input;
      await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
        const lockedRun = await lockDiscoveryRunReceiptState(tx, args);
        if (lockedRun.status !== 'RUNNING') {
          // The requested outcome is already recorded (an overlapping attempt committed it
          // after this one read RUNNING): this write succeeded, even if the authority
          // ended in between.
          if (lockedRun.status === input.status) {
            return;
          }
          // FAILED only closes a run that is still open: it never replaces a recorded
          // outcome (say, from a duplicate execution after the grant lapsed), and a
          // retried FAILED write emits no second DiscoveryRunCompleted. Any other
          // outcome over a recorded one is a conflict.
          if (args.status === 'FAILED') return;
          throw ApplicationFailure.nonRetryable(
            `discovery run already finalized as ${lockedRun.status}`,
            'DISCOVERY_RUN_ALREADY_FINALIZED',
          );
        }
        if (lockedRun.protected && await protectedQueryPending(tx, args)) throw protectedQueryPendingFailure();
        const finalStats = finalizeDiscoveryRunStats(
          lockedRun.stats,
          args.stats,
          args.status,
        );
        const completedRun = await tx.discoveryRun.update({
          where: { id: args.runId },
          data: {
            status: args.status,
            // 公司刷新失败数只留在 run 诊断，不进入 DiscoveryRunCompleted 的载荷。
            stats: {
              ...finalStats,
              ...(input.contactRefreshFailures ? { contactRefreshFailures: input.contactRefreshFailures } : {}),
            } as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        });
        // 获客 vNext W3：run 终结即写边际产出账本（逐 run×源×查询：记录数/新增合格/
        // 已记录的供应商成本 microusd）。失败/部分完成的 run 也写——成本和产出记录不随
        // 状态消失；唯一键 + ON CONFLICT DO NOTHING 让 finalize 重试不重写。
        await writeSourceYieldLedger(tx, {
          workspaceId: args.workspaceId,
          runId: args.runId,
        });
        if (args.status !== 'FAILED') {
          await tx.discoveryQueryPlan.update({
            where: { id: args.planId },
            data: { status: 'EXECUTED', version: { increment: 1 } },
          });
        }
        await tx.outboxEvent.create({
          data: {
            workspaceId: args.workspaceId,
            eventType: 'DiscoveryRunCompleted',
            aggregateType: 'DiscoveryRun',
            aggregateId: args.runId,
            payload: {
              planId: args.planId,
              status: args.status,
              stats: projectDiscoveryCompletedStats(finalStats),
              // P1：SaaS 在同一次尝试的『引擎已建 run、BFF 丢响应』窗口里靠它回填 engineRunId。
              ...(completedRun?.taskRef ? { taskRef: completedRun.taskRef } : {}),
            } as Prisma.InputJsonValue,
          },
        });
        // 发现→评分自动衔接：run 收尾即请求重评分（relay 启 qualifyWorkflow，重复请求合并到在跑实例）。
        // 之前评分只能人工触发 —— 新公司判了 fit 也进不了 lead 队列，漏斗断在这一步。
        // FAILED 的 run 也请求，只要本 run 的 fit 阶段已经给过判定（fitStageJudged：只看本 run 的
        // stats.fit；失败路径先看 failure.stage 是否已到 fit，再查本 run 解析出的公司的 lead）：已物化的
        // 公司就该拿到评分（分数是幂等 upsert，之后的 run 再刷新）。此前 FAILED 一律不写——xin 上 11 次
        // 验收 run 全部 FAILED，179 条 lead 六维分全 NULL、队列只是 fit 门预置，评分、制裁第五门、
        // LeadsScored 从未在真实数据上跑过。评分是确定性的、不调 provider、不花预算，所以不需要仍然
        // 有效的授权；plan 仍留 READY，DiscoveryRunCompleted 照旧带 status=FAILED。
        if (
          !lockedRun.protected && args.icpId &&
          (args.status !== 'FAILED' ||
            (await fitStageJudged(tx, { runId: args.runId, icpId: args.icpId }, finalStats)))
        ) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: args.workspaceId,
              eventType: 'QualifyRequested',
              aggregateType: 'ICP',
              aggregateId: args.icpId,
              payload: {
                reason: args.status === 'FAILED' ? 'discovery_run_failed_after_fit' : 'discovery_run_completed',
                runId: args.runId,
              } as Prisma.InputJsonValue,
            },
          });
        }
      });
    },

    /**
     * B3（审计 F2）：跨租户枚举「RUNNING 超过租约+余量」的 run。discovery_run 强制 RLS，
     * 枚举走 SECURITY DEFINER 函数 list_stale_discovery_runs_v1（只返回标识/时间）。
     */
    async listStaleDiscoveryRuns(input: {
      staleAfterMs: number;
      limit: number;
    }): Promise<StaleDiscoveryRunRow[]> {
      const rows = await deps.prisma.$queryRaw<
        Array<{
          workspace_id: string;
          run_id: string;
          plan_id: string;
          icp_id: string;
          created_at: Date;
        }>
      >(Prisma.sql`SELECT workspace_id::text, run_id::text, plan_id::text, icp_id::text, created_at
          FROM list_stale_discovery_runs_v1(
            ${input.staleAfterMs}::double precision, ${input.limit}::integer
          )`);
      if (deps.sweepDiscoveryV3Gateway) {
        const context = Context.current();
        await deps.sweepDiscoveryV3Gateway(context.cancellationSignal).catch(() => {
          context.log.warn('DISCOVERY_V3_GATEWAY_RECONCILIATION_PENDING');
        });
      }
      return rows.map((row) => ({
        workspaceId: row.workspace_id,
        runId: row.run_id,
        planId: row.plan_id,
        icpId: row.icp_id,
        createdAt: row.created_at.toISOString(),
      }));
    },

    /**
     * B3（审计 F2/F12）：看门狗收尾——写一次语义：只在行仍 RUNNING 时记 FAILED
     * （stats.failure.stage='watchdog'），同事务写 run_event 与 DiscoveryRunCompleted
     * （fit 已判定时连同 QualifyRequested 衔接口径，与 finalizeRun 一致）；plan 保持 READY。
     * 并发/重复调用安全：行锁后重查状态，已终结则 no-op。
     */
    async finalizeStaleDiscoveryRun(row: StaleDiscoveryRunRow): Promise<void> {
      await deps.prisma.withWorkspace(row.workspaceId, async (tx) => {
        const locked = await lockDiscoveryRunReceiptState(tx, {
          runId: row.runId,
          planId: row.planId,
        });
        if (locked.execution_contract_version === 3) {
          const current = await tx.discoveryRun.findUnique({ where: { id: row.runId, workspaceId: row.workspaceId } });
          if (!current) return;
          const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT statement_timestamp()::timestamptz(3) AS now`;
          const reason = discoveryV3WatchdogReason(current, clock.now);
          if (reason) await finalizeDiscoveryV3(tx, current, clock.now, 'FAILED', reason);
          return;
        }
        if (locked.status !== 'RUNNING') return;
        // The sweep counts a normal return as finalized. An early sweep must
        // report a deferred record for a later pass, not publish a false end.
        if (locked.protected && await protectedQueryPending(tx, row)) throw protectedQueryPendingFailure();
        const storedStats = isPlainRecord(locked.stats) ? locked.stats : {};
        const finalStats: Record<string, unknown> = {
          ...storedStats,
          failure: {
            stage: 'watchdog',
            errorType: 'DISCOVERY_RUN_STALE',
            control: false,
          },
        };
        await tx.discoveryRun.update({
          where: { id: row.runId },
          data: {
            status: 'FAILED',
            stats: finalStats as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        });
        // 获客 vNext W3：看门狗终结的 run 同样落边际产出账本（与 finalizeRun 同口径，
        // 幂等；僵尸 run 常常没有 attempt 行，写 0 行是合法结果）。
        await writeSourceYieldLedger(tx, {
          workspaceId: row.workspaceId,
          runId: row.runId,
          streaming: isPlainRecord(storedStats.streaming) && storedStats.streaming.pipelineMode === 'streaming',
        });
        await appendRunEvent(tx as never, {
          workspaceId: row.workspaceId,
          runId: row.runId,
          type: 'run_finished',
          level: 'warn',
          payload: { watchdog: true, stage: 'watchdog' },
        });
        await tx.outboxEvent.create({
          data: {
            workspaceId: row.workspaceId,
            eventType: 'DiscoveryRunCompleted',
            aggregateType: 'DiscoveryRun',
            aggregateId: row.runId,
            payload: {
              planId: row.planId,
              status: 'FAILED',
              stats: projectDiscoveryCompletedStats(finalStats),
              ...(locked.task_ref ? { taskRef: locked.task_ref } : {}),
            } as Prisma.InputJsonValue,
          },
        });
        if (!locked.protected && row.icpId && (await fitStageJudged(tx, { runId: row.runId, icpId: row.icpId }, finalStats))) {
          await tx.outboxEvent.create({
            data: {
              workspaceId: row.workspaceId,
              eventType: 'QualifyRequested',
              aggregateType: 'ICP',
              aggregateId: row.icpId,
              payload: {
                reason: 'discovery_run_failed_after_fit',
                runId: row.runId,
              } as Prisma.InputJsonValue,
            },
          });
        }
      });
    },
  };
  const { canonicalizeLegacyDiscoveryRun, executeQuery, ...publicActivities } = activities;
  return {
    ...publicActivities,
    executeQuery: (args: Parameters<typeof executeQuery>[0]) =>
      withActivityHeartbeat(
        { stage: 'discovery.executeQuery', queryOrdinal: args.queryOrdinal },
        (activity) => observeDiscoveryActivity(deps.prisma, {
          workspaceId: args.workspaceId, runId: args.runId, phase: 'l0',
          queryOrdinal: args.queryOrdinal, attempt: activity?.info.attempt, activityId: activity?.info.activityId,
        }, () => executeQuery(args, activity)),
      ),
    async canonicalizeRun(args: DiscoveryActivityInput & {
      workspaceId: string;
      runId: string;
      exhaustedQueries?: ExhaustedQuery[];
      resumeQueries?: true;
    }): Promise<{ companies: number; suppressed: number; poolCap?: { cap: number; skipped: number }; recoveredQueries?: DiscoveryQueryExecutionResult[] }> {
      const { context, queries } = await loadDiscoveryOperationContext(deps.prisma, args);
      const plan = (queries as unknown as PlanQuery[]).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
      const keys = plan.map((query, queryOrdinal) => discoveryQueryKey({ runId: args.runId, planId: context.planId, queryOrdinal, query }));
      const exhausted = args.exhaustedQueries ?? [];
      if (!Array.isArray(exhausted) || exhausted.length > plan.length ||
          exhausted.some(q => !q || !Number.isInteger(q.ordinal) || !plan[q.ordinal] || !EXHAUSTION_REASONS.includes(q.reason)) ||
          new Set(exhausted.map(q => q.ordinal)).size !== exhausted.length) {
        invalidDiscoveryQueryReceiptIdentity();
      }
      const percent = process.env.DISCOVERY_MAX_ABANDONED_QUERY_PERCENT ?? '30';
      if (!/^(?:0|[1-9][0-9]?|100)$/u.test(percent)) throw new Error('DISCOVERY_MAX_ABANDONED_QUERY_PERCENT_INVALID');
      const proof = await deps.prisma.withWorkspace(args.workspaceId, async tx => {
        const run = await lockDiscoveryRunReceiptState(tx, { runId: args.runId, planId: context.planId });
        if (run.protected) throw ApplicationFailure.nonRetryable('STREAMING_STOPPED', 'DiscoveryStreamingStopped');
        if (run.status !== 'RUNNING') throw ApplicationFailure.nonRetryable('DISCOVERY_RUN_NOT_ACTIVE', 'DISCOVERY_RUN_NOT_ACTIVE');
        const stats = isPlainRecord(run.stats) ? run.stats : {};
        const pendingRaw: PendingRawSource[] = [];
        const inherited = args.resumeQueries && stats.streamingResumeRunId
          ? await resumeQueryCoverage(tx, { workspaceId: args.workspaceId, runId: args.runId, planId: context.planId }, pendingRaw)
          : undefined;
        const previousAcks = new Set(inherited?.settled);
        const previousLoss = new Set(inherited?.abandoned);
        if (exhausted.some(q => previousAcks.has(q.ordinal) || previousLoss.has(q.ordinal))) invalidDiscoveryQueryReceiptIdentity();
        const loss = queryLossFromStats(stats);
        if (exhausted.length) {
          const failedKeys = exhausted.map(q => keys[q.ordinal]!);
          // A timeout can precede admission. Install the same unique claim while holding
          // the run lock, so a late first attempt cannot dispatch after this transaction.
          await tx.executionOperation.createMany({
            data: failedKeys.map(key => ({
              ...discoveryQueryOperation(args.workspaceId, args.runId, key), requestSha256: key,
            })),
            skipDuplicates: true,
          });
          // RETURNING contains only first transitions; retries cannot count a loss twice.
          const closed = await tx.$queryRaw<{ operation_key: string }[]>`
            UPDATE public.execution_operation SET state = 'ABANDONED'
            WHERE workspace_id = ${args.workspaceId}::uuid AND subject_id = ${args.runId}::uuid
              AND attempt_id = ${args.runId}::uuid AND producer = 'discovery.execute_query'
              AND state = 'IN_FLIGHT' AND request_sha256 = operation_key
              AND operation_key = ANY(${failedKeys}::text[])
            RETURNING operation_key
          `;
          const newlyClosed = new Set(closed.map(row => row.operation_key));
          for (const { ordinal, reason } of exhausted) {
            if (newlyClosed.has(keys[ordinal]!)) {
              recordQuerySegment(loss, ordinal, plan[ordinal]!.filters);
              countLoss(sourceLoss(loss, plan[ordinal]!.source_class, null), 'abandoned', reason);
              loss.abandonedQueries++;
            }
          }
        }
        const rows = await tx.$queryRaw<{ ordinal: number; outcome: string; digest: string | null; result: Prisma.JsonValue }[]>`
          SELECT * FROM public.read_customer_discovery_query_coverage_v2(
            ${args.workspaceId}::uuid, ${args.runId}::uuid, ${keys}::text[])
        `;
        const recovered: DiscoveryQueryExecutionResult[] = [];
        const failedOrdinals = new Set(exhausted.map(q => q.ordinal));
        let acked = 0;
        let abandoned = 0;
        for (const row of rows) {
          if (previousAcks.has(row.ordinal) || previousLoss.has(row.ordinal)) {
            if (row.outcome !== 'INCOMPLETE') invalidDiscoveryQueryReceiptIdentity();
            if (previousAcks.has(row.ordinal)) acked++;
            else abandoned++;
            continue;
          }
          if (row.outcome === 'ABANDONED' && failedOrdinals.has(row.ordinal)) abandoned++;
          if (row.outcome !== 'ACKED') continue;
          const receipt = parseDiscoveryQueryReceipt(isPlainRecord(row.result) ? row.result.receipt : null);
          if (receipt.sourceClass !== plan[row.ordinal]!.source_class || canonicalDigest(receipt) !== row.digest) {
            throw new ExecutionControlError('DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD');
          }
          acked++;
          if (failedOrdinals.has(row.ordinal)) recovered.push({ ...executionResult(receipt), ...readQueryCompletion(row.result) });
        }
        const progressStats = recordStreamingL0QuerySettlement(stats, acked + abandoned, new Date().toISOString());
        // Commit the settled count and observed loss even when the coverage limit rejects this run.
        if (inherited || progressStats !== stats || exhausted.length || !Object.hasOwn(stats, 'queryLoss')) {
          await tx.discoveryRun.update({
            where: { id: args.runId },
            data: { stats: { ...progressStats, queryLoss: loss,
              ...(inherited ? { streamingQueryResume: inherited } : {}) } as unknown as Prisma.InputJsonValue },
          });
        }
        return { covered: acked > 0 && acked + abandoned === plan.length && abandoned * 100 <= plan.length * Number(percent), recovered, pendingRaw };
      }, DISCOVERY_RAW_INGEST_TX_OPTIONS);
      if (!proof.covered) {
        throw ApplicationFailure.nonRetryable('DISCOVERY_QUERY_COVERAGE_INCOMPLETE', 'DISCOVERY_QUERY_COVERAGE_INCOMPLETE');
      }
      if (proof.pendingRaw.length) {
        await deps.prisma.withWorkspace(args.workspaceId, tx => resumeRawCompanies(tx, args, proof.pendingRaw),
          DISCOVERY_CANONICALIZE_TRANSACTION_OPTIONS);
      }
      const result = await canonicalizeLegacyDiscoveryRun(args);
      return proof.recovered.length ? { ...result, recoveredQueries: proof.recovered } : result;
    },
  };
}

export type DiscoveryActivities = ReturnType<typeof createDiscoveryActivities>;
