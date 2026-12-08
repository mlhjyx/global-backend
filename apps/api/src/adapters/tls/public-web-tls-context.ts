import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import tls, { type SecureContext } from 'node:tls';

const SERVER_AUTH_EKU_OID = '1.3.6.1.5.5.7.3.1';
const ANY_EKU_OID = '2.5.29.37.0';
// DER-encoded OID 2.5.29.37 (id-ce-extKeyUsage)
const EKU_EXTENSION_OID_DER = Buffer.from([0x55, 0x1d, 0x25]);
const MAX_CHAIN_DEPTH = 3;
export const MAX_DYNAMIC_AIA_INTERMEDIATES = 256;
export const TRUST_STORE_DAILY_REFRESH_MS = 24 * 60 * 60 * 1_000;
const VALID_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;

export interface CcadbBundleMeta {
  readonly schemaVersion: 1 | 2;
  readonly sourceUrl: string;
  readonly license: string;
  readonly snapshotDateUtc: string;
  readonly sourceCsvSha256: string;
  readonly bundleSha256: string;
  readonly aiaHostsSha256: string;
  readonly certCount: number;
  readonly revokedCsvSha256?: string;
  readonly includedRootsCsvSha256?: string;
  readonly oneCrlSha256?: string;
  readonly nodeVersionAtBuild?: string;
}

export interface CcadbAiaHostAllowlist {
  readonly schemaVersion: 1;
  readonly exactHosts: readonly string[];
  readonly wildcardPatterns: readonly string[];
}

export interface DynamicIntermediateEntry {
  readonly cert: X509Certificate;
  readonly pem: string;
  readonly validToMs: number;
}

export interface PublicWebTlsTrustStore {
  readonly meta: CcadbBundleMeta;
  readonly aiaHosts: CcadbAiaHostAllowlist;
  readonly exactAiaHostSet: ReadonlySet<string>;
  readonly wildcardAiaSuffixes: readonly string[];
  readonly rootPems: readonly string[];
  readonly rawIntermediatePems: readonly string[];
  verifiedIntermediatePems: readonly string[];
  verifiedIntermediateCount: number;
  skippedExpiredCount: number;
  skippedUnchainedCount: number;
  trustedIssuersBySubject: ReadonlyMap<string, readonly X509Certificate[]>;
  baseSecureContext: SecureContext;
  readonly dynamicIntermediates: Map<string, DynamicIntermediateEntry>;
  dynamicSecureContext: SecureContext | undefined;
  builtAtMs: number;
  earliestIntermediateValidToMs: number;
  nextRefreshAtMs: number;
  refreshCount: number;
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

interface DerTlv {
  readonly tag: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly nextOffset: number;
}

function readDerTlv(buf: Buffer, offset: number, limit: number): DerTlv | null {
  if (offset + 2 > limit) return null;
  const tag = buf[offset]!;
  if ((tag & 0x1f) === 0x1f) return null;
  const lenByte = buf[offset + 1]!;
  let length = 0;
  let headerLength = 2;
  if (lenByte < 0x80) {
    length = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > limit) return null;
    for (let i = 0; i < numOctets; i += 1) {
      length = (length << 8) | buf[offset + 2 + i]!;
    }
    headerLength = 2 + numOctets;
  }
  const valueStart = offset + headerLength;
  const valueEnd = valueStart + length;
  if (valueEnd > limit || valueEnd < valueStart) return null;
  return { tag, valueStart, valueEnd, nextOffset: valueEnd };
}

/**
 * Checks raw ASN.1 DER TBSCertificate extensions for OID 2.5.29.37 (id-ce-extKeyUsage).
 * Returns 'absent' when confirmed missing, 'present' when present, or 'parse_error' on malformed DER.
 */
