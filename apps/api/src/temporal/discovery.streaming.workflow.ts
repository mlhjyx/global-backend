import { isStreamingCancellation } from './streaming-cancellation';
import type { ExhaustedQuery } from '../discovery/discovery-query-loss';
import { exhaustedQuery, QUERY_ABANDONMENT_PATCH } from './discovery-query-exhaustion';
import {
  ApplicationFailure,
  CancellationScope,
  ParentClosePolicy,
  WorkflowIdReusePolicy,
  patched,
  proxyActivities,
  sleep,
  startChild,
} from '@temporalio/workflow';
import { decodeCustomerCommand, type CustomerCommand } from './customer-command';
import { isExecutionControlError } from '../execution-limits/execution-control-error';
import { DISCOVERY_QUERY_RECEIPT_MODE } from '../discovery/discovery-query-receipt-contract';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import { describeDiscoveryRunFailure, describeRunFailure, type DiscoveryRunStage } from './discovery.run-failure';
import {
  resolveStreamingWorkflowKnobs,
  STREAMING_DELIVERY_PATCH,
  STREAMING_L2_PARALLEL_CONCURRENCY,
  STREAMING_L2_PARALLEL_PATCH_ID,
  STREAMING_L2_PRIORITY_PATCH,
  type StreamingWorkflowKnobsInput,
} from './discovery.streaming-knobs';
import type { DiscoveryActivities, DiscoveryRunInput } from './discovery.activities';
import type {
  StreamingDiscoveryActivities,
  StreamingL1CompanyResult,
} from './discovery.streaming.activities';
import { streamingL2EnrichmentWorkflow } from './discovery.streaming-l2.workflow';
import { streamingRateLimitRetryWorkflow } from './streaming-rate-limit-retry.workflow';
import type { StreamingRateLimitDeferredCompany } from './streaming-l1-micro-batch.activity';

const STREAMING_L1_SHORT_RATE_LIMIT_WAIT_MAX_MS = 5 * 60 * 1_000;

export interface DiscoveryStreamingInput extends DiscoveryRunInput, StreamingWorkflowKnobsInput {}

const streamingActivities = proxyActivities<
  Pick<
    DiscoveryActivities,
    'loadPlanQueries' | 'executeQuery' | 'canonicalizeRun' | 'registerWatchesForRun'
  > &
    StreamingDiscoveryActivities
>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2, initialInterval: '5s', backoffCoefficient: 2 },
});

// A protected query can still settle for 15m40s after its first claim.
// Each cleanup attempt needs that whole window plus time to publish the end.
// Keep the existing activity type, command order and business call timeouts.
const cleanup = proxyActivities<Pick<StreamingDiscoveryActivities, 'finalizeStreamingRun'>>({
  startToCloseTimeout: '17 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2, initialInterval: '5s', backoffCoefficient: 2 },
});

/** Legacy replay only. Current runs lock verified buyers in the selection activity. */
export function selectTopKStreamingCompanies(
  results: readonly StreamingL1CompanyResult[],
  cap: number,
  options?: {
    readonly includeWeak?: boolean;
    readonly acceptedCompanyIds?: ReadonlySet<string>;
  },
): StreamingL1CompanyResult[] {
  const includeWeak = options?.includeWeak ?? false;
  const acceptedIds = options?.acceptedCompanyIds;
  return [...results]
    .filter(
      (item) =>
        item.verdict === 'match' ||
        (item.verdict === 'weak' && (includeWeak || Boolean(acceptedIds?.has(item.companyId)))),
    )
    .sort((a, b) => {
      const rankA = a.verdict === 'match' ? 0 : 1;
      const rankB = b.verdict === 'match' ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      if (b.score !== a.score) return b.score - a.score;
      return a.companyId.localeCompare(b.companyId);
    })
    .slice(0, Math.max(0, cap));
}

function resolveStreamingOutcome(totals: {
  l0QueriesFailed: number;
  l1Total: number;
  l1Processed: number;
  l1Failed: number;
  l2Failed: number;
}): 'DONE' | 'PARTIAL' | 'FAILED' {
  if (totals.l1Total > 0 && totals.l1Processed === 0 && totals.l1Failed > 0) {
    return 'FAILED';
  }
  if (totals.l0QueriesFailed > 0 || totals.l1Failed > 0 || totals.l2Failed > 0) {
    return 'PARTIAL';
  }
  return 'DONE';
}

