export type DirectoryAddressLibpostalMode = 'off' | 'hybrid' | 'full';

export interface LibpostalComponent {
  readonly label: string;
  readonly value: string;
}

export interface LibpostalParseOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** True when timeoutMs was shortened by remaining page budget (should not trip global circuit breaker). */
  budgetTruncated?: boolean;
}

export type LibpostalParseFn = (
  address: string,
  options?: LibpostalParseOptions,
) => Promise<readonly LibpostalComponent[] | null>;

export interface LibpostalClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  cacheMaxEntries?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface LibpostalClientDiagnostics {
  readonly baseUrl: string;
  readonly circuitState: 'closed' | 'open' | 'half_open';
  readonly consecutiveFailures: number;
  readonly openUntilMs: number;
  readonly cacheSize: number;
  readonly totalRequests: number;
  readonly totalCacheHits: number;
  readonly totalFailures: number;
  readonly totalCircuitSkips: number;
}

export const DEFAULT_LIBPOSTAL_URL = 'http://libpostal:4400';
export const DEFAULT_LIBPOSTAL_TIMEOUT_MS = 350;
export const DEFAULT_LIBPOSTAL_PAGE_BUDGET_MS = 1_500;
export const DEFAULT_LIBPOSTAL_CIRCUIT_THRESHOLD = 3;
export const DEFAULT_LIBPOSTAL_CIRCUIT_COOLDOWN_MS = 30_000;

const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 2_000;
const MIN_PAGE_BUDGET_MS = 100;
const MAX_PAGE_BUDGET_MS = 15_000;
const MAX_ADDRESS_QUERY_BYTES = 1_000;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_COMPONENTS = 128;
const MAX_LABEL_CHARS = 48;
const MAX_VALUE_CHARS = 512;
const DEFAULT_CACHE_MAX_ENTRIES = 2_048;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function resolveDirectoryAddressLibpostalMode(
  env: NodeJS.ProcessEnv = process.env,
): DirectoryAddressLibpostalMode {
  // Never run libpostal when LIBPOSTAL_URL is unset, preventing unintended fallback DNS lookups.
  if (!env.LIBPOSTAL_URL?.trim()) return 'off';
  const rawMode = env.DIRECTORY_ADDRESS_LIBPOSTAL_MODE?.trim().toLowerCase();
  if (rawMode) {
    if (rawMode === 'off' || rawMode === '0' || rawMode === 'false' || rawMode === 'none') return 'off';
    if (rawMode === 'full') return 'full';
    if (rawMode === 'hybrid' || rawMode === 'fallback' || rawMode === '1' || rawMode === 'true' || rawMode === 'on') {
      return 'hybrid';
    }
    return 'off';
  }
  return 'hybrid';
}

export function resolveLibpostalBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.LIBPOSTAL_URL?.trim();
  if (!raw) return null;
  return normalizeLibpostalBaseUrl(raw);
}

function isAllowedLibpostalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!lower) return false;
  if (lower === 'localhost' || lower === '::1' || lower === 'libpostal') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u.test(lower)) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(lower);
  if (ipv4) {
    const [a, b, c, d] = [Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4])];
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  return false;
}

export function resolveLibpostalTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.LIBPOSTAL_TIMEOUT_MS, DEFAULT_LIBPOSTAL_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
}

export function resolveLibpostalPageBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.LIBPOSTAL_PAGE_BUDGET_MS, DEFAULT_LIBPOSTAL_PAGE_BUDGET_MS, MIN_PAGE_BUDGET_MS, MAX_PAGE_BUDGET_MS);
}