function inspectDerExtKeyUsagePresence(rawDer: Buffer): 'absent' | 'present' | 'parse_error' {
  const outer = readDerTlv(rawDer, 0, rawDer.length);
  if (!outer || outer.tag !== 0x30) return 'parse_error';
  const tbs = readDerTlv(rawDer, outer.valueStart, outer.valueEnd);
  if (!tbs || tbs.tag !== 0x30) return 'parse_error';

  let cursor = tbs.valueStart;
  let elem = readDerTlv(rawDer, cursor, tbs.valueEnd);
  if (!elem) return 'parse_error';
  if (elem.tag === 0xa0) {
    cursor = elem.nextOffset;
    elem = readDerTlv(rawDer, cursor, tbs.valueEnd);
    if (!elem) return 'parse_error';
  }
  // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
  if (elem.tag !== 0x02) return 'parse_error';
  const expectedTags = [0x30, 0x30, 0x30, 0x30, 0x30];
  let nextOffset = elem.nextOffset;
  for (const expectedTag of expectedTags) {
    const field = readDerTlv(rawDer, nextOffset, tbs.valueEnd);
    if (!field || field.tag !== expectedTag) return 'parse_error';
    nextOffset = field.nextOffset;
  }

  while (nextOffset < tbs.valueEnd) {
    const opt = readDerTlv(rawDer, nextOffset, tbs.valueEnd);
    if (!opt) return 'parse_error';
    nextOffset = opt.nextOffset;
    if (opt.tag !== 0xa3) continue;
    const extSeq = readDerTlv(rawDer, opt.valueStart, opt.valueEnd);
    if (!extSeq || extSeq.tag !== 0x30) return 'parse_error';
    let itemCursor = extSeq.valueStart;
    while (itemCursor < extSeq.valueEnd) {
      const extItem = readDerTlv(rawDer, itemCursor, extSeq.valueEnd);
      if (!extItem || extItem.tag !== 0x30) return 'parse_error';
      itemCursor = extItem.nextOffset;
      const oid = readDerTlv(rawDer, extItem.valueStart, extItem.valueEnd);
      if (!oid || oid.tag !== 0x06) return 'parse_error';
      if (rawDer.subarray(oid.valueStart, oid.valueEnd).equals(EKU_EXTENSION_OID_DER)) {
        return 'present';
      }
    }
  }
  return 'absent';
}

export function isSelfSignedCertificate(cert: X509Certificate): boolean {
  if (cert.checkIssued(cert)) return true;
  if (cert.subject === cert.issuer) {
    try {
      if (cert.verify(cert.publicKey)) return true;
    } catch {
      // Cross-signed certificate with same subject/issuer DN but different signing key.
    }
  }
  return false;
}

/**
 * Checks whether an intermediate CA certificate allows TLS serverAuth (1.3.6.1.5.5.7.3.1).
 * Reads `extKeyUsage` first (forward-compatible) and falls back to Node 22's legacy `keyUsage`.
 * Fails CLOSED (`false`) if neither EKU accessor exists on the certificate object, if an empty
 * EKU list is reported, or if the accessor returns `undefined` while raw DER actually contains
 * an EKU extension (or cannot be parsed).
 */
export function certificateAllowsServerAuth(cert: X509Certificate): boolean {
  const certWithExt = cert as X509Certificate & { readonly extKeyUsage?: readonly string[] };
  const hasExtKeyUsage = 'extKeyUsage' in certWithExt;
  const hasKeyUsage = 'keyUsage' in certWithExt;
  if (!hasExtKeyUsage && !hasKeyUsage) {
    return false;
  }
  const eku = hasExtKeyUsage ? certWithExt.extKeyUsage : certWithExt.keyUsage;
  if (Array.isArray(eku)) {
    return eku.includes(SERVER_AUTH_EKU_OID) || eku.includes(ANY_EKU_OID);
  }
  if (!Buffer.isBuffer(cert.raw)) {
    return false;
  }
  return inspectDerExtKeyUsagePresence(cert.raw) === 'absent';
}

function parseAiaWildcardSuffixes(patterns: readonly string[]): string[] {
  const suffixes: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern.startsWith('*.')) continue;
    const suffix = pattern.slice(2).replace(/\.$/u, '');
    if (
      suffix.length > 0 &&
      suffix.includes('.') &&
      isIP(suffix) === 0 &&
      VALID_DNS_HOST_RE.test(suffix)
    ) {
      suffixes.push(suffix);
    }
  }
  return suffixes;
}

