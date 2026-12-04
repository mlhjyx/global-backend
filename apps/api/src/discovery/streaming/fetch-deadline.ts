import { recordAcquisitionDeadline } from '../../runtime/acquisition-call-observation';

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
