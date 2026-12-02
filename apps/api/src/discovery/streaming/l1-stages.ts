import { isExecutionControlError } from '../../execution-budget/execution-control-error';

type TimedStage = 'domain' | 'fetch' | 'extract';

export class L1StageTimeout extends Error {
  constructor(readonly stage: TimedStage) {
    super(`L1 timeout at ${stage}`);
  }
}

/** One company's timings. Each retry gets a fresh deadline for the unfinished step. */
export class L1Stages {
  readonly ms = { permit: 0, domain: 0, fetch: 0, extract: 0, writeback: 0 };
  readonly retries = { domain: 0, fetch: 0, extract: 0 };

  constructor(private readonly timeoutMs: number, private readonly cancellation?: AbortSignal) {}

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
        const controller = new AbortController();
        const deadline = new DOMException(`L1 timeout at ${stage}`, 'TimeoutError');
        const timer = setTimeout(() => controller.abort(deadline), this.timeoutMs);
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
