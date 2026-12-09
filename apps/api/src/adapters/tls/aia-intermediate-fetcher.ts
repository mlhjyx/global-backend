import { createHash, X509Certificate } from 'node:crypto';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import tls, { type TLSSocket } from 'node:tls';
import { peekReadyRedisRateLimitClient } from '../../execution-limits/rate-limit-runtime';
import {
  EgressBlockedError,
  resolvePublicHttpUrl,
  type PinnedPublicUrl,
  type PublicUrlResolver,
} from '../url-guard';
import {
  getPublicWebTlsTrustStore,
  isAllowedAiaHostname,
  isSelfSignedCertificate,
  refreshPublicWebTlsTrustStoreIfNeeded,
  verifyIntermediateAgainstTrustStore,
  type PublicWebTlsTrustStore,
} from './public-web-tls-context';

export const AIA_MAX_RESPONSE_BYTES = 65_536; // 64 KiB (Chromium cert_issuer_source_aia.cc)
export const AIA_TIMEOUT_MS = 3_000;
export const AIA_MIN_CALLER_BUDGET_MS = AIA_TIMEOUT_MS;
export const AIA_MAX_REDIRECTS = 1;
export const AIA_MAX_URIS_PER_PROBE = 2;
export const AIA_MAX_CERTS_PER_PAYLOAD = 8;
export const AIA_POSITIVE_CACHE_MAX_ENTRIES = 256;
export const AIA_POSITIVE_CACHE_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const AIA_NEGATIVE_CACHE_MAX_ENTRIES = 1_024;
export const AIA_NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
export const AIA_TRANSIENT_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1_000;
export const AIA_HOST_BINDING_MAX_ENTRIES = 1_024;

const AIA_REDIS_KEY_PREFIX = 'tls-aia:v1:';
const AIA_REDIS_OP_TIMEOUT_MS = 500;
const AIA_METRICS_SUMMARY_INTERVAL_MS = 5 * 60 * 1_000;
const AIA_METRICS_SUMMARY_EVENT_STRIDE = 100;
const CA_ISSUER_URI_RE = /CA Issuers\s*-\s*URI:(\S+)/giu;
const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;
const PEM_PKCS7_BLOCK_RE = /-----BEGIN PKCS7-----\s*([\s\S]+?)\s*-----END PKCS7-----/u;
// OID 1.2.840.113549.1.7.2 (pkcs7-signedData)
const PKCS7_SIGNED_DATA_OID = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);

export const MISSING_ISSUER_TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

type HappyEyeballsRequestOptions = RequestOptions & {
  autoSelectFamily: boolean;
  autoSelectFamilyAttemptTimeout: number;
};

export interface AiaRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'PX', ttlMs: number): Promise<unknown>;
}

export interface TlsAiaMetrics {
  probeCount: number;
  networkFetchCount: number;
  memoryCacheHits: number;
  redisCacheHits: number;
  hostContextCacheHits: number;
  negativeCacheHits: number;
  transientNegativeCacheHits: number;
  skippedShortBudgetCount: number;
  disallowedHostCount: number;
  rejectedCount: number;
  rescuedCount: number;
}

export interface HostAiaBinding {
  readonly leafFingerprint256: string;
  readonly intermediateFingerprint256: string;
  readonly intermediatePem: string;
  readonly expiresAtMs: number;
}

export interface TlsAiaNegativeEntry {
  readonly expiresAtMs: number;
  readonly reason: string;
  readonly transient: boolean;
}

export interface TlsAiaCache {
  readonly positive: Map<string, { pem: string; expiresAtMs: number }>;
  readonly negative: Map<string, TlsAiaNegativeEntry>;
  readonly hostBindings: Map<string, HostAiaBinding>;
  readonly inFlight: Map<string, Promise<X509Certificate[] | null>>;
  readonly metrics: TlsAiaMetrics;
  lastSummaryLogAtMs: number;
  lastSummaryTotalEvents: number;
}

export interface ResolveMissingIntermediateOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly trustStore?: PublicWebTlsTrustStore;
  readonly aiaEnabled?: boolean;
  readonly aiaCache?: TlsAiaCache;
  readonly aiaResolver?: PublicUrlResolver;
  readonly aiaRedis?: AiaRedisClient;
  readonly now?: () => number;
}

export interface ResolvedAiaIntermediate {
  readonly intermediate: X509Certificate;
  readonly leafFingerprint256: string;
  readonly leafValidToMs: number;
}

export function createTlsAiaCache(): TlsAiaCache {
  return {
    positive: new Map(),
    negative: new Map(),
    hostBindings: new Map(),
    inFlight: new Map(),
    metrics: {
      probeCount: 0,
      networkFetchCount: 0,
      memoryCacheHits: 0,
      redisCacheHits: 0,
      hostContextCacheHits: 0,
      negativeCacheHits: 0,
      transientNegativeCacheHits: 0,
      skippedShortBudgetCount: 0,
      disallowedHostCount: 0,
      rejectedCount: 0,
      rescuedCount: 0,
    },
    lastSummaryLogAtMs: 0,
    lastSummaryTotalEvents: 0,
  };
}

