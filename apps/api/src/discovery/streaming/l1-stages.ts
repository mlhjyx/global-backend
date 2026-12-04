import { recordAcquisitionDeadline } from '../../runtime/acquisition-call-observation';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import type { DomainLookupTiming, SearchSummaryUnavailableDiagnostic } from '../../runtime/domain-lookup-timing';

type TimedStage = 'domain' | 'fetch' | 'extract';

export class L1StageTimeout extends Error {
  constructor(readonly stage: TimedStage) {
    super(`L1 timeout at ${stage}`);
  }
}

/** Whole-company ceiling for the timed steps, as a multiple of one step's budget. */
const COMPANY_BUDGET_MULTIPLIER = 2.5;

/**
 * One company's timings. Each retry gets a fresh deadline for the unfinished step, but every
 * step (retries included) is capped by what is left of the company budget. The budget clock
 * starts at the first timed step, so the queue wait for a fetch permit does not consume it.
 */
export class L1Stages {
  domainLookup?: DomainLookupTiming;
  summarySearchUnavailable?: SearchSummaryUnavailableDiagnostic;
  readonly ms = { permit: 0, domain: 0, fetch: 0, registry: 0, extract: 0, ready: 0, quickPermit: 0, quick: 0, sales: 0, buyerEvidence: 0, strongPermit: 0, strong: 0, writebackQueue: 0, writeback: 0 };
  readonly retries = { domain: 0, fetch: 0, extract: 0 };
  private budgetStartedAt: number | undefined;

  constructor(private readonly timeoutMs: number, readonly cancellation?: AbortSignal) {}

  remainingBudgetMs(): number {
    this.budgetStartedAt ??= performance.now();
    return this.timeoutMs * COMPANY_BUDGET_MULTIPLIER - (performance.now() - this.budgetStartedAt);
  }

  async measure<T>(stage: keyof typeof this.ms, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.ms[stage] += Math.round(performance.now() - start);
    }
  }

  async run<T>(stage: TimedStage, work: (signal: AbortSignal) => Promise<T>, retry = true): Promise<T> {
    return this.measure(stage, async () => {
      for (let attempt = 0; ; attempt++) {
        this.cancellation?.throwIfAborted();
        const remainingMs = this.remainingBudgetMs();
        if (remainingMs <= 0) {
          recordAcquisitionDeadline('l1_company');
          throw new L1StageTimeout(stage);
        }
        const controller = new AbortController();
        const deadline = new DOMException(`L1 timeout at ${stage}`, 'TimeoutError');
        const timer = setTimeout(() => {
          recordAcquisitionDeadline(remainingMs <= this.timeoutMs ? 'l1_company' : `l1_${stage}`);
          controller.abort(deadline);
        }, Math.min(this.timeoutMs, remainingMs));
        timer.unref();
        const signal = this.cancellation
          ? AbortSignal.any([this.cancellation, controller.signal])
          : controller.signal;
        try {
          const result = await work(signal);
          this.cancellation?.throwIfAborted();
          return result;
        } catch (error) {
          this.cancellation?.throwIfAborted();
          if (isExecutionControlError(error) || !controller.signal.aborted) throw error;
          if (!retry || attempt > 0) throw new L1StageTimeout(stage);
          this.retries[stage]++;
        } finally {
          clearTimeout(timer);
        }
      }
    });
  }
}