/**
 * Checks whether a hostname matches the closed CCADB commercial CA AIA allowlist.
 * Always rejects IP literals, localhost, non-FQDNs, and non-allowlisted domains.
 */
export function isAllowedAiaHostname(
  hostname: string,
  store: Pick<PublicWebTlsTrustStore, 'exactAiaHostSet' | 'wildcardAiaSuffixes'>,
): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, '');
  if (!normalized || normalized.length > 253 || isIP(normalized) !== 0) return false;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.arpa')
  ) {
    return false;
  }
  if (!VALID_DNS_HOST_RE.test(normalized)) return false;
  if (store.exactAiaHostSet.has(normalized)) return true;
  for (const suffix of store.wildcardAiaSuffixes) {
    if (normalized.endsWith(`.${suffix}`) && normalized.length > suffix.length + 1) {
      return true;
    }
  }
  return false;
}

export interface CustomPublicWebTlsTrustStoreInput {
  readonly rootPems: readonly string[];
  readonly intermediatePems: readonly string[];
  readonly aiaHosts: CcadbAiaHostAllowlist;
  readonly meta?: CcadbBundleMeta;
  readonly nowMs?: number;
}

interface VerifiedBaseSnapshot {
  readonly verifiedIntermediatePems: readonly string[];
  readonly skippedExpiredCount: number;
  readonly skippedUnchainedCount: number;
  readonly trustedIssuersBySubject: ReadonlyMap<string, readonly X509Certificate[]>;
  readonly baseSecureContext: SecureContext;
  readonly earliestValidToMs: number;
}

function buildVerifiedBaseSnapshot(
  rootPems: readonly string[],
  rawIntermediatePems: readonly string[],
  nowMs: number,
): VerifiedBaseSnapshot {
  const trustedRoots = rootPems.map((pem) => new X509Certificate(pem));
  const trustedRootFingerprints = new Set(trustedRoots.map((cert) => cert.fingerprint256));

  const issuersBySubject = new Map<string, X509Certificate[]>();
  const addIssuer = (cert: X509Certificate) => {
    const existing = issuersBySubject.get(cert.subject);
    if (existing) existing.push(cert);
    else issuersBySubject.set(cert.subject, [cert]);
  };
  for (const root of trustedRoots) {
    if (root.validToDate.getTime() > nowMs) {
      addIssuer(root);
    }
  }

  let skippedExpiredCount = 0;
  const candidates: Array<{ cert: X509Certificate; pem: string }> = [];
  const seenFingerprints = new Set<string>();

  for (const pem of rawIntermediatePems) {
    const cert = new X509Certificate(pem);
    if (!cert.ca) {
      throw new Error(`PUBLIC_WEB_TLS_NON_CA_INTERMEDIATE:${cert.fingerprint256}`);
    }
    if (isSelfSignedCertificate(cert)) {
      throw new Error(`PUBLIC_WEB_TLS_SELF_SIGNED_FORBIDDEN:${cert.fingerprint256}`);
    }
    if (!certificateAllowsServerAuth(cert)) {
      throw new Error(`PUBLIC_WEB_TLS_NON_SERVER_AUTH_INTERMEDIATE:${cert.fingerprint256}`);
    }
    if (trustedRootFingerprints.has(cert.fingerprint256) || seenFingerprints.has(cert.fingerprint256)) {
      continue;
    }
    seenFingerprints.add(cert.fingerprint256);
    if (cert.validToDate.getTime() <= nowMs || cert.validFromDate.getTime() > nowMs) {
      skippedExpiredCount += 1;
      continue;
    }
    candidates.push({ cert, pem });
  }

  const verifiedEntries: Array<{ cert: X509Certificate; pem: string }> = [];
  const verifiedFingerprints = new Set<string>();

  for (let depth = 1; depth <= MAX_CHAIN_DEPTH; depth += 1) {
    const newlyVerified: X509Certificate[] = [];
    for (const candidate of candidates) {
      if (verifiedFingerprints.has(candidate.cert.fingerprint256)) continue;
      const issuers = issuersBySubject.get(candidate.cert.issuer) ?? [];
      for (const issuer of issuers) {
        if (!candidate.cert.checkIssued(issuer)) continue;
        try {
          if (candidate.cert.verify(issuer.publicKey)) {
            verifiedFingerprints.add(candidate.cert.fingerprint256);
            verifiedEntries.push(candidate);
            newlyVerified.push(candidate.cert);
            break;
          }
        } catch {
          // Key algorithm or signature mismatch; try next candidate issuer.
        }
      }
    }
    for (const cert of newlyVerified) {
      addIssuer(cert);
    }
    if (newlyVerified.length === 0) break;
  }

  let earliestValidToMs = Number.POSITIVE_INFINITY;
  for (const { cert } of verifiedEntries) {
    const validToMs = cert.validToDate.getTime();
    if (validToMs < earliestValidToMs) earliestValidToMs = validToMs;
  }

  const skippedUnchainedCount = candidates.length - verifiedEntries.length;
  const verifiedIntermediatePems = verifiedEntries.map((entry) => entry.pem);
  const baseSecureContext = tls.createSecureContext({
    ca: [...rootPems, ...verifiedIntermediatePems],
  });

  return {
    verifiedIntermediatePems,
    skippedExpiredCount,
    skippedUnchainedCount,
    trustedIssuersBySubject: issuersBySubject,
    baseSecureContext,
    earliestValidToMs,
  };
}

