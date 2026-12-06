import { L2_CONTACT_RENDER_BUDGET_MS } from './execution-envelope';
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
  renderTimedOut = false;
  private renderRemainingMs: number = L2_CONTACT_RENDER_BUDGET_MS;

  async render<T>(signal: AbortSignal, work: (bounded: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.renderRemainingMs <= 0) {
      this.renderTimedOut = true;
      throw new DOMException('Optional contact render budget exhausted', 'TimeoutError');
    }
    const start = performance.now();
    const limit = AbortSignal.timeout(Math.ceil(this.renderRemainingMs));
    try {
      return await work(AbortSignal.any([signal, limit]));
    } finally {
      this.renderRemainingMs -= performance.now() - start;
      if (limit.aborted) this.renderTimedOut = true;
    }
  }

  constructor(private readonly budgetMs: number, private readonly wallMs: number) {
    this.signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(wallMs)]);
    this.arm();
  }

  /** M9：估算当前来源时钟剩余可用预算（取执行预算与墙钟预算的较小值）。 */
  remainingBudgetMs(): number {
    if (this.signal.aborted) return 0;
    const now = performance.now();
    const extraQueued = this.waiters > 0 ? now - this.queueStarted : 0;
    const elapsedWall = now - this.started;
    const elapsedExec = Math.max(0, elapsedWall - (this.queued + extraQueued));
    return Math.max(0, Math.min(this.budgetMs - elapsedExec, this.wallMs - elapsedWall));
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

/** Bound only the renderer after cache and raw HTTP have had their chance. Remaining
 * pages can still use raw HTTP after the renderer's queue or wire times out. */
export function withContactRenderBudget<T>(
  signal: AbortSignal | undefined, work: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const clock = current.getStore();
  return clock && signal ? clock.render(signal, work) : work(signal);
}

/** M9：读取当前联系人来源时钟剩余预算（非 L2 路径无时钟时返回 undefined）。 */
export function remainingContactSourceBudgetMs(): number | undefined {
  return current.getStore()?.remainingBudgetMs();
}