export function normalizeLibpostalBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (!isAllowedLibpostalHostname(parsed.hostname)) return null;
  const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.origin}${normalizedPath}`;
}

function parseComponentsPayload(rawText: string): readonly LibpostalComponent[] | null {
  if (!rawText || Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_COMPONENTS) return null;
  const out: LibpostalComponent[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.label !== 'string' || typeof rec.value !== 'string') return null;
    const label = rec.label.trim();
    const value = rec.value.trim();
    if (!label || label.length > MAX_LABEL_CHARS || value.length > MAX_VALUE_CHARS) return null;
    out.push(Object.freeze({ label, value }));
  }
  return Object.freeze(out);
}

function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

export class LibpostalClient {
  private readonly normalizedBaseUrl: string | null;
  private readonly timeoutMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly cacheMaxEntries: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;

  private readonly cache = new Map<string, readonly LibpostalComponent[]>();
  private consecutiveFailures = 0;
  private openUntilMs = 0;
  private halfOpenProbeInFlight = false;
  private totalRequests = 0;
  private totalCacheHits = 0;
  private totalFailures = 0;
  private totalCircuitSkips = 0;

  constructor(options: LibpostalClientOptions) {
    this.normalizedBaseUrl = normalizeLibpostalBaseUrl(options.baseUrl);
    this.timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? DEFAULT_LIBPOSTAL_TIMEOUT_MS)),
    );
    this.circuitFailureThreshold = Math.max(1, Math.trunc(options.circuitFailureThreshold ?? DEFAULT_LIBPOSTAL_CIRCUIT_THRESHOLD));
    this.circuitCooldownMs = Math.max(1_000, Math.trunc(options.circuitCooldownMs ?? DEFAULT_LIBPOSTAL_CIRCUIT_COOLDOWN_MS));
    this.cacheMaxEntries = Math.max(0, Math.trunc(options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES));
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
  }

  get configured(): boolean {
    return this.normalizedBaseUrl !== null;
  }

  getDiagnostics(): LibpostalClientDiagnostics {
    const now = this.now();
    const circuitState =
      this.openUntilMs === 0
        ? 'closed'
        : now < this.openUntilMs
          ? 'open'
          : 'half_open';
    return {
      baseUrl: this.normalizedBaseUrl ?? '',
      circuitState,
      consecutiveFailures: this.consecutiveFailures,
      openUntilMs: this.openUntilMs,
      cacheSize: this.cache.size,
      totalRequests: this.totalRequests,
      totalCacheHits: this.totalCacheHits,
      totalFailures: this.totalFailures,
      totalCircuitSkips: this.totalCircuitSkips,
    };
  }

  resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.openUntilMs = 0;
    this.halfOpenProbeInFlight = false;
  }

  private readCache(key: string): readonly LibpostalComponent[] | undefined {
    if (this.cacheMaxEntries === 0) return undefined;
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    // Refresh recency for LRU eviction
    this.cache.delete(key);
    this.cache.set(key, hit);
    return hit;
  }

  private writeCache(key: string, value: readonly LibpostalComponent[]): void {
    if (this.cacheMaxEntries === 0) return;
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, value);
    if (this.cache.size > this.cacheMaxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntilMs = 0;
  }

  private recordFailure(): void {
    this.totalFailures += 1;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitFailureThreshold || this.openUntilMs > 0) {
      this.openUntilMs = this.now() + this.circuitCooldownMs;
    }
  }

  async parse(address: string, options: LibpostalParseOptions = {}): Promise<readonly LibpostalComponent[] | null> {
    if (!this.normalizedBaseUrl) return null;
    if (options.signal?.aborted) return null;
    const query = address.trim();
    if (!query || Buffer.byteLength(query, 'utf8') > MAX_ADDRESS_QUERY_BYTES) return null;

    const cached = this.readCache(query);
    if (cached) {
      this.totalCacheHits += 1;
      return cached;
    }

    const now = this.now();
    let isHalfOpenProbe = false;
    if (this.openUntilMs > 0) {
      if (now < this.openUntilMs) {
        this.totalCircuitSkips += 1;
        return null;
      }
      if (this.halfOpenProbeInFlight) {
        this.totalCircuitSkips += 1;
        return null;
      }
      isHalfOpenProbe = true;
      this.halfOpenProbeInFlight = true;
    }

    const requestTimeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? this.timeoutMs)),
    );
    const deadlineAt = Date.now() + requestTimeoutMs;
    const url = `${this.normalizedBaseUrl}/parse?address=${encodeURIComponent(query)}`;
    this.totalRequests += 1;

    try {
      const fetchFn = this.fetchImpl ?? globalThis.fetch;
      const response = await fetchFn(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: buildRequestSignal(requestTimeoutMs, options.signal),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        this.recordFailure();
        return null;
      }
      const contentTypeHeader = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentTypeHeader.includes('application/json') && !contentTypeHeader.includes('+json')) {
        await response.body?.cancel().catch(() => undefined);
        this.recordFailure();
        return null;
      }
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          this.recordFailure();
          return null;
        }
      }

      // Stream body with hard cumulative byte ceiling (64 KiB) and wall-clock deadline even for chunked/no-Content-Length responses.
      const reader = response.body?.getReader();
      if (!reader) {
        this.recordFailure();
        return null;
      }
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      let timedOut = false;
      let oversize = false;
      let callerAborted = false;
      try {
        while (true) {
          if (options.signal?.aborted) {
            callerAborted = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 0) {
            timedOut = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const readOutcome = await Promise.race([
            reader.read(),
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), remainingMs);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (readOutcome === 'timeout') {
            timedOut = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          if (readOutcome.done) break;
          const chunk = readOutcome.value;
          if (!chunk || chunk.byteLength === 0) continue;
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            oversize = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock();
      }
      if (callerAborted) return null;
      if (oversize) {
        this.recordFailure();
        return null;
      }
      if (timedOut) {
        if (!options.budgetTruncated) this.recordFailure();
        return null;
      }
      const text = Buffer.concat(chunks, totalBytes).toString('utf8');
      const components = parseComponentsPayload(text);
      if (!components) {
        this.recordFailure();
        return null;
      }
      this.recordSuccess();
      this.writeCache(query, components);
      return components;
    } catch (err) {
      const isAbortOrTimeout =
        err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      if (!options.signal?.aborted && !(options.budgetTruncated && isAbortOrTimeout)) {
        this.recordFailure();
      }
      return null;
    } finally {
      if (isHalfOpenProbe) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }
}

const defaultClientsByKey = new Map<string, LibpostalClient>();

export function getDefaultLibpostalClient(env: NodeJS.ProcessEnv = process.env): LibpostalClient | null {
  if (resolveDirectoryAddressLibpostalMode(env) === 'off') return null;
  const baseUrl = resolveLibpostalBaseUrl(env);
  if (!baseUrl) return null;
  const timeoutMs = resolveLibpostalTimeoutMs(env);
  const key = `${baseUrl}|${timeoutMs}`;
  let client = defaultClientsByKey.get(key);
  if (!client) {
    client = new LibpostalClient({ baseUrl, timeoutMs });
    if (defaultClientsByKey.size >= 16) defaultClientsByKey.clear();
    defaultClientsByKey.set(key, client);
  }
  return client;
}

export function resetDefaultLibpostalClients(): void {
  defaultClientsByKey.clear();
}