function computeNextRefreshAtMs(
  builtAtMs: number,
  earliestStaticValidToMs: number,
  dynamicIntermediates: ReadonlyMap<string, DynamicIntermediateEntry>,
): { earliestValidToMs: number; nextRefreshAtMs: number } {
  let earliestValidToMs = earliestStaticValidToMs;
  for (const entry of dynamicIntermediates.values()) {
    if (entry.validToMs < earliestValidToMs) {
      earliestValidToMs = entry.validToMs;
    }
  }
  return {
    earliestValidToMs,
    nextRefreshAtMs: Math.min(earliestValidToMs, builtAtMs + TRUST_STORE_DAILY_REFRESH_MS),
  };
}

/**
 * Builds an isolated public-web TLS trust store from an explicit root list and
 * intermediate PEM list. Enforces double-defense runtime invariants:
 * - Every intermediate MUST have BasicConstraints CA:TRUE;
 * - Zero self-signed certificates may enter the intermediate pool;
 * - Every admitted intermediate MUST cryptographically verify in 1-3 hops to `rootPems`;
 * - Expired intermediates are automatically evicted at earliest expiry or daily refresh.
 */
export function createPublicWebTlsTrustStore(
  input: CustomPublicWebTlsTrustStoreInput,
): PublicWebTlsTrustStore {
  const nowMs = input.nowMs ?? Date.now();
  const rootPems = [...input.rootPems];
  const rawIntermediatePems = [...input.intermediatePems];
  const snapshot = buildVerifiedBaseSnapshot(rootPems, rawIntermediatePems, nowMs);

  const exactAiaHostSet = new Set(
    input.aiaHosts.exactHosts
      .map((host) => host.trim().toLowerCase().replace(/\.$/u, ''))
      .filter((host) => host.length > 0 && isIP(host) === 0 && VALID_DNS_HOST_RE.test(host)),
  );
  const wildcardAiaSuffixes = parseAiaWildcardSuffixes(input.aiaHosts.wildcardPatterns);

  const meta: CcadbBundleMeta = input.meta ?? {
    schemaVersion: 2,
    sourceUrl: 'custom',
    license: 'CDLA-Permissive-2.0',
    snapshotDateUtc: new Date(nowMs).toISOString(),
    sourceCsvSha256: '',
    bundleSha256: '',
    aiaHostsSha256: '',
    certCount: snapshot.verifiedIntermediatePems.length,
  };

  const dynamicIntermediates = new Map<string, DynamicIntermediateEntry>();
  const { earliestValidToMs, nextRefreshAtMs } = computeNextRefreshAtMs(
    nowMs,
    snapshot.earliestValidToMs,
    dynamicIntermediates,
  );

  return {
    meta,
    aiaHosts: input.aiaHosts,
    exactAiaHostSet,
    wildcardAiaSuffixes,
    rootPems,
    rawIntermediatePems,
    verifiedIntermediatePems: snapshot.verifiedIntermediatePems,
    verifiedIntermediateCount: snapshot.verifiedIntermediatePems.length,
    skippedExpiredCount: snapshot.skippedExpiredCount,
    skippedUnchainedCount: snapshot.skippedUnchainedCount,
    trustedIssuersBySubject: snapshot.trustedIssuersBySubject,
    baseSecureContext: snapshot.baseSecureContext,
    dynamicIntermediates,
    dynamicSecureContext: undefined,
    builtAtMs: nowMs,
    earliestIntermediateValidToMs: earliestValidToMs,
    nextRefreshAtMs,
    refreshCount: 0,
  };
}

