import {
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  patched,
  proxyActivities,
} from '@temporalio/workflow';
import { isCustomerCommand, type CustomerCommand } from './customer-command';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import {
  STREAMING_L2_PARALLEL_CONCURRENCY,
  STREAMING_L2_PARALLEL_PATCH_ID,
  STREAMING_L2_PRIORITY_PATCH,
  STREAMING_L2_PRIORITY_CONCURRENCY,
} from './discovery.streaming-knobs';
import type { QualifyActivities } from './qualify.activities';
import type { DiscoveryActivities } from './discovery.activities';
import type { StreamingDiscoveryActivities } from './discovery.streaming.activities';

export interface StreamingL2CandidateInput {
  readonly companyId: string;
  readonly verdict: 'match' | 'weak' | 'mismatch';
}

export interface StreamingL2EnrichmentInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly icpId: string;
  readonly executionContractVersion: CustomerCommand['executionContractVersion'];
  readonly commandId: string;
  readonly topK: readonly StreamingL2CandidateInput[];
  readonly topKCap: number;
  readonly l2Concurrency: number;
  readonly workflowId?: string;
}

const l2Activities = proxyActivities<
  Pick<DiscoveryActivities, 'registerWatchesForRun'> & Pick<QualifyActivities, 'refreshStreamingL2Lead'> &
    Pick<
      StreamingDiscoveryActivities,
      'readAcceptedL2Companies' | 'startStreamingL2Stage' | 'enrichStreamingTopKCompany' | 'completeStreamingL2Stage'
    >
>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2, initialInterval: '5s', backoffCoefficient: 2 },
});


/**
 * Decoupled asynchronous L2 contact enrichment + website watch workflow (Wave 2 Track B).
 *
 * Launched by `discoveryStreamingWorkflow` with `ParentClosePolicy.ABANDON` and deterministic
 * `workflowId = streaming-l2-${runId}` so L1 discovery/fit finishes cleanly to `DONE` without
 * blocking on slow L2 contact enrichment, while L2 remains bounded, idempotent, and observable.
 */