type StreamingAuthority = {
  readonly workspaceId: string;
  readonly executionContractVersion: CustomerCommand['executionContractVersion'];
  readonly commandId: string;
  readonly manufacturerNetworkExecution?: DiscoveryStreamingInput['manufacturerNetworkExecution'];
};

/**
 * A failed business lookup occupies only its own slot. A cancellation or an
 * authority failure stops further dispatch, while in-flight work still settles.
 * Reduce by original ordinal so timing cannot change receipt or tie-break order.
 */
async function settleInSlots<T, R>(
  inputs: readonly T[],
  limit: number,
  execute: (input: T, index: number) => Promise<R>,
  stop: (error: unknown, index: number) => boolean,
): Promise<PromiseSettledResult<R>[]> {
  const settled: PromiseSettledResult<R>[] = [];
  let next = 0;
  let halted = false;
  async function worker() {
    while (!halted && next < inputs.length) {
      const ordinal = next++;
      try {
        settled[ordinal] = { status: 'fulfilled', value: await execute(inputs[ordinal]!, ordinal) };
      } catch (reason) {
        settled[ordinal] = { status: 'rejected', reason };
        if (stop(reason, ordinal)) halted = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, () => worker()));
  return settled;
}

async function runStreamingL1Stage(params: {
  readonly authority: StreamingAuthority;
  readonly runId: string;
  readonly icpId: string;
  readonly companyIds: readonly string[];
  readonly l1Concurrency: number;
  readonly l1MicroBatchSize: number;
  readonly l1MicroBatchConcurrency: number;
  readonly l1Results: StreamingL1CompanyResult[];
}): Promise<{ failed: number }> {
  let l1Failed = 0;
  const usesMicroBatchL1 = patched('streaming-l1-micro-batch-v1');
  if (usesMicroBatchL1) {
    const chunks: string[][] = [];
    for (let i = 0; i < params.companyIds.length; i += params.l1MicroBatchSize) {
      chunks.push(params.companyIds.slice(i, i + params.l1MicroBatchSize));
    }
    const deferredByCompany = new Map<string, StreamingRateLimitDeferredCompany>();
    const pool = patched('streaming-windowed-l1-pool-v1');
    const width = pool ? Math.max(1, chunks.length) : params.l1MicroBatchConcurrency;
    for (let i = 0; i < chunks.length; i += width) {
      const wave = chunks.slice(i, i + width);
      const execute = (companyIds: string[]) => streamingActivities.processStreamingL1MicroBatch({
        ...params.authority,
        runId: params.runId,
        icpId: params.icpId,
        companyIds,
      });
      const settled = pool
        ? await settleInSlots(wave, params.l1MicroBatchConcurrency, execute,
          error => isStreamingCancellation(error) || isExecutionControlError(error))
        : await Promise.allSettled(wave.map(execute));
      for (let idx = 0; idx < settled.length; idx += 1) {
        const item = settled[idx]!;
        if (item.status === 'fulfilled') {
          params.l1Results.push(...item.value.results);
          l1Failed += item.value.failedCount;
          for (const deferred of item.value.deferredRateLimits ?? []) {
            const prev = deferredByCompany.get(deferred.companyId);
            if (!prev || deferred.nextRetryAtMs > prev.nextRetryAtMs) {
              deferredByCompany.set(deferred.companyId, deferred);
            }
          }
        } else {
          if (isStreamingCancellation(item.reason) || isExecutionControlError(item.reason)) {
            throw item.reason;
          }
          l1Failed += wave[idx]?.length ?? 1;
        }
      }
    }
    if (deferredByCompany.size > 0 && patched('streaming-l1-rate-limit-requeue-v1')) {
      const nonBlockingRequeue = patched('streaming-l1-nonblocking-rate-limit-v1');
      const nowMs = Date.now();
      const shortItems: StreamingRateLimitDeferredCompany[] = [];
      const longItems = new Map<string, StreamingRateLimitDeferredCompany>();
      for (const item of deferredByCompany.values()) {
        if (!nonBlockingRequeue && item.nextRetryAtMs - nowMs <= STREAMING_L1_SHORT_RATE_LIMIT_WAIT_MAX_MS) {
          shortItems.push(item);
        } else {
          longItems.set(item.companyId, item);
        }
      }
      if (shortItems.length > 0) {
        const targetWakeMs = Math.max(...shortItems.map((item) => item.nextRetryAtMs));
        const waitMs = Math.max(0, Math.min(STREAMING_L1_SHORT_RATE_LIMIT_WAIT_MAX_MS, targetWakeMs - Date.now()));
        if (waitMs > 0) {
          await sleep(waitMs);
        }
        try {
          const retryRes = await streamingActivities.processStreamingL1MicroBatch({
            ...params.authority,
            runId: params.runId,
            icpId: params.icpId,
            companyIds: shortItems.map((item) => item.companyId),
            attemptNonce: 'tail-1',
          });
          params.l1Results.push(...retryRes.results);
          l1Failed += retryRes.failedCount;
          for (const stillDeferred of retryRes.deferredRateLimits ?? []) {
            longItems.set(stillDeferred.companyId, stillDeferred);
          }
        } catch (retryErr) {
          if (isStreamingCancellation(retryErr) || isExecutionControlError(retryErr)) {
            throw retryErr;
          }
          l1Failed += shortItems.length;
        }
      }
      if (longItems.size > 0) {
        try {
          await startChild(streamingRateLimitRetryWorkflow, {
            workflowId: `streaming-rl-${params.runId}`,
            parentClosePolicy: ParentClosePolicy.ABANDON,
            workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
            args: [
              {
                ...params.authority,
                runId: params.runId,
                icpId: params.icpId,
                items: [...longItems.values()],
              },
            ],
          });
        } catch (childErr) {
          const errName = childErr instanceof Error ? childErr.name : '';
          const alreadyStarted =
            errName === 'WorkflowExecutionAlreadyStartedError' ||
            (childErr instanceof Error && /already started/iu.test(childErr.message));
          if (!alreadyStarted && (isStreamingCancellation(childErr) || isExecutionControlError(childErr))) {
            throw childErr;
          }
        }
      }
    }
    return { failed: l1Failed };
  }

  for (let i = 0; i < params.companyIds.length; i += params.l1Concurrency) {
    const batch = params.companyIds.slice(i, i + params.l1Concurrency);
    const settled = await Promise.allSettled(
      batch.map((companyId) =>
        streamingActivities.processStreamingL1Company({
          ...params.authority,
          runId: params.runId,
          icpId: params.icpId,
          companyId,
        }),
      ),
    );
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        params.l1Results.push(item.value);
      } else {
        if (isStreamingCancellation(item.reason) || isExecutionControlError(item.reason)) {
          throw item.reason;
        }
        l1Failed += 1;
      }
    }
  }
  return { failed: l1Failed };
}