/**
 * Rebuilds `store.baseSecureContext` (and prunes expired dynamic AIA intermediates)
 * whenever the earliest active intermediate reaches expiry or 24 hours have elapsed.
 * Prevents OpenSSL trusted-first validation from picking an expired bundled intermediate
 * over a valid renewed twin sent by the server.
 */
export function refreshPublicWebTlsTrustStoreIfNeeded(
  store: PublicWebTlsTrustStore,
  nowMs = Date.now(),
): PublicWebTlsTrustStore {
  if (nowMs < store.nextRefreshAtMs) {
    return store;
  }

  const snapshot = buildVerifiedBaseSnapshot(store.rootPems, store.rawIntermediatePems, nowMs);
  store.verifiedIntermediatePems = snapshot.verifiedIntermediatePems;
  store.verifiedIntermediateCount = snapshot.verifiedIntermediatePems.length;
  store.skippedExpiredCount = snapshot.skippedExpiredCount;
  store.skippedUnchainedCount = snapshot.skippedUnchainedCount;
  store.trustedIssuersBySubject = snapshot.trustedIssuersBySubject;
  store.baseSecureContext = snapshot.baseSecureContext;
  store.builtAtMs = nowMs;

  // Re-verify retained dynamic AIA intermediates against the refreshed trust store.
  for (const [fp, entry] of [...store.dynamicIntermediates.entries()]) {
    if (
      entry.validToMs <= nowMs ||
      !verifyIntermediateAgainstTrustStore(entry.cert, store, nowMs)
    ) {
      store.dynamicIntermediates.delete(fp);
    }
  }
  if (store.dynamicIntermediates.size > 0) {
    const extraPems = [...store.dynamicIntermediates.values()].map((entry) => entry.pem);
    store.dynamicSecureContext = tls.createSecureContext({
      ca: [...store.rootPems, ...store.verifiedIntermediatePems, ...extraPems],
    });
  } else {
    store.dynamicSecureContext = undefined;
  }

  const schedule = computeNextRefreshAtMs(
    nowMs,
    snapshot.earliestValidToMs,
    store.dynamicIntermediates,
  );
  store.earliestIntermediateValidToMs = schedule.earliestValidToMs;
  store.nextRefreshAtMs = schedule.nextRefreshAtMs;
  store.refreshCount += 1;
  return store;
}

/**
 * Verifies a single intermediate certificate (e.g. fetched via bounded AIA)
 * against the trust store: must be CA:TRUE, non-self-signed, currently valid,
 * serverAuth-capable, and cryptographically signed by a valid root or
 * pre-verified intermediate in `store`.
 */
export function verifyIntermediateAgainstTrustStore(
  cert: X509Certificate,
  store: PublicWebTlsTrustStore = getPublicWebTlsTrustStore(),
  nowMs = Date.now(),
): boolean {
  if (!cert.ca) return false;
  if (isSelfSignedCertificate(cert)) return false;
  if (!certificateAllowsServerAuth(cert)) return false;
  if (cert.validFromDate.getTime() > nowMs || cert.validToDate.getTime() <= nowMs) {
    return false;
  }
  const possibleIssuers = store.trustedIssuersBySubject.get(cert.issuer) ?? [];
  for (const issuer of possibleIssuers) {
    if (issuer.validToDate.getTime() <= nowMs || issuer.validFromDate.getTime() > nowMs) {
      continue;
    }
    if (!cert.checkIssued(issuer)) continue;
    try {
      if (cert.verify(issuer.publicKey)) {
        return true;
      }
    } catch {
      // Try next issuer with matching subject DN.
    }
  }
  return false;
}

