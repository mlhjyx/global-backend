import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { TenantConcurrencySemaphore, TenantConcurrencyTimeoutError } from '../../runtime/tenant-concurrency-semaphore';
import type { BuyerSourceEvidence, BuyerSourceStepTiming } from './buyer-qualification';
import { WebsiteDeadline, withFetchDeadline } from './fetch-deadline';

const CHECK_MS = 6_000;
const EARLY_CHECK_MS = 10_000;
const MAX_JOIN_MS = 4_000;
const MIN_CHECK_MS = 100;
const slots = new TenantConcurrencySemaphore({
  name: 'streaming_l1_buyer_source', perTenantLimit: 4, globalLimit: 4, acquireTimeoutMs: EARLY_CHECK_MS,
});

export type ReadBuyerSource = (signal: AbortSignal, observe: (snapshot: () => BuyerSourceEvidence) => void,
  early: boolean) => Promise<BuyerSourceEvidence>;

interface BuyerSourceReviewOptions {
  workspaceId: string;
  signal?: AbortSignal;
  remainingCompanyBudgetMs?: () => number;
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
  const remaining = () => options.remainingCompanyBudgetMs?.() ?? EARLY_CHECK_MS;
  const attach = (evidence: BuyerSourceEvidence): BuyerSourceEvidence => ({
    ...evidence,
    ...(queueTiming ? { timings: { ...evidence.timings, queue: queueTiming } } : {}),
  });
  const expired = (reason: NonNullable<BuyerSourceEvidence['stopReason']>): BuyerSourceEvidence => {
    if (!queueTiming && queueStartedAt !== undefined) queueTiming = {
      ms: Math.min(EARLY_CHECK_MS, Math.round(performance.now() - queueStartedAt)), state: 'deadline',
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
        queueTiming = { ms: Math.min(EARLY_CHECK_MS, Math.round(performance.now() - queuedAt)), state: 'completed' };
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
        if (!isDeadline && isExecutionControlError(error)) throw error;
        if (!queueTiming) queueTiming = {
          ms: Math.min(EARLY_CHECK_MS, Math.round(performance.now() - queuedAt)), state: isDeadline ? 'deadline' : 'unavailable',
        };
        return isDeadline ? expired(partial ? 'reading' : 'queue')
          : attach({ ...partial?.(), status: 'unavailable' });
      }
    })();
    // Prefetch may finish before the model decides whether it needs evidence.
    void pending.catch(() => undefined);
    return pending;
  };

  return {
    startEarly() {
      if (!pending && !signal.aborted) launch(Math.min(EARLY_CHECK_MS, remaining()), true);
    },
    completed: () => completed,
    async finish(remainingStageMs: number): Promise<BuyerSourceEvidence> {
      options.signal?.throwIfAborted();
      const started = pending;
      if (!started) return launch(Math.min(CHECK_MS, remainingStageMs, remaining()), false);
      try {
        return await withFetchDeadline(options.signal, Math.max(0, Math.min(MAX_JOIN_MS, remaining())), () => started);
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!(error instanceof WebsiteDeadline)) throw error;
        const result = expired('join');
        cancel.abort(error);
        return result;
      }
    },
    cancel() {
      cancel.abort(new WebsiteDeadline());
    },
  };
}