async function runStreamingL2Stage(params: {
  readonly authority: StreamingAuthority;
  readonly runId: string;
  readonly icpId: string;
  readonly topK: readonly StreamingL1CompanyResult[];
  readonly deliveryCount?: number;
  readonly topKCap: number;
  readonly l2Concurrency: number;
  readonly explicitL2Concurrency?: number;
  readonly setStage: (stage: DiscoveryRunStage) => void;
}): Promise<{
  readonly usesAsyncL2: boolean;
  readonly l2WorkflowId: string | null;
  readonly l2Enriched: number;
  readonly l2ContactsFound: number;
  readonly l2Failed: number;
  readonly watchesRegistered: number;
}> {
  let l2Enriched = 0;
  let l2ContactsFound = 0;
  let l2Failed = 0;
  let watchesRegistered = 0;
  const usesAsyncL2 = params.deliveryCount !== undefined || patched('streaming-l1-l2-async-decouple-v1');
  let l2WorkflowId: string | null = null;

  if (usesAsyncL2) {
    const usesParallelL2 = patched(STREAMING_L2_PARALLEL_PATCH_ID);
    const childL2Concurrency =
      usesParallelL2 && params.explicitL2Concurrency === undefined
        ? STREAMING_L2_PARALLEL_CONCURRENCY
        : params.l2Concurrency;
    if ((params.deliveryCount ?? params.topK.length) > 0) {
      params.setStage('contacts');
      l2WorkflowId = `streaming-l2-${params.runId}`;
      try {
        await startChild(streamingL2EnrichmentWorkflow, {
          workflowId: l2WorkflowId,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [
            {
              ...params.authority,
              runId: params.runId,
              icpId: params.icpId,
              topK: params.topK.map((item) => ({ companyId: item.companyId, verdict: item.verdict })),
              ...(params.deliveryCount !== undefined ? { delivery: {
                selectedCount: params.deliveryCount, offset: 0, enriched: 0, contactsFound: 0, failed: 0,
              } } : {}),
              topKCap: params.topKCap,
              l2Concurrency: childL2Concurrency,
              workflowId: l2WorkflowId,
            },
          ],
        });
      } catch (childErr) {
        const errName = childErr instanceof Error ? childErr.name : '';
        const alreadyStarted =
          errName === 'WorkflowExecutionAlreadyStartedError' ||
          (childErr instanceof Error && /already started/iu.test(childErr.message));
        if (!alreadyStarted) {
          if (isStreamingCancellation(childErr) || isExecutionControlError(childErr)) {
            throw childErr;
          }
          l2Failed += 1;
          l2WorkflowId = null;
        }
      }
    }
    return { usesAsyncL2, l2WorkflowId, l2Enriched, l2ContactsFound, l2Failed, watchesRegistered };
  }

  params.setStage('contacts');
  await streamingActivities.startStreamingL2Stage({
    ...params.authority,
    runId: params.runId,
    icpId: params.icpId,
    topKCap: params.topKCap,
    selectedCount: params.topK.length,
  });
  const managedContactEnrichment = patched('streaming-contact-enrichment-v1');

  for (let i = 0; i < params.topK.length; i += params.l2Concurrency) {
    const batch = params.topK.slice(i, i + params.l2Concurrency);
    const settled = await Promise.allSettled(
      batch.map((candidate, offset) =>
        streamingActivities.enrichStreamingTopKCompany({
          ...params.authority,
          runId: params.runId,
          icpId: params.icpId,
          companyId: candidate.companyId,
          ...(managedContactEnrichment && candidate.verdict === 'match' && i + offset < MAX_RUN_ENRICH_COMPANIES
            ? { enrichmentSlot: i + offset }
            : {}),
        }),
      ),
    );
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        l2Enriched += 1;
        l2ContactsFound += item.value.contactsCreated;
      } else {
        if (isStreamingCancellation(item.reason) || isExecutionControlError(item.reason)) {
          throw item.reason;
        }
        l2Failed += 1;
      }
    }
  }

  if (params.topK.length > 0) {
    params.setStage('watches');
    try {
      const watched = await streamingActivities.registerWatchesForRun({
        ...params.authority,
        runId: params.runId,
        icpId: params.icpId,
      });
      watchesRegistered = watched.registered;
    } catch (watchError) {
      if (isStreamingCancellation(watchError) || isExecutionControlError(watchError)) {
        throw watchError;
      }
    }
  }
  return { usesAsyncL2, l2WorkflowId, l2Enriched, l2ContactsFound, l2Failed, watchesRegistered };
}