/**
 * Returns a single combined dynamic SecureContext (`base bundle + all verified
 * runtime AIA intermediates`, bounded to MAX_DYNAMIC_AIA_INTERMEDIATES).
 * Keeps worst-case SecureContext memory bounded to 1 extra context (~14 MiB)
 * instead of multiplying per-intermediate contexts.
 */
export function getPublicWebSecureContextWithExtraIntermediates(
  extraIntermediates: readonly X509Certificate[],
  store: PublicWebTlsTrustStore = getPublicWebTlsTrustStore(),
  nowMs = Date.now(),
): SecureContext {
  refreshPublicWebTlsTrustStoreIfNeeded(store, nowMs);
  if (extraIntermediates.length === 0) return store.baseSecureContext;

  const validated: DynamicIntermediateEntry[] = [];
  for (const cert of extraIntermediates) {
    if (!verifyIntermediateAgainstTrustStore(cert, store, nowMs)) {
      throw new Error(`PUBLIC_WEB_TLS_UNTRUSTED_EXTRA_INTERMEDIATE:${cert.fingerprint256}`);
    }
    validated.push({
      cert,
      pem: cert.toString(),
      validToMs: cert.validToDate.getTime(),
    });
  }

  let prunedOrEvicted = false;
  for (const [fp, entry] of [...store.dynamicIntermediates.entries()]) {
    if (entry.validToMs <= nowMs) {
      store.dynamicIntermediates.delete(fp);
      prunedOrEvicted = true;
    }
  }

  const newlyAdded: DynamicIntermediateEntry[] = [];
  for (const entry of validated) {
    const fp = entry.cert.fingerprint256;
    const existing = store.dynamicIntermediates.get(fp);
    if (existing) {
      // Refresh LRU recency.
      store.dynamicIntermediates.delete(fp);
      store.dynamicIntermediates.set(fp, existing);
      continue;
    }
    store.dynamicIntermediates.set(fp, entry);
    newlyAdded.push(entry);
    if (store.dynamicIntermediates.size > MAX_DYNAMIC_AIA_INTERMEDIATES) {
      const oldestKey = store.dynamicIntermediates.keys().next().value;
      if (oldestKey !== undefined) {
        store.dynamicIntermediates.delete(oldestKey);
        prunedOrEvicted = true;
      }
    }
  }

  if (!prunedOrEvicted && newlyAdded.length === 0 && store.dynamicSecureContext) {
    return store.dynamicSecureContext;
  }

  if (!prunedOrEvicted && store.dynamicSecureContext && newlyAdded.length > 0) {
    const nativeCtx = (
      store.dynamicSecureContext as SecureContext & {
        context?: { addCACert?: (cert: string | Buffer) => void };
      }
    ).context;
    if (typeof nativeCtx?.addCACert === 'function') {
      for (const entry of newlyAdded) {
        nativeCtx.addCACert(entry.pem);
      }
      const schedule = computeNextRefreshAtMs(
        store.builtAtMs,
        store.earliestIntermediateValidToMs,
        store.dynamicIntermediates,
      );
      store.earliestIntermediateValidToMs = schedule.earliestValidToMs;
      store.nextRefreshAtMs = schedule.nextRefreshAtMs;
      return store.dynamicSecureContext;
    }
  }

  const extraPems = [...store.dynamicIntermediates.values()].map((entry) => entry.pem);
  store.dynamicSecureContext = tls.createSecureContext({
    ca: [...store.rootPems, ...store.verifiedIntermediatePems, ...extraPems],
  });
  const schedule = computeNextRefreshAtMs(
    store.builtAtMs,
    store.earliestIntermediateValidToMs,
    store.dynamicIntermediates,
  );
  store.earliestIntermediateValidToMs = schedule.earliestValidToMs;
  store.nextRefreshAtMs = schedule.nextRefreshAtMs;
  return store.dynamicSecureContext;
}

