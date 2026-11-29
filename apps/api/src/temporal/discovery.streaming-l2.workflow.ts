import {
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  patched,
  proxyActivities,
} from '@temporalio/workflow';
import {
  parseExecutionBudgetBinding,
  type ExecutionBudgetBinding,
} from '../execution-budget/execution-budget-binding';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import {
  STREAMING_L2_PARALLEL_CONCURRENCY,
  STREAMING_L2_PARALLEL_PATCH_ID,
} from './discovery.streaming-knobs';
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
  readonly executionContractVersion: number;
  readonly executionBudget: unknown;
  readonly topK: readonly StreamingL2CandidateInput[];
  readonly topKCap: number;
  readonly l2Concurrency: number;
  readonly workflowId?: string;
}

const l2Activities = proxyActivities<
  Pick<DiscoveryActivities, 'registerWatchesForRun'> &
    Pick<
      StreamingDiscoveryActivities,
      'startStreamingL2Stage' | 'enrichStreamingTopKCompany' | 'completeStreamingL2Stage'
    >
>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '5 minutes',
  retry: { maximumAttempts: 2, initialInterval: '5s', backoffCoefficient: 2 },
});

function requireL2Authority(input: StreamingL2EnrichmentInput): ExecutionBudgetBinding {
  try {
    if (input.executionContractVersion !== 2) throw new Error('invalid contract version');
    return parseExecutionBudgetBinding(input.executionBudget, {
      scopeKey: input.workspaceId,
      purpose: 'discovery.run',
      subjectType: 'discovery_run',
    });
  } catch {
    throw ApplicationFailure.nonRetryable(
      'EXECUTION_BUDGET_WORKFLOW_INPUT_INVALID',
      'EXECUTION_BUDGET_WORKFLOW_INPUT_INVALID',
    );
  }
}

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
  const executionBudget = requireL2Authority(input);
  const authority = {
    workspaceId: input.workspaceId,
    executionContractVersion: 2 as const,
    executionBudget,
  };
  const usesParallelPool = patched(STREAMING_L2_PARALLEL_PATCH_ID);
  const defaultConcurrency = usesParallelPool ? STREAMING_L2_PARALLEL_CONCURRENCY : 2;
  const concurrency = Math.max(
    1,
    Math.min(STREAMING_L2_PARALLEL_CONCURRENCY, Math.trunc(input.l2Concurrency || defaultConcurrency)),
  );
  const topK = input.topK ?? [];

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

    if (usesParallelPool) {
      let nextIndex = 0;
      let fatalError: unknown = null;
      const workerCount = Math.min(concurrency, topK.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < topK.length && !fatalError) {
          const idx = nextIndex;
          nextIndex += 1;
          const candidate = topK[idx]!;
          try {
            const res = await l2Activities.enrichStreamingTopKCompany({
              ...authority,
              runId: input.runId,
              icpId: input.icpId,
              companyId: candidate.companyId,
              ...(candidate.verdict === 'match' && idx < MAX_RUN_ENRICH_COMPANIES
                ? { enrichmentSlot: idx }
                : {}),
            });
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
          batch.map((candidate, offset) =>
            l2Activities.enrichStreamingTopKCompany({
              ...authority,
              runId: input.runId,
              icpId: input.icpId,
              companyId: candidate.companyId,
              ...(candidate.verdict === 'match' && i + offset < MAX_RUN_ENRICH_COMPANIES
                ? { enrichmentSlot: i + offset }
                : {}),
            }),
          ),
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
