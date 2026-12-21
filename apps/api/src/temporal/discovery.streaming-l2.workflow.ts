import { isStreamingCancellation } from './streaming-cancellation';
import {
  ApplicationFailure,
  CancellationScope,
  continueAsNew,
  patched,
  proxyActivities,
} from '@temporalio/workflow';
import { isCustomerCommand, type CustomerCommand } from './customer-command';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import {
  STREAMING_DELIVERY_PATCH,
  STREAMING_L2_PARALLEL_CONCURRENCY,
  STREAMING_L2_PARALLEL_PATCH_ID,
  STREAMING_L2_PRIORITY_PATCH,
} from './discovery.streaming-knobs';
import type { QualifyActivities } from './qualify.activities';
import type { DiscoveryActivities } from './discovery.activities';
import type { StreamingDiscoveryActivities } from './discovery.streaming.activities';

export interface StreamingL2CandidateInput {
  readonly companyId: string;
  readonly verdict: 'match' | 'weak' | 'mismatch';
  readonly position?: number;
}

export interface StreamingL2EnrichmentInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly icpId: string;
  readonly executionContractVersion: CustomerCommand['executionContractVersion'];
  readonly commandId: string;
  readonly topK: readonly StreamingL2CandidateInput[];
  readonly delivery?: {
    readonly selectedCount: number;
    readonly offset: number;
    readonly enriched: number;
    readonly contactsFound: number;
    readonly failed: number;
  };
  readonly topKCap: number;
  readonly l2Concurrency: number;
  readonly workflowId?: string;
}

const l2Activities = proxyActivities<
  Pick<DiscoveryActivities, 'registerWatchesForRun'> & Pick<QualifyActivities, 'refreshStreamingL2Lead'> &
    Pick<
      StreamingDiscoveryActivities,
      'readStreamingDeliveryPage' | 'readAcceptedL2Companies' | 'startStreamingL2Stage' | 'enrichStreamingTopKCompany' | 'completeStreamingL2Stage'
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
  const verifiedDelivery = patched(STREAMING_DELIVERY_PATCH);
  const delivery = verifiedDelivery ? input.delivery : undefined;
  const usesParallelPool = patched(STREAMING_L2_PARALLEL_PATCH_ID);
  const refreshLead = patched('streaming-l2-refresh-qualified-lead-v1');
  const priorityPool = !verifiedDelivery && patched(STREAMING_L2_PRIORITY_PATCH);
  const defaultConcurrency = usesParallelPool ? STREAMING_L2_PARALLEL_CONCURRENCY : 2;
  const concurrency = Math.max(
    1,
    Math.min(STREAMING_L2_PARALLEL_CONCURRENCY, Math.trunc(input.l2Concurrency || defaultConcurrency)),
  );
  let topK: readonly StreamingL2CandidateInput[] = verifiedDelivery ? [] : input.topK ?? [];
  const selected = delivery?.selectedCount ?? topK.length;

  async function enrich(candidate: StreamingL2CandidateInput, index: number) {
    const company = { ...authority, runId: input.runId, icpId: input.icpId, companyId: candidate.companyId };
    const position = delivery ? candidate.position! : index;
    const result = await l2Activities.enrichStreamingTopKCompany({
      ...company,
      ...(delivery ? { deliveryPosition: position } : {}),
      ...(candidate.verdict === 'match' && position < MAX_RUN_ENRICH_COMPANIES ? { enrichmentSlot: position } : {}),
    });
    // Recovery proves the contact write, not delivery of the separate lead refresh.
    if (refreshLead && (!verifiedDelivery || !result.skipped)) {
      const refresh = await l2Activities.refreshStreamingL2Lead({
        ...company, ...(delivery ? { deliveryPosition: position } : {}),
      });
      if (delivery && refresh?.skipped) return { ...result, skipped: refresh.skipped };
    }
    return result;
  }

  let enriched = delivery?.enriched ?? 0;
  let contactsFound = delivery?.contactsFound ?? 0;
  let failed = delivery?.failed ?? 0;
  let watchesRegistered = 0;

  try {
    if (delivery) {
      topK = await l2Activities.readStreamingDeliveryPage({
        ...authority, runId: input.runId, icpId: input.icpId, offset: delivery.offset, selectedCount: selected,
      });
    }
    if (!delivery?.offset) await l2Activities.startStreamingL2Stage({
      ...authority,
      runId: input.runId,
      icpId: input.icpId,
      topKCap: input.topKCap,
      selectedCount: selected,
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
              if (isStreamingCancellation(error) || isExecutionControlError(error)) fatal ??= { error };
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
    } else if (delivery || usesParallelPool) {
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
            if (delivery && res.skipped) {
              failed++;
              continue;
            }
            enriched += 1;
            contactsFound += res.contactsCreated;
          } catch (err) {
            if (isStreamingCancellation(err) || isExecutionControlError(err)) {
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
            if (isStreamingCancellation(item.reason) || isExecutionControlError(item.reason)) {
              throw item.reason;
            }
            failed += 1;
          }
        }
      }
    }

    if (!verifiedDelivery && topK.length > 0) {
      try {
        const watched = await l2Activities.registerWatchesForRun({
          ...authority,
          runId: input.runId,
          icpId: input.icpId,
        });
        watchesRegistered = watched.registered;
      } catch (watchError) {
        if (isStreamingCancellation(watchError) || isExecutionControlError(watchError)) {
          throw watchError;
        }
      }
    }

    if (!delivery || delivery.offset + topK.length >= selected) await CancellationScope.nonCancellable(async () => {
      await l2Activities.completeStreamingL2Stage({
        ...authority,
        runId: input.runId,
        status: 'done',
        selected,
        enriched,
        contactsFound,
        watchesRegistered,
        failed,
        workflowId: input.workflowId ?? `streaming-l2-${input.runId}`,
      });
    });
  } catch (error) {
    const cancelled = isStreamingCancellation(error);
    await CancellationScope.nonCancellable(async () => {
      await l2Activities.completeStreamingL2Stage({
        ...authority,
        runId: input.runId,
        status: cancelled ? 'cancelled' : 'failed',
        selected,
        enriched,
        contactsFound,
        watchesRegistered,
        failed,
        workflowId: input.workflowId ?? `streaming-l2-${input.runId}`,
      });
    });
    if (!cancelled) throw error;
    return;
  }
  // Continue outside the failure handler. Temporal implements this command by throwing.
  if (delivery && delivery.offset + topK.length < selected) {
    return continueAsNew<typeof streamingL2EnrichmentWorkflow>({
      ...input, topK: [],
      delivery: { offset: delivery.offset + topK.length, selectedCount: selected, enriched, contactsFound, failed },
    });
  }
}