const defaultTlsAiaCache = createTlsAiaCache();

export function getDefaultTlsAiaCache(): TlsAiaCache {
  return defaultTlsAiaCache;
}

export function getTlsAiaMetrics(cache: TlsAiaCache = defaultTlsAiaCache): Readonly<TlsAiaMetrics> {
  return { ...cache.metrics };
}

function totalAiaMetricEvents(metrics: TlsAiaMetrics): number {
  return (
    metrics.probeCount +
    metrics.networkFetchCount +
    metrics.hostContextCacheHits +
    metrics.skippedShortBudgetCount
  );
}

/**
 * Emits a zero-PII structured log line for AIA observability. Never logs target
 * company hostnames, target URLs, query strings, tenant IDs, or personal data —
 * only public commercial CA AIA hosts (from the allowlist) and aggregate counters.
 */
function logTlsAiaEvent(
  event: string,
  cache: TlsAiaCache,
  details: Record<string, string | number | boolean> = {},
): void {
  const payload = {
    event,
    ...details,
    metrics: { ...cache.metrics },
  };
  console.info(`[tls-aia] ${JSON.stringify(payload)}`);
}

export function maybeLogTlsAiaMetricsSummary(
  cache: TlsAiaCache,
  nowMs = Date.now(),
): void {
  const totalEvents = totalAiaMetricEvents(cache.metrics);
  if (totalEvents === cache.lastSummaryTotalEvents) return;
  const deltaEvents = totalEvents - cache.lastSummaryTotalEvents;
  const elapsedMs = nowMs - cache.lastSummaryLogAtMs;
  if (
    deltaEvents >= AIA_METRICS_SUMMARY_EVENT_STRIDE ||
    (cache.lastSummaryLogAtMs > 0 && elapsedMs >= AIA_METRICS_SUMMARY_INTERVAL_MS)
  ) {
    cache.lastSummaryLogAtMs = nowMs;
    cache.lastSummaryTotalEvents = totalEvents;
    logTlsAiaEvent('aia_metrics_summary', cache);
  } else if (cache.lastSummaryLogAtMs === 0) {
    cache.lastSummaryLogAtMs = nowMs;
  }
}

export function isTlsAiaFetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TLS_AIA_FETCH_ENABLED?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}

export function isMissingIssuerTlsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && MISSING_ISSUER_TLS_ERROR_CODES.has(code);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function setBoundedLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
}

function getFreshLru<V extends { expiresAtMs: number }>(
  map: Map<string, V>,
  key: string,
  nowMs: number,
): V | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAtMs <= nowMs) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function hostBindingKey(target: PinnedPublicUrl): string {
  const host = target.url.hostname.trim().toLowerCase().replace(/\.$/u, '');
  const port = target.url.port || '443';
  return `${host}:${port}`;
}

export function rememberHostAiaBinding(
  cache: TlsAiaCache,
  target: PinnedPublicUrl,
  leafFingerprint256: string,
  leafValidToMs: number,
  intermediate: X509Certificate,
  nowMs = Date.now(),
): void {
  const expiresAtMs = Math.min(
    leafValidToMs,
    intermediate.validToDate.getTime(),
    nowMs + AIA_POSITIVE_CACHE_MAX_TTL_MS,
  );
  if (expiresAtMs <= nowMs) return;
  setBoundedLru(
    cache.hostBindings,
    hostBindingKey(target),
    {
      leafFingerprint256,
      intermediateFingerprint256: intermediate.fingerprint256,
      intermediatePem: intermediate.toString(),
      expiresAtMs,
    },
    AIA_HOST_BINDING_MAX_ENTRIES,
  );
}

export function lookupHostAiaBinding(
  cache: TlsAiaCache,
  target: PinnedPublicUrl,
  nowMs = Date.now(),
): HostAiaBinding | undefined {
  return getFreshLru(cache.hostBindings, hostBindingKey(target), nowMs);
}

export function forgetHostAiaBinding(
  cache: TlsAiaCache,
  target: PinnedPublicUrl,
): void {
  cache.hostBindings.delete(hostBindingKey(target));
}

/**
 * Validates an AIA `caIssuers` URI before any DNS lookup or socket dial:
 * - http:// (default port 80 only) or https:// (default port 443 only)
 * - no credentials, length <= 2000
 * - hostname MUST match the closed CCADB commercial CA allowlist.
 */
export function validateAiaCaIssuerUrl(
  rawUri: string,
  store: Pick<PublicWebTlsTrustStore, 'exactAiaHostSet' | 'wildcardAiaSuffixes'>,
): URL | null {
  if (!rawUri || rawUri.length > 2_000) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  if (parsed.port !== '' && parsed.port !== defaultPort) return null;
  if (!isAllowedAiaHostname(parsed.hostname, store)) return null;
  return parsed;
}

interface DerTlv {
  tag: number;
  headerLength: number;
  valueStart: number;
  valueEnd: number;
  nextOffset: number;
}

