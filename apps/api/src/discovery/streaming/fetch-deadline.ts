import { recordAcquisitionDeadline } from '../../runtime/acquisition-call-observation';

const deadlines = new WeakMap<AbortSignal, number>();

export function remainingFetchBudget(signal: AbortSignal | undefined, limit: number): number {
  const deadline = signal && deadlines.get(signal);
  return deadline === undefined ? limit : Math.min(limit, Math.max(0, Math.floor(deadline - performance.now())));
}

/** Abort the wire and release the caller even if a cache or transport is slow to acknowledge. */
export async function withFetchDeadline<T>(
  parent: AbortSignal | undefined, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const timer = new AbortController();
  const handle = setTimeout(() => {
    recordAcquisitionDeadline('website');
    timer.abort(new WebsiteDeadline());
  }, timeoutMs);
  handle.unref();
  const signal = parent ? AbortSignal.any([timer.signal, parent]) : timer.signal;
  deadlines.set(signal, performance.now() + remainingFetchBudget(parent, timeoutMs));
  let rejectAbort: () => void;
  try {
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(signal.reason);
      signal.addEventListener('abort', rejectAbort, { once: true });
    });
    return await Promise.race([work(signal), aborted]);
  } finally {
    clearTimeout(handle);
    signal.removeEventListener('abort', rejectAbort!);
  }
}

export class WebsiteDeadline extends Error {
  constructor() { super('L1_WEBSITE_DEADLINE'); }
}