/**
 * Plan B streaming three-stage discovery workflow:
 * - L0 micro-batch: search queries -> canonical_company upsert FIRST (satisfies SUBJECT_BINDING_HOLD).
 * - L1 micro-batch: per-company single activity (Raw HTTP-first -> thin Crawl4AI fallback -> unified fit-v3 -> Lead upsert).
 * - L2: bounded contact discovery on the frozen verified delivery, subject to current permission.
 * - CancellationScope.nonCancellable finalization: preserves partial counts, marks CANCELLED, always triggers QualifyRequested.
 */
export async function discoveryStreamingWorkflow(input: DiscoveryStreamingInput): Promise<void> {
  const command = decodeCustomerCommand(input);
  if (!command) {
    throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
  }
  const authority = {
    workspaceId: input.workspaceId,
    ...command,
    ...(input.manufacturerNetworkExecution
      ? { manufacturerNetworkExecution: input.manufacturerNetworkExecution }
      : {}),
  };

  // Decide before the first command so old runs cannot acquire a larger grant mid-flight.
  const verifiedDelivery = patched(STREAMING_DELIVERY_PATCH);
  const {
    queryBatchSize,
    l1Concurrency,
    topKCap,
    l2Concurrency,
    l1MicroBatchSize,
    l1MicroBatchConcurrency,
  } = resolveStreamingWorkflowKnobs(input);

  let currentStage: DiscoveryRunStage = 'plan';
  let queriesTotal = 0;
  let queriesCompleted = 0;
  let queriesFailed = 0;
  let queriesSkippedForLease = 0;
  const exhaustedQueries: ExhaustedQuery[] = [];
  let queriesUnreplayable = 0;
  let queriesUpstreamUnavailable = 0;
  const queryStops = () => ({
    ...(queriesSkippedForLease ? { queriesSkippedForLease } : {}),
    ...(queriesUnreplayable ? { queriesUnreplayable } : {}),
    ...(queriesUpstreamUnavailable ? { queriesUpstreamUnavailable } : {}),
  });
  let rawCount = 0;
  let canonicalCount = 0;
  const l1Results: StreamingL1CompanyResult[] = [];
  let l1Failed = 0;
  let l2Selected = 0;
  let l2Enriched = 0;
  let l2ContactsFound = 0;
  let l2Failed = 0;
  let watchesRegistered = 0;

  try {
    const resumeQueries = verifiedDelivery && !!input.resumeRunId && patched('streaming-resume-query-coverage-v1');
    const reuse = verifiedDelivery && input.resumeRunId ? await streamingActivities.reuseStreamingCandidates({
      ...authority, runId: input.runId, icpId: input.icpId, resumeRunId: input.resumeRunId,
      ...(resumeQueries ? { resumeQueries: true } : {}),
    }) : 0;
    if (resumeQueries && typeof reuse === 'number') {
      throw ApplicationFailure.nonRetryable('STREAMING_RESUME_COVERAGE_MISSING');
    }
    const carried = typeof reuse === 'number' ? reuse : reuse.carried;
    const coverage = typeof reuse === 'number' || carried ? undefined : reuse;
    const { queries } = carried ? { queries: [] } : await streamingActivities.loadPlanQueries({
      ...authority,
      planId: input.planId,
    });
    queriesTotal = queries.length;
    const inherited = new Set([...(coverage?.settled ?? []), ...(coverage?.abandoned ?? [])]);
    queriesCompleted = coverage?.settled.length ?? 0;
    queriesFailed = coverage?.abandoned.length ?? 0;
    queriesUnreplayable = coverage?.unreplayable.length ?? 0;
    // Keep the ordinal in the original frozen plan, including in timeout/abandonment handling.
    const pending = queries.map((query, ordinal) => ({ query, ordinal })).filter(item => !inherited.has(item.ordinal));

    await streamingActivities.initStreamingRun({
      ...authority,
      runId: input.runId,
      icpId: input.icpId,
      queriesTotal,
      topKCap: verifiedDelivery ? (input.deliveryTarget === 'all' ? 0 : input.deliveryTarget ?? 100) : topKCap,
    });

    // ── Stage L0: micro-batch recall -> immediate canonical_company upsert (SUBJECT_BINDING_HOLD safe) ──
    currentStage = 'query';
    const queryPool = patched('streaming-windowed-query-pool-v1');
    const width = queryPool ? Math.max(1, pending.length) : queryBatchSize;
    for (let i = 0; i < pending.length; i += width) {
      const batch = pending.slice(i, i + width);
      const execute = ({ query, ordinal }: (typeof pending)[number]) =>
        streamingActivities.executeQuery({
          ...authority,
          runId: input.runId,
          planId: input.planId,
          queryReceiptMode: DISCOVERY_QUERY_RECEIPT_MODE,
          queryOrdinal: ordinal,
          query,
        });
      const settled = queryPool
        ? await settleInSlots(batch, queryBatchSize, execute, (error, offset) =>
          isStreamingCancellation(error) || (isExecutionControlError(error) && !exhaustedQuery(error, batch[offset]!.ordinal)))
        : await Promise.allSettled(batch.map(execute));
      for (const [offset, item] of settled.entries()) {
        if (item.status === 'fulfilled') {
          queriesCompleted += 1;
          rawCount += item.value.rawCount;
          if (item.value.skippedForLease) queriesSkippedForLease += 1;
          if (item.value.unreplayable) queriesUnreplayable += 1;
        } else {
          const exhausted = exhaustedQuery(item.reason, batch[offset]!.ordinal);
          if (exhausted && patched(QUERY_ABANDONMENT_PATCH)) {
            exhaustedQueries.push(exhausted);
            queriesFailed++;
            continue;
          }
          const { errorType } = describeRunFailure(item.reason);
          if (errorType === 'DISCOVERY_QUERY_OPERATION_UNRESOLVED') queriesUnreplayable += 1;
          if (errorType === 'DISCOVERY_RUN_LEASE_EXPIRED') queriesSkippedForLease += 1;
          if (errorType === 'MODEL_PROVIDER_HTTP_UNAVAILABLE' || errorType === 'MODEL_PROVIDER_CONNECTION_NOT_ESTABLISHED') {
            queriesUpstreamUnavailable += 1;
          }
          if (isStreamingCancellation(item.reason) || isExecutionControlError(item.reason)) {
            throw item.reason;
          }
          queriesFailed += 1;
        }
      }
    }

    currentStage = 'canonicalize';
    const canonicalized = carried ? { companies: 0, recoveredQueries: [] } : await streamingActivities.canonicalizeRun({
      ...authority,
      runId: input.runId,
      ...(exhaustedQueries.length ? { exhaustedQueries } : {}),
      ...(coverage ? { resumeQueries: true } : {}),
    });
    for (const result of canonicalized.recoveredQueries ?? []) {
      queriesFailed--;
      queriesCompleted++;
      rawCount += result.rawCount;
      if (result.skippedForLease) queriesSkippedForLease++;
      if (result.unreplayable) queriesUnreplayable++;
    }
    canonicalCount = canonicalized.companies;

    const l0Summary = await streamingActivities.recordStreamingL0Complete({
      ...authority,
      runId: input.runId,
      icpId: input.icpId,
      queriesTotal,
      queriesCompleted,
      candidatesRecalled: rawCount,
      canonicalUpserted: canonicalCount,
    });

    // ── Stage L1: micro-batched fast-tier AI fit (patched) or legacy per-company replay path ──
    currentStage = 'fit';
    const l1Outcome = await runStreamingL1Stage({
      authority,
      runId: input.runId,
      icpId: input.icpId,
      companyIds: l0Summary.companyIds,
      l1Concurrency,
      l1MicroBatchSize,
      l1MicroBatchConcurrency,
      l1Results,
    });
    l1Failed = l1Outcome.failed;

    // ── Stage L2: decoupled async child workflow (patched) or legacy inline L2 replay path ──
    let topK: StreamingL1CompanyResult[] = [];
    let deliveryCount: number | undefined;
    let deliveryCap = topKCap;
    if (verifiedDelivery) {
      const delivery = await streamingActivities.lockStreamingDelivery({
        ...authority, runId: input.runId, icpId: input.icpId,
      });
      deliveryCount = delivery.contactAllowed ? delivery.selectedCount : 0;
      deliveryCap = delivery.deliveryTarget === 'all' ? delivery.selectedCount : delivery.deliveryTarget;
    } else {
      const l2MatchOnly = patched('streaming-l2-match-only-v1');
      const priorityPool = patched(STREAMING_L2_PRIORITY_PATCH);
      const allowAcceptedWeak = patched('streaming-l2-accepted-weak-v1');
      // Earlier micro-batches may have returned a representative that later evidence replaced.
      const duplicates = patched('streaming-buyer-representatives-v1') && l1Results.length
        ? new Set(await streamingActivities.readDuplicateBuyerIds({ ...authority, runId: input.runId, icpId: input.icpId }))
        : new Set<string>();
      const representatives = l1Results.filter(item => !duplicates.has(item.companyId));
      if (allowAcceptedWeak) {
        // E-110：人工明确采纳（且未禁联/未制裁隔离）的弱匹配公司同样可进入找人候选；未采纳弱匹配与不匹配仍不进入。
        const l2CandidatePool = representatives.filter(
          (item) => item.verdict === 'match' || item.verdict === 'weak',
        );
        const hasWeakCandidate = l2CandidatePool.some((item) => item.verdict === 'weak');
        const matchCount = l2CandidatePool.filter((item) => item.verdict === 'match').length;
        const shouldQueryAccepted =
          l2CandidatePool.length > 0 && (hasWeakCandidate || (priorityPool && matchCount > topKCap));
        const accepted = shouldQueryAccepted
          ? new Set(
              await streamingActivities.readAcceptedL2Companies({
                ...authority,
                runId: input.runId,
                icpId: input.icpId,
                companyIds: l2CandidatePool.map((item) => item.companyId),
              }),
            )
          : new Set<string>();
        const eligible = selectTopKStreamingCompanies(
          representatives,
          priorityPool ? representatives.length : topKCap,
          { includeWeak: !l2MatchOnly, acceptedCompanyIds: accepted },
        );
        const acceptedItems = eligible.filter((item) => accepted.has(item.companyId));
        const ordinary = eligible
          .filter((item) => !accepted.has(item.companyId))
          .slice(0, Math.max(0, topKCap - acceptedItems.length));
        const selected = new Set([
          ...acceptedItems.slice(0, topKCap).map((item) => item.companyId),
          ...ordinary.map((item) => item.companyId),
        ]);
        topK = eligible.filter((item) => selected.has(item.companyId)).slice(0, topKCap);
      } else {
        const eligible = selectTopKStreamingCompanies(representatives, priorityPool ? representatives.length : topKCap, {
          includeWeak: !l2MatchOnly,
        });
        // An accepted company below the ordinary score cut must also reach the child.
        const accepted = priorityPool && eligible.length > topKCap
          ? new Set(await streamingActivities.readAcceptedL2Companies({
              ...authority, runId: input.runId, icpId: input.icpId, companyIds: eligible.map(item => item.companyId),
            }))
          : new Set<string>();
        const acceptedCount = eligible.filter(item => accepted.has(item.companyId)).length;
        const ordinary = eligible.filter(item => !accepted.has(item.companyId)).slice(0, Math.max(0, topKCap - acceptedCount));
        const selected = new Set([...accepted, ...ordinary.map(item => item.companyId)]);
        topK = eligible.filter(item => selected.has(item.companyId)).slice(0, topKCap);
      }
    }
    l2Selected = deliveryCount ?? topK.length;
    const l2Outcome = await runStreamingL2Stage({
      authority,
      runId: input.runId,
      icpId: input.icpId,
      topK,
      deliveryCount,
      topKCap: deliveryCap,
      l2Concurrency,
      explicitL2Concurrency: input.streamingL2Concurrency,
      setStage: (stage) => {
        currentStage = stage;
      },
    });
    const usesAsyncL2 = l2Outcome.usesAsyncL2;
    const l2WorkflowId = l2Outcome.l2WorkflowId;
    l2Enriched = l2Outcome.l2Enriched;
    l2ContactsFound = l2Outcome.l2ContactsFound;
    l2Failed = l2Outcome.l2Failed;
    watchesRegistered = l2Outcome.watchesRegistered;

    const status = resolveStreamingOutcome({
      l0QueriesFailed: queriesFailed + queriesSkippedForLease + queriesUnreplayable,
      l1Total: l0Summary.companyIds.length,
      l1Processed: l1Results.length,
      l1Failed,
      l2Failed,
    });

    await CancellationScope.nonCancellable(async () => {
      await cleanup.finalizeStreamingRun({
        ...authority,
        runId: input.runId,
        planId: input.planId,
        icpId: input.icpId,
        status,
        ...(usesAsyncL2 && l2WorkflowId
          ? { l2AsyncDispatched: true, l2WorkflowId }
          : {}),
        summary: {
          ...queryStops(),
          queriesTotal,
          queriesCompleted,
          queriesFailed,
          rawCount,
          canonicalCount,
          l1Processed: l1Results.length,
          l1Failed,
          l2Selected,
          l2Enriched,
          l2ContactsFound,
          l2Failed,
          watchesRegistered,
        },
      });
    });
  } catch (error) {
    const cancelled = isStreamingCancellation(error);
    const failure = cancelled ? undefined : describeDiscoveryRunFailure(currentStage, error);
    await CancellationScope.nonCancellable(async () => {
      await cleanup.finalizeStreamingRun({
        ...authority,
        runId: input.runId,
        planId: input.planId,
        icpId: input.icpId,
        status: cancelled ? 'CANCELLED' : 'FAILED',
        ...(failure ? { failure } : {}),
        summary: {
          ...queryStops(),
          queriesTotal,
          queriesCompleted,
          queriesFailed,
          rawCount,
          canonicalCount,
          l1Processed: l1Results.length,
          l1Failed,
          l2Selected,
          l2Enriched,
          l2ContactsFound,
          l2Failed,
          watchesRegistered,
        },
      });
    });
    if (!cancelled) throw error;
  }
}
