import { AsyncLocalStorage } from 'node:async_hooks';

type Phase = 'onboarding' | 'l0' | 'domain_lookup' | 'l1' | 'contacts';
type Kind = 'search' | 'search_engine' | 'queue' | 'fetch' | 'render' | 'cache' | 'cache_use' | 'model' | 'model_wire' | 'vendor_search' | 'deadline';
type Outcome = 'ok' | 'results' | 'empty' | 'hit' | 'miss' | 'error' | 'timeout' | 'cancelled' | 'unknown';
interface Target {
  phase: Phase;
  source?: string;
  companyId?: string;
  domain?: string;
}
interface Observation extends Target {
  kind: Kind;
  provider: string;
  elapsedMs?: number;
  outcome: Outcome;
  status?: number;
  count?: number;
  timeoutReason?: 'queue' | 'search' | 'fetch' | 'render' | 'model' | 'deadline';
}

const MAX_SAMPLES_PER_BATCH = 1024;
const storage = new AsyncLocalStorage<(Target & { batch: ObservationBatch }) | undefined>();

export function withoutAcquisitionObservation<T>(work: () => T): T {
  return storage.run(undefined, work);
}

class ObservationBatch {
  readonly samples: Observation[] = [];
  dropped = 0;

  add(sample: Observation): boolean {
    if (this.samples.length >= MAX_SAMPLES_PER_BATCH) {
      this.dropped++;
      return false;
    }
    this.samples.push(sample);
    return true;
  }
}

export function observationDomain(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase();
    return /^[a-z0-9][a-z0-9.-]{0,252}$/u.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

export function withAcquisitionTarget<T>(target: Partial<Target>, work: () => T): T {
  const current = storage.getStore();
  return current ? storage.run({ ...current, ...target }, work) : work();
}

export async function collectAcquisitionCalls<T>(
  target: Target,
  work: () => Promise<T>,
  save: (batch: { samples: readonly Observation[]; dropped: number }) => Promise<void> | void,
): Promise<T> {
  const batch = new ObservationBatch();
  return storage.run({ ...target, batch }, async () => {
    try {
      return await work();
    } finally {
      if (batch.samples.length || batch.dropped) {
        // A timed-out caller can stop waiting before its underlying request settles.
        // Freeze the snapshot, preserving such samples as unknown.
        const snapshot = { samples: batch.samples.map(sample => ({ ...sample })), dropped: batch.dropped };
        try {
          await save(snapshot);
        } catch {
          console.warn('[acquisition-calls] observation batch could not be saved');
        }
      }
    }
  });
}

export function startAcquisitionCall(kind: Kind, provider: string, domain?: string) {
  const current = storage.getStore();
  if (!current) return undefined;
  const sample: Observation = { phase: current.phase, kind, provider, outcome: 'unknown' };
  if (current.companyId) sample.companyId = current.companyId;
  if (current.source) sample.source = current.source;
  const host = domain ?? current.domain;
  if (host) sample.domain = host;
  if (!current.batch.add(sample)) return undefined;
  const started = performance.now();
  return (outcome: Outcome, status?: number, observedMs?: number, count?: number) => {
    sample.outcome = outcome;
    const elapsed = observedMs ?? (kind === 'search_engine' || kind === 'vendor_search' || kind === 'cache_use' ? undefined : performance.now() - started);
    if (elapsed !== undefined) sample.elapsedMs = Math.round(elapsed);
    if (status !== undefined) sample.status = status;
    if (count !== undefined) sample.count = count;
    if (outcome === 'timeout' && kind !== 'cache' && kind !== 'cache_use' && kind !== 'model_wire' && kind !== 'vendor_search') {
      sample.timeoutReason = kind === 'search_engine' ? 'search' : kind;
    }
  };
}

export function acquisitionFailure(error: unknown, signal?: AbortSignal): Outcome {
  const reason = signal?.aborted ? signal.reason : error;
  if (reason instanceof Error && (
    reason.name === 'TimeoutError' || reason.name === 'RateLimitAcquireTimeoutError' ||
    reason.name === 'TenantConcurrencyTimeoutError' ||
    ('status' in reason && (reason.status === 504 || reason.status === 524)) ||
    (reason.cause instanceof Error && 'code' in reason.cause &&
      /^(UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT|ETIMEDOUT)$/u.test(String(reason.cause.code))) ||
    /^(public_http_timeout|searxng request timeout|L1_WEBSITE_DEADLINE)$/u.test(reason.message)
  )) return 'timeout';
  return signal?.aborted || (reason instanceof Error && reason.name === 'AbortError') ? 'cancelled' : 'error';
}

export async function observeAcquisitionCall<T>(
  kind: Kind,
  provider: string,
  call: () => Promise<T>,
  options: {
    domain?: string;
    signal?: AbortSignal | null;
    outcome?: (value: T) => Outcome;
    status?: (value: T) => number | undefined;
  } = {},
): Promise<T> {
  const finish = startAcquisitionCall(kind, provider, options.domain);
  if (!finish) return call();
  try {
    const value = await call();
    finish(options.outcome?.(value) ?? 'ok', options.status?.(value));
    return value;
  } catch (error) {
    finish(acquisitionFailure(error, options.signal ?? undefined));
    throw error;
  }
}

export function recordAcquisitionCacheUse(port: string, url: string, served: boolean) {
  startAcquisitionCall('cache_use', port, observationDomain(url))?.(served ? 'hit' : 'miss');
}

export function recordAcquisitionDeadline(provider: string) {
  startAcquisitionCall('deadline', provider)?.('timeout');
}