export async function streamingL2EnrichmentWorkflow(
  input: StreamingL2EnrichmentInput,
): Promise<void> {
  if (!isCustomerCommand(input)) {
    throw ApplicationFailure.nonRetryable('CUSTOMER_COMMAND_BINDING_INVALID', 'CUSTOMER_COMMAND_BINDING_INVALID');
  }
  const authority = {
    workspaceId: input.workspaceId,
    executionContractVersion: input.executionContractVersion,
    commandId: input.commandId,
  };
  const usesParallelPool = patched(STREAMING_L2_PARALLEL_PATCH_ID);
  const refreshLead = patched('streaming-l2-refresh-qualified-lead-v1');
  const priorityPool = patched(STREAMING_L2_PRIORITY_PATCH);
  const maxConcurrency = priorityPool ? STREAMING_L2_PRIORITY_CONCURRENCY : STREAMING_L2_PARALLEL_CONCURRENCY;
  const defaultConcurrency = usesParallelPool ? maxConcurrency : 2;
  const concurrency = Math.max(
    1,
    Math.min(maxConcurrency, Math.trunc(input.l2Concurrency || defaultConcurrency)),
  );
  const topK = input.topK ?? [];

  async function enrich(candidate: StreamingL2CandidateInput, index: number) {
    const company = { ...authority, runId: input.runId, icpId: input.icpId, companyId: candidate.companyId };
    const result = await l2Activities.enrichStreamingTopKCompany({
      ...company,
      ...(candidate.verdict === 'match' && index < MAX_RUN_ENRICH_COMPANIES ? { enrichmentSlot: index } : {}),
    });
    if (refreshLead) await l2Activities.refreshStreamingL2Lead(company);
    return result;
  }

  let enriched = 0;
  let contactsFound = 0;
  let failed = 0;
  let watchesRegistered = 0;

  try {
    await l2Activities.startStreamingL2Stage({
      ...authority,
      runId: input.runId,
      icpId: input.icpId,
      topKCap: input.topKCap,
      selectedCount: topK.length,
    });

    if (priorityPool) {
      // Keep the original score/verdict order and paid-slot allocation. Only move a
      // newly accepted company ahead of other pending work at the next free slot.
      const pending = topK.map((candidate, index) => ({ candidate, index }));
      const running = new Set<Promise<void>>();
      let fatal: { error: unknown } | undefined;
      try {
        while (pending.length && !fatal) {
          const accepted = new Set(await l2Activities.readAcceptedL2Companies({
            ...authority, runId: input.runId, icpId: input.icpId,
            companyIds: pending.map(item => item.candidate.companyId),
          }));
          while (pending.length && running.size < concurrency && !fatal) {
            const firstAccepted = pending.findIndex(item => accepted.has(item.candidate.companyId));
            const [{ candidate, index }] = pending.splice(Math.max(firstAccepted, 0), 1);
            const job = enrich(candidate, index).then(result => {
              enriched++;
              contactsFound += result.contactsCreated;
            }, error => {
              if (isCancellation(error) || isExecutionControlError(error)) fatal ??= { error };
              else failed++;
            }).finally(() => running.delete(job));
            running.add(job);
          }
          if (running.size) await Promise.race(running);
        }
      } finally {
        await Promise.all(running);
      }
      if (fatal) throw fatal.error;
    } else if (usesParallelPool) {
      let nextIndex = 0;
      let fatalError: unknown = null;
      const workerCount = Math.min(concurrency, topK.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < topK.length && !fatalError) {
          const idx = nextIndex;
          nextIndex += 1;
          const candidate = topK[idx]!;
          try {
            const res = await enrich(candidate, idx);
            enriched += 1;
            contactsFound += res.contactsCreated;
          } catch (err) {
            if (isCancellation(err) || isExecutionControlError(err)) {
              if (!fatalError) fatalError = err;
              break;
            }
            failed += 1;
          }
        }
      });
      await Promise.all(workers);
      if (fatalError) throw fatalError;
    } else {
      for (let i = 0; i < topK.length; i += concurrency) {
        const batch = topK.slice(i, i + concurrency);
        const settled = await Promise.allSettled(
          batch.map((candidate, offset) => enrich(candidate, i + offset)),
        );
        for (const item of settled) {
          if (item.status === 'fulfilled') {
            enriched += 1;
            contactsFound += item.value.contactsCreated;
          } else {
            if (isCancellation(item.reason) || isExecutionControlError(item.reason)) {
              throw item.reason;
            }
            failed += 1;
          }
        }
      }
    }

    if (topK.length > 0) {
      try {
        const watched = await l2Activities.registerWatchesForRun({
          ...authority,
          runId: input.runId,
          icpId: input.icpId,
        });
        watchesRegistered = watched.registered;
      } catch (watchError) {
        if (isCancellation(watchError) || isExecutionControlError(watchError)) {
          throw watchError;
        }
      }
    }

    await CancellationScope.nonCancellable(async () => {
      await l2Activities.completeStreamingL2Stage({
        ...authority,
        runId: input.runId,
        status: 'done',
        selected: topK.length,
        enriched,
        contactsFound,
        watchesRegistered,
        failed,
        workflowId: input.workflowId ?? `streaming-l2-${input.runId}`,
      });
    });
  } catch (error) {
    const cancelled = isCancellation(error);
    await CancellationScope.nonCancellable(async () => {
      await l2Activities.completeStreamingL2Stage({
        ...authority,
        runId: input.runId,
        status: cancelled ? 'cancelled' : 'failed',
        selected: topK.length,
        enriched,
        contactsFound,
        watchesRegistered,
        failed,
        workflowId: input.workflowId ?? `streaming-l2-${input.runId}`,
      });
    });
    if (!cancelled) throw error;
  }
}
