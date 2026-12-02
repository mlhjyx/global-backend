import { AsyncLocalStorage } from 'node:async_hooks';
import { RateLimitAcquireTimeoutError } from './redis-rate-limit-store';

const current = new AsyncLocalStorage<ContactSourceClock>();

/** The source awaits one tool/model at a time. Pause its execution budget while waiting
 * for admission, but bound total elapsed time too. Nested queue intervals count once. */
export class ContactSourceClock {
  private readonly started = performance.now();
  private queueStarted = 0;
  private waiters = 0;
  private queued = 0;
  private timer?: NodeJS.Timeout;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  rateLimitTimeouts = 0;

  constructor(private readonly budgetMs: number, wallMs: number) {
    this.signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(wallMs)]);
    this.arm();
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    return current.run(this, fn);
  }

  finish() {
    clearTimeout(this.timer);
    const elapsedMs = Math.round(performance.now() - this.started);
    const queueWaitMs = Math.min(elapsedMs, Math.round(this.queued));
    return { elapsedMs, queueWaitMs, execMs: elapsedMs - queueWaitMs };
  }

  private arm() {
    const remaining = this.budgetMs - (performance.now() - this.started - this.queued);
    const expire = () => this.controller.abort(new DOMException('Contact source execution deadline', 'TimeoutError'));
    if (remaining <= 0) expire();
    else this.timer = setTimeout(expire, remaining).unref();
  }

  async wait<T>(acquire: () => Promise<T>): Promise<T> {
    if (this.waiters++ === 0) {
      clearTimeout(this.timer);
      this.queueStarted = performance.now();
    }
    try {
      // A contended bucket may return its 30s pre-dispatch timeout. Retry once,
      // with the same admission gates; no physical operation has been sent.
      for (let attempt = 0; ; attempt++) {
        try {
          return await acquire();
        } catch (error) {
          if (!(error instanceof RateLimitAcquireTimeoutError)) throw error;
          this.rateLimitTimeouts++;
          if (attempt === 0 && error.scope !== 'domain' && !this.signal.aborted) continue;
          this.controller.abort(new DOMException('Contact source rate limit wait expired', 'TimeoutError'));
          throw this.controller.signal.reason;
        }
      }
    } finally {
      if (--this.waiters === 0) {
        this.queued += performance.now() - this.queueStarted;
        if (!this.signal.aborted) this.arm();
      }
    }
  }
}

export function waitForContactSourceSlot<T>(acquire: () => Promise<T>): Promise<T> {
  const clock = current.getStore();
  return clock ? clock.wait(acquire) : acquire();
}

/** Only a timeout from this source can return its accumulated results. A real
 * policy denial or a cancellation of the entire activity must still propagate. */
export function isContactSourceTimeout(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true && signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' &&
    (error === signal.reason || (error instanceof Error && error.cause === signal.reason));
}
