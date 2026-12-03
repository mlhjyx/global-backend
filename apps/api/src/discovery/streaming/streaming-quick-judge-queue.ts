import { waitForContactSourceSlot } from '../../execution-limits/contact-source-clock';
import {
  STREAMING_L1_QUICK_SLOTS, STREAMING_L1_QUICK_TOTAL_MS, STREAMING_L1_READY_GROUP_SIZE,
} from '../../execution-limits/streaming-l1-limits';
import { TenantConcurrencySemaphore } from '../../runtime/tenant-concurrency-semaphore';
import { withFetchDeadline } from './fetch-deadline';
import type { FastBatchJudgmentItem, MicroBatchFitCandidate } from './micro-batch-fit';

const slots = new TenantConcurrencySemaphore({
  name: 'streaming_l1_quick_judge', perTenantLimit: STREAMING_L1_QUICK_SLOTS,
  globalLimit: STREAMING_L1_QUICK_SLOTS, acquireTimeoutMs: 0,
});

type Judge = (candidates: readonly MicroBatchFitCandidate[], signal: AbortSignal) => Promise<readonly FastBatchJudgmentItem[]>;
type OnTiming = (id: string, stage: 'quickPermit' | 'quick', ms: number) => void;

interface PendingJudgment {
  candidate: MicroBatchFitCandidate;
  queuedAt: number;
  judge: Judge;
  onTiming: OnTiming;
  resolve: (item: FastBatchJudgmentItem | undefined) => void;
  reject: (error: unknown) => void;
}

/** One Activity owns the candidates and their model context. Only the four wire slots are shared. */
export class StreamingQuickJudgeQueue {
  private readonly pending: PendingJudgment[] = [];
  private acquiring = false;

  constructor(
    private readonly workspaceId: string,
    private readonly signal?: AbortSignal,
    private readonly batchSize = STREAMING_L1_READY_GROUP_SIZE,
    private readonly admissionSignal = signal,
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Invalid quick judge batch size');
  }

  submit(candidate: MicroBatchFitCandidate, judge: Judge, onTiming: OnTiming): Promise<FastBatchJudgmentItem | undefined> {
    this.admissionSignal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      this.pending.push({ candidate, queuedAt: performance.now(), judge, onTiming, resolve, reject });
      if (!this.acquiring) void this.dispatch();
    });
  }

  private async dispatch(): Promise<void> {
    this.acquiring = true;
    try {
      while (this.pending.length) {
        const release = await waitForContactSourceSlot(() => slots.acquire(this.workspaceId, this.admissionSignal));
        if (this.admissionSignal?.aborted) {
          release();
          throw this.admissionSignal.reason;
        }
        // Keep just one waiter per Activity. Peers arriving while it waits can share this call.
        const group = this.pending.splice(0, this.batchSize);
        void this.runGroup(group, release);
      }
    } catch (error) {
      for (const item of this.pending.splice(0)) item.reject(error);
    } finally {
      this.acquiring = false;
    }
  }

  private async runGroup(group: PendingJudgment[], release: () => void): Promise<void> {
    const start = performance.now();
    try {
      for (const item of group) item.onTiming(item.candidate.companyId, 'quickPermit', start - item.queuedAt);
      const candidates = group.map(item => item.candidate);
      // The leading company supplies this group's correlation sequence and sends all members for authorization.
      const judgments = await withFetchDeadline(this.signal, STREAMING_L1_QUICK_TOTAL_MS,
        signal => group[0]!.judge(candidates, signal)).finally(() => {
        const elapsed = performance.now() - start;
        for (const item of group) item.onTiming(item.candidate.companyId, 'quick', elapsed);
      });
      const byIndex = new Map(judgments.map(item => [item.index, item]));
      group.forEach((item, index) => item.resolve(byIndex.get(index)));
    } catch (error) {
      for (const item of group) item.reject(error);
    } finally {
      release();
    }
  }
}