function readDerTlv(buf: Buffer, offset: number, limit: number): DerTlv | null {
  if (offset + 2 > limit) return null;
  const tag = buf[offset]!;
  // Reject high-tag-number form for standard PKCS#7 / X.509 outer structures.
  if ((tag & 0x1f) === 0x1f) return null;
  const lenByte = buf[offset + 1]!;
  let length = 0;
  let headerLength = 2;
  if (lenByte < 0x80) {
    length = lenByte;
  } else {
    // Reject indefinite length (0x80) and oversized length octets (>3 bytes since payload <= 64 KiB).
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 3 || offset + 2 + numOctets > limit) return null;
    for (let i = 0; i < numOctets; i += 1) {
      length = (length << 8) | buf[offset + 2 + i]!;
    }
    headerLength = 2 + numOctets;
  }
  const valueStart = offset + headerLength;
  const valueEnd = valueStart + length;
  if (valueEnd > limit || valueEnd < valueStart) return null;
  return { tag, headerLength, valueStart, valueEnd, nextOffset: valueEnd };
}

function parsePkcs7DerCertificates(der: Buffer): X509Certificate[] {
  const outer = readDerTlv(der, 0, der.length);
  if (!outer || outer.tag !== 0x30) return [];

  const contentType = readDerTlv(der, outer.valueStart, outer.valueEnd);
  if (!contentType || contentType.tag !== 0x06) return [];
  const oidBytes = der.subarray(contentType.valueStart, contentType.valueEnd);
  if (!oidBytes.equals(PKCS7_SIGNED_DATA_OID)) return [];

  const explicitContent = readDerTlv(der, contentType.nextOffset, outer.valueEnd);
  if (!explicitContent || explicitContent.tag !== 0xa0) return [];

  const signedData = readDerTlv(der, explicitContent.valueStart, explicitContent.valueEnd);
  if (!signedData || signedData.tag !== 0x30) return [];

  // SignedData ::= SEQUENCE { version INTEGER, digestAlgorithms SET, encapContentInfo SEQUENCE, certificates [0] IMPLICIT OPTIONAL, ... }
  const version = readDerTlv(der, signedData.valueStart, signedData.valueEnd);
  if (!version || version.tag !== 0x02) return [];
  const digestAlgs = readDerTlv(der, version.nextOffset, signedData.valueEnd);
  if (!digestAlgs || digestAlgs.tag !== 0x31) return [];
  const encapContent = readDerTlv(der, digestAlgs.nextOffset, signedData.valueEnd);
  if (!encapContent || encapContent.tag !== 0x30) return [];

  const certsField = readDerTlv(der, encapContent.nextOffset, signedData.valueEnd);
  if (!certsField || certsField.tag !== 0xa0) return [];

  const certs: X509Certificate[] = [];
  let cursor = certsField.valueStart;
  while (cursor < certsField.valueEnd && certs.length < AIA_MAX_CERTS_PER_PAYLOAD) {
    const elem = readDerTlv(der, cursor, certsField.valueEnd);
    if (!elem) break;
    cursor = elem.nextOffset;
    if (elem.tag !== 0x30) continue;
    try {
      const slice = der.subarray(elem.valueStart - elem.headerLength, elem.valueEnd);
      certs.push(new X509Certificate(slice));
    } catch {
      // Skip non-X.509 or malformed element.
    }
  }
  return certs;
}

/**
 * Parses DER X.509, PEM X.509, or PKCS#7 certs-only (DER or PEM) AIA payloads.
 * Strictly capped at AIA_MAX_CERTS_PER_PAYLOAD certificates.
 */
export function parseCertificatesFromAiaPayload(payload: Buffer): X509Certificate[] {
  if (payload.length === 0 || payload.length > AIA_MAX_RESPONSE_BYTES) return [];

  const asAscii = payload.toString('latin1');
  if (asAscii.includes('-----BEGIN CERTIFICATE-----')) {
    const blocks = asAscii.match(PEM_CERT_BLOCK_RE) ?? [];
    const certs: X509Certificate[] = [];
    for (const block of blocks.slice(0, AIA_MAX_CERTS_PER_PAYLOAD)) {
      try {
        certs.push(new X509Certificate(block));
      } catch {
        // Skip invalid block.
      }
    }
    return certs;
  }

  const pkcs7PemMatch = PEM_PKCS7_BLOCK_RE.exec(asAscii);
  if (pkcs7PemMatch?.[1]) {
    try {
      const der = Buffer.from(pkcs7PemMatch[1].replace(/\s+/gu, ''), 'base64');
      return parsePkcs7DerCertificates(der);
    } catch {
      return [];
    }
  }

  try {
    return [new X509Certificate(payload)];
  } catch {
    // Fall through to PKCS#7 certs-only DER parsing.
  }

  return parsePkcs7DerCertificates(payload);
}

function createPinnedLookup(
  target: PinnedPublicUrl,
  isCancelled: () => boolean,
): NonNullable<RequestOptions['lookup']> {
  return (_hostname, lookupOptions, callback) => {
    const pinnedAddresses = target.addresses.map((entry) => ({ ...entry }));
    process.nextTick(() => {
      if (isCancelled()) return;
      if (typeof lookupOptions === 'object' && lookupOptions.all) {
        const callbackAll = callback as unknown as (
          error: NodeJS.ErrnoException | null,
          addresses: { address: string; family: number }[],
        ) => void;
        callbackAll(null, pinnedAddresses);
        return;
      }
      const callbackOne = callback as unknown as (
        error: NodeJS.ErrnoException | null,
        address: string,
        family: number,
      ) => void;
      callbackOne(null, target.ip, target.family);
    });
  };
}

