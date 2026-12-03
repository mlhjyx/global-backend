import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { STREAMING_L1_BUYER_REVIEW_MS } from '../../execution-limits/streaming-l1-limits';
import { TenantConcurrencySemaphore, TenantConcurrencyTimeoutError } from '../../runtime/tenant-concurrency-semaphore';
import type { BuyerSourceEvidence, BuyerSourceStepTiming } from './buyer-qualification';
import { WebsiteDeadline, withFetchDeadline } from './fetch-deadline';

const MIN_CHECK_MS = 100;
const slots = new TenantConcurrencySemaphore({
  name: 'streaming_l1_buyer_source', perTenantLimit: 4, globalLimit: 4, acquireTimeoutMs: STREAMING_L1_BUYER_REVIEW_MS,
});

export type ReadBuyerSource = (signal: AbortSignal, observe: (snapshot: () => BuyerSourceEvidence) => void,
  early: boolean) => Promise<BuyerSourceEvidence>;

interface BuyerSourceReviewOptions {
  workspaceId: string;
  signal?: AbortSignal;
  remainingCompanyBudgetMs?: () => number;
  onControlError?: (error: unknown) => void;
  read: ReadBuyerSource;
}

export function createBuyerSourceReview(options: BuyerSourceReviewOptions) {
  const cancel = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
  let pending: Promise<BuyerSourceEvidence> | undefined;
  let queueStartedAt: number | undefined;
  let queueTiming: BuyerSourceStepTiming | undefined;
  let partial: (() => BuyerSourceEvidence) | undefined;
  let completed: BuyerSourceEvidence | undefined;
  const remaining = () => options.remainingCompanyBudgetMs?.() ?? STREAMING_L1_BUYER_REVIEW_MS;
  const attach = (evidence: BuyerSourceEvidence): BuyerSourceEvidence => ({
    ...evidence,
    ...(queueTiming ? { timings: { ...evidence.timings, queue: queueTiming } } : {}),
  });
  const expired = (reason: NonNullable<BuyerSourceEvidence['stopReason']>): BuyerSourceEvidence => {
    if (!queueTiming && queueStartedAt !== undefined) queueTiming = {
      ms: Math.min(STREAMING_L1_BUYER_REVIEW_MS, Math.round(performance.now() - queueStartedAt)), state: 'deadline',
    };
    const snapshot = partial?.() ?? { status: 'deadline' as const };
    return attach({ ...snapshot, status: 'deadline', stopReason: reason });
  };

  const launch = (budgetMs: number, early: boolean) => {
    pending = (async () => {
      signal.throwIfAborted();
      if (budgetMs < MIN_CHECK_MS) return expired('budget');
      const deadline = performance.now() + budgetMs;
      const queuedAt = performance.now();
      queueStartedAt = queuedAt;
      try {
        const release = await withFetchDeadline(signal, budgetMs, live => slots.acquire(options.workspaceId, live));
        queueTiming = { ms: Math.min(STREAMING_L1_BUYER_REVIEW_MS, Math.round(performance.now() - queuedAt)), state: 'completed' };
        try {
          const wireMs = Math.min(deadline - performance.now(), remaining());
          if (wireMs < MIN_CHECK_MS) return expired('budget');
          const result = await withFetchDeadline(signal, wireMs, live => options.read(live, snapshot => {
            partial = snapshot;
          }, early));
          completed = attach(result);
          return completed;
        } finally {
          release();
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        const isDeadline = error instanceof WebsiteDeadline || error instanceof TenantConcurrencyTimeoutError;
        if (!isDeadline && isExecutionControlError(error)) {
          if (early && !signal.aborted) options.onControlError?.(error);
          throw error;
        }
        if (!queueTiming) queueTiming = {
          ms: Math.min(STREAMING_L1_BUYER_REVIEW_MS, Math.round(performance.now() - queuedAt)), state: isDeadline ? 'deadline' : 'unavailable',
        };
        return isDeadline ? expired(partial ? 'reading' : 'queue')
          : attach({ ...partial?.(), status: 'unavailable' });
      }
    })();
    // The model may finish without joining the prefetch promise.
    void pending.catch(() => undefined);
    return pending;
  };

  return {
    startEarly() {
      if (!pending && !signal.aborted) launch(Math.min(STREAMING_L1_BUYER_REVIEW_MS, remaining()), true);
    },
    completed: () => completed,
    finish(remainingStageMs: number): Promise<BuyerSourceEvidence> {
      options.signal?.throwIfAborted();
      if (pending) return pending;
      // The model's stage deadline must not cut short a source read with its own
      // deadline. Callers without a company clock still supply a stage allowance.
      const available = options.remainingCompanyBudgetMs?.() ?? remainingStageMs;
      return launch(Math.min(STREAMING_L1_BUYER_REVIEW_MS, available), false);
    },
    cancel() {
      cancel.abort(new WebsiteDeadline());
    },
  };
}