let cachedDefaultTrustStore: PublicWebTlsTrustStore | undefined;

/**
 * Loads the process-wide singleton CCADB public-web TLS trust store from the
 * packaged offline bundle (verified against meta SHA-256 and Node's built-in root CAs).
 * Automatically refreshes when the earliest active intermediate expires or every 24 hours.
 */
export function getPublicWebTlsTrustStore(nowMs = Date.now()): PublicWebTlsTrustStore {
  if (cachedDefaultTrustStore) {
    return refreshPublicWebTlsTrustStoreIfNeeded(cachedDefaultTrustStore, nowMs);
  }

  const tlsDir = __dirname;
  const metaRaw = readFileSync(resolve(tlsDir, 'ccadb-intermediates.meta.json'), 'utf8');
  const pemRaw = readFileSync(resolve(tlsDir, 'ccadb-intermediates.pem'), 'utf8');
  const aiaHostsRaw = readFileSync(resolve(tlsDir, 'ccadb-aia-hosts.json'), 'utf8');

  const meta = JSON.parse(metaRaw) as CcadbBundleMeta;
  const actualPemSha = sha256Hex(pemRaw);
  if (actualPemSha !== meta.bundleSha256) {
    throw new Error(
      `PUBLIC_WEB_TLS_BUNDLE_SHA256_MISMATCH:expected=${meta.bundleSha256},actual=${actualPemSha}`,
    );
  }
  const actualAiaSha = sha256Hex(aiaHostsRaw);
  if (actualAiaSha !== meta.aiaHostsSha256) {
    throw new Error(
      `PUBLIC_WEB_TLS_AIA_HOSTS_SHA256_MISMATCH:expected=${meta.aiaHostsSha256},actual=${actualAiaSha}`,
    );
  }

  const aiaHosts = JSON.parse(aiaHostsRaw) as CcadbAiaHostAllowlist;
  const pemBlocks = pemRaw.match(PEM_CERT_BLOCK_RE) ?? [];
  if (pemBlocks.length === 0 || pemBlocks.length !== meta.certCount) {
    throw new Error(
      `PUBLIC_WEB_TLS_BUNDLE_COUNT_MISMATCH:expected=${meta.certCount},actual=${pemBlocks.length}`,
    );
  }

  const store = createPublicWebTlsTrustStore({
    rootPems: tls.rootCertificates,
    intermediatePems: pemBlocks,
    aiaHosts,
    meta,
    nowMs,
  });
  if (store.verifiedIntermediateCount === 0) {
    throw new Error('PUBLIC_WEB_TLS_NO_VERIFIED_INTERMEDIATES');
  }
  cachedDefaultTrustStore = store;
  return store;
}

/**
 * Startup warmup for API and Worker processes: eagerly verifies bundle integrity
 * and builds the base SecureContext so missing/tampered bundles fail startup loudly
 * instead of stalling or failing on the first public HTTPS crawl.
 */
export function warmupPublicWebTlsTrustStore(): PublicWebTlsTrustStore {
  const startedAt = performance.now();
  try {
    const store = getPublicWebTlsTrustStore();
    const elapsedMs = Math.round(performance.now() - startedAt);
    console.log(
      `[tls] public-web intermediate CA bundle ready (verified=${store.verifiedIntermediateCount}, skippedExpired=${store.skippedExpiredCount}, skippedUnchained=${store.skippedUnchainedCount}, roots=${store.rootPems.length}, elapsedMs=${elapsedMs}, nextRefreshAt=${new Date(store.nextRefreshAtMs).toISOString()})`,
    );
    return store;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[tls] public-web intermediate CA bundle warmup failed: ${message}`);
    throw error;
  }
}

/**
 * Process-level singleton SecureContext for public-web crawling ONLY.
 * Never injected via NODE_EXTRA_CA_CERTS; never shared with PG, Redis, or internal mTLS.
 */
export function getPublicWebSecureContext(nowMs = Date.now()): SecureContext {
  return getPublicWebTlsTrustStore(nowMs).baseSecureContext;
}