/**
 * Performs a zero-application-data TLS certificate inspection probe against the SAME
 * already-SSRF-verified and pinned public IP to read ONLY the server's peer certificate
 * chain so we can extract its `CA Issuers - URI` AIA extension.
 *
 * Security invariants (intentional for CodeQL `js/disabling-certificate-validation`):
 * 1. Invoked ONLY after a strict `rejectUnauthorized: true` handshake failed specifically
 *    with a missing-issuer error (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`,
 *    `UNABLE_TO_GET_ISSUER_CERT`, or `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`).
 * 2. Sends ZERO application/HTTP bytes (`socket.write` and `socket.end` are never called).
 * 3. Reads `socket.getPeerX509Certificate()` on `secureConnect` and synchronously calls
 *    `socket.destroy()` before resolving.
 * 4. This probe NEVER authorizes a request; after bounded AIA fetching and full cryptographic
 *    verification up to system root CAs, the real HTTP request always executes on a new
 *    connection with `rejectUnauthorized: true` and default hostname verification.
 */
async function probePeerCertificateChain(
  target: PinnedPublicUrl,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<X509Certificate | null> {
  if (signal?.aborted || timeoutMs <= 0) return null;
  const boundedTimeoutMs = Math.min(AIA_TIMEOUT_MS, Math.max(200, timeoutMs));
  const port = target.url.port ? Number(target.url.port) : 443;

  return new Promise<X509Certificate | null>((resolvePromise) => {
    let settled = false;
    let socket: TLSSocket | undefined;

    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), boundedTimeoutMs);
    timer.unref?.();

    const finish = (cert: X509Certificate | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (socket && !socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // Ignore teardown errors.
        }
      }
      resolvePromise(cert);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      socket = tls.connect(
        {
          host: target.url.hostname,
          port,
          servername: target.url.hostname,
          // Intentional certificate-only inspection probe: Node refuses to expose
          // `getPeerX509Certificate()` when an intermediate cert is missing unless
          // `rejectUnauthorized` is false. Zero application data is ever sent on this
          // socket and it is destroyed synchronously inside `secureConnect` below.
          rejectUnauthorized: false,
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: 250,
          lookup: createPinnedLookup(target, () => settled || Boolean(signal?.aborted)),
        } as tls.ConnectionOptions,
        () => {
          let peerCert: X509Certificate | null;
          try {
            peerCert = socket?.getPeerX509Certificate() ?? null;
          } catch {
            peerCert = null;
          }
          // Synchronously destroy the unauthenticated probe socket; ZERO application bytes sent.
          finish(peerCert);
        },
      );
      socket.on('error', () => finish(null));
      socket.once('close', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

function extractCandidateTargetAndAiaUris(
  leaf: X509Certificate,
  hostname: string,
  nowMs: number,
): { targetCert: X509Certificate; aiaUris: string[] } | null {
  // Fast pre-reject truly bad leaves before issuing any AIA fetch.
  if (isSelfSignedCertificate(leaf)) return null;
  if (leaf.validFromDate.getTime() > nowMs || leaf.validToDate.getTime() <= nowMs) return null;
  if (!leaf.checkHost(hostname)) return null;

  // Walk peer-sent chain (bounded at 4 hops) to find the top-most cert missing its issuer.
  let current: X509Certificate = leaf;
  const seen = new Set<string>([leaf.fingerprint256]);
  for (let hop = 0; hop < 4; hop += 1) {
    const parent = current.issuerCertificate;
    if (!parent || seen.has(parent.fingerprint256)) break;
    if (parent.validFromDate.getTime() > nowMs || parent.validToDate.getTime() <= nowMs) {
      return null;
    }
    seen.add(parent.fingerprint256);
    current = parent;
  }

  // If the server sent a self-signed root itself, the chain is untrusted root — do NOT fetch AIA.
  if (isSelfSignedCertificate(current)) return null;
  if (!current.infoAccess) return null;

  const uris: string[] = [];
  const seenUris = new Set<string>();
  for (const match of current.infoAccess.matchAll(CA_ISSUER_URI_RE)) {
    const uri = match[1]?.trim();
    if (!uri || seenUris.has(uri)) continue;
    seenUris.add(uri);
    uris.push(uri);
    if (uris.length >= AIA_MAX_URIS_PER_PROBE) break;
  }
  if (uris.length === 0) return null;
  return { targetCert: current, aiaUris: uris };
}

type AiaHttpHopOutcome =
  | { kind: 'ok'; body: Buffer }
  | { kind: 'redirect'; location: string }
  | { kind: 'transient_error'; reason: 'timeout' | 'network_error' | 'http_5xx' }
  | { kind: 'deterministic_error'; reason: 'http_4xx' | 'too_large' };

function executeAiaHttpHop(
  target: PinnedPublicUrl,
  trustStore: PublicWebTlsTrustStore,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<AiaHttpHopOutcome> {
  if (signal.aborted || timeoutMs <= 0) {
    return Promise.resolve({ kind: 'transient_error', reason: 'timeout' });
  }

  return new Promise<AiaHttpHopOutcome>((resolvePromise) => {
    let settled = false;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;

    const onAbort = () => finish({ kind: 'transient_error', reason: 'timeout' });
    const timer = setTimeout(
      () => finish({ kind: 'transient_error', reason: 'timeout' }),
      timeoutMs,
    );
    timer.unref?.();

    const finish = (outcome: AiaHttpHopOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (res && !res.destroyed) {
        try {
          res.destroy();
        } catch {
          // Ignore teardown errors.
        }
      }
      if (req && !req.destroyed) {
        try {
          req.destroy();
        } catch {
          // Ignore teardown errors.
        }
      }
      resolvePromise(outcome);
    };

    signal.addEventListener('abort', onAbort, { once: true });

    const isHttps = target.url.protocol === 'https:';
    const requestOptions: HappyEyeballsRequestOptions = {
      protocol: target.url.protocol,
      hostname: target.url.hostname,
      port: target.url.port || undefined,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'GET',
      agent: false,
      headers: {
        'User-Agent': 'GlobalBot/1.0',
        Accept: 'application/pkix-cert, application/x-x509-ca-cert, application/pkcs7-mime, application/x-pem-file, */*;q=0.1',
      },
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 250,
      lookup: createPinnedLookup(target, () => settled || signal.aborted),
      ...(isHttps
        ? {
            secureContext: trustStore.baseSecureContext,
            rejectUnauthorized: true,
          }
        : {}),
    };

    try {
      req = (isHttps ? httpsRequest : httpRequest)(requestOptions, (response) => {
        res = response;
        const status = response.statusCode ?? 0;
        const location =
          typeof response.headers.location === 'string'
            ? response.headers.location
            : Array.isArray(response.headers.location)
              ? response.headers.location[0]
              : undefined;

        if (status >= 300 && status < 400 && location) {
          finish({ kind: 'redirect', location });
          return;
        }
        if (status >= 500 || status === 429 || status === 408) {
          finish({ kind: 'transient_error', reason: 'http_5xx' });
          return;
        }
        if (status !== 200) {
          finish({ kind: 'deterministic_error', reason: 'http_4xx' });
          return;
        }

        const declaredLength = Number(response.headers['content-length'] ?? 0);
        if (Number.isFinite(declaredLength) && declaredLength > AIA_MAX_RESPONSE_BYTES) {
          finish({ kind: 'deterministic_error', reason: 'too_large' });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > AIA_MAX_RESPONSE_BYTES) {
            finish({ kind: 'deterministic_error', reason: 'too_large' });
            return;
          }
          chunks.push(buf);
        });
        response.once('end', () => {
          finish({ kind: 'ok', body: Buffer.concat(chunks, totalBytes) });
        });
        response.on('error', () => finish({ kind: 'transient_error', reason: 'network_error' }));
      });
      req.on('error', () => finish({ kind: 'transient_error', reason: 'network_error' }));
      req.end();
    } catch {
      finish({ kind: 'transient_error', reason: 'network_error' });
    }
  });
}

type AiaFetchOutcome =
  | { kind: 'ok'; body: Buffer; aiaHost: string }
  | { kind: 'transient_error'; reason: 'timeout' | 'network_error' | 'http_5xx'; aiaHost: string }
  | {
      kind: 'deterministic_error';
      reason: 'disallowed_host' | 'http_4xx' | 'too_large' | 'too_many_redirects' | 'invalid_redirect';
      aiaHost: string;
    };

/**
 * Fetches an AIA URI using its OWN independent 3-second budget and AbortController,
 * completely isolated from caller aborts or caller short remaining timeouts.
 */
async function fetchAiaBytesBoundedIndependent(
  initialUri: string,
  trustStore: PublicWebTlsTrustStore,
  resolver: PublicUrlResolver,
  cache: TlsAiaCache,
): Promise<AiaFetchOutcome> {
  const fetchController = new AbortController();
  const deadlineAt = Date.now() + AIA_TIMEOUT_MS;
  const abortTimer = setTimeout(() => fetchController.abort(), AIA_TIMEOUT_MS);
  abortTimer.unref?.();

  let currentUri = initialUri;
  let lastAllowedHost = 'disallowed';

  try {
    for (let hop = 0; hop <= AIA_MAX_REDIRECTS; hop += 1) {
      if (fetchController.signal.aborted) {
        return { kind: 'transient_error', reason: 'timeout', aiaHost: lastAllowedHost };
      }
      const validatedUrl = validateAiaCaIssuerUrl(currentUri, trustStore);
      if (!validatedUrl) {
        cache.metrics.disallowedHostCount += 1;
        return { kind: 'deterministic_error', reason: 'disallowed_host', aiaHost: 'disallowed' };
      }
      lastAllowedHost = validatedUrl.hostname.toLowerCase();

      const remainingForResolve = deadlineAt - Date.now();
      if (remainingForResolve <= 0) {
        return { kind: 'transient_error', reason: 'timeout', aiaHost: lastAllowedHost };
      }

      let pinned: PinnedPublicUrl;
      try {
        pinned = await resolver(validatedUrl.toString(), { signal: fetchController.signal });
      } catch (error) {
        if (error instanceof EgressBlockedError) {
          cache.metrics.disallowedHostCount += 1;
          return { kind: 'deterministic_error', reason: 'disallowed_host', aiaHost: lastAllowedHost };
        }
        return {
          kind: 'transient_error',
          reason: fetchController.signal.aborted ? 'timeout' : 'network_error',
          aiaHost: lastAllowedHost,
        };
      }

      const remainingForWire = deadlineAt - Date.now();
      if (remainingForWire <= 0) {
        return { kind: 'transient_error', reason: 'timeout', aiaHost: lastAllowedHost };
      }

      cache.metrics.networkFetchCount += 1;
      const hopResult = await executeAiaHttpHop(
        pinned,
        trustStore,
        remainingForWire,
        fetchController.signal,
      );
      if (hopResult.kind === 'ok') {
        return { kind: 'ok', body: hopResult.body, aiaHost: lastAllowedHost };
      }
      if (hopResult.kind === 'transient_error') {
        return { kind: 'transient_error', reason: hopResult.reason, aiaHost: lastAllowedHost };
      }
      if (hopResult.kind === 'deterministic_error') {
        return { kind: 'deterministic_error', reason: hopResult.reason, aiaHost: lastAllowedHost };
      }

      // Redirect hop: re-validate target against allowlist on the next loop iteration.
      if (hop === AIA_MAX_REDIRECTS) {
        return { kind: 'deterministic_error', reason: 'too_many_redirects', aiaHost: lastAllowedHost };
      }
      try {
        currentUri = new URL(hopResult.location, validatedUrl).toString();
      } catch {
        return { kind: 'deterministic_error', reason: 'invalid_redirect', aiaHost: lastAllowedHost };
      }
    }

    return { kind: 'deterministic_error', reason: 'too_many_redirects', aiaHost: lastAllowedHost };
  } finally {
    clearTimeout(abortTimer);
  }
}

function awaitWithCallerLimits<T>(
  promise: Promise<T>,
  remainingMs: number | undefined,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (remainingMs !== undefined && remainingMs <= 0) return Promise.resolve(null);
  if (remainingMs === undefined && !signal) return promise;

  return new Promise<T | null>((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onCancel);
    };
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const onCancel = () => finish(null);

    signal?.addEventListener('abort', onCancel, { once: true });
    if (remainingMs !== undefined) {
      timer = setTimeout(() => finish(null), remainingMs);
      timer.unref?.();
    }

    promise.then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

function selectVerifiedIssuer(
  candidates: readonly X509Certificate[],
  targetCert: X509Certificate,
  trustStore: PublicWebTlsTrustStore,
  nowMs: number,
): X509Certificate | null {
  for (const candidate of candidates) {
    if (!verifyIntermediateAgainstTrustStore(candidate, trustStore, nowMs)) continue;
    if (!targetCert.checkIssued(candidate)) continue;
    try {
      if (targetCert.verify(candidate.publicKey)) {
        return candidate;
      }
    } catch {
      // Signature verification failed; continue checking remaining candidates.
    }
  }
  return null;
}

function getOptionalRedisClient(override?: AiaRedisClient): AiaRedisClient | undefined {
  if (override) return override;
  const ready = peekReadyRedisRateLimitClient();
  return ready as AiaRedisClient | undefined;
}

async function readAiaRedisBestEffort(
  redis: AiaRedisClient | undefined,
  aiaUri: string,
): Promise<string | null> {
  if (!redis) return null;
  const key = `${AIA_REDIS_KEY_PREFIX}${sha256Hex(aiaUri)}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      redis.get(key).catch(() => null),
      new Promise<null>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(null), AIA_REDIS_OP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeAiaRedisBestEffort(
  redis: AiaRedisClient | undefined,
  aiaUri: string,
  pem: string,
  ttlMs: number,
): Promise<void> {
  if (!redis || ttlMs <= 1_000) return;
  const key = `${AIA_REDIS_KEY_PREFIX}${sha256Hex(aiaUri)}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      redis.set(key, pem, 'PX', Math.floor(ttlMs)).catch(() => undefined),
      new Promise<void>((resolvePromise) => {
        timer = setTimeout(resolvePromise, AIA_REDIS_OP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchAndVerifySingleAiaUri(
  aiaUri: string,
  targetCert: X509Certificate,
  trustStore: PublicWebTlsTrustStore,
  cache: TlsAiaCache,
  resolver: PublicUrlResolver,
  redis: AiaRedisClient | undefined,
  callerRemainingMs: number | undefined,
  nowMs: number,
  signal?: AbortSignal,
): Promise<X509Certificate | null> {
  // 1. Validate allowlist + scheme + default port BEFORE touching caches or network.
  if (!validateAiaCaIssuerUrl(aiaUri, trustStore)) {
    cache.metrics.disallowedHostCount += 1;
    cache.metrics.rejectedCount += 1;
    logTlsAiaEvent('aia_disallowed_host', cache, { outcome: 'disallowed_host' });
    return null;
  }

  // 2. Check process-local negative LRU cache (24h for deterministic errors; 5m for transient).
  const negativeHit = getFreshLru(cache.negative, aiaUri, nowMs);
  if (negativeHit) {
    cache.metrics.negativeCacheHits += 1;
    if (negativeHit.transient) {
      cache.metrics.transientNegativeCacheHits += 1;
    }
    maybeLogTlsAiaMetricsSummary(cache, nowMs);
    return null;
  }

  // 3. Check process-local positive LRU cache (<= 7d and <= cert validTo).
  const positiveHit = getFreshLru(cache.positive, aiaUri, nowMs);
  if (positiveHit) {
    try {
      const cachedCert = new X509Certificate(positiveHit.pem);
      const verified = selectVerifiedIssuer([cachedCert], targetCert, trustStore, nowMs);
      if (verified) {
        cache.metrics.memoryCacheHits += 1;
        maybeLogTlsAiaMetricsSummary(cache, nowMs);
        return verified;
      }
    } catch {
      cache.positive.delete(aiaUri);
    }
  }

  // 4. Optional Redis shared positive cache (always re-verified cryptographically!).
  const redisPem = await readAiaRedisBestEffort(redis, aiaUri);
  if (redisPem) {
    try {
      const redisCert = new X509Certificate(redisPem);
      const verified = selectVerifiedIssuer([redisCert], targetCert, trustStore, nowMs);
      if (verified) {
        const ttlMs = Math.min(AIA_POSITIVE_CACHE_MAX_TTL_MS, verified.validToDate.getTime() - nowMs);
        if (ttlMs > 0) {
          setBoundedLru(
            cache.positive,
            aiaUri,
            { pem: verified.toString(), expiresAtMs: nowMs + ttlMs },
            AIA_POSITIVE_CACHE_MAX_ENTRIES,
          );
        }
        cache.metrics.redisCacheHits += 1;
        maybeLogTlsAiaMetricsSummary(cache, nowMs);
        return verified;
      }
    } catch {
      // Ignore untrusted/corrupted Redis value and fall through to bounded fetch.
    }
  }

  // 5. Process-local Singleflight per aiaUri using its OWN independent 3s budget
  // (never inheriting caller AbortSignal or short caller timeout).
  let pending = cache.inFlight.get(aiaUri);
  if (!pending) {
    if (callerRemainingMs !== undefined && callerRemainingMs < AIA_MIN_CALLER_BUDGET_MS) {
      cache.metrics.skippedShortBudgetCount += 1;
      maybeLogTlsAiaMetricsSummary(cache, nowMs);
      return null;
    }
    pending = (async (): Promise<X509Certificate[] | null> => {
      const fetchOutcome = await fetchAiaBytesBoundedIndependent(
        aiaUri,
        trustStore,
        resolver,
        cache,
      );
      if (fetchOutcome.kind === 'transient_error') {
        cache.metrics.rejectedCount += 1;
        setBoundedLru(
          cache.negative,
          aiaUri,
          {
            expiresAtMs: nowMs + AIA_TRANSIENT_NEGATIVE_CACHE_TTL_MS,
            reason: fetchOutcome.reason,
            transient: true,
          },
          AIA_NEGATIVE_CACHE_MAX_ENTRIES,
        );
        logTlsAiaEvent('aia_fetch', cache, {
          outcome: fetchOutcome.reason,
          transient: true,
          aiaHost: fetchOutcome.aiaHost,
          negativeTtlSec: Math.round(AIA_TRANSIENT_NEGATIVE_CACHE_TTL_MS / 1_000),
        });
        return null;
      }
      if (fetchOutcome.kind === 'deterministic_error') {
        cache.metrics.rejectedCount += 1;
        setBoundedLru(
          cache.negative,
          aiaUri,
          {
            expiresAtMs: nowMs + AIA_NEGATIVE_CACHE_TTL_MS,
            reason: fetchOutcome.reason,
            transient: false,
          },
          AIA_NEGATIVE_CACHE_MAX_ENTRIES,
        );
        logTlsAiaEvent('aia_fetch', cache, {
          outcome: fetchOutcome.reason,
          transient: false,
          aiaHost: fetchOutcome.aiaHost,
          negativeTtlSec: Math.round(AIA_NEGATIVE_CACHE_TTL_MS / 1_000),
        });
        return null;
      }

      const parsedCerts = parseCertificatesFromAiaPayload(fetchOutcome.body);
      // Verify at least one valid non-self-signed intermediate chaining to trusted roots.
      const trustedIntermediates = parsedCerts.filter((cert) =>
        verifyIntermediateAgainstTrustStore(cert, trustStore, nowMs),
      );
      if (trustedIntermediates.length === 0) {
        cache.metrics.rejectedCount += 1;
        setBoundedLru(
          cache.negative,
          aiaUri,
          {
            expiresAtMs: nowMs + AIA_NEGATIVE_CACHE_TTL_MS,
            reason: 'untrusted_or_invalid_cert',
            transient: false,
          },
          AIA_NEGATIVE_CACHE_MAX_ENTRIES,
        );
        logTlsAiaEvent('aia_fetch', cache, {
          outcome: 'untrusted_or_invalid_cert',
          transient: false,
          aiaHost: fetchOutcome.aiaHost,
          negativeTtlSec: Math.round(AIA_NEGATIVE_CACHE_TTL_MS / 1_000),
        });
        return null;
      }

      logTlsAiaEvent('aia_fetch', cache, {
        outcome: 'verified',
        aiaHost: fetchOutcome.aiaHost,
        verifiedCerts: trustedIntermediates.length,
      });
      return trustedIntermediates;
    })().finally(() => {
      cache.inFlight.delete(aiaUri);
    });
    cache.inFlight.set(aiaUri, pending);
  }

  const trustedCandidates = await awaitWithCallerLimits(pending, callerRemainingMs, signal);
  if (!trustedCandidates || trustedCandidates.length === 0) return null;

  // Must cryptographically verify the requesting certificate before admitting to cache
  // (and never negatively cache a legitimate CA URI just because an unrelated leaf pointed to it).
  const matched = selectVerifiedIssuer(trustedCandidates, targetCert, trustStore, nowMs);
  if (!matched) {
    cache.metrics.rejectedCount += 1;
    return null;
  }
  const pem = matched.toString();
  const ttlMs = Math.min(AIA_POSITIVE_CACHE_MAX_TTL_MS, matched.validToDate.getTime() - nowMs);
  if (ttlMs > 0) {
    setBoundedLru(
      cache.positive,
      aiaUri,
      { pem, expiresAtMs: nowMs + ttlMs },
      AIA_POSITIVE_CACHE_MAX_ENTRIES,
    );
    await writeAiaRedisBestEffort(redis, aiaUri, pem, ttlMs);
  }
  return matched;
}

/**
 * Attempts bounded 1-layer AIA `caIssuers` intermediate certificate completion
 * for a pinned HTTPS target that failed strictly with a missing-issuer TLS error.
 * Returns the verified intermediate along with the peer leaf fingerprint/expiry so
 * callers can remember the host+leaf augmented context binding.
 */
export async function resolveMissingIntermediateWithLeafForTarget(
  target: PinnedPublicUrl,
  options: ResolveMissingIntermediateOptions = {},
): Promise<ResolvedAiaIntermediate | null> {
  if (target.url.protocol !== 'https:') return null;
  const enabled = options.aiaEnabled ?? isTlsAiaFetchEnabled();
  if (!enabled) return null;

  const cache = options.aiaCache ?? defaultTlsAiaCache;
  if (options.signal?.aborted) return null;
  if (options.timeoutMs !== undefined && options.timeoutMs < AIA_MIN_CALLER_BUDGET_MS) {
    cache.metrics.skippedShortBudgetCount += 1;
    maybeLogTlsAiaMetricsSummary(cache, options.now ? options.now() : Date.now());
    return null;
  }

  const startedAt = Date.now();
  const nowMs = options.now ? options.now() : startedAt;
  const trustStore = options.trustStore ?? getPublicWebTlsTrustStore(nowMs);
  refreshPublicWebTlsTrustStoreIfNeeded(trustStore, nowMs);
  const resolver = options.aiaResolver ?? resolvePublicHttpUrl;
  const redis = getOptionalRedisClient(options.aiaRedis);

  cache.metrics.probeCount += 1;
  const probeTimeoutMs = options.timeoutMs ?? AIA_TIMEOUT_MS;
  const peerLeaf = await probePeerCertificateChain(target, probeTimeoutMs, options.signal);
  if (!peerLeaf) return null;

  const extracted = extractCandidateTargetAndAiaUris(peerLeaf, target.url.hostname, nowMs);
  if (!extracted) return null;

  for (const aiaUri of extracted.aiaUris) {
    if (options.signal?.aborted) return null;
    const callerRemainingMs =
      options.timeoutMs !== undefined
        ? options.timeoutMs - (Date.now() - startedAt)
        : undefined;
    if (callerRemainingMs !== undefined && callerRemainingMs <= 0) return null;

    const intermediate = await fetchAndVerifySingleAiaUri(
      aiaUri,
      extracted.targetCert,
      trustStore,
      cache,
      resolver,
      redis,
      callerRemainingMs,
      nowMs,
      options.signal,
    );
    if (intermediate) {
      cache.metrics.rescuedCount += 1;
      maybeLogTlsAiaMetricsSummary(cache, nowMs);
      return {
        intermediate,
        leafFingerprint256: peerLeaf.fingerprint256,
        leafValidToMs: peerLeaf.validToDate.getTime(),
      };
    }
  }

  return null;
}

/**
 * Attempts bounded 1-layer AIA `caIssuers` intermediate certificate completion
 * for a pinned HTTPS target that failed strictly with a missing-issuer TLS error.
 * Returns a cryptographically verified intermediate X509Certificate or null.
 */
export async function resolveMissingIntermediateForTarget(
  target: PinnedPublicUrl,
  options: ResolveMissingIntermediateOptions = {},
): Promise<X509Certificate | null> {
  const resolved = await resolveMissingIntermediateWithLeafForTarget(target, options);
  return resolved?.intermediate ?? null;
}
